# Docker Panel

<p>
  <img src="https://img.shields.io/badge/version-v0.0.2-blue.svg" alt="版本" />
  <img src="https://img.shields.io/badge/license-MIT-green.svg" alt="许可" />
  <img src="https://img.shields.io/badge/Rust-1.82%2B-orange.svg" alt="Rust" />
</p>

一个支持 **桌面端 / Web / H5** 三端的 Docker 管理面板。

技术栈：**Rust + Tokio + Axum + SQLite**（后端） / **React + Vite + Ant Design**（前端）。

同一套 Rust 后端与同一份前端产物同时服务三种形态：浏览器访问即 Web，窄屏自适应为 H5，Tauri 打包即桌面应用。

<p align="center">
  <img src="docs/screenshots/overview.jpg" alt="概览" width="100%" />
</p>

---

## 界面预览

> 截图来自仓库自带的 mock Docker 引擎（`make mock`），数据是演示用的，不涉及任何真实环境。

**容器**

| 容器列表 | 容器详情（实时资源） |
| :---: | :---: |
| <img src="docs/screenshots/containers.jpg" alt="容器列表" /> | <img src="docs/screenshots/container-detail.jpg" alt="容器详情" /> |

新建 / 编辑容器是多分区弹窗。选中网络后，这一行会直接给出该网络的**网段、网关、可填地址范围**，以及已被其它容器占用的地址 —— 配静态 IP 不用再去翻 `docker network inspect`：

<p align="center">
  <img src="docs/screenshots/container-create-network.jpg" alt="新建容器 · 网络与端口" width="100%" />
</p>

**镜像**

| 镜像列表 | 镜像详情（逐层构建历史） |
| :---: | :---: |
| <img src="docs/screenshots/images.jpg" alt="镜像列表" /> | <img src="docs/screenshots/image-detail.jpg" alt="镜像详情" /> |

Docker 不保存 Dockerfile 原文，所以外部拉取的镜像也能按分层历史**反解析**出语义等价的 Dockerfile（外部镜像几乎全部指令都挂在 `<missing>` 层上，这里一条都不会丢）：

<p align="center">
  <img src="docs/screenshots/dockerfile-preview.jpg" alt="Dockerfile 反解析预览" width="100%" />
</p>

**构建 / 网络 / 存储卷**

| 构建镜像 | 网络列表 |
| :---: | :---: |
| <img src="docs/screenshots/build.jpg" alt="构建镜像" /> | <img src="docs/screenshots/networks.jpg" alt="网络列表" /> |

| 网络详情（IPAM + 接入容器） | 存储卷 |
| :---: | :---: |
| <img src="docs/screenshots/network-detail.jpg" alt="网络详情" /> | <img src="docs/screenshots/volumes.jpg" alt="存储卷" /> |

**系统 / 编排**

| 系统（守护进程参数：生效值 vs 草稿） | 编排（Compose） |
| :---: | :---: |
| <img src="docs/screenshots/system.jpg" alt="系统" /> | <img src="docs/screenshots/compose.jpg" alt="编排" /> |

**H5（窄屏自适应）**

| 容器列表 | 概览 |
| :---: | :---: |
| <img src="docs/screenshots/mobile-containers.jpg" alt="H5 容器列表" width="300" /> | <img src="docs/screenshots/mobile-overview.jpg" alt="H5 概览" width="300" /> |

---

## 特性

**容器管理**
- 列表（状态筛选、名称/镜像/ID 搜索，含 IP 列）、启停、重启、暂停/恢复、强制终止、删除
- 创建 / 编辑容器（横向分区弹窗，端口·挂载·环境变量·sysctl·ulimit 均为可增删的行编辑器）：
  - 基础：镜像、名称、主机名、运行用户、工作目录、CMD / ENTRYPOINT、重启策略（含 `on-failure` 重试次数）、TTY / stdin
  - 网络与端口：端口映射（宿主端口·容器端口·协议 tcp/udp/sctp）、**多网卡**（每张网卡独立选网络 + 静态 IPv4 / IPv6 / 别名，落成 `EndpointsConfig` 多键）、DNS 与 hosts
    - 选中网络后行内直接给出该网络的**网段 / 网关 / 可填地址范围**（已排除网关）与**已被其它容器占用的地址**，并提供「填入建议地址」一键填入；下拉选项本身就带网段（`app-net · 172.20.0.0/16`），不用先去别处查 `docker network inspect`
  - 存储：绑定挂载与具名卷（含 `ro` / `z` / `Z` / `cached` 等模式）、tmpfs 内存盘、宿主机设备透传
  - 环境变量：KEY / VALUE 分行编辑，常用项一键添加
  - 系统与资源：内存（上限 / 软限制 / swap）、CPU（核数 / shares / 绑核）、pids、shm、sysctl、ulimit、特权模式、只读根文件系统、退出后自动删除
  - 高级：cap_add / cap_drop、安全选项、DNS 服务器、额外 hosts 记录、日志驱动与日志选项（一行一个 `key` / `value`；也接受把 `max-size=10m / max-file=3` 整串粘进名字格，前后端都会按 `/`、`,`、`;`、换行自动拆成多个选项）
