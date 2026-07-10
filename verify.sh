#!/usr/bin/env bash
# 验证 GitHub 镜像代理是否正常工作
# 用法: ./verify.sh [域名]
# 默认: github.tridactyl.dpdns.org

set -euo pipefail

MIRROR="${1:-github.tridactyl.dpdns.org}"
PASS=0
FAIL=0

# 测试用的仓库（需确保这些路径存在）
REPO="nicklockwood/SwiftFormat"
RAW_PATH="0.55.0/README.md"
CLONE_REPO="asjdf/ghproxy"

green() { printf '\033[32m%s\033[0m\n' "$1"; }
red()   { printf '\033[31m%s\033[0m\n' "$1"; }

check() {
  local name="$1" url="$2" expected="${3:-200}"
  shift 3 2>/dev/null || true
  printf '  %-45s ' "$name"
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --connect-timeout 10 "$url" "$@" 2>/dev/null || echo "000")
  if [ "$code" = "$expected" ]; then
    green "✓ $code"
    PASS=$((PASS + 1))
  else
    red "✗ $code (want $expected)"
    FAIL=$((FAIL + 1))
  fi
}

check_tls() {
  local name="$1" url="$2"
  printf '  %-45s ' "$name"
  local subject
  subject=$(curl -sI --connect-timeout 5 --max-time 10 "$url" -o /dev/null -v 2>&1 | sed -n 's/.*subject: CN=\([^ ,]*\).*/\1/p' | head -1)
  subject="${subject:-unknown}"
  if [ "$subject" = "tridactyl.dpdns.org" ]; then
    green "✓ cert=$subject"
    PASS=$((PASS + 1))
  else
    red "✗ cert=$subject (want tridactyl.dpdns.org)"
    FAIL=$((FAIL + 1))
  fi
}

check_ip() {
  local name="$1" url="$2"
  printf '  %-45s ' "$name"
  local ip
  ip=$(curl -4 -sI --connect-timeout 5 --max-time 10 "$url" -o /dev/null -v 2>&1 | sed -n 's/.*Trying \([0-9.]*\).*/\1/p' | head -1)
  ip="${ip:-unknown}"
  # Cloudflare IP 段: 104.x, 172.x, 188.x, 162.x, 141.x, 108.x
  if [[ "$ip" =~ ^(104\.|172\.|188\.|162\.|141\.|108\.) ]]; then
    green "✓ ip=$ip (Cloudflare)"
    PASS=$((PASS + 1))
  else
    red "✗ ip=$ip (not Cloudflare)"
    FAIL=$((FAIL + 1))
  fi
}

echo "=============================================="
echo " GitHub 镜像验证: $MIRROR"
echo "=============================================="

echo ""
echo "── DNS 解析 ──"
printf '  %-45s ' "$MIRROR"
dig +short "$MIRROR" 2>/dev/null | head -3 | tr '\n' ' '
echo ""

echo ""
echo "── TLS 证书 ──"
check_tls "Release 下载"          "https://$MIRROR/$REPO/archive/0.55.0.zip"
check_tls "Raw 文件"              "https://$MIRROR/$REPO/raw/$RAW_PATH"
check_tls "raw.githubusercontent" "https://$MIRROR/raw.githubusercontent.com/$REPO/$RAW_PATH"
check_tls "git clone"             "https://$MIRROR/$CLONE_REPO.git/info/refs?service=git-upload-pack"

echo ""
echo "── 连接 IP（应为 Cloudflare）──"
check_ip "Release 下载"          "https://$MIRROR/$REPO/archive/0.55.0.zip"
check_ip "Raw 文件"              "https://$MIRROR/$REPO/raw/$RAW_PATH"
check_ip "raw.githubusercontent" "https://$MIRROR/raw.githubusercontent.com/$REPO/$RAW_PATH"
check_ip "git clone"             "https://$MIRROR/$CLONE_REPO.git/info/refs?service=git-upload-pack"

echo ""
echo "── HTTP 状态码 ──"
check "Release 下载"          "https://$MIRROR/$REPO/archive/0.55.0.zip"                          200
check "Raw 文件"              "https://$MIRROR/$REPO/raw/$RAW_PATH"                                 200
check "raw.githubusercontent" "https://$MIRROR/raw.githubusercontent.com/$REPO/$RAW_PATH"           200
check "git clone"             "https://$MIRROR/$CLONE_REPO.git/info/refs?service=git-upload-pack"   200 \
  -X GET
check "未匹配路径"            "https://$MIRROR/unknown"                                             404

echo ""
echo "── git clone ──"
TMPDIR=$(mktemp -d)
if git clone "https://$MIRROR/$CLONE_REPO.git" "$TMPDIR" 2>&1 | grep -q "Connected to $MIRROR"; then
  green "  ✓ git clone 成功"
  PASS=$((PASS + 1))
else
  # 检查是否 clone 成功（即使 grep 没匹配到 Connected 行）
  if [ -f "$TMPDIR/README.md" ]; then
    green "  ✓ git clone 成功"
    PASS=$((PASS + 1))
  else
    red "  ✗ git clone 失败"
    FAIL=$((FAIL + 1))
  fi
fi
rm -rf "$TMPDIR"

echo ""
echo "=============================================="
printf '  通过: %d   失败: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -eq 0 ]; then
  green "  ✓ 全部验证通过，所有请求均通过 $MIRROR"
else
  red "  ✗ 有 $FAIL 项验证失败"
fi
echo "=============================================="
exit "$FAIL"
