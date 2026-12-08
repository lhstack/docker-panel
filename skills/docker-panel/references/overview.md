# overview

首页概览与资源趋势。两者都接受 `--host <id>`，省略则用默认集群。

## overview show

```sh
node cli/docker-panel.mjs overview show
node cli/docker-panel.mjs overview show --host 2 --json
```

一次请求返回首页需要的所有数据（面板据此避免首屏 N 个并发请求）：

```json
{
  "host": {
    "id": 1, "name": "本机", "address": "/var/run/docker.sock", "online": true,
    "server_version": "27.3.1", "operating_system": "Debian GNU/Linux 12 (bookworm)",
    "architecture": "x86_64", "cpus": 8, "mem_total": 16777216000, "driver": "overlay2"
  },
  "containers": { "total": 12, "running": 9, "paused": 0, "stopped": 3 },
  "images": 24,
  "resources": {
    "cpu_percent": 12.4, "mem_usage": 3221225472, "mem_limit": 16777216000, "mem_percent": 19.2,
    "net_rx": 8123456, "net_tx": 2211223, "blk_read": 1048576, "blk_write": 2097152
  },
  "top": [
    { "id": "…", "name": "api", "image": "app:1.2", "state": "running", "status": "Up 2 hours",
      "cpu": 4.1, "mem": 2.3, "mem_usage": 180000000, "mem_limit": 4000000000 }
  ],
  "generated_at": 1733568000
}
```

字段说明：

- `resources.cpu_percent` 是**宿主机**整体使用率（不是单容器）。
- `mem_usage` / `net_rx` 等字节数用 u64 返回，展示时自己换算。
- `top` 是占用最高的容器（默认按 CPU/内存排序后的前几项）。
- `generated_at` 是 Unix 秒。

`host.online: false` 通常意味着集群不可达 —— 这时 `resources` 和 `top` 会是空值，
应先用 `hosts test <id>` 确认连通性，别把它当成面板 bug。

## overview trend

```sh
node cli/docker-panel.mjs overview trend --hours 6
node cli/docker-panel.mjs overview trend --host 2 --hours 24 --json
```

| 选项 | 说明 |
| --- | --- |
| `--hours` | 回看小时数，服务端会夹在 1–720 之间；默认 1 |
| `--host` | 目标集群 |

返回按时间升序的点数组，每点含 `ts` / `cpu` / `mem` / `mem_limit` / `rx` / `tx`。
数据来自后台采样任务（默认 30 秒一次，可在 `settings set --set metrics_interval_s=…` 调整）。

趋势是**空数组**的常见原因：

1. 后台采样被关掉了 —— `settings get` 里 `metrics_enabled` 是 `0`；
2. 面板刚启动，还没到第一个采样周期；
3. 保留时长太短 —— `metrics_retention_h` 已把旧数据清掉。

临时要一份数据可以 `metrics snapshot` 立刻采集一次，再查趋势。
