/**
 * GitHub 下载镜像 - Cloudflare Worker
 *
 * 将 github.com 替换为自定义域名即可加速下载和 git clone。
 * 例如: https://github.tridactyl.dpdns.org/user/repo/releases/download/v1.0/file.zip
 *
 * 支持的路径:
 *   - /:user/:repo/releases/download/*  — Release 文件下载
 *   - /:user/:repo/archive/*            — 源码打包下载
 *   - /:user/:repo/raw/*                — 原始文件
 *   - /:user/:repo/blob/*               — 文件浏览（自动转为 raw）
 *   - /:user/:repo/info/refs            — git clone/fetch 协议
 *   - /:user/:repo/git-upload-pack      — git 数据传输
 */

export interface Env {
  WHITE_LIST?: string[];
  JSDELIVR_ENABLED?: string;
}

const GITHUB_ORIGIN = "https://github.com";

// 允许代理的路径模式
const GIT_CLONE_PATTERNS: RegExp[] = [
  /^\/[^/]+\/[^/]+\/info\/refs/,
  /^\/[^/]+\/[^/]+\/git-upload-pack/,
  /^\/[^/]+\/[^/]+\/git-receive-pack/,
];

const DOWNLOAD_PATTERNS: RegExp[] = [
  /^\/[^/]+\/[^/]+\/releases\/download\//,
  /^\/[^/]+\/[^/]+\/archive\//,
  /^\/[^/]+\/[^/]+\/raw\//,
];

const BLOB_PATTERN = /^\/[^/]+\/[^/]+\/blob\//;

const ALL_ALLOWED = [...GIT_CLONE_PATTERNS, ...DOWNLOAD_PATTERNS, BLOB_PATTERN];

// CORS 预检响应
const PREFLIGHT_INIT: ResponseInit = {
  status: 204,
  headers: {
    "access-control-allow-origin": "*",
    "access-control-allow-methods":
      "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS",
    "access-control-max-age": "86400",
  },
};

// 安全响应头（需要从 GitHub 响应中移除的）
const STRIP_HEADERS = [
  "content-security-policy",
  "content-security-policy-report-only",
  "clear-site-data",
  "x-frame-options",
];

// ─── 工具函数 ────────────────────────────────────────────

function isAllowed(path: string): boolean {
  return ALL_ALLOWED.some((p) => p.test(path));
}

function isWhiteListed(path: string, whiteList: string[]): boolean {
  if (!whiteList || whiteList.length === 0) return true;
  return whiteList.some((item) => path.includes(item));
}

function isGitProtocol(path: string): boolean {
  return GIT_CLONE_PATTERNS.some((p) => p.test(path));
}

function isBlobPath(path: string): boolean {
  return BLOB_PATTERN.test(path);
}

function isRawPath(path: string): boolean {
  return /^\/[^/]+\/[^/]+\/raw\//.test(path);
}

function addCorsHeaders(headers: Headers): Headers {
  const result = new Headers(headers);
  result.set("access-control-allow-origin", "*");
  result.set("access-control-expose-headers", "*");
  for (const h of STRIP_HEADERS) {
    result.delete(h);
  }
  return result;
}