- **编辑容器** = 停旧起新（同名重建）：表单从容器 `inspect` 回填，静态 IP 只回填 `IPAMConfig` 中真实存在的值，保存前明确提示可写层数据会丢失、挂载卷不受影响；创建失败或启动失败自动回滚到原容器
  - `CMD` / `ENTRYPOINT` 的**分词是双向可逆的**：含空格或引号的参数（典型是 `daemon off;`）回填时整体加引号，提交时按引号还原成同一个数组，不会把 3 段拆成 4 段（那会让 nginx 报 `invalid option: "off;"` 后不停重启）
  - 重建后不只看「启动接口返回 200」：会短暂轮询新容器状态，若已进入重启循环/退出，直接把真实日志尾部返回并弹窗，用户不用对着「重启中」猜原因
- 容器详情：容器名称 / ID / 镜像 / IP、网卡信息（网络·IP·网关·MAC·别名）、端口映射（容器端口·宿主端口·宿主 IP）、挂载点、环境变量，另有三个补充 Tab：
  - **标签**：按 `com.docker.*` / `com.docker.compose.*` 等前缀分组，悬停可复制完整值
  - **系统与资源**：内存上限/软限制/swap、CPU 上限/权重/绑核/配额、pids、shm、OOM 优先级、特权/只读根/自动删除/Init，以及网络·IPC·PID·UTS 命名空间、停机信号与超时、健康检查
  - **高级**：capabilities、security-opt、补充用户组、屏蔽路径、透传设备、ulimit、sysctl、tmpfs、DNS、extra hosts，以及**日志驱动与日志选项的实际生效值**
- **实时资源监控**：CPU / 内存 / 网络 / 磁盘 IO / 进程数，2 秒采样并绘制趋势
- **日志流**：SSE 实时推送，stdout/stderr 分色，支持跟随、清空、下载
- **在线终端**：xterm.js + WebSocket，在**容器内**启动交互式 Shell（等价 `docker exec -it`），支持 `cd`、变量、前台程序、Ctrl+C、全屏 TUI 与窗口自适应 resize
- **Shell 自动探测**：进入终端前由后端在容器内探测可用 Shell（bash/zsh/ash/dash/fish/sh），下拉框只展示探测结果；**前端只传 `shellId`，不接受任何可执行路径/命令行**
- 切换 Shell = 重建会话，旧会话的 `cd`、环境变量与前台任务不会带过去；切换前会提示「正在运行的任务可能中断」
- **容器文件系统**：浏览容器内目录（面包屑 + 后退/上级）、文本/图片预览、单文件与整目录下载（目录自动打 tar.gz）
  - 右键菜单：预览、下载、重命名、复制、剪切、移动/复制到…、粘贴、删除、在当前目录新建文件/目录
  - 快捷键 `Ctrl+C` / `Ctrl+X` / `Ctrl+V`（面板聚焦后生效，输入框内不拦截），复制/移动跨目录，目标目录用树形选择器挑选
  - 写操作走 Docker `PUT /archive`（打 tar 上传）；删除依赖容器内 `rm`，distroless 等无 `rm` 的镜像会返回明确报错而不是静默失败
  - **列目录走容器内 `ls`，不走 archive**：Docker 的 `GET /archive` 没有「只列一层」的能力，列 `/` 会把整棵子树打包（实测 `/usr` 要 32 秒并撞上体积上限）。所以列举用 `sh` 循环产出稳定 TSV，复杂度是 O(条目数)，毫秒级；只有 distroless 这类没有 shell 的镜像才回退到 archive
  - **下载是流式转发**：单文件跳过 tar 头只转发内容（已知长度，带 `Content-Length`），目录边下边用 gzip 压缩，内存占用与文件大小无关
- 进程列表（容器内 `ps`）

**镜像 / 网络 / 存储卷**
- 镜像列表、删除、悬空镜像清理、**拉取镜像（服务端后台任务 + 分层进度；关掉弹窗/切页都不中断）**
  - 进度有两个入口：镜像页顶部横幅，以及**顶栏常驻的「拉取进度」按钮**（有任务才出现，点开看每个镜像的层进度/失败原因）
- **镜像详情页**：点击任意镜像进入，展示 ID/Digest/架构/大小/Entrypoint/Cmd/环境变量/标签，以及**逐层构建历史**（每层执行的命令、时间、层大小、层 ID）
  - `CreatedBy` 原文会还原成可读指令（`#(nop)` 空操作 → `CMD/ENV/EXPOSE`，`/bin/sh -c` → `RUN`，`|1 VAR=v` → `ENV`），超长命令可展开
  - **预览 / 复制 Dockerfile**：Docker 的 inspect 与 image history 都**不保存 Dockerfile 原文**，所以有两个来源：
    1. 面板构建时写进 `build_history.dockerfile_content` 的**原文**（仅经本面板构建的镜像，弹窗里切到「构建原文」）；
    2. **由分层历史反解析**出的等价 Dockerfile（`detail.reconstructed`，任何镜像都能用，包括 `docker pull` 来的外部镜像）。
       反转 `history` 顺序后**逐层还原、一条不丢**：`#(nop) CMD [...]` → `CMD [...]`、`/bin/sh -c ...` → `RUN ...`、
       `|1 VAR=v` → `ENV VAR=v`；BuildKit 的 `# buildkit` 尾巴、`EXPOSE map[80/tcp:{}]`、
       `CMD ["nginx" "-g" "daemon off;"]`（Go 打印的空格分隔数组）、`RUN |2 VAR=v /bin/sh -c <cmd>` 这类
       都不是合法 Dockerfile 语法，会统一清理成可构建的等价写法。
       注意 `Id == "<missing>"` 只表示「这一步没有独立 layer 文件」（ENV / CMD / COPY 等元数据步骤），
       **不代表它属于基础镜像** —— 外部镜像几乎全部指令都挂在 `<missing>` 上，所以不能整批跳过（否则只剩一条 RUN）。
       只有 `ADD file:... in /` 这种上下文文件已丢失的指令保留为注释并在弹窗里标注「有损」。
       `FROM` 依次取 OCI 标签 `org.opencontainers.image.base.name`、最底层 `ADD alpine-minirootfs-<ver>.tar.gz /`
       （→ `FROM alpine:<ver>`）、debuerreotype 的 `# debian.sh --arch 'amd64' out/ 'trixie'`（→ `FROM debian:trixie`），
       都没有才用 `<base-image>` 占位并提示按需替换；那条 rootfs `ADD` 已被 `FROM` 代表，会从正文剔除。
       历史最底层的 `CMD ["/bin/sh"]` 这类基础镜像默认入口会保留在正文，并在说明里提示可核对后删除。
