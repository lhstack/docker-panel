# auth / config

登录、会话、公开信息与健康检查。这里的命令不需要 `--host`。

## auth login

登录并把令牌写进会话文件（`$XDG_CONFIG_HOME/docker-panel-cli/session.json`，权限 `0600`）。

```sh
node cli/docker-panel.mjs auth login --url http://192.168.1.25:8787 --username admin --password-stdin
```

| 选项 | 说明 |
| --- | --- |
| `--url` | 面板地址，`127.0.0.1:8787` 这种缺协议头的写法会按 `http://` 处理 |
| `--username` | 用户名 |
| `--password-stdin` | 从标准输入读密码（推荐；管道里第一行就是密码） |
| `--password` | 直接给密码：会留在 shell 历史里，只用于临时排查 |

密码还会读 `DOCKER_PANEL_PASSWORD` 环境变量（优先级低于命令行参数）。
非交互环境（没有 TTY、也没给 `--password-stdin`）时，CLI 会尝试从标准输入读一行。

成功输出：

```json
{
  "ok": true,
  "url": "http://192.168.1.25:8787",
  "user": { "id": 1, "username": "admin", "display_name": "管理员", "role": "admin", "last_login_at": 1733568000 },
  "expires_at": 1733611200
}
```

令牌默认 12 小时（面板侧 `DP_TOKEN_TTL_HOURS`），过期后重新 `auth login`。
密码错误时服务端有登录限流：同一「账号 + 来源 IP」连续失败会直接被拒，需要等窗口过去。

## auth whoami

```sh
node cli/docker-panel.mjs auth whoami
```

返回 `{ id, username, display_name, role, last_login_at }`。角色：

| 角色 | 能做什么 |
| --- | --- |
| `viewer` | 只读：所有 `list` / `inspect` / 日志 / 概览 |
| `operator` | 加上写操作：启停容器、拉镜像、构建、改文件、Compose 部署 |
| `admin` | 加上管理面：集群、用户、告警、设置、审计、技能令牌 |

## auth logout

```sh
node cli/docker-panel.mjs auth logout            # 服务端无状态，实际只是删本地会话
node cli/docker-panel.mjs auth logout --keep-local
```

面板的 JWT 是无状态的，`logout` 的远端调用只是写一条审计；真正让令牌失效要等过期
（或者在面板里改密码 —— 注意密钥没变时旧令牌仍然有效）。所以换机器时应 `logout` 清掉本地文件。

## config show

```sh
node cli/docker-panel.mjs config show
```

公开配置，**不需要登录**（登录页也用它）：

```json
{
  "site_name": "Docker Panel",
  "version": "0.0.2",
  "default_theme": "system",
  "login_notice": "今晚 22:00 维护",
  "desktop": false
}
```

`desktop: true` 表示这是桌面端内嵌服务：免登录，任何请求都被当作本机管理员。

## config health

```sh
node cli/docker-panel.mjs config health
```

```json
{ "status": "ok", "version": "0.0.2", "db": true, "uptime_s": 5321 }
```

`db: false` 时 `status` 是 `degraded`。这个接口不带鉴权，适合做探活/监控。
