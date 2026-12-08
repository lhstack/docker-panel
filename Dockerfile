# syntax=docker/dockerfile:1

# ---------- 阶段 1：构建前端 ----------
FROM node:20-alpine AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---------- 阶段 2：构建后端（静态链接 musl，产出单文件二进制）----------
FROM rust:1-alpine AS backend
RUN apk add --no-cache musl-dev sqlite-dev openssl-dev pkgconf perl
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY crates/ ./crates/
COPY skills/ ./skills/
# 使用阶段 1 的前端产物，rust-embed 会在编译期打包进二进制
COPY --from=web /app/web/dist ./web/dist
RUN cargo build --release -p panel --target x86_64-unknown-linux-musl \
    || cargo build --release -p panel

# ---------- 阶段 3：运行时 ----------
FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata su-exec \
    && addgroup -S panel && adduser -S -G panel panel \
    && mkdir -p /data && chown panel:panel /data

COPY --from=backend /app/target/*/release/docker-panel /usr/local/bin/docker-panel

ENV DP_LISTEN=0.0.0.0:8787 \
    DP_DATA_DIR=/data \
    DP_LOG=info \
    TZ=Asia/Shanghai

VOLUME ["/data"]
EXPOSE 8787

# 运行用户需加入 docker 组才能访问 socket，实际部署请挂载
#   -v /var/run/docker.sock:/var/run/docker.sock
USER panel

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8787/api/health || exit 1

ENTRYPOINT ["/usr/local/bin/docker-panel"]
