# hosts（集群）

面板可以同时管理多台 Docker：本机 Unix socket、TCP（可带 TLS）、Windows npipe。
集群是面板里的一等公民，存在 SQLite 的 `hosts` 表里，随时可增删改查；
`DP_DOCKER_HOST` 只在**首次启动**时提供一个引导候选，不参与后续运行时。

所有 `hosts` 写操作需要 **管理员** 角色。

## hosts list

```sh
node cli/docker-panel.mjs hosts list
```

每项是集群记录 + 本次探活结果 + 最近一次采样：

```json
[
  {
    "id": 1, "name": "本机", "kind": "unix", "address": "/var/run/docker.sock",
    "tls": 0, "cert_dir": null, "enabled": 1, "is_default": 1,
    "remark": "开发机", "tags": "dev,local",
    "last_seen_at": 1733568000, "last_latency_ms": 3, "last_error": null,
    "server_version": "27.3.1", "created_at": 1730000000, "updated_at": 1733568000,
    "online": true, "containers": 12, "containers_running": 9, "images": 24,
    "cpu": 12.4, "mem": 19.2, "mem_limit": 16777216000, "mem_used": 3221225472,
    "last_sample_at": 1733568000
  }
]
```

`online` 是本**次**请求的探活结果（列表页对每台主机并发探活，超时上限被压到 5 秒，
避免一台离线集群拖住整页）。`last_error` 保留最近一次失败原因。

## hosts create

```sh
# 本机 socket
node cli/docker-panel.mjs hosts create --name 本机 --address /var/run/docker.sock --default

# 远端 TCP
node cli/docker-panel.mjs hosts create --name 生产 --kind tcp --address 10.0.0.21:2375 --tags prod

# 远端 TLS（2376）
node cli/docker-panel.mjs hosts create --name 生产TLS --kind tcp --address 10.0.0.21:2376 \
  --tls --cert-dir /etc/docker/certs

# Windows 命名管道
node cli/docker-panel.mjs hosts create --name win --kind npipe --address '//./pipe/docker_engine'
```

| 选项 | 说明 |
| --- | --- |
| `--name` | 集群名，**唯一**；重复会返回 `409 conflict` |
| `--address` | `unix` → socket 路径；`tcp` → `host:port`；`npipe` → `//./pipe/docker_engine` |
| `--kind` | `unix`（默认）/ `tcp` / `npipe` |
| `--tls` | 开启 TLS（TCP 场景一般配 2376 端口） |
| `--cert-dir` | 存放 `ca.pem` / `cert.pem` / `key.pem` 的目录，面板侧读取 |
| `--default` | 设为默认集群（其余集群的默认标记会被清掉） |
| `--disabled` | 创建后先禁用（禁用状态下探活会跳过） |
| `--remark` | 备注 |
| `--tags` | 逗号分隔标签，用于分组展示 |

两个约束：**默认集群必须启用**；`--tls` 时 `--cert-dir` 应指向可读目录，否则连接会失败。

## hosts update

只提交显式给出的字段，没给的保持原值。

```sh
node cli/docker-panel.mjs hosts update 2 --name 生产集群 --tags prod,cn
node cli/docker-panel.mjs hosts update 2 --disable
node cli/docker-panel.mjs hosts update 2 --enable --default
node cli/docker-panel.mjs hosts update 2 --no-tls
```

| 选项 | 说明 |
| --- | --- |
| `--name` `--address` `--kind` `--cert-dir` `--remark` `--tags` | 对应字段 |
| `--tls` / `--no-tls` | 开 / 关 TLS |
| `--enable` / `--disable` | 启用 / 禁用 |
| `--default` | 设为默认集群 |

改 `address` / `tls` / `cert-dir` 后，面板会清掉该集群的 Docker 连接缓存，下个请求重连。

## hosts delete

```sh
node cli/docker-panel.mjs hosts delete 2 --yes
```

只删面板里的记录，**不影响**那台机器上的 Docker 和容器。删除默认集群后，
面板会把剩下的第一台启用集群当作默认（没有可用集群时，容器类接口会返回
「尚未配置可用的 Docker 集群」）。

## hosts test

```sh
node cli/docker-panel.mjs hosts test 1
```

```json
{ "ok": true, "message": "连接成功", "version": "27.3.1.1", "latency_ms": 3 }
```

失败时 `ok: false`，`message` 是 Docker 侧的原始错误。常见原因：

| 现象 | 排查方向 |
| --- | --- |
| `Connection refused` | 守护进程没监听该端口，或 `-H tcp://0.0.0.0:2375` 没配 |
| `permission denied`（unix） | 面板进程用户不在 `docker` 组 |
| `certificate signed by unknown authority` | `--cert-dir` 里的 `ca.pem` 与目标不匹配 |
| 超时 | 防火墙 / 安全组；或对端 Docker 卡住 |

探活结果会同时写回 `hosts.last_seen_at` / `last_error` / `server_version`，
所以 `hosts list` 里的在线状态与这里一致。
