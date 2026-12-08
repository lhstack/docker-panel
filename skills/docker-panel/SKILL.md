---
name: docker-panel
description: Operate a Docker Panel instance through its bundled zero-dependency Node CLI — containers, images, networks, volumes, Compose projects, image builds, daemon drafts, metrics, alerts, audit logs, users, settings, and the skill bundle's own direct-access link.
---

# Docker Panel

Docker Panel 是一个多端（Web / H5 / 桌面）Docker 管理面板，后端是 Rust + Axum + SQLite。
本技能自带一个**单文件、零依赖的 Node CLI**，通过面板自己的 REST API 操作它 ——
不需要安装 npm 包，也不需要 `docker` 命令或 Docker socket 权限。

所有命令都等价于在面板网页上点一次按钮，只是可以脚本化。

## CLI 用法

CLI 在本技能目录的 `cli/docker-panel.mjs`，需要 **Node.js >= 22**（用到内置 `fetch` 与 `WebSocket`）。
不要安装依赖、也不要重新构建它。下文 `docker-panel` 都是它的简写：

```sh
node cli/docker-panel.mjs --help                  # 命令组总览
node cli/docker-panel.mjs containers --help       # 某组的子命令
node cli/docker-panel.mjs containers list --help  # 某子命令的参数
```

先用面板地址和账号登录一次，之后所有命令自动复用会话（令牌存在
`~/.config/docker-panel-cli/session.json`，权限 0600）：

```sh
node cli/docker-panel.mjs auth login --url http://192.168.1.25:8787 --username admin --password-stdin
node cli/docker-panel.mjs auth whoami
node cli/docker-panel.mjs overview show
```

密码不要当命令行参数（会进 shell 历史），用 `--password-stdin` 或 `DOCKER_PANEL_PASSWORD`。
无人值守时可改用 `DOCKER_PANEL_TOKEN` + `DOCKER_PANEL_URL`。
常用全局选项：`--url` `--token` `--host` `--json` `--yes`，详见
[references/cli.md](references/cli.md)。

## 命令索引

每个命令组的参数、请求与响应示例都在对应的 reference 文件里：

| 命令组 | 用途 | 文档 |
| --- | --- | --- |
| `auth` `config` | 登录、当前身份、健康检查、公开配置 | [references/auth-and-config.md](references/auth-and-config.md) |
| `overview` | 概览与资源趋势 | [references/overview.md](references/overview.md) |
| `hosts` | 集群（Docker 主机）增删改查与探活 | [references/hosts.md](references/hosts.md) |
| `containers` | 容器生命周期、日志、资源、进程、Shell 探测 | [references/containers.md](references/containers.md) |
| `containers exec` | 容器内交互式终端（WebSocket） | [references/terminal.md](references/terminal.md) |
| `files` | 容器内文件系统：列目录、读写、复制移动、下载 | [references/files.md](references/files.md) |
| `images` | 镜像列表/详情、拉取、Dockerfile 反解析、清理 | [references/images.md](references/images.md) |
| `networks` `volumes` | 网络与存储卷 | [references/networks-and-volumes.md](references/networks-and-volumes.md) |
| `compose` | Compose 项目校验、部署、下线、读原文 | [references/compose.md](references/compose.md) |
| `build` | 构建上下文上传、流式构建、构建历史 | [references/build.md](references/build.md) |
| `system` | 引擎信息、磁盘占用、daemon.json 草稿渲染 | [references/system.md](references/system.md) |
| `metrics` `alerts` | 指标采样与历史、告警规则/事件/通知渠道 | [references/metrics-and-alerts.md](references/metrics-and-alerts.md) |
| `audit` `users` `settings` | 审计日志、用户管理、系统设置 | [references/audit-users-settings.md](references/audit-users-settings.md) |
| `skills` | 本技能包的直连地址与令牌刷新 | [references/skills.md](references/skills.md) |

本技能包也可以从面板的只读直连地址取用（链接含端口与令牌，面板「设置 → Skills」页可复制或刷新）：

```sh
curl -fsSL "<面板>/skills/<令牌>/cli/docker-panel.mjs" -o docker-panel.mjs
```

动手前请先读一遍 [references/cli.md](references/cli.md) 里的通用约定（破坏性操作确认、多集群指定
`--host`、出错即停等），面板**不包含**「修改当前登录用户密码」这一能力，本技能也没有封装它。
