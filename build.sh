#!/bin/sh
# 一键构建：前端 -> 后端（内嵌资源）-> 输出单文件二进制
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$ROOT"

printf '\033[1;34m==> 构建前端\033[0m\n'
npm --prefix web ci --no-audit --no-fund 2>/dev/null || npm --prefix web install --no-audit --no-fund
npm --prefix web run build

printf '\033[1;34m==> 构建后端（内嵌前端产物）\033[0m\n'
cargo build --release -p panel

BIN="$ROOT/target/release/docker-panel"
printf '\033[1;32m==> 完成: %s\033[0m\n' "$BIN"
printf '启动示例：\n  DP_DATA_DIR=./data DP_ADMIN_PASSWORD=改成你的密码 %s\n' "$BIN"
