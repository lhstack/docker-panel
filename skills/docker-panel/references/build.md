# build（构建镜像）

面板自己实现构建：上传上下文 → 流式构建 → 写构建历史（含 Dockerfile 原文）。
不依赖 `docker build` CLI，也不要求目标机器有 docker 客户端。

流程永远是这三步：

```sh
# 1) 准备上下文，拿到 context_id（内存暂存，有 TTL）
node cli/docker-panel.mjs build dockerfile --file ./Dockerfile --json
# {"context_id":"3f2a…","files":["Dockerfile"],"bytes":312,"ttl_seconds":1800}

# 2) 流式构建，逐个集群打印进度
node cli/docker-panel.mjs build run --context 3f2a… --tag app:1.2

# 3) 查历史（Dockerfile 原文也在这里存着）
node cli/docker-panel.mjs build history --limit 20
```

## build context

上传真实的构建上下文（源码目录、单个压缩包）。

```sh
node cli/docker-panel.mjs build context ./Dockerfile ./app.py ./requirements.txt
node cli/docker-panel.mjs build context ./Dockerfile --archive ./src.zip
```

| 选项 | 说明 |
| --- | --- |
| `<文件...>` | 位置参数。**每个文件在上下文里的路径 = 你给的路径**（相对路径原样保留） |
| `--archive <包>` | 单包上传：`.zip` / `.tar` / `.tar.gz` / `.tgz`，服务端自动解包 |

上下文内文件大小上限 64MB（`MAX_CONTEXT_BYTES`），压缩包与多文件**不能混用**。

```json
{ "context_id": "3f2a…", "files": ["Dockerfile", "app.py"], "bytes": 15234, "ttl_seconds": 1800 }
```

上下文只在内存里暂存 30 分钟，服务重启即失效；`build run` 报
「构建上下文不存在或已过期，请重新上传」时就重传一遍。

## build dockerfile

只有一段 Dockerfile 时的快捷方式（最常见的「微调一下某个镜像」场景）：
服务端把内容包成单文件上下文，拿到同样的 `context_id`。

```sh
node cli/docker-panel.mjs build dockerfile --file ./Dockerfile
cat > /tmp/Dockerfile <<'EOF'
FROM alpine:3.20
RUN apk add --no-cache curl
CMD ["sh"]
EOF
node cli/docker-panel.mjs build dockerfile --file /tmp/Dockerfile
node cli/docker-panel.mjs build dockerfile --content 'FROM nginx:alpine' --filename Dockerfile
```

| 选项 | 说明 |
| --- | --- |
| `--file <path>` | 从文件读 |
| `--content <文本>` | 直接给内容 |
| `--filename <名>` | 上下文内路径，默认 `Dockerfile`（写别的名字时 `build run --dockerfile` 要对应） |

## build info

```sh
node cli/docker-panel.mjs build info --context 3f2a…
```

```json
{ "context_id": "3f2a…", "files": ["Dockerfile", "app.py"], "bytes": 15234 }
```

传之前/构建失败后先看这里，确认 Dockerfile 是不是真的进了上下文。

## build run

```sh
node cli/docker-panel.mjs build run --context 3f2a… --tag app:1.2
node cli/docker-panel.mjs build run --context 3f2a… --tag app:1.2 --platform linux/amd64 --nocache
node cli/docker-panel.mjs build run --context 3f2a… --tag app:1.2 --hosts 1,2
```

| 选项 | 说明 |
| --- | --- |
| `--context` | **必填**，来自 `build context` / `build dockerfile` |
| `--tag` | **必填**。必须含字母或数字 |
| `--dockerfile <路径>` | 上下文内的 Dockerfile 路径，默认 `Dockerfile`。上下文里没有这个文件会立刻报错并列出已有文件 |
| `--hosts 1,2` | 多集群并行构建（同一个上下文发到每台）。省略则只构建默认集群 |
| `--platform linux/amd64` | 目标平台 |
| `--nocache` | 不复用构建缓存 |
| `--no-pull` | 不总是拉取基础镜像（默认**会**拉，避免用到过期的 `FROM`） |

输出（SSE 逐条打印，`--json` 时是 `{"event":…,"data":…}` 每行一条）：

```
[本机] Step 1/4 : FROM alpine:3.20
[本机] Step 2/4 : RUN apk add --no-cache curl
[本机] ✓ 完成 sha256:…
构建完成：1/1 成功
```

任一集群失败时 CLI 退出码为 1，失败原因来自 Docker 的原始错误。

每个集群的构建都会写进 `build_history`（成功与失败都写），
包括 Dockerfile 原文、上下文文件清单、耗时与镜像 id。

## build history

```sh
node cli/docker-panel.mjs build history
node cli/docker-panel.mjs build history --limit 100 --host 2
```

```json
{ "items": [{
  "id": 42, "host_id": 1, "host_name": "本机", "tag": "app:1.2",
  "dockerfile": "Dockerfile", "dockerfile_content": "FROM alpine:3.20\n…",
  "context_files": ["Dockerfile", "app.py"], "status": "success",
  "image_id": "sha256:…", "message": null, "detail": "Step 1/4 …",
  "username": "admin", "created_at": 1733568000, "duration_ms": 12400
}] }
```

`status` 是 `success` / `failed`。`detail` 是构建日志（截断保存）。
`dockerfile_content` 正是 `images dockerfile <tag>` 的数据来源 ——
所以「这个 tag 当初是怎么构建的」在面板里永远查得到。

## 常见错误

| 现象 | 原因 |
| --- | --- |
| `构建上下文不存在或已过期` | 超过 30 分钟或被重启清掉，重新上传 |
| `上下文里没有 Dockerfile（已有文件: …）` | `--dockerfile` 路径与上传时的路径不一致 |
| `镜像标签非法` | tag 里没有任何字母数字 |
| `构建上下文超过 64 MB 上限` | 先 `.dockerignore` 精简，或用 `--archive` 传压缩包 |
| `401 unauthorized` | 私有基础镜像需要先在目标机器 `docker login` |
