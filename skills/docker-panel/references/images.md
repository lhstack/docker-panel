# images

镜像列表、详情、拉取（后台任务）、Dockerfile 反解析、删除与清理。

## images list

```sh
node cli/docker-panel.mjs images list
node cli/docker-panel.mjs images list --keyword nginx
node cli/docker-panel.mjs images list --all --json
```

```json
[{
  "id": "sha256:…", "short_id": "9f3a…", "tags": ["nginx:1.27-alpine", "nginx:latest"],
  "size": 42312345, "created": 1730000000, "containers": 2, "dangling": false
}]
```

`containers` > 0 的镜像不能删（除非 `--force`）；`dangling: true` 表示没有 tag 的中间层。

`size` 是**压缩后**的磁盘占用；详情里的 `virtual_size` 是解压后的层叠加大小。

## images inspect

```sh
node cli/docker-panel.mjs images inspect nginx:1.27-alpine
node cli/docker-panel.mjs images inspect 9f3a
```

返回：

```json
{
  "id": "sha256:…", "short_id": "9f3a…", "tags": ["nginx:1.27-alpine"],
  "repo_digests": ["nginx@sha256:…"], "digests_digest": "sha256:…",
  "size": 42312345, "virtual_size": 142000000, "containers": 2,
  "created": 1724000000, "architecture": "amd64", "os": "linux",
  "author": null, "comment": null, "docker_version": "27.3.1",
  "entrypoint": ["/docker-entrypoint.sh"], "cmd": ["nginx", "-g", "daemon off;"],
  "working_dir": null, "user": null, "exposed_ports": ["80/tcp"],
  "env": ["PATH=/usr/local/sbin:…", "NGINX_VERSION=1.27.0"],
  "labels": { "maintainer": "NGINX Docker Maintainers" },
  "layers": [
    { "id": "<missing>", "short_id": "<missing>", "created": 1724000000,
      "created_by": "/bin/sh -c #(nop)  CMD [\"nginx\" \"-g\" \"daemon off;\"]",
      "tags": [], "size": 0, "comment": "" }
  ],
  "history_size": 42312345,
  "reconstructed": {
    "dockerfile": "FROM alpine:3.20\nENV NGINX_VERSION=1.27.0\n…",
    "notes": ["基础镜像推断为 alpine:3.20", "2 条指令只能还原为等价 RUN"],
    "lossy": true
  }
}
```

两个要点：

- `reconstructed.dockerfile` 是面板根据分层历史**反解析**出的语义等价 Dockerfile。
  Docker 本身不保存 Dockerfile 原文，外部拉来的镜像只能这样近似还原
  （每条 `RUN`/`COPY` 都保留，不会丢指令）；`lossy` / `notes` 标明哪些地方是推断。
- 想要**真正的原文**，用 `images dockerfile <tag>`（只有经本面板构建的镜像才有）。

## images pull

后台任务，接口立刻返回，拉取与连接生命周期解耦（关掉终端也会继续拉）。

```sh
node cli/docker-panel.mjs images pull nginx:1.27-alpine
node cli/docker-panel.mjs images pull redis:7 --wait 120      # 轮询到完成
```

| 选项 | 说明 |
| --- | --- |
| `--wait <秒>` | 轮询进度直到结束；超时后任务仍在后台继续 |
| `--host` | 目标集群 |

不带 tag 会自动补 `:latest`。任务状态：`pending` / `pulling` / `done` / `failed`。
正在拉取中的镜像在 `images list` 里也会标出来，不用重复拉。每个集群同时最多 4 个拉取任务。

失败时会 `process.exitCode = 1`，错误信息是 registry 返回的原文
（`unauthorized` / `manifest unknown` / `toomanyrequests` 等）。

## images pulls

```sh
node cli/docker-panel.mjs images pulls                # 该集群所有任务
node cli/docker-panel.mjs images pulls --image redis:7
```

```json
{ "tasks": [ { "host_id": 1, "image": "redis:7", "state": "pulling",
               "message": "Downloading", "percent": 42.3,
               "downloaded": 8123456, "total": 19234567,
               "layers": [ { "id": "a1b2", "state": "Downloading", "percent": 12, "current": 123, "total": 456 } ],
               "error": null, "started_at": 1733568000, "finished_at": null } ] }
```

终态任务在内存里保留 5 分钟，之后自动清掉（拉取历史不落库，看构建/审计日志才是持久记录）。

## images dockerfile

```sh
node cli/docker-panel.mjs images dockerfile app:1.2
```

命中时直接打印 Dockerfile 原文（`--json` 时输出完整结构）。
匹配顺序：同集群精确 tag 的最近成功构建 → 任意集群 → 失败的构建也认 → 补 `:latest` 再走一遍。

未命中返回 `{ "found": false, "message": "…" }` 而不是错误：
这是「面板没记过这个镜像」的正常情形，不是请求失败。

```sh
node cli/docker-panel.mjs images dockerfile app:1.2 --out ./Dockerfile   # 存成文件（用重定向）
```

## images rm

```sh
node cli/docker-panel.mjs images rm nginx:1.27-alpine --yes
node cli/docker-panel.mjs images rm 9f3a --force --yes
```

| 选项 | 说明 |
| --- | --- |
| `--force` | 有容器在用也强删（容器会变成悬空镜像引用） |
| `--yes` | 必填 |

## images prune

```sh
node cli/docker-panel.mjs images prune --yes
```

清理**悬空镜像**（没有 tag 的中间层）。不会删有 tag 的镜像。
返回 `{ deleted: [...], space_reclaimed: 12345678 }`。

排查磁盘被镜像吃掉时，先 `system df` 看总量，再决定是否 prune。
