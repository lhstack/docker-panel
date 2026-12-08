# skills（本技能包的直连）

面板把这份技能包（`SKILL.md` + `references/` + `cli/`）编译进二进制，
并提供一个**只读**的直连地址，方便：

- 终端 / CI 用 `curl` 直接取 CLI 或文档，不用先进面板页面；
- 别的 Agent / 编辑器把这个地址当作 MCP 式的「知识源」拉取；
- 分享给同事时给出一个链接即可（含令牌）。

## 令牌与地址

```sh
node cli/docker-panel.mjs skills access
```

```json
{
  "base_url": "http://192.168.1.25:8787/skills/9c1f…/",
  "files_url": "http://192.168.1.25:8787/skills/9c1f…/",
  "zip_url": "http://192.168.1.25:8787/skills/9c1f…/docker-panel-skill.zip",
  "token": "9c1f…",
  "expires_at": 1736158000,
  "ttl_hours": 720,
  "files": ["SKILL.md", "cli/docker-panel.mjs", "references/auth-and-config.md", "…"],
  "desktop": false
}
```

- 任何登录用户都能读（技能包里只有文档与 CLI 脚本，不含凭据）；刷新令牌需要管理员。
- 第一次调用时**自动生成**令牌，之后复用；过期会自动换新。
- 有效期默认 30 天，可用面板环境变量 `DP_SKILLS_TOKEN_TTL_HOURS` 调整。
- 地址里的 host 取自请求的 `Host` 头（反代场景会读 `X-Forwarded-Proto`），
  所以从浏览器打开设置页复制的链接，别人也能用。

## skills refresh

```sh
node cli/docker-panel.mjs skills refresh
```

换一个新令牌并**立刻删除旧的**：分享出去过的旧链接当场失效（返回 `410`）。
数据库里只保留一条有效记录，不会积累历史令牌。

## skills download

把整份技能包落到本地目录（用直连地址逐个文件取）：

```sh
node cli/docker-panel.mjs skills download
node cli/docker-panel.mjs skills download --out ./skills/docker-panel
```

```json
{ "ok": true, "out": "./skills/docker-panel", "files": ["SKILL.md", "cli/docker-panel.mjs", "references/…"] }
```

## 直接用 curl

```sh
BASE='http://192.168.1.25:8787/skills/9c1f…'

curl -fsSL "$BASE/"                       # HTML 目录索引，浏览器直接打开
curl -fsSL "$BASE/SKILL.md"               # 简介 + 命令索引
curl -fsSL "$BASE/references/containers.md"
curl -fsSL "$BASE/cli/docker-panel.mjs" -o docker-panel.mjs
curl -fsSL "$BASE/docker-panel-skill.zip" -o skill.zip
```

响应头：`text/markdown; charset=utf-8` / `text/javascript; charset=utf-8`，
带 `Cache-Control: no-cache`（刷新令牌后内容/权限即时生效）。

## 安全边界

| 能做 | 不能做 |
| --- | --- |
| 读技能包里的所有文件（含 CLI 脚本） | 调 `/api/*` 的任何接口 |
| 下载 zip 打包 | 读写容器、改设置、删东西 |
| —— | 查看面板用户的任何凭据 |

令牌是独立的只读凭据，不是登录令牌的替代品：拿到它的人只能读这份公开文档/脚本。
但**链接本身仍然是凭据**（`410` 之前有效），不要贴到公开仓库或截图里。

## 页面入口

面板「设置 → Skills」标签页会展示同样的地址，带**复制**按钮和**刷新令牌**按钮，
桌面端与 Web 端都一样（桌面端内嵌服务同样注册了 `/skills/*` 路由）。
