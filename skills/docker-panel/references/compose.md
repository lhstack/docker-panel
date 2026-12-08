# compose

面板**不依赖 `docker compose` CLI**：YAML 由面板自己解析，直接调 Docker API
按依赖顺序创建网络、容器并启动。好处是目标机器上不需要装 compose 插件。

支持的 compose 子集（顶层 `name` / `services` / `networks` / `volumes`）：

| 服务键 | 说明 |
| --- | --- |
| `image` | **必填**。面板不支持 `build`，遇到直接返回 400 |
| `container_name` | 容器名；省略时用 `{project}-{service}-1` |
| `command` / `entrypoint` | 字符串或数组都接受 |
| `environment` | 映射或 `KEY=VALUE` 数组 |
| `ports` | `"8080:80"` / `"127.0.0.1:8080:80/udp"` / `"80"` |
| `volumes` | `"host:container[:ro]"` 与命名卷 `"vol:/path"` |
| `depends_on` | 数组或映射（只用于排序，不等待健康检查） |
| `restart` | `no` / `always` / `unless-stopped` / `on-failure` |
| `labels` | 映射或 `key=value` 数组 |
| `networks` | 数组或映射 |

没有实现、写了会被忽略或报错的高级特性：`build`、`profiles`、`configs`、`secrets`、
`extends`、`deploy`（副本数/资源限制）、`healthcheck`、`scale`。

## compose projects

```sh
node cli/docker-panel.mjs compose projects
```

```json
[{
  "project": "app",
  "total": 3, "running": 3,
  "has_file": true,
  "services": [
    { "service": "api", "name": "app-api-1", "id": "…", "image": "app:1.2",
      "state": "running", "status": "Up 2 hours" }
  ]
}]
```

`has_file` 表示面板里存有这个项目的 compose 原文。外部（命令行）创建的 compose 项目
没有原文，`compose file` 会返回 `found: false`；重新 `compose up` 一次就会存下来。

## compose file

```sh
node cli/docker-panel.mjs compose file app               # 直接打印 YAML
node cli/docker-panel.mjs compose file app --json
```

```json
{ "project": "app", "yaml": "services:\n  api:\n    image: app:1.2\n",
  "created_at": 1730000000, "updated_at": 1733568000 }
```

`updated_at` 是最后一次 `compose up` 的时间。

## compose validate

只解析、只校验，**不产生任何副作用**（不建网络、不建容器、不落库）。

```sh
node cli/docker-panel.mjs compose validate --file ./compose.yml
node cli/docker-panel.mjs compose validate --yaml "$(cat compose.yml)" --project app
cat compose.yml | node cli/docker-panel.mjs compose validate --file -
```

```json
{
  "project": "app",
  "services": [{
    "name": "api", "container_name": "app-api-1", "image": "app:1.2",
    "depends_on": ["db"], "ports": ["8080:8080/tcp"],
    "volumes": ["/srv/app:/app"], "networks": ["default"]
  }]
}
```

用它先确认「面板能不能吃这份 YAML」，再真正部署。报错是中文的
（例如「服务 api 的 image 不能为空」），比 Docker 的报错好读。

## compose up

```sh
node cli/docker-panel.mjs compose up --file ./compose.yml
node cli/docker-panel.mjs compose up --file ./compose.yml --project app --host 2
```

| 选项 | 说明 |
| --- | --- |
| `--file <path>` / `--yaml <内容>` | compose 源；`--file -` 从标准输入读 |
| `--project <名>` | 项目名。省略时取 YAML 顶层 `name`，再退回 `default` |
| `--host` | 目标集群 |

行为：

1. **先落库**（幂等 upsert 原文），失败也不回滚 —— 用户往往正是要看「文件存了但部署失败」；
2. 确保项目网络存在（`{project}_default` / `{project}_{net}`），已存在则复用；
3. 按 `depends_on` 拓扑排序逐个创建容器，缺镜像时先拉；
4. 返回 `{ project, services: [...], containers: [...] }`。

容器名默认是 `{project}-{service}-1`；写了 `container_name` 就用它。
已存在的同名容器会被**删掉重建**（与 `docker compose up --force-recreate` 同义）。

## compose down

```sh
node cli/docker-panel.mjs compose down app --yes
node cli/docker-panel.mjs compose down app --volumes --yes
```

| 选项 | 说明 |
| --- | --- |
| `<项目名>` | **必填** |
| `--volumes` | 同时删除该项目的**命名卷**（默认只删容器与网络） |
| `--yes` | 必填 |

返回 `{ project, removed: ["app-api-1", "app-db-1"] }`。项目原文**保留**在面板里，
便于之后重新部署。

> `--volumes` 会删数据卷。用户没有明确要清数据时不要加。

## 常见错误

| 现象 | 原因 |
| --- | --- |
| `services 不能为空` | YAML 结构不对，或用了 `version: "3"` 之外的顶层键 |
| `服务 xxx 使用了 build` | 面板不构建镜像：先在「构建镜像」里产好 tag，再回来用 `image` |
| `服务 xxx 缺少 image` | `image` 是必填项 |
| `YAML 解析失败: …` | 缩进/引号问题，先用 `compose validate` 定位 |
| `端口已被占用` | 同一集群里已有容器占了该 host 端口 |
| `project 名不合法` | 项目名只允许小写字母、数字、`_`、`-` |