- 网络：增删查、清理；创建时可指定驱动（bridge/host/overlay/macvlan/none）、子网 CIDR、网关、内部网络、可附加、IPv6
  - **网络详情页**：点击行/卡片进入，展示多段 IPAM（IPv4 与 IPv6 并存时的全部 subnet/gateway/ip_range）、网络选项、标签，以及**接入的容器端点表**（容器名·IPv4·IPv6·MAC，点击可跳到容器详情）
- 存储卷：增删查、清理
  - **存储卷详情页**：驱动、挂载点、使用状态、`driver_opts`、标签；对 NFS/CIFS/绑定目录卷自动给出中文解释（例如「远端 NFS 卷，挂载 10.0.0.10::/export/data」）
  - **新建存储卷表单**：按类型给模板——本地卷、NFS（服务器/导出路径/版本/读写方式）、SMB·CIFS（服务器/共享名/用户名/密码/SMB 版本）、绑定宿主机目录、自定义驱动；可追加任意 `driver_opts` 与 `labels`，提交前实时预览将要发给 Docker 的 `driver_opts`

**守护进程参数（daemon.json）**
- 系统页的「守护进程参数」卡片：从 `docker info` 读出**当前生效**的代理 / 日志驱动 / 镜像加速 / 数据目录，与用户草稿并排展示
- 表单可填 HTTP/HTTPS 代理、no-proxy、默认日志驱动与 `log-opts`、镜像加速地址、`data-root`、`live-restore`、IPv6，并可追加任意 `extra` 键值（值按 JSON 片段校验）
- 实时渲染成 `daemon.json` 文本，可复制、可把草稿存进面板库（下次打开还在）
- **刻意不做「一键下发」**：Docker 的 HTTP API 没有修改守护进程配置的接口，daemon.json 必须落到宿主机再 `systemctl reload/restart docker` 才生效；面板通过 tcp 连远端 daemon 时也没有那个文件系统的写权限。界面上直接写明「需在宿主机执行」并给出分平台的落盘位置说明
- 引擎离线时接口仍返回 200（`current` 为空 + `error` 说明），草稿照样能编辑和复制

**Compose 编排**
- 直接调用 Docker Engine API 完成创建/启动，**不依赖机器上的 `docker compose` CLI**
- 支持的子集：`services.{image, command, entrypoint, environment, ports, volumes, depends_on, restart, container_name, labels, networks}` 与顶层 `name / networks / volumes`
- `depends_on`（列表与 map 两种写法）拓扑排序后按依赖顺序启动；循环依赖/未知依赖直接 400
- 端口支持 `80`、`8080:80`、`127.0.0.1:8080:80`、`8080:80/udp` 与长语法
- 同名项目重复部署会先移除旧容器再重建（幂等）
- **不支持 `build`**：面板没有构建上下文的概念，遇到时返回可读的 400 而不是静默忽略
- 项目归属靠容器标签 `com.docker.compose.project` / `.service` 识别，与官方 compose 兼容
- **原始 YAML 可回看**：通过面板 `up` 的项目会把原文落库（按集群 + 项目幂等 upsert），
  在 compose 容器的详情页新增 `compose` 栏目里直接展示当初部署的内容；
  外部 `docker compose` 创建的项目没有原文，页面会说明原因而不是空白
- 项目列表带 `has_file` 标记，前端据此区分「面板部署过」与「外部创建」

**镜像构建（多集群）**
- 在「构建镜像」页提供构建上下文，三种来源任选：**只填 Dockerfile 内容**（`POST /build/dockerfile`，
  服务端包成单文件上下文，适合「在现有镜像上微调一行」）、**压缩包**（tar / tar.gz / zip，后端解包后暂存）、
  **逐个上传文件**（拖拽整个目录）
- 上下文只暂存在面板内存里（带 TTL），由面板打包后直接交给目标 daemon，浏览器与各集群之间无需互通
- **多选集群各自独立构建**：SSE 流式推送每个集群的日志与结果，一个集群失败不影响其他集群；成功与失败都会写入构建历史（按集群分行）
- 仅 `tag`，产物 tag 形如 `仓库/名:版本`，构建完成即可在镜像列表看到并进入详情查看分层
- 固定使用经典构建器（BuilderV1）；BuildKit 需要 session 通道，当前不启用。多阶段 `target` 未开放（bollard 0.17 无对应字段，不做假契约）
- 构建路由单独放宽到 64MB 请求体上限，全局仍为 2MB

