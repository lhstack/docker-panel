# audit / users / settings

## audit list

审计日志：**所有**写操作与登录事件都会记一条（谁、什么时候、对什么、结果）。

```sh
node cli/docker-panel.mjs audit list
node cli/docker-panel.mjs audit list --page 2 --page-size 50
node cli/docker-panel.mjs audit list --keyword api --action container.start
```

| 选项 | 说明 |
| --- | --- |
| `--page` | 页码（从 1 开始），默认 1 |
| `--page-size` | 每页条数，1–200，默认 20 |
| `--keyword` | 在 `username` / `action` / `target` 上模糊匹配 |
| `--action` | 精确匹配动作名，例如 `container.remove` / `auth.login` |

需要 **管理员**。返回：

```json
{
  "items": [{
    "id": 1024, "user_id": 1, "username": "admin", "action": "container.start",
    "target": "d0f2626d881c", "detail": null, "ip": "192.168.1.10",
    "status": "ok", "created_at": 1733568000
  }],
  "total": 1024, "page": 1, "page_size": 20
}
```

`status`：`ok` / `denied`（权限不足或被限流）/ `error`。

常见动作名：

| 前缀 | 动作 |
| --- | --- |
| `auth.` | `login` / `logout` |
| `container.` | `create` / `start` / `stop` / `restart` / `pause` / `unpause` / `kill` / `remove` / `rebuild` / `exec` |
| `image.` | `pull` / `remove` / `prune` |
| `network.` / `volume.` | `create` / `remove` / `prune` |
| `compose.` | `up` / `down` |
| `build.` | `run` |
| `file.` | `write` / `mkdir` / `rename` / `delete` / `copy-move` |
| `host.` / `user.` / `alert.` / `channel.` | `create` / `update` / `remove` |
| `settings.update` / `skills.token.refresh` | 设置与技能令牌 |

审计日志**不提供删除接口**（有意为之：审计不能自己擦掉自己）。

---

## users list

```sh
node cli/docker-panel.mjs users list
```

```json
[ { "id": 1, "username": "admin", "display_name": "管理员", "role": "admin", "last_login_at": 1733568000 } ]
```

密码哈希不会出现在响应里。

## users create

```sh
printf 'S3cret-passw0rd\n' | node cli/docker-panel.mjs users create --username alice \
  --role operator --display-name 运维 --password-stdin
```

| 选项 | 说明 |
| --- | --- |
| `--username` | **必填**，至少 3 个字符，唯一 |
| `--password-stdin` | 从标准输入读初始密码（至少 8 位）；也接受 `DOCKER_PANEL_NEW_PASSWORD` |
| `--role` | `admin` / `operator` / `viewer`，默认 `viewer` |
| `--display-name` | 显示名 |

## users update

管理员重置**他人**账号（启用/禁用、改角色、重设初始密码）。

```sh
node cli/docker-panel.mjs users update 2 --role operator
node cli/docker-panel.mjs users update 2 --disable
node cli/docker-panel.mjs users update 2 --enable --display-name 运维组
printf 'Another-str0ng\n' | node cli/docker-panel.mjs users update 2 --reset-password-stdin
```

| 选项 | 说明 |
| --- | --- |
| `--role` | 改角色 |
| `--enable` / `--disable` | 禁用后无法登录（已签发的令牌在过期前仍然有效 —— 需要立刻生效就删号或改密钥） |
| `--display-name` | 改显示名 |
| `--reset-password-stdin` | 从标准输入读新密码并重置 |

**修改自己的密码不在本 CLI 覆盖范围内**（面板里也没暴露对应的命令行用法）：
请在浏览器「设置 → 账号」里改。管理员重置他人密码是上面这条 `--reset-password-stdin`。

## users rm

```sh
node cli/docker-panel.mjs users rm 2 --yes
```

两条硬约束：不能删当前登录账号；删管理员时必须至少留一名启用的管理员。
失败会返回 `400` / `409` 并说明原因。

---

## settings get

```sh
node cli/docker-panel.mjs settings get
```

```json
{ "site_name": "Docker Panel", "metrics_enabled": "1", "metrics_interval_s": "30",
  "metrics_retention_h": "72", "alert_enabled": "1", "default_theme": "system",
  "docker_timeout_s": "30", "login_notice": "" }
```

服务端内部键（`_` 开头，比如 `_cluster_seeded`）不会出现。

## settings set

**只改你给的那几个键**：CLI 会先读全量、合并后再写回，避免把其它键清成空。

```sh
node cli/docker-panel.mjs settings set --set site_name='生产面板' --set default_theme=dark
node cli/docker-panel.mjs settings set --set metrics_enabled=0
node cli/docker-panel.mjs settings set --set docker_timeout_s=60 --set metrics_interval_s=15
```

`--set key=value` 可重复。可写键与校验：

| 键 | 取值 |
| --- | --- |
| `site_name` | 1–40 字符 |
| `default_theme` | `light` / `dark` / `system` |
| `metrics_enabled` | `0` / `1` |
| `metrics_interval_s` | 5–3600 |
| `metrics_retention_h` | 1–8760 |
| `alert_enabled` | `0` / `1` |
| `docker_timeout_s` | 5–600 |
| `login_notice` | ≤ 200 字符 |

写白名单之外的键会返回 `400`（settings 表不是任意 KV 存储）。
`docker_timeout_s` 保存后立即生效（有 60 秒缓存）；`metrics_*` 在下一个采样周期生效。
