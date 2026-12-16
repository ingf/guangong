#!/bin/sh
# 启动服务器，崩溃后自动重启。用法：HOST=0.0.0.0 PORT=8742 ADMIN_KEY=xxx server/run.sh
cd "$(dirname "$0")/.." || exit 1
while true; do
  node --experimental-sqlite --no-warnings server/server.js
  echo "server exited ($?), restarting in 2s" >&2
  sleep 2
done
