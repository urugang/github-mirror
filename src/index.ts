/**
 * GitHub 下载镜像 - Cloudflare Worker
 *
 * │ 请求路径                         │ 后端转发                                                  │
 * ├──────────────────────────────────┼───────────────────────────────────────────────────────────┤
 * │ /raw/user/repo/branch/file       │ `https://raw.githubusercontent.com/user/repo/branch/file` │
 * │ /user/repo/releases/download/... │ `https://github.com/user/repo/releases/download/...`      │
 * │ /user/repo/archive/...           │ `https://github.com/user/repo/archive/...`                │
 * │ /user/repo/raw/...               │ `https://github.com/user/repo/raw/...`                    │
 * │ /user/repo/blob/...              │ 自动转 `raw` → `https://github.com/user/repo/raw/...`     │
 * │ git clone                        │ `https://github.com/user/repo.git`                        │
 */

export interface Env {
  WHITE_LIST?: string;
  JSDELIVR_ENABLED?: string;
}

const GITHUB_ORIGIN = "https://github.com";

const RAW_UPSTREAM = "https://raw.githubusercontent.com/";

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

// 简洁 raw 路径: /raw/user/repo/branch/file → raw.githubusercontent.com/user/repo/branch/file
const RAW_SHORT_PATTERN = /^\/raw\/[^/]+\/[^/]+\/.+/;

const ALL_ALLOWED = [
  ...GIT_CLONE_PATTERNS,
  ...DOWNLOAD_PATTERNS,
  BLOB_PATTERN,
  RAW_SHORT_PATTERN,
];

const PREFLIGHT_INIT: ResponseInit = {
  status: 204,
  headers: {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS",
    "access-control-max-age": "86400",
  },
};

const STRIP_HEADERS = [
  "content-security-policy",
  "content-security-policy-report-only",
  "clear-site-data",
  "x-frame-options",
];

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

function isRawShortPath(path: string): boolean {
  return RAW_SHORT_PATTERN.test(path);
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
  if (isRawShortPath(path)) {
    return path
      .replace(/^\/raw\//, "")
      .replace(/(?<=^[^/]+\/[^/]+)\//, "@")
      .replace(/^/, "https://cdn.jsdelivr.net/gh/");
  }
  if (isBlobPath(path)) {
    return path.replace("/blob/", "@").replace(/^\//, "https://cdn.jsdelivr.net/gh/");
  }
  return path
    .replace(/(?<=\/[^/]+\/[^/]+)\/raw\//, "@")
    .replace(/^\//, "https://cdn.jsdelivr.net/gh/");
}

async function proxyRequest(
  targetUrl: string,
  request: Request,
  followRedirect: boolean
): Promise<Response> {
  const reqHeaders = new Headers(request.headers);
  reqHeaders.delete("host");
  reqHeaders.delete("origin");
  reqHeaders.delete("referer");

  const fetchInit: RequestInit = {
    method: request.method,
    headers: reqHeaders,
    redirect: followRedirect ? "follow" : "manual",
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    fetchInit.body = request.body;
  }

  return fetch(targetUrl, fetchInit);
}

async function handleRequest(
  pathname: string,
  search: string,
  request: Request,
  whiteList: string[],
  jsdelivrEnabled: boolean
): Promise<Response> {
  if (!isWhiteListed(pathname, whiteList)) {
    return new Response("Blocked by white list", { status: 403 });
  }

  let targetPath = pathname;

  if (isBlobPath(targetPath)) {
    if (jsdelivrEnabled) {
      return Response.redirect(jsDelivrUrl(targetPath), 302);
    }
    targetPath = targetPath.replace("/blob/", "/raw/");
  }

  if (jsdelivrEnabled && (isRawPath(targetPath) || isRawShortPath(targetPath))) {
    return Response.redirect(jsDelivrUrl(targetPath), 302);
  }

  // /raw/user/repo/branch/file → raw.githubusercontent.com（直接连接比走 github.com 重定向更快）
  if (isRawShortPath(targetPath)) {
    const targetUrl = RAW_UPSTREAM + targetPath.slice("/raw/".length) + search;
    const res = await proxyRequest(targetUrl, request, true);
    return new Response(res.body, {
      status: res.status,
      headers: addCorsHeaders(res.headers),
    });
  }

  const targetUrl = GITHUB_ORIGIN + targetPath + search;
  const followRedirect = !isGitProtocol(targetPath);

  const res = await proxyRequest(targetUrl, request, followRedirect);
  return new Response(res.body, {
    status: res.status,
    headers: addCorsHeaders(res.headers),
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    if (
      request.method === "OPTIONS" &&
      request.headers.has("access-control-request-headers")
    ) {
      return new Response(null, PREFLIGHT_INIT);
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === "/" || pathname === "") {
      return landingPage(url.host);
    }

    if (!isAllowed(pathname)) {
      return new Response("Not Found - unsupported path", { status: 404 });
    }

    const whiteList: string[] = (() => {
      try {
        return JSON.parse((env.WHITE_LIST as string) || "[]");
      } catch {
        return [];
      }
    })();
    const jsdelivrEnabled = (env.JSDELIVR_ENABLED || "0") === "1";

    try {
      return await handleRequest(
        pathname,
        url.search,
        request,
        whiteList,
        jsdelivrEnabled
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(`Proxy error: ${message}`, { status: 502 });
    }
  },
};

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
  <p class="subtitle">将 <code>github.com</code> 替换为 <code>${host}</code>，路径不变。</p>

  <div class="section">
    <h2>使用方式</h2>
    <div class="example">
      <code>https://github.com</code> → <code>https://${host}</code>
    </div>
  </div>

  <div class="section">
    <h2>支持</h2>
    <table style="width:100%;font-size:14px;border-collapse:collapse;">
      <tr><td style="padding:4px 0;">Release 下载</td><td style="color:#656d76;"><code>/releases/download/*</code></td></tr>
      <tr><td style="padding:4px 0;">源码打包</td><td style="color:#656d76;"><code>/archive/*</code></td></tr>
      <tr><td style="padding:4px 0;">原始文件</td><td style="color:#656d76;"><code>/raw/*</code>（如 <code>/raw/user/repo/branch/file</code>）</td></tr>
      <tr><td style="padding:4px 0;">文件浏览</td><td style="color:#656d76;"><code>/blob/*</code>（自动转 raw）</td></tr>
      <tr><td style="padding:4px 0;">git clone</td><td style="color:#656d76;"><code>git clone https://${host}/user/repo.git</code></td></tr>
    </table>
  </div>

  <div class="section">
    <h2>git clone</h2>
    <code>git clone https://${host}/user/repo.git</code>
    <p style="margin-top:8px;color:#656d76;font-size:13px;">私有仓库: <code>git clone https://token@${host}/user/repo.git</code></p>
  </div>
</body>
</html>`;

  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
