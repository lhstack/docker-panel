# networks / volumes

## networks list

```sh
node cli/docker-panel.mjs networks list
node cli/docker-panel.mjs networks list --keyword app
```

```json
[{
  "id": "8f2c…", "name": "app_default", "driver": "bridge", "scope": "local",
  "created": "2024-12-01T10:00:00Z", "internal": false, "attachable": true,
  "enable_ipv6": false, "ingress": false, "containers": 3,
  "subnet": "172.20.0.0/16", "gateway": "172.20.0.1",
  "subnets": [{ "subnet": "172.20.0.0/16", "gateway": "172.20.0.1",
                "ip_range": null, "auxiliary": {} }],
  "options": { "com.docker.network.bridge.name": "br-8f2c" },
  "labels": {},
  "endpoints": [{ "container_id": "…", "name": "api", "ipv4": "172.20.0.4", "ipv6": null,
                  "mac": "02:42:ac:14:00:04", "endpoint_id": "…" }]
}]
```

`containers` 与 `endpoints` 是面板额外做了一次 inspect 补齐的 —— Docker 的
`GET /networks`（列表）**不填** `Containers` 字段，只有 inspect 才有。所以列表接口
会比纯 Docker 调用慢一点（并发 8 路 inspect）。

## networks inspect

```sh
node cli/docker-panel.mjs networks inspect app_default
node cli/docker-panel.mjs networks inspect 8f2c
```

单个网络的完整信息（含所有接入容器的端点 IP/MAC）。

## networks create

```sh
node cli/docker-panel.mjs networks create --name app_front
node cli/docker-panel.mjs networks create --name app_back --subnet 172.21.0.0/16 --gateway 172.21.0.1
node cli/docker-panel.mjs networks create --name isolated --internal --subnet 10.9.0.0/24
node cli/docker-panel.mjs networks create --name ov --driver overlay --attachable
```

| 选项 | 说明 |
| --- | --- |
| `--name` | **必填** |
| `--driver` | `bridge`（默认）/ `overlay` / `macvlan` / `host` / `none` |
| `--subnet` | CIDR，例如 `172.28.0.0/16`；留空由 Docker 自动分配 |
| `--gateway` | 网关地址；**必须同时给 `--subnet`**，且要落在该网段内（服务端会校验） |
| `--internal` | 纯内部网络（不 NAT、不出网） |
| `--attachable` | 允许独立容器手工接入（overlay 常用） |
| `--ipv6` | 开启 IPv6 |

## networks rm

```sh
node cli/docker-panel.mjs networks rm app_front --yes
```

有容器接入时 Docker 会拒绝（`409`）。先断开容器再删，或改用 `networks prune` 只清空的。

## networks prune

```sh
node cli/docker-panel.mjs networks prune --yes
```

清理**没有被任何容器使用**的网络。`host` / `none` / `bridge` 这些内置网络不会被清掉。

---

## volumes list

```sh
node cli/docker-panel.mjs volumes list
node cli/docker-panel.mjs volumes list --keyword pg
```

```json
[{
  "name": "app_pgdata", "driver": "local", "mountpoint": "/var/lib/docker/volumes/app_pgdata/_data",
  "created": "2024-12-01T10:00:00Z", "scope": "local", "in_use": true,
  "driver_opts": {}, "labels": {}
}]
```

`in_use` 为 `true` 表示有容器挂载着它 —— 删除会被 Docker 拒绝。

## volumes inspect

```sh
node cli/docker-panel.mjs volumes inspect app_pgdata
```

## volumes create

```sh
node cli/docker-panel.mjs volumes create --name app_data
node cli/docker-panel.mjs volumes create --name nfs_data --driver local \
  --opt type=nfs --opt o=addr=10.0.0.9,rw,nfsvers=4 --opt device=:/export/app
node cli/docker-panel.mjs volumes create --name tagged --label env=prod --label app=db
```

| 选项 | 说明 |
| --- | --- |
| `--name` | **必填**。只能含字母、数字、`_`、`.`、`-` |
| `--driver` | 默认 `local` |
| `--opt k=v` | 可重复。远端卷（NFS/CIFS）必须给 `type` / `o` / `device`，否则建出来是空壳 |
| `--label k=v` | 可重复 |

NFS 卷的三件套（缺一个挂载时就会失败）：

```
--opt type=nfs  --opt o=addr=<NAS地址>,rw,nfsvers=4  --opt device=:/<导出路径>
```

## volumes rm

```sh
node cli/docker-panel.mjs volumes rm app_data --yes
node cli/docker-panel.mjs volumes rm app_data --force --yes
```

## volumes prune

```sh
node cli/docker-panel.mjs volumes prune --yes
```

清理**未挂载**的卷。返回 `{ deleted: ["app_data"], space_reclaimed: 123456 }`。

> 这是最容易误删数据的一步：停止的容器仍算「挂载中」，但已经删掉的容器的匿名卷会被清掉。
> 执行前先 `volumes list` 确认 `in_use` 状态。
