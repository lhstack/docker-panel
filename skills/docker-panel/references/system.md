# system

引擎信息、磁盘占用、daemon.json 草稿渲染。

## system info

```sh
node cli/docker-panel.mjs system info
```

```json
{
  "name": "node-1", "server_version": "27.3.1",
  "operating_system": "Debian GNU/Linux 12 (bookworm)", "architecture": "x86_64",
  "cpus": 8, "mem_total": 16777216000,
  "containers": 12, "containers_running": 9, "containers_paused": 0, "containers_stopped": 3,
  "images": 24, "driver": "overlay2", "logging_driver": "json-file", "cgroup_version": "2"
}
```

`driver` 不是 `overlay2`（比如 `vfs`）时磁盘占用会显著偏大。

## system df

```sh
node cli/docker-panel.mjs system df
```

```json
{ "layers_size": 1234567890, "images_size": 987654321, "images_count": 24,
  "containers_size": 12345678, "volumes_size": 4567890, "build_cache_size": 76543210 }
```

单位是字节。清磁盘的顺序建议：`images prune` → `build_cache`（面板暂未提供单独清理，
可在终端 `docker builder prune`）→ `networks prune` → `volumes prune`。

## system version

```sh
node cli/docker-panel.mjs system version
```

```json
{ "panel": "0.0.2", "api": "1.47", "engine": "27.3.1",
  "os": "linux", "arch": "amd64", "kernel": "6.1.0-18-amd64" }
```

## system daemon

读取 **当前** 守护进程配置 + 面板侧保存的草稿：

```sh
node cli/docker-panel.mjs system daemon
```

```json
{
  "apply_hint": "把生成的 JSON 保存为 /etc/docker/daemon.json（本机 socket …），然后执行 systemctl …",
  "current": {
    "debug": false, "tls": false, "experimental": false, "live_restore": true,
    "swarm": false, "operating_system": "Debian GNU/Linux 12 (bookworm)"
  },
  "draft": "{\n  \"log-driver\": \"json-file\"\n}",
  "error": null
}
```

引擎离线时 `error` 里会有原因，`current` 是空默认值 —— 但草稿仍会正常返回
（草稿是面板自己的数据，不该被引擎状态绑架）。

## system daemon-render

把表单字段渲染成 `daemon.json` 文本，**不会**修改守护进程，也**不会**写远端文件。
加 `--save` 则把结果存为该集群的草稿（下次 `system daemon` 能看到）。

```sh
# 只渲染，看结果
node cli/docker-panel.mjs system daemon-render \
  --log-driver json-file --log-max-size 20m --log-max-file 3 \
  --registry-mirror https://docker.1ms.run

# 渲染 + 存草稿
node cli/docker-panel.mjs system daemon-render --data-root /data/docker --live-restore --save

# 代理与高级项
node cli/docker-panel.mjs system daemon-render \
  --http-proxy http://10.0.0.2:3128 --https-proxy http://10.0.0.2:3128 --no-proxy localhost,127.0.0.1 \
  --extra 'default-address-pools=[{"base":"172.30.0.0/16","size":24}]'
```

| 选项 | 落到的 daemon.json 键 |
| --- | --- |
| `--http-proxy` / `--https-proxy` | `proxies.http-proxy` / `proxies.https-proxy`（只给 https 也生效） |
| `--no-proxy` | `proxies.no-proxy` |
| `--log-driver` | `log-driver` |
| `--log-max-size` / `--log-max-file` | `log-opts.max-size` / `log-opts.max-file` |
| `--registry-mirror`（可重复） | `registry-mirrors` |
| `--data-root` | `data-root`（必须是绝对路径、不能含空格） |
| `--live-restore` | `live-restore: true` |
| `--ipv6` | `ipv6: true` |
| `--extra k=<JSON>`（可重复） | 原样塞进顶层（值是 JSON 片段：`true` / `"overlay2"` / `[...]`） |
| `--save` | 存为该集群的草稿（面板侧 SQLite，与守护进程无关） |

返回 `{ "json": "{...}", "saved": true }`（应用提示用 `system daemon` 里的 `apply_hint`）。

**应用方式**（`apply_hint` 也会给出，并且区分 Docker Desktop 与 Linux 宿主机）：

```bash
sudo install -m 644 daemon.json /etc/docker/daemon.json
sudo systemctl restart docker     # 代理 / data-root / registry-mirrors 必须重启才生效
docker info | head
```

Docker Desktop（macOS/Windows）则是在「Settings → Docker Engine」里粘贴 JSON，
点 Apply & Restart。面板无法直接改远端守护进程的配置文件 —— 这是有意的：
改错 `daemon.json` 会让引擎起不来，得给人留一步「先看再改」。
