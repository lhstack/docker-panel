# metrics / alerts

## metrics history

```sh
node cli/docker-panel.mjs metrics history --hours 6
node cli/docker-panel.mjs metrics history --scope container --target 2f1c --hours 1
```

| 选项 | 说明 |
| --- | --- |
| `--scope` | `host`（默认，宿主机整体）/ `container` |
| `--target` | scope 为 `container` 时的容器 id |
| `--hours` | 回看小时数，1–720，默认 1 |
| `--limit` | 最多点数，1–5000，默认 500 |
| `--host` | 目标集群 |

```json
[ { "ts": 1733568000, "cpu": 12.4, "mem": 19.2, "mem_limit": 16777216000,
    "rx": 8123456, "tx": 2211223 } ]
```

`mem` 是**百分比**（0–100），`mem_limit` 是宿主机总内存字节数；
`rx` / `tx` 是累加计数器（不是速率），求速率要对相邻点做差再除以时间间隔。

数据来自后台采样任务（`settings` 里的 `metrics_enabled` / `metrics_interval_s`），
超期数据按 `metrics_retention_h` 每小时清理。

## metrics snapshot

```sh
node cli/docker-panel.mjs metrics snapshot
```

立刻采集一次（不必等下一个周期），返回 `{ "collected": 12 }` 表示写入了 12 条采样。
想马上看到趋势就 `snapshot` 后再 `metrics history`。

---

## alerts rules

```sh
node cli/docker-panel.mjs alerts rules
```

```json
[ { "id": 3, "name": "CPU 高", "host_id": null, "metric": "cpu", "operator": "gt",
    "threshold": 85, "duration_s": 120, "cooldown_s": 300, "channel_id": 1,
    "enabled": 1, "created_at": 1730000000, "updated_at": 1733568000 } ]
```

`metric: cpu` / `memory` 的 `threshold` 是**百分比 0–100**（不是字节）。
`metric: status` 用 0/1 表示「是否异常」，`restart` 是重启次数。

`host_id: null` 表示规则对所有集群生效。

## alerts rule-create

```sh
node cli/docker-panel.mjs alerts rule-create --name '内存告警' --metric memory --threshold 90 --duration 180
node cli/docker-panel.mjs alerts rule-create --name '容器挂了' --metric status --threshold 0 --operator eq \
  --channel 1 --host 2
```

| 选项 | 说明 |
| --- | --- |
| `--name` | **必填** |
| `--metric` | `cpu` / `memory` / `status` / `restart` |
| `--operator` | `gt` / `lt` / `eq` / `ne`，默认 `gt` |
| `--threshold` | **必填**，0–100（`status` 用 0/1 表示「非运行」） |
| `--duration <秒>` | 条件需持续多久才触发，默认 60 |
| `--cooldown <秒>` | 触发后的静默期，默认 300 |
| `--channel <id>` | 通知渠道 id（来自 `alerts channels`） |
| `--disabled` | 先建一条禁用规则 |
| `--host` | 只对该集群生效 |

## alerts rule-update

```sh
node cli/docker-panel.mjs alerts rule-update 3 --threshold 90
node cli/docker-panel.mjs alerts rule-update 3 --disable
```

**只改给出的字段**：CLI 会先 GET 当前规则做底稿，把没提到的字段原样带回去，
所以不必重复填 `--name` / `--duration` 等（服务端 PUT 本身是整体替换，CLI 在客户端补全）。
开关用 `--enable` / `--disable`。

## alerts rule-rm

```sh
node cli/docker-panel.mjs alerts rule-rm 3 --yes
```

## alerts events

```sh
node cli/docker-panel.mjs alerts events --limit 100
node cli/docker-panel.mjs alerts events --level critical
```

```json
[ { "id": 88, "rule_id": 3, "rule_name": "CPU 高", "host_id": 1, "container": null,
    "metric": "cpu", "value": 91.2, "level": "warning",
    "message": "本机 CPU 91.2% 超过 85% 持续 120s",
    "resolved_at": null, "created_at": 1733568000 } ]
```

`level` 是 `info` / `warning` / `critical`；`resolved_at` 非空表示该事件已恢复。
事件是**已经触发**的记录，规则是否符合条件要自己对照 `value` 与规则里的 `threshold`。

## alerts channels

```sh
node cli/docker-panel.mjs alerts channels
node cli/docker-panel.mjs alerts channel-create --name 运维群 --kind webhook \
  --hook-url 'https://example.internal/hooks/docker-panel'
node cli/docker-panel.mjs alerts channel-create --name 钉钉 --kind dingtalk \
  --hook-url 'https://oapi.dingtalk.com/robot/send?access_token=xxx' --secret 'SEC...'
node cli/docker-panel.mjs alerts channel-rm 1 --yes
```

| 选项 | 说明 |
| --- | --- |
| `--kind` | `webhook` / `dingtalk` / `wecom`（服务端只接受这三种） |
| `--hook-url` | 渠道地址，必须以 `http://` 或 `https://` 开头。**别写 `--url`**，那是面板地址的全局选项 |
| `--secret` | 钉钉加签密钥之类；企微一般不需要 |

`webhook` 是最通用的类型：面板 POST `{"event":"alert","message":"…","source":"docker-panel"}`；
`dingtalk` / `wecom` 用 `{"msgtype":"text","text":{"content":"【Docker Panel】…"}}`。渠道列表里 `secret` 不会回显。

## 排查「告警没发出来」

1. `settings get` 看 `alert_enabled` 是不是 `1`（默认开启）；
2. `alerts rules` 看规则是否 `enabled: 1`，且 `host_id` 覆盖了出问题的那台；
3. `metrics history` 确认指标确实采到了 —— 没数据就不会触发；
4. `alerts channels` 确认渠道存在且 `url` 可被面板访问到（内网 webhook 常见）；
5. `alerts events` 看有没有触发记录：有事件但没收到通知是**渠道**问题，
   没事件是**规则/指标**问题。