**监控与告警**
- 后台采样任务写入 SQLite，支持保留期自动清理
- 主机级 / 容器级 CPU、内存、状态告警规则，带冷却去重
- 通知渠道：通用 Webhook / 钉钉机器人 / 企业微信机器人

**多集群（一等公民）**
- 集群连接信息（Unix Socket / TCP，支持 TLS 客户端证书）**持久化在 SQLite**，在「集群管理」页动态增删改查
- 每台集群的在线状态、引擎版本、容器/镜像数量、CPU 使用率与内存「已用 / 总量」一屏可见
  - 主机内存口径是 **各容器真实用量之和 / 宿主机总内存**（来自 `info.MemTotal`），
    而不是「Σ容器用量 / Σ容器限额」——未设 `--memory` 的容器 limit 就是宿主机内存，
    相加会得到 N 倍总量，5MB 占用被算成 0.1%，看起来像没采到数据
  - 采样只拿到单帧（引擎不持续推流）时退化为单帧解析，而不是丢掉整个样本
- 名称/地址/备注搜索 + 标签分组筛选，连接测试与延迟测量、默认集群切换、连接池缓存
- 允许删到 0 台：删空后依赖集群的页面会引导去添加，不会静默回退到本机 socket；
  删空状态跨重启保持（引导项只在首次启动写入一次，不会被环境变量重新塞回来）

**安全与运维**
- Argon2 密码哈希、JWT 鉴权、三角色 RBAC（管理员 / 运维 / 只读）
- 操作审计日志（登录、容器操作、配置变更等），自动保留 90 天
- 登录失败、越权操作均记录来源与结果
- 首次启动自动生成随机管理员密码并打印到日志

**技能包（Skills）+ CLI**
- 面板内置一份自描述技能包：`SKILL.md`（简介 + 命令索引 + CLI 用法）、`references/`（子命令详解）、`cli/`
- 自带**单文件、零依赖的 Node CLI**（84 个子命令，覆盖平台全部能力，仅排除「修改自己的密码」），
  不需要装 npm 包，也不需要 `docker` 命令或 socket 权限
- 面板「设置 → Skills」页给出**只读直连链接**（含访问端口与令牌），可复制、可一键刷新；
  `/skills/<令牌>/` 是目录索引，单个文件可直接 `curl`，也能整包下载 zip
- 令牌 24 字节随机、默认 720 小时有效，任意登录用户可读，只有管理员能刷新；刷新即吊销旧链接

---

## 快速开始

### 方式一：Docker 部署（推荐）

```bash
# 设置初始管理员密码与 JWT 密钥后启动
DP_ADMIN_PASSWORD='你的强密码' DP_SECRET="$(openssl rand -hex 32)" docker compose up -d
```

访问 `http://<服务器IP>:8787`。

> 容器内挂载了 `/var/run/docker.sock`，面板即可管理宿主机上的 Docker。
> 若面板自身运行在 Docker 中，可使用容器名（如 `host.docker.internal`）或直接管理挂载的 socket。

### 方式二：单文件二进制

```bash
# 构建（需 Node.js 20+ 与 Rust 1.82+）
./build.sh

# 运行
DP_DATA_DIR=./data DP_ADMIN_PASSWORD='你的强密码' ./target/release/docker-panel
```

产物为**单个可执行文件**，前端资源已在编译期内嵌，无需额外部署静态文件。

