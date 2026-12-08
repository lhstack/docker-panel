# containers

容器全生命周期：列表、详情、创建、启停、删除、重建、日志、资源、进程。
交互式终端见 [terminal.md](terminal.md)，容器内文件见 [files.md](files.md)。

所有命令支持 `--host <id>` 指定集群（默认集群见 `hosts list` 里 `is_default: 1` 那台）。

## containers list

```sh
node cli/docker-panel.mjs containers list                 # 含已停止
node cli/docker-panel.mjs containers list --running       # 只运行中
node cli/docker-panel.mjs containers list --keyword api
node cli/docker-panel.mjs containers list --status exited
```

| 选项 | 说明 |
| --- | --- |
| `--running` | 只看运行中（等价于 `--all=false`） |
| `--all` | 含已停止（默认行为） |
| `--keyword` | 按容器名 / 镜像名过滤（服务端小写匹配） |
| `--status` | `running` / `exited` / `paused` / `created` / `dead` 等 Docker 状态值 |

返回 `ContainerDto` 数组：

```json
[{
  "id": "d0f2626d881c…", "short_id": "d0f2626d881c", "name": "api",
  "image": "app:1.2", "image_id": "sha256:…", "command": "/entrypoint.sh",
  "state": "running", "status": "Up 2 hours", "created": 1733500000,
  "ports": [{ "host_ip": "0.0.0.0", "host_port": 8080, "container_port": 80, "protocol": "tcp" }],
  "ip": "172.18.0.4",
  "networks": [{ "name": "bridge", "ip_address": "172.18.0.4", "gateway": "172.18.0.1",
                 "mac_address": "02:42:ac:12:00:04", "prefix_len": 16, "aliases": [] }],
  "labels": { "com.docker.compose.project": "app" }
}]
```

`labels` 里出现 `com.docker.compose.project` 说明容器由 Compose 托管 ——
这时不要用 `containers rebuild` 改它（服务端会直接拒绝），应当去 `compose` 里改 YAML 重新部署。

## containers inspect

```sh
node cli/docker-panel.mjs containers inspect 2f1c
node cli/docker-panel.mjs containers inspect api          # 也接受容器名
```

返回 Docker 原生 inspect 结构（`Id` / `Config` / `HostConfig` / `NetworkSettings` / `Mounts` / `State` …）。
用它确认挂载、环境变量、实际生效的 `RestartPolicy`、健康检查状态等。

## containers create

字段与面板「新建容器」弹窗一一对应。**默认创建后不启动**，加 `--start` 才立即启动。

```sh
node cli/docker-panel.mjs containers create \
  --image nginx:1.27-alpine --name web \
  --port 8080:80 --volume /srv/html:/usr/share/nginx/html:ro \
  --env TZ=Asia/Shanghai \
  --restart unless-stopped \
  --network bridge --ipv4 172.17.0.50 \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  --label app=web --label env=prod \
  --memory 512 --cpus 1.5 --shm-size 128 \
  --start
```

| 选项 | 说明 |
| --- | --- |
| `--image` | **必填**。本地没有时会自动拉取，而不是报 `No such image` |
| `--name` | 容器名（省略则由 Docker 随机生成） |
| `--cmd <参数>` | 可重复，覆盖镜像 `CMD` |
| `--entrypoint <参数>` | 可重复，覆盖 `ENTRYPOINT`（空数组 = 用镜像默认） |
| `--env KEY=VALUE` | 可重复 |
| `--port host:container[/tcp\|/udp]` | 可重复；`host` 省写为 `:80` 表示随机映射 |
| `--volume host:container[:ro\|:rw\|:z]` | 可重复；第三段即挂载模式 |
| `--network <网络名>` | 单个网络；多网络请用 `--spec` 给 `networks` 数组 |
| `--ipv4` `--ipv6` `--alias` | 接入 `--network` 时的静态地址与别名；`--alias` 可重复 |
| `--restart no\|always\|unless-stopped\|on-failure[:N]` | `on-failure:3` 表示最多重试 3 次 |
| `--memory <MB>` `--memory-reservation <MB>` `--memory-swap <MB>` | 内存硬限 / 软限 / 内存+swap 总限（`-1` = 不限 swap） |
| `--cpus <核数>` `--cpu-shares <n>` `--cpuset-cpus 0-2,4` | CPU 限制 |
| `--pids-limit <n>` `--shm-size <MB>` | 进程数上限 / `/dev/shm` 大小 |
| `--privileged` `--readonly-rootfs` `--auto-remove` `--tty` `--stdin-open` | 布尔开关 |
| `--cap-add` `--cap-drop` `--security-opt` | 可重复 |
| `--sysctl k=v` | 可重复 |
| `--ulimit name:soft:hard` | 可重复（`hard` 省略时等于 `soft`） |
| `--extra-host` `--dns` `--tmpfs` `--device` `--anonymous-volume` | 可重复 |
| `--log-driver` `--log-opt k=v` | 日志驱动与选项；`--log-opt` 支持 `max-size=10m` 这种整串，服务端会按 `/` `,` `;` 拆开 |
| `--label k=v` | 可重复 |
| `--hostname` `--user` `--working-dir` | 容器内身份与工作目录 |
| `--start` | 创建后立刻启动 |
| `--spec <file.json>` | 直接给完整请求体（优先级最高，其余选项忽略） |

复杂场景（多网络、多端口、多挂载）用 `--spec` 更清晰：

