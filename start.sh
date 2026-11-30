#!/usr/bin/env sh
# 识菌启动脚本：
#   ./start.sh           HTTP 模式
#   ./start.sh --https   自签名 HTTPS（手机实时取景需要）
set -e
cd "$(dirname "$0")"

if command -v python3 >/dev/null 2>&1; then
  exec python3 server.py "$@"
elif command -v python >/dev/null 2>&1; then
  exec python server.py "$@"
else
  echo "未找到 Python，请先安装 Python 3.9 或更高版本。"
  exit 1
fi