当前版本 **v0.0.2**。预编译产物（Web 单文件二进制、桌面安装包）见
[Releases](https://github.com/lhstack/docker-panel/releases) 页。

### 方式三：桌面端

桌面端在进程内启动同一套后端服务（仅监听 `127.0.0.1` 随机端口），再用系统 WebView 加载。

**桌面端不需要登录**：服务只监听本机回环地址、由你自己启动，因此后端会直接注入一个
本地管理员身份，打开即用，也没有「退出登录」。Web / 服务端模式仍然强制登录。

```bash
cd desktop
npm install
npm run dev      # 开发
npm run build    # 打包安装包
```

**系统依赖**（Tauri 2 要求）：

| 平台 | 依赖 |
| --- | --- |
| Debian/Ubuntu | `libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev` |
| macOS | `xcode-select --install` |
| Windows | 安装 WebView2（Win11 自带）+ MSVC 工具链 |

### macOS 常见问题

**1）提示「Docker Panel 已损坏，无法打开，你应该将它移到废纸篓」**

先别急，这句话在未公证的应用上有两种完全不同的成因，处理方式也不同：

| 成因 | `codesign -dv` 表现 | 能否用 `xattr` 修 |
| --- | --- | --- |
| ① 下载时被加了隔离属性（quarantine） | `Signature=adhoc`（有签名） | ✅ 能 |
| ② **`.app` 本身没有签名** | 报 `code object is not signed at all` | ❌ 不能 |

**v0.0.1 及更早的桌面包属于 ②** —— 打包时没有执行 `codesign`，bundle 里根本没有
`_CodeSignature/CodeResources`。macOS 校验 bundle 签名失败时，报的正是「已损坏」
（而不是「无法验证开发者」），此时 `xattr -dr com.apple.quarantine` 只能去掉隔离属性，
修不了「无签名」，所以你执行完命令依然打不开。

**v0.0.2 起的包已在 CI 里做 ad-hoc 签名**（`codesign --force --deep --sign -`），
属于情况 ①，`xattr` 就能直接解决：

```bash
# 方式 A：只对这一个 App 去掉隔离属性（推荐，最小影响）
xattr -dr com.apple.quarantine /Applications/Docker\ Panel.app

# 方式 B：系统设置里放行
# 「隐私与安全性」→ 底部找到被拦下的 Docker Panel →「仍要打开」
```

先自查是哪种情况（拿 v0.0.2 的包时应当看到 `Signature=adhoc`）：

```bash
codesign -dv --verbose=2 /Applications/Docker\ Panel.app   # 有输出 = 已签名；报 not signed = 包太旧
spctl -a -vv /Applications/Docker\ Panel.app               # 被拒是预期行为，属未公证
```

> 注意路径：从 zip 解压后如果应用还躺在「下载」文件夹里，上面的命令要指向真实路径；
> 用 v0.0.2 的 `.dmg` 安装则是拖进「应用程序」，路径就是 `/Applications/Docker Panel.app`。

**2）桌面端 / Web 页面能打开，但连不上局域网里的 Docker（192.168.x.x:2375 连接失败）**

macOS 14 (Sonoma) 起，「访问局域网」是**独立的隐私权限**，而不是跟着防火墙走的。表现很有迷惑性：

- 在终端里 `curl http://192.168.1.25:2375/version` 完全正常
- 面板里同一条地址却报连接错误，服务端日志是 `hyper legacy client: client error (Connect)`

原因是终端早就拿到过自己的局域网授权，而新下载的 App（以及它内嵌的服务进程）还是一个
「未授权的新应用」，所有出站到内网地址的连接会被系统在 socket 层拒掉。

处理步骤如下：

1. 打开 App 让它发起一次连接（失败也没关系，这是为了让系统登记这个应用）；
2. 打开「系统设置 → 隐私与安全性 → **本地网络**」，在列表里找到 **Docker Panel** 并打开开关；
3. **完全退出 App 再重新打开**（切到后台不算，权限只在进程启动时生效）。

**关键前提：应用必须有稳定签名，否则第 2 步的授权存不住。**

tccd（隐私权限数据库）是按**代码签名标识**记账的：无签名或每次构建 hash 都变的
应用，系统每次都当成陌生程序，你在列表里打开的开关会被当成历史上某个旧程序的记录，
新进程享受不到 —— 表现就是「明明已允许本地网络、终端也能直连，桌面端还是连不上」。
这正是 v0.0.1 桌面包的情况；v0.0.2 起改为 ad-hoc 签名后，标识稳定，授权才能生效。

如果列表里根本找不到 Docker Panel，通常是系统还没记录到这个应用，可尝试：

```bash
# 重置这条隐私记录的缓存，然后重新打开 App 触发一次授权弹窗
tccutil reset LocalNetwork 2>/dev/null || true
```

> 本项目已在 `desktop/src-tauri/Info.plist` 中声明 `NSLocalNetworkUsageDescription`，
> 系统才会弹出授权请求、应用才会出现在上面的列表里。用旧版本打出的包没有这条声明，
> 表现为「列表里没有它、连接永远失败」，升级到 v0.0.2 及以后的包即可。
>
> **单文件二进制（Web 版）同样受这条隐私权限约束**：它以命令行进程方式启动，出站到
> 局域网地址时走的是同一个 TCC 判定。终端里能连、`./docker-panel` 起在后台就有的连接失败，
> 多半是它还没有被授权——在「本地网络」列表里找到对应的终端/启动器（通过终端启动时
> 归属的是那个终端 App）并打开开关，或改为在终端前台直接运行并以该终端身份授权。
> 另外，从网上下载的**未签名二进制**首次运行会被 Gatekeeper 拦下，需 `xattr -d com.apple.quarantine`
> 后才能启动（tar.gz 里的文件同样带隔离属性），这与本地编译出的二进制行为不同。

**3）把面板跑在 Docker 里，却连不上宿主机的 Docker**

与上面无关，属于挂载/网络问题：确认 socket 已挂载（`-v /var/run/docker.sock:/var/run/docker.sock`），
或改用 `host.docker.internal` 这类宿主机别名（Linux 需 `--add-host=host.docker.internal:host-gateway`）。

---

## 配置项

全部通过环境变量配置：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DP_LISTEN` | `0.0.0.0:8787`（桌面端 `127.0.0.1:8787`） | 监听地址 |
| `DP_DATA_DIR` | `~/.local/share/docker-panel` | 数据目录（数据库、密钥、证书） |
| `DP_DATABASE_URL` | `sqlite://<data_dir>/panel.db?mode=rwc` | 数据库连接串 |
| `DP_SECRET` | 自动生成并持久化到 `data_dir/secret.key` | JWT 签名密钥，生产环境请显式设置 |
| `DP_ADMIN_PASSWORD` | 随机生成并打印日志 | 首次启动创建的管理员密码 |
| `DP_DOCKER_HOST` | `/var/run/docker.sock` | **仅首次启动的引导项**：数据库里一条集群都没有、且从未引导过时，插入一条候选记录。集群列表本身以 SQLite 为准，之后可在「集群管理」页增删改查；引导只发生一次（库里记 `_cluster_seeded` 标记），管理员把集群全部删掉后重启也不会被重新塞回来 |
| `DP_AUTO_DISCOVER` | `true` | 是否允许上面的引导行为。设为 `0` 时首次启动不预置任何集群，全部由管理员在「集群管理」页添加 |
| `DP_STATIC_DIR` | - | 指定前端目录（开发时热更新用），设置后优先于内嵌资源 |
| `DP_TRUST_PROXY` | `false` | 是否信任 `X-Forwarded-For` / `X-Real-IP`。**仅在置于可信反向代理之后时开启**，否则客户端可伪造来源 IP，使审计日志与登录限流失效 |
| `DP_TOKEN_TTL_HOURS` | `12` | 登录态有效期（小时） |
| `DP_FS_MAX_READ_MB` | `32` | 容器文件「预览/读取」的单次上限。预览要把内容整体读进内存再转成 JSON，超过则提示改用下载 |
| `DP_FS_MAX_TRANSFER_MB` | `64` | 容器文件「复制/移动/改名」能搬运的子树上限（这几种操作必须读出归档再重新打包上传，无法流式） |
| `DP_FS_MAX_DOWNLOAD_MB` | `4096` | 容器文件「下载」的流式转发上限，只是防跑飞的安全阀；下载本身是流式转发的，不占内存 |
| `DP_LOG` | `info,tower_http=warn` | 日志级别 |
| `DP_MODE` | `server` | `server` / `desktop` |

---

## 本地开发

```bash
# 终端 1：后端（:8787）
make dev-api

# 终端 2：前端（:5173，自动代理 /api 与 WebSocket 到 :8787）
make dev-web
```

前端开发时访问 `http://127.0.0.1:5173`，热更新生效；后端仍需重启。

### 无 Docker 环境下开发

仓库内置一个 Docker Engine API 模拟服务，覆盖容器/镜像/网络/卷/日志/stats/exec 终端等接口：

```bash
make mock         # 监听 127.0.0.1:2375
```

然后在面板「集群管理」页面添加 `TCP · 127.0.0.1:2375` 即可完整体验全部功能。

### 常用命令

```bash
make test     # Rust 单元 + 集成测试
make lint     # clippy + TypeScript 类型检查
make fmt      # rustfmt
make build    # 前端 + 后端完整构建
```

---

## 项目结构

```
docker-panel/
├── crates/
│   ├── panel/                  # 服务端库 + 二进制
│   │   ├── migrations/         # SQLite 迁移
│   │   ├── src/
│   │   │   ├── auth.rs         # 密码哈希 / JWT / RBAC
│   │   │   ├── config.rs       # 环境变量配置
│   │   │   ├── db.rs           # 连接池 / 迁移 / 种子数据
│   │   │   ├── docker/         # Docker 领域层 + stats 解析
│   │   │   ├── routes/         # HTTP / SSE / WebSocket 路由
│   │   │   ├── alerts.rs       # 告警判定引擎
│   │   │   ├── tasks.rs        # 后台采样与清理任务
│   │   │   └── assets.rs       # 内嵌静态资源 + SPA 回退
│   │   └── tests/              # 端到端 API 集成测试
│   └── mockdocker/             # Docker Engine API 模拟服务
├── web/                        # React + Vite + Ant Design 前端
│   ├── src/api/                # 请求客户端（含 SSE/WS 封装）
│   ├── src/components/         # 布局、图表、终端等
│   ├── src/pages/              # 各功能页面
│   └── src/styles/             # 主题与响应式样式
├── desktop/                    # Tauri 桌面端封装
├── docs/screenshots/           # README 用的页面截图（由脚本生成）
├── Dockerfile
├── docker-compose.yml
└── Makefile
```

---

## 三端适配策略

| 维度 | Web（≥1200px） | 平板（768–1199px） | H5（<768px） |
| --- | --- | --- | --- |
| 导航 | 左侧固定侧边栏 | 可折叠侧边栏 | 抽屉菜单 + 底部 Tab |
| 列表 | 表格 | **卡片列表** | 卡片列表 |
| 详情 | 独立页面（表格） | 独立页面（**卡片**） | 底部抽屉 + 独立页 |
| 图表 | 三列并排 | 单列 | 单列 |
| 终端 | 完整终端 | 完整终端 | 完整终端（高度随视口收缩） |
| 主题 | 顶栏「浅色/深色/跟随系统」下拉 | 同桌面 | 抽屉内三档单选 |

**为什么平板的列表也是卡片**：平板仍用桌面布局，但左侧 Sider 固定占 216px，
1024px 视口下内容区只剩 ~780px；六列的审计日志、五列的网卡表在这个宽度下
右侧列会**整列消失**（不是变成可滚动，而是压根看不见）。所以判定「表格该不该退化成卡片」
用的是**内容区可用宽度**而不是设备类型 —— `useBreakpoint()` 为此提供 `isCompact`（< 1200px），
表格退化点全部按它判断，而 H5 底栏、抽屉等真正与设备相关的部分仍按 `isMobile` 判断。

其余适配细节：
- 表格里的行内小按钮在窄屏下撑到 32px 高，分页器与行内链接补齐触摸命中区（触控目标 < 32px 易误触）；
  平板（768–1199px）同为触屏，同样适用这套命中区规则
- 容器详情终端在 H5 下高度取 `min(380px, calc(100vh - 320px))`，保证整块终端不被固定底栏压住
- 全部 17 个页面 × 15 个视口宽度（320~1920）纳入自动化审计，断言「无横向溢出」且「无需要横向滚动的表格」

实现方式是单套代码 + `Grid.useBreakpoint()` 条件渲染，而非多套产物，避免逻辑分叉。

---

## API 概览

所有接口以 `/api` 为前缀，除 `POST /api/auth/login`、`GET /api/health`、`GET /api/public/config` 外均需 `Authorization: Bearer <token>`。

> 例外：`DP_MODE=desktop` 时后端会跳过鉴权，直接以本地管理员身份处理请求
> （含 WebSocket / SSE 的 `?token=` 通道）。服务端模式不受影响。

| 分组 | 端点 |
| --- | --- |
| 认证 | `POST /auth/login` `POST /auth/logout` `GET /auth/me` `POST /auth/password` |
| 公开 | `GET /public/config`（站点名称/版本/默认主题/登录公告/是否桌面端，无需鉴权） |
| 概览 | `GET /overview` `GET /overview/trend` |
| 集群 | `GET/POST /hosts` `PUT/DELETE /hosts/:id` `POST /hosts/:id/test` |
| 容器 | `GET/POST /containers` `GET/DELETE /containers/:id` `POST /containers/:id/action` |
| | `GET /containers/:id/logs`（SSE） `GET /containers/:id/stats` `GET /containers/:id/processes` |
| | `GET /containers/:id/exec`（WebSocket） `GET /containers/:id/shells`（容器内 Shell 探测） |
| 镜像 | `GET /images` `GET /images/:id`（详情 + 分层历史 + `reconstructed` 反解析 Dockerfile） `GET /images/dockerfile`（构建原文） `DELETE /images/:id` `POST /images/pull`（后台任务，立即返回） `GET /images/pulls`（进度轮询） `POST /images/prune` |
| 网络 | `GET/POST /networks` `GET /networks/:id`（多段子网/选项/标签/接入容器） `DELETE /networks/:id` `POST /networks/prune` |
| 编排 | `GET /compose/projects`（含 `has_file`） `GET /compose/projects/:project/file` `POST /compose/validate` `POST /compose/up` `POST /compose/down` |
| 存储卷 | `GET/POST /volumes` `GET /volumes/:name`（driver_opts/标签） `DELETE /volumes/:name` `POST /volumes/prune` |
| 文件系统 | `GET/PUT /containers/:id/files` `GET /containers/:id/files/content` `GET /containers/:id/files/download` `POST /containers/:id/files/{mkdir,rename,delete,copy-move}` |
| 镜像构建 | `POST /build/context`（multipart 上传） `POST /build/dockerfile`（仅 Dockerfile 内容） `GET /build/contexts/:id` `GET /build/stream`（SSE，多集群） `GET /build/history` |
| 系统 | `GET /system/info` `GET /system/df` `GET /system/version` `GET /system/daemon`（当前生效值 + 草稿） `POST /system/daemon`（渲染 daemon.json / 存草稿） |
| 指标 | `GET /metrics` `POST /metrics`（手动采样） |
| 告警 | `GET/POST /alerts/rules` `PUT/DELETE /alerts/rules/:id` `GET /alerts/events` `GET/POST /alerts/channels` |
| 审计 | `GET /audit`（仅管理员） |
| 用户 | `GET/POST /users` `PUT/DELETE /users/:id`（仅管理员） |
| 设置 | `GET /settings` `PUT /settings`（含 `default_theme` / `login_notice`） |

### WebSocket 终端协议

客户端 → 服务端（JSON 文本帧）：

```json
{"type":"input","data":"ls -la\r"}
{"type":"resize","cols":120,"rows":30}
{"type":"ping"}
```

服务端 → 客户端：二进制帧为终端原始输出，文本帧为控制消息（`ready` / `pong` / `exit` / `error`）。

由于浏览器 WebSocket 无法自定义请求头，鉴权通过 `?token=<JWT>` 传递。

### 技能包（Skills）

面板内置一份技能包，服务端已编译进二进制，也能通过只读直连地址取用
（地址里的端口就是面板自己的端口，令牌代替登录态）：

| 端点 | 说明 |
| --- | --- |
| `GET /api/skills/access` | 当前直连地址 / 令牌 / 过期时间 / 文件清单（任意登录用户） |
| `POST /api/skills/access/refresh` | 重新生成令牌，旧链接立即失效（仅管理员） |
| `GET /skills/<token>/` | 技能包目录索引（HTML，可直接在浏览器打开） |
| `GET /skills/<token>/<相对路径>` | 单文件原文（`SKILL.md` / `references/*.md` / `cli/docker-panel.mjs`） |
| `GET /skills/<token>/docker-panel-skill.zip` | 整包下载 |

这些 `/skills/...` 路径**不经过登录态鉴权**，令牌本身就是凭据，因此不要贴到公开地方；
令牌默认 720 小时过期，刷新即换新。给别的机器 / 别的 Agent 分发时：

```bash
curl -fsSL "http://<面板>/skills/<令牌>/SKILL.md"
curl -fsSL "http://<面板>/skills/<令牌>/cli/docker-panel.mjs" -o docker-panel.mjs
curl -fsSL "http://<面板>/skills/<令牌>/docker-panel-skill.zip" -o skill.zip
```

CLI 用 Node.js 编写（>= 22，零依赖），用面板自己的 REST API 操作，覆盖容器的创建/启停/
日志/终端/文件、镜像拉取与构建、网络、存储卷、Compose、集群、指标告警、审计、用户与设置；
唯一**刻意不提供**的是「修改当前登录用户自己的密码」（需要在浏览器里操作）。
桌面端的内嵌服务只监听回环地址，所以那里的直连地址只有本机能访问。

---

## 安全说明

- 密码使用 **Argon2id** 哈希存储，永不出现在 API 响应中
- JWT 密钥未配置时自动生成并写入 `data_dir/secret.key`（权限 `0600`），保证重启后会话不失效
- 统一 RBAC 校验：写操作需 `operator`，管理操作（用户/集群/告警/设置）需 `admin`
- 关键防护：管理员不能删除或禁用自己，系统始终保留至少一名可用管理员
- 设置项使用键白名单，端口/镜像名/主机地址均有格式校验
- 容器名、镜像名等参数不做 shell 拼接，全部走 Docker API
- **登录限流**：同一「账号 + 来源 IP」在 5 分钟内累计 5 次失败后返回 `429`，成功后计数清零；
  限流在密码校验之前拦截，避免 Argon2 计算被刷满
- **终端 shell 白名单**：`/api/containers/{id}/exec` 的 `shell` 参数仅接受
  `/bin/sh`、`/bin/bash`、`/bin/ash`、`/bin/zsh`、`/usr/bin/sh`、`/usr/bin/bash`，
  非法值在 WebSocket 握手前直接返回 `400`，不会启动任何进程
- **审计日志记录来源 IP**，默认不信任 `X-Forwarded-For`（需显式开启 `DP_TRUST_PROXY`）
- 终端会话需要 `operator` 及以上权限，每次开启都会写入审计日志（含所选 shell）

---

## 测试

```bash
make test        # 单元测试 + 集成测试（无需 Docker 守护进程）
cargo clippy --workspace --all-targets   # 静态检查
# 浏览器回归（需先启动面板与 mock 引擎，并确保已安装 chromium）
make mock & npm --prefix web run e2e -- http://127.0.0.1:8787 <管理员密码>
# 响应式审计（17 页 × 15 宽度，查横向溢出 + 可用性）
node web/e2e/audit_responsive.mjs http://127.0.0.1:8787 <管理员密码>
```

- 单元测试覆盖 cgroup v1/v2 解析、指标归一化、角色权限、镜像名规范化、
  告警持续时间/冷却状态机、登录限流、客户端 IP 解析、shell 白名单等
- 集成测试通过真实 HTTP 请求覆盖鉴权、RBAC、防自删、参数校验、设置白名单、
  审计分页、集群更新失败不落库、集群可删至 0 台并在重启后保持为空、关闭引导发现不造集群等行为
- 第四轮修复回归（`web/e2e/_verify_round4.mjs`）覆盖：后台拉取任务能在顶栏看到并跨页存活、
  daemon.json 生成/保存/复制、容器详情「标签 / 系统与资源 / 高级」三个 Tab 有真实内容、
  日志选项整串粘贴经接口落到 Docker 时确实被拆成 `max-size` + `max-file`
- 第三轮修复回归（`web/e2e/_verify_round3.mjs`）逐 Tab 量弹窗 `scrollWidth/clientWidth`
  （断言无横向滚动条）、集群页 CPU/内存（含「已用 / 总量」字节数）、只填 Dockerfile 内容
  的完整构建链路、镜像详情预览/复制 Dockerfile（含剪贴板断言），以及镜像栏
  「选已有镜像后仍可改成自定义名字」
- 浏览器回归（`web/e2e/regress.mjs`）在真实 Chromium 中验证登录、设置持久化、
  终端 shell 白名单（非法值 400 / 合法值 101）、集群增删与监控字段、
  H5 底栏不遮挡内容，以及桌面、H5、平板三档布局
- 响应式审计（`web/e2e/audit_responsive.mjs` / `audit_usability.mjs`）逐页逐宽度
  检查横向溢出、表格是否被裁列、弹窗是否超出视口、触摸目标是否过小；
  `verify_responsive.mjs` 则断言窄屏下宽表格确实退化成卡片（而不是靠横向滚动藏列）
- 容器文件系统回归（`web/e2e/verify_files.mjs`）断言列目录走 exec（毫秒级、
  条目数与权限位正确、没有假条目）、下载是流式的（单文件原样、目录 gzip、
  带 `Content-Length`），以及不存在路径返回 404 而不是 502。脚本按当前默认
  集群自适应挑选运行中容器，也可用第 4 个参数显式指定 `hostId`

### 重新生成 README 截图

本文档里的图都由脚本生成，数据来自 mock 引擎（不会脱出真实集群信息）：

```bash
make mock &                                    # 或已有 mock 在 :2375
node web/e2e/readme_shots.mjs http://127.0.0.1:8787 <管理员密码>
```

输出到 `docs/screenshots/`（JPEG，固定视口，合计约 1 MB）。改了界面后重跑一次即可。
逐页长截图（供人工核对排布）用另一个脚本：`node web/e2e/shots.mjs <url> <password> <width> <outdir>`。

---

## 许可

MIT