function jsDelivrUrl(path: string): string {
  // blob: /user/repo/blob/branch/file → cdn.jsdelivr.net/gh/user/repo@branch/file
  if (isBlobPath(path)) {
    return path.replace("/blob/", "@").replace(
      /^\//,
      "https://cdn.jsdelivr.net/gh/"
    );
  }
  // raw: /user/repo/raw/branch/file → cdn.jsdelivr.net/gh/user/repo@branch/file
  return path
    .replace(/(?<=\/[^/]+\/[^/]+)\/raw\//, "@")
    .replace(/^\//, "https://cdn.jsdelivr.net/gh/");
}

// ─── 请求处理 ────────────────────────────────────────────

async function proxyRequest(
  targetUrl: string,
  request: Request,
  opts: { followRedirect?: boolean } = {}
): Promise<Response> {
  const reqHeaders = new Headers(request.headers);

  // 清理不需要透传的头部
  reqHeaders.delete("host");
  reqHeaders.delete("origin");
  reqHeaders.delete("referer");

  const fetchInit: RequestInit = {
    method: request.method,
    headers: reqHeaders,
    redirect: opts.followRedirect ? "follow" : "manual",
  };

  // POST 请求（git-upload-pack）需要传递 body
  if (request.method !== "GET" && request.method !== "HEAD") {
    fetchInit.body = request.body;
  }

  return fetch(targetUrl, fetchInit);
}

async function handleJson(
  path: string,
  request: Request,
  whiteList: string[],
  jsdelivrEnabled: boolean
): Promise<Response> {
  // 检查白名单
  if (!isWhiteListed(path, whiteList)) {
    return new Response("Blocked by white list", { status: 403 });
  }

  // ── blob 路径处理 ──
  if (isBlobPath(path)) {
    if (jsdelivrEnabled) {
      return Response.redirect(jsDelivrUrl(path), 302);
    }
    // 转为 raw 路径
    path = path.replace("/blob/", "/raw/");
  }

  // ── raw 路径 + jsDelivr 开启 → 重定向到 CDN ──
  if (jsdelivrEnabled && isRawPath(path)) {
    return Response.redirect(jsDelivrUrl(path), 302);
  }

  // ── 下载/文件请求 → 跟随重定向 ──
  if (!isGitProtocol(path)) {
    const targetUrl = GITHUB_ORIGIN + path;
    const res = await proxyRequest(targetUrl, request, {
      followRedirect: true,
    });
    return new Response(res.body, {
      status: res.status,
      headers: addCorsHeaders(res.headers),
    });
  }

  // ── Git 协议请求 → 不跟随重定向 ──
  const targetUrl = GITHUB_ORIGIN + path;
  const res = await proxyRequest(targetUrl, request, {
    followRedirect: false,
  });
  return new Response(res.body, {
    status: res.status,
    headers: addCorsHeaders(res.headers),
  });
}

// ─── 入口 ─────────────────────────────────────────────────

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    // CORS 预检
    if (
      request.method === "OPTIONS" &&
      request.headers.has("access-control-request-headers")
    ) {
      return new Response(null, PREFLIGHT_INIT);
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 根路径 → 说明页面
    if (path === "/" || path === "") {
      return landingPage(url.host);
    }

    // 路径匹配检查
    if (!isAllowed(path)) {
      return new Response("Not Found - unsupported path", { status: 404 });
    }

    const whiteList = env.WHITE_LIST || [];
    const jsdelivrEnabled = (env.JSDELIVR_ENABLED || "0") === "1";

    try {
      return await handleJson(path, request, whiteList, jsdelivrEnabled);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Proxy error: ${message}`, { status: 502 });
    }
  },
};

// ─── 说明页面 ─────────────────────────────────────────────

function landingPage(host: string): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>GitHub 下载镜像</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      max-width: 720px;
      margin: 60px auto;
      padding: 0 20px;
      color: #24292f;
      background: #f6f8fa;
    }
    h1 { font-size: 24px; margin-bottom: 8px; }
    .subtitle { color: #656d76; margin-bottom: 32px; }
    .section { background: #fff; border: 1px solid #d0d7de; border-radius: 6px; padding: 20px; margin-bottom: 16px; }
    .section h2 { font-size: 16px; margin-bottom: 12px; }
    code {
      background: #f6f8fa;
      padding: 2px 6px;
      border-radius: 4px;
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
      font-size: 13px;
      word-break: break-all;
    }
    .example { margin: 6px 0; font-size: 14px; }
    .label { color: #656d76; font-size: 12px; }
  </style>
</head>
<body>
  <h1>GitHub 下载镜像</h1>
  <p class="subtitle">将 GitHub 下载链接中的 <code>github.com</code> 替换为当前域名即可加速。</p>

  <div class="section">
    <h2>使用方式</h2>
    <div class="example">
      <div class="label">原始链接</div>
      <code>https://github.com/user/repo/releases/download/v1.0/file.zip</code>
    </div>
    <div class="example" style="margin-top: 8px;">
      <div class="label">替换为</div>
      <code>https://${host}/user/repo/releases/download/v1.0/file.zip</code>
    </div>
  </div>

  <div class="section">
    <h2>支持的功能</h2>
    <table style="width:100%;font-size:14px;border-collapse:collapse;">
      <tr><td style="padding:4px 0;">Release 文件下载</td><td style="color:#656d76;"><code>/releases/download/*</code></td></tr>
      <tr><td style="padding:4px 0;">源码打包下载</td><td style="color:#656d76;"><code>/archive/*</code></td></tr>
      <tr><td style="padding:4px 0;">原始文件</td><td style="color:#656d76;"><code>/raw/*</code></td></tr>
      <tr><td style="padding:4px 0;">文件浏览</td><td style="color:#656d76;"><code>/blob/*</code>（自动转 raw）</td></tr>
      <tr><td style="padding:4px 0;">git clone</td><td style="color:#656d76;"><code>git clone https://域名/user/repo.git</code></td></tr>
    </table>
  </div>

  <div class="section">
    <h2>git clone</h2>
    <code>git clone https://${host}/user/repo.git</code>
    <p style="margin-top:8px;color:#656d76;font-size:13px;">私有仓库需要带 token: <code>git clone https://token@域名/user/repo.git</code></p>
  </div>
</body>
</html>`;

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}