```json
{
  "image": "app:1.2",
  "name": "api",
  "env": ["TZ=Asia/Shanghai", "RUST_LOG=info"],
  "ports": [{ "host": 8080, "container": 8080, "protocol": "tcp" }],
  "volumes": [{ "host": "/srv/app/config", "container": "/app/config", "readonly": true }],
  "networks": [
    { "name": "app_front", "ipv4_address": "172.20.0.10", "aliases": ["api"] },
    { "name": "app_back" }
  ],
  "restart_policy": "unless-stopped",
  "memory_limit_mb": 1024,
  "cpu_limit": 2,
  "log_driver": "json-file",
  "log_options": [{ "key": "max-size", "value": "20m" }],
  "labels": { "app": "api" }
}
```

```sh
node cli/docker-panel.mjs containers create --spec ./api.json --start
```

`networks` 非空时，顶层的 `network` / `ipv4_address` 等单网络字段会被忽略（保留是为了兼容）。

## containers action

```sh
node cli/docker-panel.mjs containers action 2f1c start
node cli/docker-panel.mjs containers action 2f1c stop
node cli/docker-panel.mjs containers action 2f1c restart
node cli/docker-panel.mjs containers action 2f1c pause
node cli/docker-panel.mjs containers action 2f1c unpause
node cli/docker-panel.mjs containers action 2f1c kill
```

`stop` / `restart` 的行为与 Docker 默认一致：先 `SIGTERM`，10 秒后 `SIGKILL`。
`kill` 直接 `SIGKILL`。

## containers rm

```sh
node cli/docker-panel.mjs containers rm 2f1c --yes
node cli/docker-panel.mjs containers rm 2f1c --force --volumes --yes
```

| 选项 | 说明 |
| --- | --- |
| `--force` | 运行中也强制删（等价于 `docker rm -f`） |
| `--volumes` | 同时删掉匿名卷（`docker rm -v`）。**命名卷永远不删** |
| `--yes` | 必填 |

## containers rebuild

「编辑容器」在 Docker 里没有原地修改这回事（镜像、端口、挂载、资源限制都不可变），
面板的做法是：**旧容器改名腾位 → 用新配置创建新容器 → 启动新的 → 删掉旧的**（保留卷）。
任何一步失败都会尽力回滚到旧容器，避免出现「旧的没了新的没起来」。

```sh
node cli/docker-panel.mjs containers rebuild 2f1c --spec ./api-new.json --yes
node cli/docker-panel.mjs containers rebuild 2f1c --spec ./api-new.json --name api-v2 --yes
```

| 选项 | 说明 |
| --- | --- |
| `--spec <file.json>` | **必填**。新容器的完整配置（与 `containers create` 同结构） |
| `--name <新名>` | 同时改名（默认沿用原名） |
| `--no-start` | 建完不启动（默认启动 —— 用户改配置通常就是为了让它跑起来） |
| `--yes` | 必填 |

Compose 托管的容器会被**拒绝**（`409`）：重建会让容器配置与 compose 文件脱节，
应当去 `compose up` 改 YAML。

## containers logs

日志走 SSE 流。默认直接把文本打到标准输出，`--json` 时每行是
`{"event":"log","data":"…"}`，便于管道处理。

```sh
node cli/docker-panel.mjs containers logs 2f1c                    # 最近 200 行
node cli/docker-panel.mjs containers logs 2f1c --tail 2000        # 更多
node cli/docker-panel.mjs containers logs 2f1c --follow           # 持续跟随，Ctrl+C 退出
node cli/docker-panel.mjs containers logs 2f1c --timestamps --since 1733500000
node cli/docker-panel.mjs containers logs 2f1c --json | head -50
```

| 选项 | 说明 |
| --- | --- |
| `--tail <n>` | 起始行数，默认 200 |
| `--follow` | 持续跟随（SSE 长连接，服务端每 15 秒发 keep-alive） |
| `--timestamps` | 每行带时间戳 |
| `--since <unix秒>` | 只取该时间之后的日志 |

stdout / stderr 在流里是分开标记的：文本模式合并输出，JSON 模式的
`data` 里带 `{"stream":"stdout"|"stderr","text":"…"}`。

## containers stats

```sh
node cli/docker-panel.mjs containers stats 2f1c            # 单次
node cli/docker-panel.mjs containers stats 2f1c --watch 2  # 每 2 秒打印一行
```

单次输出：

```json
{ "cpu_percent": 4.12, "mem_usage": 180000000, "mem_limit": 4000000000,
  "mem_percent": 4.5, "net_rx": 812345, "net_tx": 22112, "blk_read": 0, "blk_write": 4096,
  "pids": 12 }
```

服务端必须取两帧才能算 CPU：`one_shot` 单帧的 `precpu_stats` 为空，CPU 会恒为 0，
所以这个接口比其它接口慢一点（约一秒）是正常的。

## containers top

```sh
node cli/docker-panel.mjs containers top 2f1c
```

```json
{ "titles": ["UID", "PID", "PPID", "C", "STIME", "TTY", "TIME", "CMD"],
  "processes": [["root", "1", "0", "0", "10:20", "?", "00:00:01", "nginx: master process"]] }
```

容器根文件系统只读、或镜像里没有 `ps` 时会返回空列表 / 错误 —— 那是容器自身的限制。

## containers shells

```sh
node cli/docker-panel.mjs containers shells 2f1c
```

```json
{
  "default_shell_id": "bash",
  "shells": [
    { "id": "bash", "label": "Bash", "kind": "bash", "path": "/bin/bash" },
    { "id": "sh", "label": "sh", "kind": "sh", "path": "/bin/sh" }
  ]
}
```

同一种 Shell 装了多份时会得到 `bash` / `bash-2` 这种可区分的 id（`label` 里带目录线索）。

探测在**目标容器内**执行（不是面板所在机器），所以它反映的是容器里真实可用的 Shell。
distroless / scratch 镜像会没有可用项，此时 `containers exec` 会明确报错而不是挂住。
`id` 是稳定标识，把它传给 `containers exec --shell <id>`。
