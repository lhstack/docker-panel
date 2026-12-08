# cli —— 通用选项与全局约定

所有命令组共用这一套规则，先读完再动手。

## 调用方式

CLI 是单文件、零依赖的 ESM 脚本，路径在本技能目录的 `cli/docker-panel.mjs`。
从任何目录用绝对路径调用都可以，它不依赖当前工作目录：

```sh
node /path/to/skills/docker-panel/cli/docker-panel.mjs <组> <子命令> [选项]
```

需要 **Node.js >= 22**（用到内置 `fetch` 与 `WebSocket`）。不要 `npm install`，也不要重新构建。

帮助是分层的：

```sh
node cli/docker-panel.mjs --help                  # 命令组总览
node cli/docker-panel.mjs containers --help       # 组内子命令列表
node cli/docker-panel.mjs containers list --help   # 单个子命令的全部参数
```

参数解析：`--name value` 与 `--name=value` 都支持；布尔开关只写 `--flag`，取消用 `--no-flag`。

## 全局选项

| 选项 | 说明 |
| --- | --- |
| `--url <地址>` | 面板地址，如 `http://192.168.1.25:8787`；也可用 `DOCKER_PANEL_URL` 或 `auth login` 存下的地址 |
| `--token <令牌>` | 覆盖会话令牌；也可用 `DOCKER_PANEL_TOKEN` |
| `--host <id>` | 目标集群 id。省略则用面板里的默认集群 |
| `--json` | 紧凑单行 JSON，便于 `jq` 等工具处理 |
| `--yes` | 确认破坏性操作（删除、清理、下线等必须显式给出） |
| `-h`, `--help` | 打印帮助 |

优先级：命令行选项 > 环境变量 > 会话文件 > 默认值。

## 会话

`auth login` 把地址和 JWT 写到会话文件，权限 0600：

| 平台 | 路径 |
| --- | --- |
| Linux / macOS | `$XDG_CONFIG_HOME/docker-panel-cli/session.json`，默认 `~/.config/...` |
| Windows | `%APPDATA%\docker-panel-cli\session.json` |

`auth logout` 删除会话文件。令牌过期后 CLI 会提示重新登录，不会自动重放写操作。

密码不要作为命令行参数（会进 shell 历史）：用 `--password-stdin` 从标准输入读，
或让用户在 `DOCKER_PANEL_PASSWORD` 环境变量里自己设置。

桌面端（Tauri）后端是免登录的，`--url http://127.0.0.1:<端口>` 即可，不需要令牌。

## 输出约定

- 默认输出缩进 JSON，字段名与 REST API 一致，便于人读。
- `--json` 输出紧凑单行，适合管道与 `jq`。
- 文件下载类命令（`files download`、`images dockerfile`）把内容写到 `--out` 或标准输出，
  不会混进 JSON。
- 出错时退出码非 0，错误信息是服务端返回的中文原文，直接转述给用户即可。

退出码：`0` 成功，`1` 服务端错误 / 请求失败，`2` 用法错误（参数缺失、未知子命令）。

## 通识约束

1. **破坏性操作一律先确认**。`rm` / `prune` / `down` / `rebuild` / `files rm` 都要求 `--yes`；
   即使有 `--yes`，也只在用户明确要求删除某个对象时才加。
2. **多集群要显式指定 `--host`**。面板里可能配了多台 Docker；不指定时打的是默认集群，
   在真实环境里可能不是用户以为的那台。
3. **只操作自己创建的对象**。不要动用户已有的容器 / 卷 / 网络，除非他点名要求。
4. **出错就停**。CLI 失败时不要立刻重试写操作（尤其 `create` / `up` / `build`），先核对状态。
5. 面板**不包含**「修改当前登录用户密码」这一能力（本技能也刻意没有封装），
   需要改密码请在浏览器里操作。管理员重置**他人**密码属于用户管理，是支持的。

## 典型流程

**排查一个容器**

```sh
node cli/docker-panel.mjs containers list --keyword api
node cli/docker-panel.mjs containers inspect <id>
node cli/docker-panel.mjs containers logs <id> --tail 200
node cli/docker-panel.mjs containers exec <id> --command 'ls -l /app && cat /app/config.yml'
```

**构建并替换镜像**

```sh
node cli/docker-panel.mjs build dockerfile --file ./Dockerfile --json   # → context_id
node cli/docker-panel.mjs build run --context <context_id> --tag app:1.2
```

**一次性清理**

```sh
node cli/docker-panel.mjs system df
node cli/docker-panel.mjs images prune --yes
node cli/docker-panel.mjs networks prune --yes
```

## 令牌与只读直连

本技能包本身也能从面板的只读直连地址取用，适合给别的机器 / 别的 agent 分发：

```sh
curl -fsSL "<面板>/skills/<令牌>/SKILL.md"
curl -fsSL "<面板>/skills/<令牌>/cli/docker-panel.mjs" -o docker-panel.mjs
curl -fsSL "<面板>/skills/<令牌>/skills.zip" -o skills.zip
```

令牌在面板「设置 → Skills」页可见，任意登录用户都能读，只有管理员能刷新；
刷新后旧链接立即失效。详见 [skills.md](skills.md)。
