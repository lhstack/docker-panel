.PHONY: help dev-web dev-api build build-web build-api test test-skill lint fmt desktop mock e2e clean

help:
	@echo "Docker Panel 常用命令："
	@echo "  make dev-api     启动后端（需先构建前端或使用 DP_STATIC_DIR）"
	@echo "  make dev-web     启动前端开发服务器（代理到 :8787）"
	@echo "  make build       构建前端 + 后端（单文件二进制）"
	@echo "  make test        运行 Rust 单元测试与集成测试"
	@echo "  make test-skill  技能包 CLI 的冒烟回归（无需 Docker，仅需 Node.js）"
	@echo "  make lint        运行 clippy"
	@echo "  make fmt         格式化代码"
	@echo "  make mock        启动 Mock Docker Engine（无 Docker 环境下联调用）"
	@echo "  make e2e         浏览器回归测试（需已启动面板与 mock 引擎）"
	@echo "  make desktop     构建桌面端（需系统 webkit 依赖）"
	@echo "  make clean       清理构建产物"

dev-api:
	cargo run -p panel

dev-web:
	npm --prefix web run dev

build-web:
	npm --prefix web install --no-audit --no-fund
	npm --prefix web run build

build-api:
	cargo build --release -p panel

build: build-web build-api

test:
	cargo test --workspace

# 技能包 CLI 的参数解析/命令表/文档一致性回归，不需要 Docker 或已启动的面板。
test-skill:
	node skills/docker-panel/test/cli_smoke.mjs

lint:
	cargo clippy --workspace --all-targets -- -D warnings
	npm --prefix web run typecheck
	node --check skills/docker-panel/cli/docker-panel.mjs
	node skills/docker-panel/test/cli_smoke.mjs

fmt:
	cargo fmt --all

desktop:
	npm --prefix desktop install --no-audit --no-fund
	npm --prefix desktop run build

mock:
	cargo run -p mockdocker -- --listen 127.0.0.1:2375

e2e:
	npm --prefix web run e2e -- http://127.0.0.1:8787 $(PASSWORD)

clean:
	cargo clean
	rm -rf web/dist web/node_modules desktop/node_modules
