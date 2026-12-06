//! 最小可用的 Docker Engine API 模拟服务。
//!
//! 目的：在没有 Docker 守护进程的开发/测试环境中，验证面板的完整链路
//! （容器列表、启停、日志流、stats、exec 终端、镜像/网络/卷、system 信息）。
//!
//! 用法：`cargo run -p mockdocker -- --listen 127.0.0.1:2375`

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures::StreamExt;
use serde_json::{json, Value};

#[derive(Clone)]
struct MockState {
    containers: Arc<Mutex<Vec<MockContainer>>>,
    /// 运行时创建的网络（网络创建接口会追加到这里，列表接口统一返回）
    networks: Arc<Mutex<Vec<Value>>>,
    /// 运行时创建的卷（创建接口带 driver_opts/labels，创建后必须能 inspect 回来）
    volumes: Arc<Mutex<Vec<Value>>>,
    /// exec id → (容器 ID, 创建时的 Cmd)
    /// `start` 需要知道是哪个容器（决定镜像→可用 shell）以及在跑什么（探测 vs 交互）
    execs: Arc<Mutex<HashMap<String, ExecRecord>>>,
    /// exec id → 退出状态（只有真正执行过的才有）
    exec_outcomes: Arc<Mutex<HashMap<String, ExecOutcome>>>,
    /// 容器 ID → 内存文件系统（路径 → 节点）
    /// 真实 Docker 的 /archive 读的是容器内真实文件；mock 用内存树模拟，
    /// 这样浏览/编辑/下载/改名都能端到端跑通。
    files: Arc<Mutex<HashMap<String, FsTree>>>,
    /// 通过 POST /build 构建出来的镜像（inspect 形态）。
    /// 真实 Docker 构建完会落进本地镜像库，列表里立刻能看到；mock 必须同样有效，
    /// 否则「构建成功后去镜像页找新镜像」这条最关键的链路就是假的。
    built_images: Arc<Mutex<Vec<Value>>>,
}

/// mock 的文件系统：扁平存路径，目录用结尾斜杠区分。
/// 用 BTreeMap 保证遍历顺序稳定，便于测试断言。
type FsTree = std::collections::BTreeMap<String, FsNode>;

#[derive(Clone, Debug)]
struct FsNode {
    is_dir: bool,
    data: Vec<u8>,
    mode: u32,
    mtime: i64,
}

/// 一条 exec 记录：(所属容器 ID, 创建时请求的 Cmd)
type ExecRecord = (String, Vec<String>);

/// exec 的退出状态（面板删除文件后会用 inspect 判断 rm 是否成功）
#[derive(Default)]
struct ExecOutcome {
    exit_code: i64,
    running: bool,
}

#[derive(Clone)]
struct MockContainer {
    id: String,
    name: String,
    image: String,
    state: String,
    running: Arc<AtomicBool>,
    created: u64,
    cmd: Vec<String>,
    /// 容器标签（compose 创建的容器带 com.docker.compose.project/service）
    labels: HashMap<String, String>,
    /// 端口映射 "宿主:容器/proto"，用于展示
    ports: Vec<String>,
    /// 挂载的具名卷（用于「在用卷不能删」的校验与保真）
    volumes: Vec<String>,
    /// 创建时提交的原始请求体（Config + HostConfig）。
    /// inspect 要回放它，否则「创建 → 编辑」这条路径在 mock 上永远回填不出
    /// privileged / sysctl / 静态 IP 等新字段，前端看起来像没生效。
    spec: Option<Value>,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn seed() -> MockState {
    let mk = |id: &str, name: &str, image: &str, state: &str| MockContainer {
        id: id.to_string(),
        name: name.to_string(),
        image: image.to_string(),
        state: state.to_string(),
        running: Arc::new(AtomicBool::new(state == "running")),
        created: now() - 3600,
        cmd: vec!["/bin/sh".into()],
        labels: HashMap::new(),
        ports: Vec::new(),
        volumes: Vec::new(),
        spec: None,
    };

    MockState {
        containers: Arc::new(Mutex::new(vec![
            mk(
                "a1b2c3d4e5f6a7b8c9d0e1f2",
                "web-frontend",
                "nginx:1.25-alpine",
                "running",
            ),
            mk(
                "b2c3d4e5f6a7b8c9d0e1f2a3",
                "api-server",
                "rust:1.82-slim",
                "running",
            ),
            mk(
                "c3d4e5f6a7b8c9d0e1f2a3b4",
                "postgres",
                "postgres:16",
                "exited",
            ),
            mk(
                "d4e5f6a7b8c9d0e1f2a3b4c5",
                "redis-cache",
                "redis:7-alpine",
                "paused",
            ),
        ])),
        networks: Arc::new(Mutex::new(Vec::new())),
        volumes: Arc::new(Mutex::new(volume_list())),
        execs: Arc::new(Mutex::new(HashMap::new())),
        exec_outcomes: Arc::new(Mutex::new(HashMap::new())),
        files: Arc::new(Mutex::new(seed_files())),
        built_images: Arc::new(Mutex::new(Vec::new())),
    }
}

/// 给每个容器一份像样的演示文件系统（路径都必须以 / 开头，目录以 / 结尾）。
fn seed_files() -> HashMap<String, FsTree> {
    let mut all: HashMap<String, FsTree> = HashMap::new();
    let mut mk = |id: &str, entries: Vec<(&str, Option<&str>)>| {
        let mut tree: FsTree = FsTree::new();
        for (path, content) in entries {
            match content {
                Some(c) => {
                    tree.insert(
                        path.to_string(),
                        FsNode {
                            is_dir: false,
                            data: c.as_bytes().to_vec(),
                            mode: 0o644,
                            mtime: now() as i64 - 3600,
                        },
                    );
                }
                None => {
                    tree.insert(
                        path.to_string(),
                        FsNode {
                            is_dir: true,
                            data: Vec::new(),
                            mode: 0o755,
                            mtime: now() as i64 - 3600,
                        },
                    );
                }
            }
        }
        all.insert(id.to_string(), tree);
    };

    // nginx：典型静态站点布局 + 配置
    mk(
        "a1b2c3d4e5f6a7b8c9d0e1f2",
        vec![
            ("/app/", None),
            (
                "/app/index.html",
                Some("<!doctype html>\n<title>Demo</title>\n<h1>hello</h1>\n"),
            ),
            ("/app/assets/", None),
            (
                "/app/assets/app.css",
                Some("body { font-family: sans-serif; }\n"),
            ),
            (
                "/app/assets/logo.svg",
                Some(
                    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>\n",
                ),
            ),
            ("/app/config/", None),
            (
                "/app/config/nginx.conf",
                Some("server {\n  listen 80;\n  root /app;\n}\n"),
            ),
            ("/app/notes.txt", Some("部署说明\n1. 改配置\n2. 重启容器\n")),
            ("/app/photo.bin", Some("\u{0}\u{1}\u{2}binary")),
        ],
    );
    // rust：源码 + Cargo 文件
    mk(
        "b2c3d4e5f6a7b8c9d0e1f2a3",
        vec![
            ("/app/", None),
            (
                "/app/Cargo.toml",
                Some("[package]\nname = \"demo\"\nversion = \"0.1.0\"\n"),
            ),
            ("/app/src/", None),
            (
                "/app/src/main.rs",
                Some("fn main() {\n    println!(\"hi\");\n}\n"),
            ),
            ("/app/logs/", None),
            ("/app/logs/app.log", Some("INFO started\nWARN slow\n")),
        ],
    );
    // postgres：数据目录
    mk(
        "c3d4e5f6a7b8c9d0e1f2a3b4",
        vec![
            ("/var/lib/postgresql/data/", None),
            ("/var/lib/postgresql/data/PG_VERSION", Some("16\n")),
        ],
    );
    mk(
        "d4e5f6a7b8c9d0e1f2a3b4c5",
        vec![("/data/", None), ("/data/dump.rdb", Some("REDIS0011"))],
    );
    all
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_target(false)
        .init();

    let listen = std::env::args()
        .skip_while(|a| a != "--listen")
        .nth(1)
        .or_else(|| std::env::var("MOCK_LISTEN").ok())
        .unwrap_or_else(|| "127.0.0.1:2375".to_string());

    let state = seed();
    let app = router(state);

    let listener = tokio::net::TcpListener::bind(&listen).await?;
    tracing::info!("mock docker engine listening on {listen}");
    axum::serve(listener, app).await?;
    Ok(())
}

fn router(state: MockState) -> Router {
    Router::new()
        .route("/_ping", get(ping))
        .route("/version", get(version))
        .route("/info", get(info))
        .route("/system/df", get(df))
        .route("/containers/json", get(list_containers))
        .route("/containers/create", post(create_container))
        .route("/containers/{id}/json", get(inspect_container))
        .route("/containers/{id}/start", post(start_container))
        .route("/containers/{id}/stop", post(stop_container))
        .route("/containers/{id}/restart", post(restart_container))
        .route("/containers/{id}/pause", post(pause_container))
        .route("/containers/{id}/unpause", post(unpause_container))
        .route("/containers/{id}/kill", post(kill_container))
        .route("/containers/{id}/rename", post(rename_container))
        .route("/containers/{id}", axum::routing::delete(remove_container))
        .route("/containers/{id}/logs", get(logs))
        .route("/containers/{id}/stats", get(stats))
        .route("/containers/{id}/top", get(top))
        .route("/containers/{id}/exec", post(create_exec))
        .route(
            "/containers/{id}/archive",
            get(get_archive).put(put_archive).head(head_archive),
        )
        .route("/exec/{id}/start", post(start_exec))
        .route("/exec/{id}/json", get(inspect_exec))
        .route("/exec/{id}/resize", post(resize_exec))
        .route("/images/json", get(list_images))
        .route("/images/create", post(create_image))
        .route("/build", post(build_image))
        .route("/images/prune", post(prune_images))
        // 镜像名可以带斜杠（`nginx:1.25-alpine`、`docker.1ms.run/library/redis:7`），
        // 用 `{*name}` 通配整段。用 `{id}` 的话 `/images/foo/bar:1/json` 匹配不上，
        // 而真实 Docker 是接受的 —— 这会让面板的 ensure_image 在 mock 上误判「镜像不存在」。
        .route(
            "/images/{*name}",
            get(inspect_image_or_history).delete(remove_image),
        )
        .route("/networks", get(list_networks))
        .route("/networks/create", post(create_network))
        .route("/networks/prune", post(prune_networks))
        .route(
            "/networks/{id}",
            get(inspect_network).delete(remove_network),
        )
        .route("/volumes", get(list_volumes))
        .route("/volumes/create", post(create_volume))
        .route("/volumes/prune", post(prune_volumes))
        .route("/volumes/{name}", get(inspect_volume).delete(remove_volume))
        .with_state(state)
}

// ---------- 基础端点 ----------

async fn ping() -> &'static str {
    "OK"
}

async fn version() -> Json<Value> {
    Json(json!({
        "Version": "27.3.1",
        "ApiVersion": "1.45",
        "MinAPIVersion": "1.24",
        "Os": "linux",
        "Arch": "amd64",
        "KernelVersion": "6.17.0-mock",
        "GoVersion": "go1.23.0",
        "GitCommit": "mock",
        "BuildTime": "2024-11-01T00:00:00Z"
    }))
}

async fn info(State(st): State<MockState>) -> Json<Value> {
    let list = st.containers.lock().unwrap();
    let running = list
        .iter()
        .filter(|c| c.running.load(Ordering::Relaxed))
        .count() as i64;
    Json(json!({
        "ID": "MOCK:DAEMON:ID",
        "Name": "mock-docker",
        "ServerVersion": "27.3.1",
        "OperatingSystem": "Mock Linux",
        "OSType": "linux",
        "Architecture": "x86_64",
        "NCPU": 8,
        "MemTotal": 16 * 1024 * 1024 * 1024_i64,
        "Containers": list.len() as i64,
        "ContainersRunning": running,
        "ContainersPaused": list.iter().filter(|c| c.state == "paused").count() as i64,
        "ContainersStopped": list.len() as i64 - running,
        "Images": image_count(&st),
        "Driver": "overlay2",
        "LoggingDriver": "json-file",
        "CgroupVersion": "2",
        "KernelVersion": "6.17.0-mock",
        // 守护进程级配置：面板的「daemon.json」卡片靠这些字段展示「当前生效值」，
        // mock 不给的话那一片永远是空的，看起来像接口没实现。
        "DockerRootDir": "/var/lib/docker",
        "HttpProxy": "http://10.0.0.2:7890",
        "HttpsProxy": "http://10.0.0.2:7890",
        "NoProxy": "localhost,127.0.0.1,.local",
        "LiveRestoreEnabled": true,
        "RegistryConfig": {
            "Mirrors": ["https://docker.1ms.run"],
            "IndexConfigs": {}
        }
    }))
}

async fn df(State(st): State<MockState>) -> Json<Value> {
    let list = st.containers.lock().unwrap();
    Json(json!({
        "LayersSize": 1_234_567_890_i64,
        "Images": all_images(&st),
        "Containers": list.iter().map(|c| json!({
            "Id": c.id,
            "Names": [format!("/{}", c.name)],
            "Image": c.image,
            "State": c.state,
            "SizeRw": 1024,
            "SizeRootFs": 2048
        })).collect::<Vec<_>>(),
        "Volumes": volume_list(),
        "BuildCache": []
    }))
}

// ---------- 容器 ----------

/// 容器标签：默认演示标签 + 容器自身的标签（compose 项目/服务标签等）
fn labels_value(c: &MockContainer) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("com.example.role".into(), Value::String(c.name.clone()));
    map.insert("maintainer".into(), Value::String("mock".into()));
    for (k, v) in &c.labels {
        map.insert(k.clone(), Value::String(v.clone()));
    }
    Value::Object(map)
}

fn container_json(c: &MockContainer) -> Value {
    let running = c.running.load(Ordering::Relaxed);
    // compose 创建的容器带真实端口；内置演示容器按角色给出固定端口
    let ports = if !c.ports.is_empty() {
        let list: Vec<Value> = c
            .ports
            .iter()
            .map(|p| {
                let (host, container_proto) = p.split_once(':').unwrap_or(("", p.as_str()));
                let (container, proto) = container_proto
                    .split_once('/')
                    .unwrap_or((container_proto, "tcp"));
                json!({
                    "IP": "0.0.0.0",
                    "PrivatePort": container.parse::<u16>().unwrap_or(0),
                    "PublicPort": host.parse::<u16>().ok(),
                    "Type": proto,
                })
            })
            .collect();
        Value::Array(list)
    } else {
        match c.name.as_str() {
            "web-frontend" => json!([
                { "IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp" },
                { "IP": "::", "PrivatePort": 443, "PublicPort": 8443, "Type": "tcp" }
            ]),
            "api-server" => json!([
                { "IP": "0.0.0.0", "PrivatePort": 3000, "PublicPort": 3000, "Type": "tcp" }
            ]),
            "postgres" => json!([
                { "IP": "127.0.0.1", "PrivatePort": 5432, "PublicPort": 5432, "Type": "tcp" }
            ]),
            "redis-cache" => json!([
                { "IP": "127.0.0.1", "PrivatePort": 6379, "PublicPort": 6379, "Type": "tcp" }
            ]),
            _ => json!([]),
        }
    };
    // 每台容器接入不同的网络与 IP，便于验证列表/详情的 IP 与网卡信息
    let networks = container_networks(c);
    json!({
        "Id": c.id,
        "Names": [format!("/{}", c.name)],
        "Image": c.image,
        "ImageID": "sha256:abcdef1234567890",
        "Command": c.cmd.join(" "),
        "Created": c.created,
        "State": if running { "running" } else { &c.state },
        "Status": if running { "Up 2 hours" } else { "Exited (0) 1 hours ago" },
        "Ports": ports,
        "Labels": labels_value(c),
        "HostConfig": { "NetworkMode": "app-net" },
        "NetworkSettings": { "Networks": networks },
        "Mounts": []
    })
}

async fn list_containers(
    State(st): State<MockState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let show_all = q
        .get("all")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);
    // Docker 的 filters 用 JSON 编码：{"label":["a=b"]} 或 {"label":["k"]}
    let label_filters: Vec<String> = q
        .get("filters")
        .and_then(|f| serde_json::from_str::<Value>(f).ok())
        .and_then(|v| v.get("label").cloned())
        .and_then(|l| l.as_array().cloned())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let list = st.containers.lock().unwrap();
    let items: Vec<Value> = list
        .iter()
        .filter(|c| show_all || c.running.load(Ordering::Relaxed))
        .filter(|c| {
            label_filters.iter().all(|f| match f.split_once('=') {
                Some((k, v)) => c.labels.get(k).map(|x| x == v).unwrap_or(false),
                None => c.labels.contains_key(f.as_str()),
            })
        })
        .map(container_json)
        .collect();
    Json(Value::Array(items))
}

async fn create_container(
    State(st): State<MockState>,
    Query(q): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> Response {
    let name = q
        .get("name")
        .cloned()
        .unwrap_or_else(|| format!("mock-{}", now() % 100000));
    let image = body
        .get("Image")
        .and_then(|v| v.as_str())
        .unwrap_or("busybox")
        .to_string();
    let cmd: Vec<String> = body
        .get("Cmd")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    // 同一秒内同名容器重建（编辑=停旧起新）必须拿到不同 ID，
    // 否则本函数创建的新容器会与旧容器撞 ID，随后的「删除旧容器」把两个都删掉。
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let id = format!(
        "{:032x}",
        (now() * 1_000_000) + ((name.len() as u64 * 1000) + seq % 1000)
    );

    let labels: HashMap<String, String> = body
        .get("Labels")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();

    // HostConfig.PortBindings: { "80/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "8080" }] }
    let mut ports = Vec::new();
    if let Some(bindings) = body
        .get("HostConfig")
        .and_then(|h| h.get("PortBindings"))
        .and_then(|v| v.as_object())
    {
        for (key, list) in bindings {
            let container_port = key.split('/').next().unwrap_or_default();
            let proto = key.split('/').nth(1).unwrap_or("tcp");
            if let Some(host_port) = list
                .as_array()
                .and_then(|a| a.first())
                .and_then(|b| b.get("HostPort"))
                .and_then(|v| v.as_str())
            {
                ports.push(format!("{host_port}:{container_port}/{proto}"));
            } else {
                ports.push(format!("{container_port}/{proto}"));
            }
        }
    }

    // 记录挂载的具名卷：删除卷时要拒绝「仍被容器引用」的卷（与真实 Docker 一致）
    let volumes: Vec<String> = body
        .get("HostConfig")
        .and_then(|h| h.get("Binds"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str())
                // "volname:/path" → "volname"；匿名卷/绑定挂载（含 / 开头的路径）忽略
                .filter_map(|b| b.split(':').next())
                .filter(|src| !src.starts_with('/'))
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    st.containers.lock().unwrap().push(MockContainer {
        id: id.clone(),
        name,
        image,
        state: "created".into(),
        running: Arc::new(AtomicBool::new(false)),
        created: now(),
        cmd,
        labels,
        ports,
        volumes,
        spec: Some(body),
    });

    (
        StatusCode::CREATED,
        Json(json!({ "Id": id, "Warnings": [] })),
    )
        .into_response()
}

fn find_container(st: &MockState, id: &str) -> Option<MockContainer> {
    st.containers
        .lock()
        .unwrap()
        .iter()
        .find(|c| c.id == id || c.name == id || c.id.starts_with(id))
        .cloned()
}

fn not_found(id: &str) -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "message": format!("No such container: {id}") })),
    )
        .into_response()
}

/// 容器接入的每个网络的详细端点（NetworkSettings.Networks 的形状）。
///
/// 抽成独立函数是因为「删网络前要判断还有没有容器在用」也要用同一份真相：
/// 两处各写一遍 match 迟早会漂移，然后 mock 就自相矛盾了。
fn container_networks(c: &MockContainer) -> Value {
    // 创建时接了网络的容器：优先按创建参数回放，否则回落到角色固定的演示数据。
    // 不回放会让 mock 上新容器「没有 IP」，列表页 IP 列为空 —— 与真实 Docker 不符。
    if let Some(spec) = &c.spec {
        if let Some(endpoints) = spec
            .get("NetworkingConfig")
            .and_then(|n| n.get("EndpointsConfig"))
            .and_then(|v| v.as_object())
        {
            if !endpoints.is_empty() {
                let mut map = serde_json::Map::new();
                for (i, (name, ep)) in endpoints.iter().enumerate() {
                    let ipam = ep.get("IPAMConfig").cloned().unwrap_or_else(|| json!({}));
                    let ip = ipam
                        .get("IPv4Address")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| format!("172.20.0.{}", 20 + i));
                    // IPAMConfig 只在创建时显式指定了静态地址才存在，
                    // 与真实 Docker 一致 —— 前端靠它区分「静态 IP」和「自动分配的地址」。
                    let ipam_config =
                        if ipam.get("IPv4Address").is_some() || ipam.get("IPv6Address").is_some() {
                            ipam.clone()
                        } else {
                            Value::Null
                        };
                    map.insert(
                        name.clone(),
                        json!({
                            "NetworkID": format!("net-{name}"),
                            "IPAddress": ip,
                            "IPPrefixLen": 24,
                            "Gateway": "172.20.0.1",
                            "MacAddress": "02:42:ac:14:00:63",
                            "Aliases": ep.get("Aliases").cloned().unwrap_or_else(|| json!([])),
                            "IPAMConfig": ipam_config
                        }),
                    );
                }
                return Value::Object(map);
            }
        }
        if let Some(mode) = spec
            .get("HostConfig")
            .and_then(|h| h.get("NetworkMode"))
            .and_then(|v| v.as_str())
        {
            if mode == "bridge" || mode == "none" || mode == "host" {
                return json!({});
            }
            if !mode.is_empty() {
                return json!({
                    mode: { "NetworkID": format!("net-{mode}"), "IPAddress": "172.20.0.66", "IPPrefixLen": 24, "Gateway": "172.20.0.1", "MacAddress": "02:42:ac:14:00:63", "Aliases": [] }
                });
            }
        }
    }
    match c.name.as_str() {
        "web-frontend" => json!({
            "app-net": { "IPAddress": "172.20.0.11", "IPPrefixLen": 16, "Gateway": "172.20.0.1", "MacAddress": "02:42:ac:14:00:0b", "Aliases": ["web", "frontend"] }
        }),
        "api-server" => json!({
            "app-net": { "IPAddress": "172.20.0.12", "IPPrefixLen": 16, "Gateway": "172.20.0.1", "MacAddress": "02:42:ac:14:00:0c", "Aliases": ["api"] }
        }),
        "postgres" => json!({
            "app-net": { "IPAddress": "172.20.0.13", "IPPrefixLen": 16, "Gateway": "172.20.0.1", "MacAddress": "02:42:ac:14:00:0d", "Aliases": ["db"] }
        }),
        "redis-cache" => json!({
            "bridge": { "IPAddress": "172.17.0.4", "IPPrefixLen": 16, "Gateway": "172.17.0.1", "MacAddress": "02:42:ac:11:00:04", "Aliases": [] }
        }),
        _ => json!({}),
    }
}

/// 容器接入的网络名列表（用于「在用网络不可删」的校验）。
fn container_network_names(c: &MockContainer) -> Vec<String> {
    container_networks(c)
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default()
}

/// inspect 的 `Config`：演示容器用固定值，真实创建过的容器回放创建时提交的请求体。
///
/// 只回放「创建时确实带了」的字段 —— Docker 的 inspect 也是这个语义，
/// 不存在的键表示用镜像默认值。这样前端 fromInspect 才能区分
/// 「用户没开特权」和「mock 忘了记录」。
fn inspect_config(c: &MockContainer) -> Value {
    let mut base = json!({
        "Image": c.image,
        "Cmd": c.cmd,
        "Env": ["PATH=/usr/local/bin:/usr/bin:/bin"],
        // 必须带上容器真实 labels：compose 创建的容器靠
        // com.docker.compose.project 才能在详情页显示 compose 栏目
        "Labels": labels_value(c)
    });
    if let Some(spec) = &c.spec {
        if let Some(env) = spec.get("Env") {
            base["Env"] = env.clone();
        }
        copy_fields(
            base.as_object_mut().unwrap(),
            spec,
            &[
                "Entrypoint",
                "Hostname",
                "User",
                "WorkingDir",
                "Tty",
                "OpenStdin",
                "ExposedPorts",
            ],
        );
    }
    base
}

/// inspect 的 `HostConfig`：同上，回放创建时提交的资源 / 系统参数。
fn inspect_host_config(c: &MockContainer) -> Value {
    let mut base = json!({
        // 与 Networks 里实际接入的网络保持一致，避免详情页自相矛盾
        "NetworkMode": if c.name == "redis-cache" { "bridge" } else { "app-net" },
        "RestartPolicy": { "Name": "unless-stopped", "MaximumRetryCount": 0 }
    });
    if let Some(host) = c.spec.as_ref().and_then(|s| s.get("HostConfig")) {
        copy_fields(
            base.as_object_mut().unwrap(),
            host,
            &[
                "PortBindings",
                "Binds",
                "Memory",
                "MemoryReservation",
                "MemorySwap",
                "NanoCpus",
                "CpuShares",
                "CpusetCpus",
                "PidsLimit",
                "ShmSize",
                "Privileged",
                "ReadonlyRootfs",
                "AutoRemove",
                "CapAdd",
                "CapDrop",
                "SecurityOpt",
                "Dns",
                "ExtraHosts",
                "Sysctls",
                "Tmpfs",
                "Devices",
                "Ulimits",
                "LogConfig",
                "NetworkMode",
                "RestartPolicy",
            ],
        );
    }
    base
}

/// 把 `spec` 里出现过的键覆盖到目标对象上（null 视为未设置）。
fn copy_fields(dst: &mut serde_json::Map<String, Value>, spec: &Value, keys: &[&str]) {
    for key in keys {
        if let Some(v) = spec.get(*key) {
            if !v.is_null() {
                dst.insert((*key).to_string(), v.clone());
            }
        }
    }
}

/// inspect 的 `NetworkSettings`。
///
/// 创建时指定了静态 IP / 别名 / 端口映射的容器必须原样回放，
/// 否则前端「编辑」回填出来的 IP 和端口会与真实创建参数对不上 ——
/// 用户一保存就等于把静态 IP 悄悄丢了。
fn inspect_network_settings(c: &MockContainer) -> Value {
    // 端口与网卡都从创建参数回放：不回放会让「创建 → 编辑」在 mock 上
    // 丢掉端口映射与静态 IP，前端看起来像保存没生效。
    // 没有创建参数的内置演示容器沿用固定端口映射（详情页「端口映射」区块要有内容，
    // 否则页面高度变化会让 H5 的吸顶 Tabs 落到底栏下面）。
    let ports = match c.spec.as_ref() {
        Some(spec) => spec
            .get("HostConfig")
            .and_then(|h| h.get("PortBindings"))
            .cloned()
            .unwrap_or_else(|| json!({})),
        None => json!({
            "80/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "8080" }],
            "443/tcp": [{ "HostIp": "::", "HostPort": "8443" }]
        }),
    };
    let networks = container_networks(c);
    let first_ip = networks
        .as_object()
        .and_then(|m| {
            m.values()
                .find_map(|v| v.get("IPAddress").and_then(|i| i.as_str()))
        })
        .unwrap_or_default()
        .to_string();

    json!({
        "IPAddress": first_ip,
        "Ports": ports,
        "Networks": networks
    })
}

/// inspect 的 `Mounts`：绑定挂载 / 卷要能在详情页和编辑回填里看到。
fn inspect_mounts(c: &MockContainer) -> Value {
    let Some(binds) = c
        .spec
        .as_ref()
        .and_then(|s| s.get("HostConfig"))
        .and_then(|h| h.get("Binds"))
        .and_then(|v| v.as_array())
    else {
        return json!([]);
    };
    Value::Array(
        binds
            .iter()
            .filter_map(|b| b.as_str())
            .map(|b| {
                let mut parts = b.split(':');
                let src = parts.next().unwrap_or_default();
                let dst = parts.next().unwrap_or_default();
                let mode = parts.next().unwrap_or("rw");
                json!({
                    "Type": if src.starts_with('/') { "bind" } else { "volume" },
                    "Name": if src.starts_with('/') { Value::Null } else { Value::String(src.to_string()) },
                    "Source": src,
                    "Destination": dst,
                    "Mode": mode,
                    "RW": !mode.split(',').any(|m| m == "ro"),
                })
            })
            .collect(),
    )
}

async fn inspect_container(State(st): State<MockState>, Path(id): Path<String>) -> Response {
    match find_container(&st, &id) {
        Some(c) => {
            let running = c.running.load(Ordering::Relaxed);
            Json(json!({
                "Id": c.id,
                "Name": format!("/{}", c.name),
                "Created": "2024-01-01T00:00:00Z",
                "State": {
                    "Status": if running { "running" } else { &c.state },
                    "Running": running,
                    "Paused": c.state == "paused",
                    "Restarting": false,
                    "OOMKilled": false,
                    "Dead": false,
                    "Pid": if running { 1234 } else { 0 },
                    "ExitCode": 0,
                    "StartedAt": "2024-01-01T00:00:00Z",
                    "FinishedAt": "0001-01-01T00:00:00Z"
                },
                "Image": "sha256:abcdef1234567890",
                "Config": inspect_config(&c),
                "HostConfig": inspect_host_config(&c),
                "NetworkSettings": inspect_network_settings(&c),
                "Mounts": inspect_mounts(&c)
            }))
            .into_response()
        }
        None => not_found(&id),
    }
}

macro_rules! state_action {
    ($name:ident, $state:expr, $running:expr) => {
        async fn $name(State(st): State<MockState>, Path(id): Path<String>) -> Response {
            let mut list = st.containers.lock().unwrap();
            if let Some(c) = list.iter_mut().find(|c| c.id == id || c.name == id) {
                c.state = $state.to_string();
                c.running.store($running, Ordering::Relaxed);
                StatusCode::NO_CONTENT.into_response()
            } else {
                not_found(&id)
            }
        }
    };
}

state_action!(start_container, "running", true);
state_action!(stop_container, "exited", false);
state_action!(restart_container, "running", true);
state_action!(pause_container, "paused", false);
state_action!(unpause_container, "running", true);
state_action!(kill_container, "exited", false);

/// 改名：编辑容器是「停旧起新」，旧容器必须先腾出名字，否则 create 会撞名。
/// mock 缺这个端点时 rebuild 会直接卡在第一步（真实 Docker 有）。
async fn rename_container(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(new_name) = q.get("name").cloned().filter(|n| !n.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "message": "name is required" })),
        )
            .into_response();
    };
    let mut list = st.containers.lock().unwrap();
    if list
        .iter()
        .any(|c| c.name == new_name && c.id != id && c.name != id)
    {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "message": format!("name {new_name} is already in use") })),
        )
            .into_response();
    }
    match list.iter_mut().find(|c| c.id == id || c.name == id) {
        Some(c) => {
            c.name = new_name;
            StatusCode::NO_CONTENT.into_response()
        }
        None => not_found(&id),
    }
}

async fn remove_container(State(st): State<MockState>, Path(id): Path<String>) -> Response {
    let mut list = st.containers.lock().unwrap();
    let before = list.len();
    list.retain(|c| c.id != id && c.name != id);
    if list.len() == before {
        not_found(&id)
    } else {
        StatusCode::NO_CONTENT.into_response()
    }
}

async fn logs(State(st): State<MockState>, Path(id): Path<String>) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }

    let lines = vec![
        "2024-11-01T10:00:00Z [info] mock container started",
        "2024-11-01T10:00:01Z [info] listening on 0.0.0.0:80",
        "2024-11-01T10:00:05Z [warn] upstream slow response",
        "2024-11-01T10:00:10Z [info] GET /healthz 200 1ms",
    ];

    let mut body = Vec::new();
    for line in lines {
        // Docker 多路复用帧：8 字节头 + payload
        let payload = format!("{line}\n");
        let len = payload.len() as u32;
        body.extend_from_slice(&[1, 0, 0, 0]); // stdout
        body.extend_from_slice(&len.to_be_bytes());
        body.extend_from_slice(payload.as_bytes());
    }

    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/vnd.docker.raw-stream")
        .body(axum::body::Body::from(body))
        .unwrap()
}

/// 是否 `stream=1`：Docker 默认（不传参数）就是流式。
/// 面板采样要的是「连续两帧」，单帧模式下 precpu_stats 为空、CPU 只能算 0。
fn wants_stream(q: &HashMap<String, String>) -> bool {
    match q.get("stream") {
        None => true,
        Some(v) => v == "1" || v == "true",
    }
}

/// 构造一帧 stats。`elapsed_s` 表示距首帧的秒数，用来让 CPU/网络计数**真的增长**：
/// 真实 Docker 的流式 stats 每秒一帧，面板按两帧差值算 CPU 占用；
/// 若每帧内容都一样，差值恒为 0，界面上就永远是 0%（这正是 mock 的老问题）。
fn stats_frame(id: &str, base: u64, frame: u64) -> Value {
    let tick = now();
    // 每帧（500ms）CPU 计数增长 0.4s、system 计数增长 4s（8 核 × 0.5s），
    // 两帧差分正好是 10% 的整机占用；panel 再按核数归一化后展示约 10%。
    let cpu_usage = base + frame * 400_000_000;
    let sys_usage: u64 = 5_000_000_000 + frame * 4_000_000_000;
    let prev_cpu = cpu_usage.saturating_sub(400_000_000);
    let prev_sys = sys_usage.saturating_sub(4_000_000_000);

    let memory_stats = json!({
        "usage": 314_572_800_i64,
        "limit": 2_147_483_648_i64,
        "max_usage": 400_000_000_i64,
        "failcnt": 0,
        "commit": 0,
        "commit_peak": 0,
        "commitbytes": 0,
        "commitpeakbytes": 0,
        "privateworkingset": 0,
        "stats": {
            "anon": 200_000_000_i64,
            "file": 60_000_000_i64,
            "kernel_stack": 1_000_000_i64,
            "slab": 5_000_000_i64,
            "sock": 100_000_i64,
            "shmem": 0_i64,
            "file_mapped": 10_000_000_i64,
            "file_dirty": 0_i64,
            "file_writeback": 0_i64,
            "anon_thp": 0_i64,
            "inactive_anon": 50_000_000_i64,
            "active_anon": 150_000_000_i64,
            "inactive_file": 52_428_800_i64,
            "active_file": 7_571_200_i64,
            "unevictable": 0_i64,
            "slab_reclaimable": 4_000_000_i64,
            "slab_unreclaimable": 1_000_000_i64,
            "pgfault": 100_000_i64,
            "pgmajfault": 100_i64,
            "workingset_refault": 0_i64,
            "workingset_activate": 0_i64,
            "workingset_nodereclaim": 0_i64,
            "pgrefill": 0_i64,
            "pgscan": 0_i64,
            "pgsteal": 0_i64,
            "pgactivate": 0_i64,
            "pgdeactivate": 0_i64,
            "pglazyfree": 0_i64,
            "pglazyfreed": 0_i64,
            "thp_fault_alloc": 0_i64,
            "thp_collapse_alloc": 0_i64
        }
    });

    json!({
        "read": "2024-11-01T10:00:00Z",
        "preread": "2024-11-01T09:59:59Z",
        "num_procs": 4,
        "pids_stats": { "current": 12, "limit": 0 },
        "blkio_stats": {
            "io_service_bytes_recursive": [
                { "major": 8, "minor": 0, "op": "read", "value": 4096 },
                { "major": 8, "minor": 0, "op": "write", "value": 8192 }
            ],
            "io_serviced_recursive": [],
            "io_queue_recursive": [],
            "io_service_time_recursive": [],
            "io_wait_time_recursive": [],
            "io_merged_recursive": [],
            "io_time_recursive": [],
            "sectors_recursive": []
        },
        "storage_stats": {
            "read_count_normalized": 0,
            "read_size_bytes": 0,
            "write_count_normalized": 0,
            "write_size_bytes": 0
        },
        "cpu_stats": {
            "cpu_usage": {
                "total_usage": cpu_usage,
                "percpu_usage": [1, 2, 3, 4],
                "usage_in_kernelmode": 0,
                "usage_in_usermode": 0
            },
            "system_cpu_usage": sys_usage,
            "online_cpus": 4,
            "throttling_data": { "periods": 0, "throttled_periods": 0, "throttled_time": 0 }
        },
        "precpu_stats": {
            "cpu_usage": {
                "total_usage": prev_cpu,
                "percpu_usage": [1, 2, 3, 4],
                "usage_in_kernelmode": 0,
                "usage_in_usermode": 0
            },
            "system_cpu_usage": prev_sys,
            "online_cpus": 4,
            "throttling_data": { "periods": 0, "throttled_periods": 0, "throttled_time": 0 }
        },
        "memory_stats": memory_stats,
        "name": "/mock",
        "id": id,
        "networks": {
            "eth0": {
                "rx_bytes": 123_456 + (tick % 100) * 100 + frame * 4096,
                "rx_packets": 1000,
                "rx_errors": 0,
                "rx_dropped": 0,
                "tx_bytes": 65_432 + (tick % 100) * 60 + frame * 2048,
                "tx_packets": 900,
                "tx_errors": 0,
                "tx_dropped": 0
            }
        }
    })
}

async fn stats(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    // 每个容器一个稳定的 CPU 基数，避免不同容器的曲线完全重合
    let base = 100_000_000u64 + (id.bytes().map(|b| b as u64).sum::<u64>() % 40) * 1_000_000;

    if !wants_stream(&q) {
        let body = stats_frame(&id, base, 0);
        return Response::builder()
            .status(StatusCode::OK)
            .header("content-type", "application/json")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
    }

    // 流式：每 500ms 一帧，CPU/网络计数持续增长。
    // 结束条件交给客户端断开（axum 会 drop 掉 body 流），不主动限次，
    // 与真实 Docker 一致 —— 面板就是「读两帧就 drop」。
    let first = stats_frame(&id, base, 0);
    let id2 = id.clone();
    let stream = futures::stream::unfold(1u64, move |n| {
        let id = id2.clone();
        async move {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let frame = stats_frame(&id, base, n);
            Some((
                Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(format!("{}\n", frame))),
                n + 1,
            ))
        }
    });
    let body = axum::body::Body::from_stream(
        futures::stream::once(async move {
            Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(format!("{first}\n")))
        })
        .chain(stream),
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(body)
        .unwrap()
}

async fn top(State(st): State<MockState>, Path(id): Path<String>) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    Json(json!({
        "Titles": ["UID", "PID", "PPID", "C", "STIME", "TTY", "TIME", "CMD"],
        "Processes": [
            ["root", "1", "0", "0", "10:00", "?", "00:00:01", "nginx: master process"],
            ["root", "12", "1", "0", "10:00", "?", "00:00:00", "nginx: worker process"]
        ]
    }))
    .into_response()
}

// ---------- exec（TTY 升级）----------

/// 提示符（不含换行）。换行由调用点自己决定，
/// 因为「首屏」与「命令执行完」对换行的需求不同。
const PROMPT: &str = "$ ";
const BANNER: &[u8] = b"Mock Docker Shell\r\n\xe6\x94\xaf\xe6\x8c\x81\xef\xbc\x9ahelp ls pwd whoami echo clear exit\r\n";

/// 模拟一个极简 shell。真实环境里这些命令由容器镜像提供，
/// mock 里必须自己实现，否则演示终端时只会看到 command not found。
fn run_mock_command(line: &str) -> String {
    let line = line.trim();
    if line.is_empty() {
        return PROMPT.to_string();
    }
    let mut parts = line.split_whitespace();
    let cmd = parts.next().unwrap_or_default();
    let args: Vec<&str> = parts.collect();

    let body = match cmd {
        "echo" => args.join(" "),
        "pwd" => "/app".to_string(),
        "whoami" => "root".to_string(),
        "ls" => {
            if args.is_empty() || args.iter().any(|a| a.starts_with('-')) {
                "bin  dev  etc  home  proc  root  sys  tmp  usr  var".to_string()
            } else {
                args.join("  ")
            }
        }
        "clear" => "\x1b[H\x1b[2J".to_string(),
        "help" => "可用命令: help ls pwd whoami echo clear exit\r\nCtrl+L 清屏".to_string(),
        "exit" | "logout" => "exit".to_string(),
        other => format!("sh: {other}: command not found"),
    };
    // 输出后另起一行给提示符（终端已回显过输入，不能再重复回显整行）
    format!("{body}\r\n{PROMPT}")
}

async fn create_exec(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    let exec_id = format!("exec-{:016x}", now());
    // 记住 Cmd：探测脚本（`/bin/sh -c ...`）与交互 shell（`/bin/bash -i`）
    // 走的是同一个 /exec/{id}/start，必须按实际请求区分。
    let cmd: Vec<String> = body
        .get("Cmd")
        .and_then(|c| c.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    st.execs
        .lock()
        .unwrap()
        .insert(exec_id.clone(), (id.clone(), cmd));
    (StatusCode::CREATED, Json(json!({ "Id": exec_id }))).into_response()
}

/// 容器内可用的 Shell 路径。
///
/// 按镜像区分是必要的：演示里 `nginx:1.25-alpine` 只有 BusyBox 的 sh/ash，
/// `rust:1.82-slim` 才有 bash —— 这正是「探测器要看容器里有什么」的意义。
fn shells_for_image(image: &str) -> Vec<&'static str> {
    let img = image.to_ascii_lowercase();
    if img.contains("alpine") || img.contains("nginx") {
        vec!["/bin/ash", "/bin/sh"]
    } else if img.contains("scratch") {
        vec![]
    } else {
        vec!["/bin/bash", "/bin/sh"]
    }
}

/// 模拟 `for p in ...; do [ -f ] && [ -x ] && echo $p; done`。
/// 只负责把「该镜像有哪些 shell」按探测脚本的遍历顺序输出。
fn run_probe(image: &str) -> String {
    let available = shells_for_image(image);
    // 与 PROBE_SCRIPT 里的遍历顺序保持一致
    const ORDER: [&str; 9] = [
        "/bin/bash",
        "/usr/bin/bash",
        "/bin/zsh",
        "/usr/bin/zsh",
        "/bin/ash",
        "/bin/dash",
        "/usr/bin/dash",
        "/usr/bin/fish",
        "/bin/sh",
    ];
    ORDER
        .iter()
        .filter(|p| available.contains(p))
        .map(|p| format!("{p}\n"))
        .collect()
}

/// GET /exec/{id}/json —— ExecInspect：面板用它判断 rm 是否成功
async fn inspect_exec(State(st): State<MockState>, Path(exec_id): Path<String>) -> Response {
    let Some((container_id, cmd)) = st.execs.lock().unwrap().get(&exec_id).cloned() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": format!("No such exec instance: {exec_id}") })),
        )
            .into_response();
    };
    let outcome = st
        .exec_outcomes
        .lock()
        .unwrap()
        .get(&exec_id)
        .map(|o| (o.exit_code, o.running));
    let running = outcome.map(|(_, r)| r).unwrap_or(false);
    let exit_code = outcome.map(|(c, _)| c).unwrap_or(0);
    Json(json!({
        "ID": exec_id,
        "Running": running,
        "ExitCode": exit_code,
        "ProcessConfig": { "entrypoint": cmd.first().cloned().unwrap_or_default(), "arguments": cmd.iter().skip(1).cloned().collect::<Vec<_>>(), "tty": false },
        "ContainerID": container_id,
        "Pid": if running { 4321 } else { 0 },
    }))
    .into_response()
}

async fn resize_exec(Path(_id): Path<String>) -> Response {
    StatusCode::OK.into_response()
}

/// Docker exec 使用 HTTP 协议升级（`Upgrade: tcp`）而非 WebSocket。
/// 这里手工完成 101 响应 + hyper upgrade，桥接到一个简易回显 shell。
async fn start_exec(
    State(st): State<MockState>,
    Path(exec_id): Path<String>,
    req: axum::extract::Request,
) -> Response {
    let (container_id, cmd) = st
        .execs
        .lock()
        .unwrap()
        .get(&exec_id)
        .cloned()
        .unwrap_or_default();
    // 镜像决定容器里有哪些 shell；必须按 exec 所属容器取，
    // 不能用「第一个容器」代替（演示里 nginx 只有 ash/sh，rust 才有 bash）。
    let image = find_container(&st, &container_id)
        .map(|c| c.image)
        .unwrap_or_default();

    // 探测脚本是 detach 语义吗？不是 —— Docker 里探测也是 attached，
    // 但非 TTY。这里用「Cmd 是否为 `/bin/sh -c <脚本>`」来判断。
    let is_probe = cmd.len() >= 3 && cmd[0].ends_with("sh") && cmd[1] == "-c";

    let is_upgrade = req
        .headers()
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("tcp") || v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);

    if !is_upgrade {
        // detach 模式：直接返回，无流式输出
        return (StatusCode::OK, "").into_response();
    }

    // 面板的「删除文件」是用 exec rm 实现的（Docker 没有删除 API）。
    // 注意：bollard 的 start_exec 总是发起 upgrade 请求，所以这里必须真的走 upgrade
    // 再写一段（可空）输出并关闭；直接回普通 200 会让客户端报 "no upgrade available"。
    if cmd.first().map(|c| c == "rm").unwrap_or(false) {
        let args: Vec<String> = cmd.iter().skip(1).cloned().collect();
        let recursive = args.iter().any(|a| a == "-rf" || a == "-r" || a == "-R");
        let target = args
            .iter()
            .rev()
            .find(|a| !a.starts_with('-'))
            .cloned()
            .unwrap_or_default();
        let target = norm_archive_path(&target);
        let removed = {
            let mut guard = st.files.lock().unwrap();
            match guard.get_mut(&container_id) {
                Some(tree) => fs_remove(tree, &target, recursive),
                None => 0,
            }
        };
        // 找不到目标时按真实 rm 的行为写 stderr 并让 exit_code 非 0
        let err_msg = if removed == 0 {
            Some(format!(
                "rm: cannot remove '{target}': No such file or directory\n"
            ))
        } else {
            None
        };
        st.exec_outcomes.lock().unwrap().insert(
            exec_id.clone(),
            ExecOutcome {
                exit_code: if removed == 0 { 1 } else { 0 },
                running: false,
            },
        );
        tokio::spawn(async move {
            if let Ok(upgraded) = hyper::upgrade::on(req).await {
                use tokio::io::AsyncWriteExt;
                let mut io = hyper_util::rt::TokioIo::new(upgraded);
                if let Some(msg) = err_msg {
                    // stream_type=2 表示 stderr
                    let mut frame = Vec::with_capacity(8 + msg.len());
                    frame.push(2u8);
                    frame.extend_from_slice(&[0, 0, 0]);
                    frame.extend_from_slice(&(msg.len() as u32).to_be_bytes());
                    frame.extend_from_slice(msg.as_bytes());
                    let _ = io.write_all(&frame).await;
                }
                let _ = io.shutdown().await;
            }
        });
        // 必须回 101 让客户端走 upgrade 路径，否则 bollard 会报 "no upgrade available"
        return Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header("connection", "Upgrade")
            .header("upgrade", "tcp")
            .body(axum::body::Body::empty())
            .unwrap();
    }

    // 面板的文件操作脚本：`sh -c <脚本> dp-ls <目录>` / `dp-type <路径>`。
    // 它们与「Shell 探测」同样走 upgrade + 非 TTY 帧，但语义不同，必须分开处理。
    //
    // 这里是 mock 的核心保真点之一：面板之所以不用 archive 列目录，
    // 就是因为 archive 会打包整棵子树；mock 若不能执行这段脚本，
    // 面板就会静默走回退路径，测出来的行为与真实集群不一致。
    let script_payload: Option<(String, i64, String)> = {
        let marker = cmd.get(3).map(|s| s.as_str()).unwrap_or("");
        let raw_arg = cmd.get(4).cloned().unwrap_or_else(|| "/".to_string());
        let target = norm_archive_path(&raw_arg);
        let guard = st.files.lock().unwrap();
        let tree = guard.get(&container_id);
        match marker {
            "dp-ls" => match tree {
                Some(tree) if fs_type_of(tree, &target) == "d" => {
                    Some((fs_list_tsv(tree, &target), 0, raw_arg))
                }
                // 目录不存在：真实 sh 里 `cd` 会失败，脚本 exit 42（非零 = 回退信号）
                _ => Some((String::new(), 42, raw_arg)),
            },
            "dp-type" => {
                let kind = tree.map(|t| fs_type_of(t, &target)).unwrap_or("x");
                Some((format!("{kind}\n"), 0, raw_arg))
            }
            _ => None,
        }
    };

    if let Some((payload, code, arg)) = script_payload {
        let err_msg =
            (code != 0).then(|| format!("ls: cannot access '{arg}': No such file or directory\n"));
        st.exec_outcomes.lock().unwrap().insert(
            exec_id.clone(),
            ExecOutcome {
                exit_code: code,
                running: false,
            },
        );
        tokio::spawn(async move {
            if let Ok(upgraded) = hyper::upgrade::on(req).await {
                use tokio::io::AsyncWriteExt;
                let mut io = hyper_util::rt::TokioIo::new(upgraded);
                for (stream_type, body) in [(1u8, Some(payload)), (2u8, err_msg)] {
                    let Some(body) = body else { continue };
                    if body.is_empty() {
                        continue;
                    }
                    let mut frame = Vec::with_capacity(8 + body.len());
                    frame.push(stream_type);
                    frame.extend_from_slice(&[0, 0, 0]);
                    frame.extend_from_slice(&(body.len() as u32).to_be_bytes());
                    frame.extend_from_slice(body.as_bytes());
                    let _ = io.write_all(&frame).await;
                }
                let _ = io.shutdown().await;
            }
        });
        return Response::builder()
            .status(StatusCode::SWITCHING_PROTOCOLS)
            .header("connection", "Upgrade")
            .header("upgrade", "tcp")
            .body(axum::body::Body::empty())
            .unwrap();
    }

    // 探测与交互都走 upgrade（真实 Docker 也允许非 TTY 的 exec 用 upgrade）。
    // 区别在于：探测写完帧就直接关闭连接，交互则进入行缓冲循环。
    let probe_payload = if is_probe {
        Some(run_probe(&image))
    } else {
        None
    };

    tokio::spawn(async move {
        match hyper::upgrade::on(req).await {
            Ok(upgraded) => {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut io = hyper_util::rt::TokioIo::new(upgraded);

                // 探测模式：按 Docker multiplex 帧格式（非 TTY）写一段就结束。
                // 8 字节帧头 = [stream_type, 0, 0, 0, size_be32]。
                if let Some(payload) = probe_payload {
                    if !payload.is_empty() {
                        let mut frame = Vec::with_capacity(8 + payload.len());
                        frame.push(1u8);
                        frame.extend_from_slice(&[0, 0, 0]);
                        frame.extend_from_slice(&(payload.len() as u32).to_be_bytes());
                        frame.extend_from_slice(payload.as_bytes());
                        let _ = io.write_all(&frame).await;
                    }
                    let _ = io.shutdown().await;
                    return;
                }

                let _ = io.write_all(BANNER).await;
                let _ = io.write_all(PROMPT.as_bytes()).await;
                let mut buf = [0u8; 1024];
                // 行缓冲：终端可能把一次输入拆成多个包，也可能一次带多行
                let mut line = String::new();
                loop {
                    match io.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = String::from_utf8_lossy(&buf[..n]).to_string();
                            let mut out = String::new();
                            for ch in chunk.chars() {
                                match ch {
                                    // Ctrl+L：按终端惯例清屏
                                    '\x0c' => {
                                        out.push_str("\x1b[H\x1b[2J");
                                        out.push_str(PROMPT);
                                        line.clear();
                                    }
                                    // 退格：既要删掉行缓冲的字符，也要把屏幕上的字符擦掉。
                                    // 真实 TTY 由容器内的行规程负责回显与擦除，mock 必须自己模拟，
                                    // 否则退格看起来毫无反应。
                                    '\x7f' | '\x08' => {
                                        if line.pop().is_some() {
                                            // 擦除一个字符宽度的区域
                                            out.push_str("\x08 \x08");
                                        }
                                    }
                                    // Ctrl+C：中断当前行（与真实 Shell 一致：^C 换行 + 新提示符）
                                    '\x03' => {
                                        out.push_str("^C");
                                        out.push_str("\r\n");
                                        out.push_str(PROMPT);
                                        line.clear();
                                    }
                                    '\r' | '\n' => {
                                        // 空行只换行，不重复执行
                                        if ch == '\n' && line.is_empty() {
                                            continue;
                                        }
                                        // 终端已回显输入，这里只需换行 + 输出结果
                                        out.push_str("\r\n");
                                        out.push_str(&run_mock_command(&line));
                                        line.clear();
                                    }
                                    // 其余控制字符（Tab、方向键序列等）静默忽略
                                    c if c.is_control() => {}
                                    // 可打印字符必须回显：真实 Docker TTY 由容器内的
                                    // 行规程回显，mock 里没有，所以必须显式吐回字节。
                                    // 之前这里只 push 进缓冲、不回显，导致"打字没反应，
                                    // 回车后突然出现结果"——看起来像输入丢失。
                                    c => {
                                        line.push(c);
                                        out.push(c);
                                    }
                                }
                            }
                            if !out.is_empty() && io.write_all(out.as_bytes()).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            Err(e) => tracing::warn!(error = %e, "mock exec upgrade 失败"),
        }
    });

    Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header("connection", "Upgrade")
        .header("upgrade", "tcp")
        .body(axum::body::Body::empty())
        .unwrap()
}

// ---------- 镜像 ----------

fn image_list() -> Vec<Value> {
    vec![
        json!({ "Id": "sha256:aaa111", "ParentId": "", "RepoTags": ["nginx:1.25-alpine"], "RepoDigests": [], "Created": now() as i64 - 86400, "Size": 43_000_000, "SharedSize": 0, "VirtualSize": 43_000_000, "Containers": 1, "Labels": {} }),
        json!({ "Id": "sha256:bbb222", "ParentId": "", "RepoTags": ["rust:1.82-slim"], "RepoDigests": [], "Created": now() as i64 - 172800, "Size": 220_000_000, "SharedSize": 0, "VirtualSize": 220_000_000, "Containers": 1, "Labels": {} }),
        json!({ "Id": "sha256:ccc333", "ParentId": "", "RepoTags": ["postgres:16"], "RepoDigests": [], "Created": now() as i64 - 259200, "Size": 380_000_000, "SharedSize": 0, "VirtualSize": 380_000_000, "Containers": 1, "Labels": {} }),
        json!({ "Id": "sha256:ddd444", "ParentId": "", "RepoTags": [], "RepoDigests": [], "Created": now() as i64 - 345600, "Size": 5_000_000, "SharedSize": 0, "VirtualSize": 5_000_000, "Containers": 0, "Labels": {} }),
    ]
}

async fn list_images(State(st): State<MockState>) -> Json<Value> {
    Json(Value::Array(all_images(&st)))
}

/// 静态演示镜像 + 构建产物，统一成列表页要的「摘要」形状。
fn all_images(st: &MockState) -> Vec<Value> {
    let mut out = image_list();
    let built = st.built_images.lock().unwrap();
    for inspect in built.iter() {
        out.push(image_summary(inspect));
    }
    out
}

fn image_count(st: &MockState) -> usize {
    image_list().len() + st.built_images.lock().unwrap().len()
}

/// 从 inspect 形态的镜像对象里提取列表摘要字段。
///
/// 注意 `Created` 的两种形状：inspect 是 RFC3339 字符串，列表接口是 Unix 秒。
/// 写错会导致整个镜像列表接口 500（反序列化失败）。
fn image_summary(inspect: &Value) -> Value {
    let size = inspect.get("Size").and_then(Value::as_u64).unwrap_or(0);
    let created_ts = inspect
        .get("Created")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp())
        .unwrap_or_else(|| now() as i64);
    json!({
        "Id": inspect.get("Id").cloned().unwrap_or(Value::Null),
        "ParentId": "",
        "RepoTags": inspect.get("RepoTags").cloned().unwrap_or(json!([])),
        "RepoDigests": [],
        "Created": created_ts,
        "Size": size,
        "SharedSize": 0,
        "VirtualSize": size,
        "Containers": 0,
        "Labels": inspect.pointer("/Config/Labels").cloned().unwrap_or(json!({})),
    })
}

async fn create_image(
    State(st): State<MockState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let from = q.get("fromImage").cloned().unwrap_or_default();
    let tag = q.get("tag").cloned().unwrap_or_else(|| "latest".into());

    let events = vec![
        json!({ "status": format!("Pulling from {from}") }),
        json!({ "status": "Pulling fs layer", "id": "a1b2c3" }),
        json!({ "status": "Downloading", "id": "a1b2c3", "progressDetail": { "current": 1024, "total": 4096 }, "progress": "[=>   ] 1kB/4kB" }),
        json!({ "status": "Extracting", "id": "a1b2c3", "progressDetail": { "current": 4096, "total": 4096 }, "progress": "[====] 4kB/4kB" }),
        json!({ "status": "Pull complete", "id": "a1b2c3" }),
        json!({ "status": format!("Status: Downloaded newer image for {from}:{tag}") }),
    ];

    // 必须真的把镜像登记进去：面板在「创建容器 / compose up」前会 ensure_image，
    // 拉取成功后紧接着按名字查镜像。如果拉完不登记，mock 就会报 "No such image"，
    // 让自动拉取链路在 mock 上永远是红的 —— 这不是面板的 bug，是 mock 不保真。
    let full = format!("{from}:{tag}");
    {
        let mut built = st.built_images.lock().unwrap();
        if !built.iter().any(|img| image_matches(img, &full)) {
            let id = format!("sha256:{:016x}", now() ^ (full.len() as u64));
            built.push(json!({
                "Id": id,
                "RepoTags": [full.clone()],
                "RepoDigests": [],
                "Parent": "",
                "Comment": "",
                "Created": "2024-01-01T00:00:00Z",
                "Size": 1_000_000,
                "Architecture": "amd64",
                "Os": "linux",
                "Config": { "Cmd": ["/bin/sh"] },
                "RootFS": { "Type": "layers", "Layers": [format!("sha256:{:016x}", now())] },
            }));
        }
    }

    // 逐条推送而不是一次性吐完：真实拉取是持续数秒的进度流，面板的
    // 「后台任务 + 轮询进度」只有在流真的分多次到达时才被验证到。
    // 一次性返回会让任务瞬间结束，顶栏进度入口根本来不及出现。
    let stream = futures::stream::iter(events).then(|e| async move {
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        Ok::<_, std::io::Error>(axum::body::Bytes::from(format!("{}\r\n", e)))
    });

    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from_stream(stream))
        .unwrap()
}

async fn prune_images() -> Json<Value> {
    Json(json!({
        "ImagesDeleted": [{ "Deleted": "sha256:ddd444" }],
        "SpaceReclaimed": 5_000_000
    }))
}

async fn remove_image(st: State<MockState>, Path(name): Path<String>) -> Response {
    let id = percent_decode(name.trim_matches('/'));
    // 构建产物可以真的删掉，这样「构建 → 删除」链路在 mock 下也完整
    {
        let mut built = st.built_images.lock().unwrap();
        if let Some(pos) = built.iter().position(|img| image_matches(img, &id)) {
            built.remove(pos);
            return Json(json!([{ "Deleted": id }])).into_response();
        }
    }
    Json(json!([{ "Deleted": id }])).into_response()
}

// ---------- 镜像构建（POST /build）----------

/// 模拟 `docker build`：读上传的构建上下文 tar，按 Dockerfile 逐步吐 JSON 进度。
///
/// 真实的 Docker 返回的是 `application/json` 流，每行一个 JSON 对象；
/// 经典构建器最终给出的产物镜像 ID 在 `aux.ID` 里。bollard 就按这个形状解析，
/// 所以 mock 必须严格对齐，否则面板拿不到 image_id。
async fn build_image(
    State(st): State<MockState>,
    Query(q): Query<HashMap<String, String>>,
    body: axum::body::Bytes,
) -> Response {
    // 解上下文，取出 Dockerfile 与文件清单（真实构建器也做这一步）
    let mut dockerfile_path = q
        .get("dockerfile")
        .cloned()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Dockerfile".into());
    let tag = q.get("t").cloned().unwrap_or_else(|| "latest".into());
    let nocache = q
        .get("nocache")
        .map(|v| v == "1" || v == "true")
        .unwrap_or(false);

    let mut files: Vec<String> = Vec::new();
    let mut dockerfile_body = String::new();
    {
        let mut archive = tar::Archive::new(std::io::Cursor::new(body.to_vec()));
        if let Ok(entries) = archive.entries() {
            for entry in entries.flatten() {
                if !entry.header().entry_type().is_file() {
                    continue;
                }
                let path = entry
                    .path()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default();
                if path.is_empty() {
                    continue;
                }
                let mut buf = Vec::new();
                let mut entry = entry;
                if std::io::Read::read_to_end(&mut entry, &mut buf).is_err() {
                    continue;
                }
                if path == dockerfile_path {
                    dockerfile_body = String::from_utf8_lossy(&buf).to_string();
                }
                files.push(path);
            }
        }
    }
    dockerfile_path = dockerfile_path.trim_start_matches('/').to_string();

    if files.is_empty() {
        return build_error("构建上下文为空，或不是合法的 tar");
    }
    if !files.iter().any(|f| f == &dockerfile_path) {
        return build_error(&format!(
            "无法找到 Dockerfile: {dockerfile_path}（上下文里有: {}）",
            files.join(", ")
        ));
    }

    // 取第一条非注释的 FROM 作为基础镜像，让日志看起来真实
    let mut instructions: Vec<String> = Vec::new();
    for line in dockerfile_body.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        instructions.push(t.to_string());
    }
    let base = instructions
        .iter()
        .find(|l| l.to_uppercase().starts_with("FROM "))
        .map(|l| l[5..].trim().to_string())
        .unwrap_or_else(|| "scratch".into());

    let mut events: Vec<Value> = Vec::new();
    events
        .push(json!({ "stream": format!("Step 1/{} : FROM {base}\n", instructions.len().max(1)) }));
    events.push(json!({ "status": format!("Pulling from library/{}", base.split(':').next().unwrap_or(&base)) }));
    if nocache {
        events.push(json!({ "stream": " ---> 不使用缓存（nocache）\n" }));
    }
    for (i, ins) in instructions.iter().enumerate().skip(1) {
        events.push(json!({
            "stream": format!("Step {}/{} : {}\n", i + 1, instructions.len(), ins)
        }));
        events.push(json!({ "stream": format!(" ---> Running in {:06x}\n", (i as u64 * 9241 + 0xabc) % 0xffffff) }));
    }
    events.push(json!({ "stream": "Removing intermediate container 9f1c2d3e4a5b\n" }));
    events.push(json!({ "stream": format!("Successfully built mock{}\n", short_hash(&tag)) }));
    events.push(json!({ "stream": format!("Successfully tagged {tag}\n") }));
    // 关键帧：产物镜像 ID
    let image_id = format!("sha256:{}", short_hash(&tag));
    events.push(json!({ "aux": { "ID": image_id } }));

    // 落进本地镜像库，后续列表 / inspect 都能查到
    let created = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let inspect = json!({
        "Id": image_id,
        "RepoTags": [tag],
        "RepoDigests": [],
        "Parent": "",
        "Comment": "built by docker-panel (mock)",
        "Created": created,
        "Container": "",
        "DockerVersion": "27.3.1",
        "Author": "docker-panel",
        "Architecture": "amd64",
        "Os": "linux",
        "Size": 12_582_912_u64,
        "VirtualSize": 12_582_912_u64,
        "GraphDriver": { "Name": "overlay2", "Data": {} },
        "RootFS": { "Type": "layers", "Layers": [] },
        "Metadata": { "LastTagTime": created },
        "Config": {
            "Env": [],
            "Cmd": ["/bin/sh"],
            "Labels": {},
            "WorkingDir": "",
            "Entrypoint": Value::Null,
            "ExposedPorts": {}
        },
    });
    {
        let mut built = st.built_images.lock().unwrap();
        // 同一个 tag 重复构建时替换而不是累加
        built.retain(|img| {
            !img.get("RepoTags")
                .and_then(Value::as_array)
                .map(|t| {
                    t.iter()
                        .any(|x| x.as_str() == q.get("t").map(String::as_str))
                })
                .unwrap_or(false)
        });
        built.push(inspect);
    }

    let body = events
        .into_iter()
        .map(|e| format!("{e}\r\n"))
        .collect::<String>();

    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body))
        .unwrap()
}

/// 构建失败：真实 Docker 返回 200 + `{"error": ...}`（流式传输里已经开始了）。
fn build_error(msg: &str) -> Response {
    let body = format!(
        "{}\r\n",
        json!({ "error": msg, "errorDetail": { "message": msg } })
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .body(axum::body::Body::from(body))
        .unwrap()
}

/// 由 tag 派生一个稳定的 12 位十六进制串当镜像 ID（同 tag 重复构建 ID 相同，便于断言）。
fn short_hash(s: &str) -> String {
    // FNV-1a：不引入额外依赖，且结果稳定
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{:012x}", h & 0xffff_ffff_ffff)
}

// ---------- 镜像详情（inspect + 分层历史）----------

// 演示用的镜像构建历史。真实环境里这些数据由 Docker 从镜像配置中读出来，
// mock 必须伪造一份像样的，否则镜像详情页永远是空的。
// created_by 刻意保留 Docker 的真实形态：`/bin/sh -c #(nop) ` 前缀与 `|1 VAR=val` 注入记录。
fn image_history_for(id: &str) -> Vec<Value> {
    let base = now() as i64;
    let key = resolve_image_key(id).unwrap_or_else(|| "ddd444".to_string());
    let key = key.as_str();

    match key {
        // 官方 nginx:alpine 是 BuildKit 构建的：只有 1 条带真实 Id 的层，
        // 其余全是 `<missing>`（元数据步骤没有独立 layer 文件），CreatedBy 里
        // 带 `RUN /bin/sh -c ... # buildkit`、`ADD <distro>.tar.gz # buildkit` 这样的形式。
        // 这个形状是「反解析」最重要的回归样本 —— 早期实现会把 `<missing>` 全丢掉，
        // 结果只剩一条 RUN。
        k if k.starts_with("aaa111") => vec![
            json!({ "Id": "sha256:aaa111f00d", "Created": base - 86400, "CreatedBy": "RUN /bin/sh -c set -x     && apkArch=\"$(cat /etc/apk/arch)\"     && apk add --no-cache curl ca-certificates # buildkit", "Tags": ["nginx:1.25-alpine"], "Size": 12_345_678, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 86500, "CreatedBy": "ENV ACME_VERSION=0.4.2", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 86600, "CreatedBy": "CMD [\"nginx\" \"-g\" \"daemon off;\"]", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 86700, "CreatedBy": "STOPSIGNAL SIGQUIT", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 86800, "CreatedBy": "EXPOSE map[80/tcp:{}]", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 86900, "CreatedBy": "ENTRYPOINT [\"/docker-entrypoint.sh\"]", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87000, "CreatedBy": "COPY 30-tune-worker-processes.sh /docker-entrypoint.d # buildkit", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87100, "CreatedBy": "COPY 20-envsubst-on-templates.sh /docker-entrypoint.d # buildkit", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87200, "CreatedBy": "COPY 10-listen-on-ipv6-by-default.sh /docker-entrypoint.d # buildkit", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87300, "CreatedBy": "COPY docker-entrypoint.sh / # buildkit", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87400, "CreatedBy": "RUN /bin/sh -c set -x     && addgroup -g 101 -S nginx     && adduser -S -D -H -u 101 -h /var/cache/nginx -s /sbin/nologin -G nginx -g nginx nginx # buildkit", "Tags": [], "Size": 9_000_000, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87500, "CreatedBy": "ENV PKG_RELEASE=1", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87600, "CreatedBy": "ENV NGINX_VERSION=1.25.3", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 87700, "CreatedBy": "LABEL maintainer=NGINX Docker Maintainers <docker-maint@nginx.com>", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 90000, "CreatedBy": "CMD [\"/bin/sh\"]", "Tags": [], "Size": 0, "Comment": "buildkit.dockerfile.v0" }),
            json!({ "Id": "<missing>", "Created": base - 90100, "CreatedBy": "ADD alpine-minirootfs-3.18.4-x86_64.tar.gz / # buildkit", "Tags": [], "Size": 7_340_032, "Comment": "buildkit.dockerfile.v0" }),
        ],
        k if k.starts_with("bbb222") => vec![
            json!({ "Id": "sha256:bbb222f00", "Created": base - 172800, "CreatedBy": "/bin/sh -c #(nop)  CMD [\"bash\"]", "Tags": ["rust:1.82-slim"], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:bbb222e00", "Created": base - 172900, "CreatedBy": "/bin/sh -c #(nop)  ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH", "Tags": [], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:bbb222d00", "Created": base - 173000, "CreatedBy": "/bin/sh -c set -eux;     arch=\"$(dpkg --print-architecture)\";     case \"$arch\" in ... rustup toolchain install stable", "Tags": [], "Size": 143_222_784, "Comment": "" }),
            json!({ "Id": "sha256:bbb222c00", "Created": base - 175000, "CreatedBy": "/bin/sh -c #(nop)  ENV RUST_VERSION=1.82.0", "Tags": [], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:bbb222b00", "Created": base - 178000, "CreatedBy": "/bin/sh -c apt-get update && apt-get install -y --no-install-recommends   ca-certificates   gcc   libc6-dev   wget", "Tags": [], "Size": 58_720_256, "Comment": "" }),
            json!({ "Id": "sha256:bbb222a00", "Created": base - 180000, "CreatedBy": "/bin/sh -c #(nop) ADD file:9a4f77dfaba7fd2aa... in / ", "Tags": [], "Size": 74_500_000, "Comment": "imported from debian:bookworm-slim" }),
        ],
        k if k.starts_with("ccc333") => vec![
            json!({ "Id": "sha256:ccc333f00", "Created": base - 259200, "CreatedBy": "/bin/sh -c #(nop)  CMD [\"postgres\"]", "Tags": ["postgres:16"], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:ccc333e00", "Created": base - 259400, "CreatedBy": "/bin/sh -c #(nop)  ENTRYPOINT [\"docker-entrypoint.sh\"]", "Tags": [], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:ccc333d00", "Created": base - 259600, "CreatedBy": "/bin/sh -c #(nop)  VOLUME [/var/lib/postgresql/data]", "Tags": [], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:ccc333c00", "Created": base - 260000, "CreatedBy": "/bin/sh -c #(nop)  EXPOSE 5432", "Tags": [], "Size": 0, "Comment": "" }),
            json!({ "Id": "sha256:ccc333b00", "Created": base - 262000, "CreatedBy": "/bin/sh -c set -eux;  groupadd -r postgres --gid=999;  useradd -r -g postgres --uid=999 --home-dir=/var/lib/postgresql ...", "Tags": [], "Size": 214_003_712, "Comment": "" }),
            json!({ "Id": "sha256:ccc333a00", "Created": base - 265000, "CreatedBy": "/bin/sh -c #(nop) ADD file:2e5b5f3f1c... in / ", "Tags": [], "Size": 165_996_288, "Comment": "imported from debian:bookworm" }),
        ],
        _ => vec![
            json!({ "Id": "sha256:ddd444f00", "Created": base - 345600, "CreatedBy": "/bin/sh -c #(nop)  CMD [\"/bin/sh\"]", "Tags": [], "Size": 5_000_000, "Comment": "悬空镜像（无 tag）" }),
        ],
    }
}

// 演示用的镜像 tag → 内部 ID 映射。真实 Docker 允许用 tag、短 ID 或完整 ID
// 引用镜像，mock 必须同样支持，否则用 tag 点进详情页会 404。
const MOCK_IMAGE_TAGS: [(&str, &str); 4] = [
    ("nginx", "aaa111"),
    ("rust", "bbb222"),
    ("postgres", "ccc333"),
    ("ddd444", "ddd444"),
];

/// 把用户传入的镜像引用（tag / 短 ID / 完整 ID）归一到 mock 的内部代号。
fn resolve_image_key(input: &str) -> Option<String> {
    let raw = input.trim().trim_start_matches("sha256:");
    if raw.is_empty() {
        return None;
    }
    for (_, key) in MOCK_IMAGE_TAGS {
        if raw.contains(key) {
            return Some(key.to_string());
        }
    }
    // 按 tag 名匹配（忽略 registry 前缀与 tag 后缀）
    for (name, key) in MOCK_IMAGE_TAGS {
        let repo = input.trim().rsplit('/').next().unwrap_or(input);
        let repo_name = repo.split(':').next().unwrap_or(repo);
        if repo_name.eq_ignore_ascii_case(name) {
            return Some(key.to_string());
        }
    }
    None
}

/// 演示镜像的静态元数据。集中在一处，避免在 `json!` 里堆一长串元组。
struct MockImageMeta<'a> {
    tags: Vec<&'a str>,
    created: i64,
    size: i64,
    arch: &'a str,
    author: &'a str,
    entrypoint: Vec<&'a str>,
    cmd: Vec<&'a str>,
    env: Vec<&'a str>,
    labels: Vec<(&'a str, &'a str)>,
    working_dir: &'a str,
    exposed: Vec<&'a str>,
}

fn mock_image_meta<'a>(key: &str, base: i64) -> MockImageMeta<'a> {
    const PATH_ENV: &str = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
    match key {
        k if k.starts_with("aaa111") => MockImageMeta {
            tags: vec!["nginx:1.25-alpine"],
            created: base - 86400,
            size: 43_000_000,
            arch: "amd64",
            author: "NGINX Docker Maintainers <docker-maint@nginx.com>",
            entrypoint: vec!["/docker-entrypoint.sh"],
            cmd: vec!["nginx", "-g", "daemon off;"],
            env: vec![
                PATH_ENV,
                "NGINX_VERSION=1.25.3",
                "PKG_RELEASE=1",
            ],
            labels: vec![
                (
                    "maintainer",
                    "NGINX Docker Maintainers <docker-maint@nginx.com>",
                ),
                // OCI 标准标签：面板据此推断 Dockerfile 的 FROM（历史里不记录父镜像）
                ("org.opencontainers.image.base.name", "alpine:3.18"),
            ],
            working_dir: "",
            exposed: vec!["80/tcp"],
        },
        k if k.starts_with("bbb222") => MockImageMeta {
            tags: vec!["rust:1.82-slim"],
            created: base - 172800,
            size: 220_000_000,
            arch: "amd64",
            author: "",
            entrypoint: vec![],
            cmd: vec!["bash"],
            env: vec![
                "PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                "RUST_VERSION=1.82.0",
                "RUSTUP_HOME=/usr/local/rustup",
                "CARGO_HOME=/usr/local/cargo",
            ],
            labels: vec![],
            working_dir: "",
            exposed: vec![],
        },
        k if k.starts_with("ccc333") => MockImageMeta {
            tags: vec!["postgres:16"],
            created: base - 259200,
            size: 380_000_000,
            arch: "amd64",
            author: "",
            entrypoint: vec!["docker-entrypoint.sh"],
            cmd: vec!["postgres"],
            env: vec![
                PATH_ENV,
                "PG_MAJOR=16",
                "PG_VERSION=16.1-1.pgdg120+1",
                "PGDATA=/var/lib/postgresql/data",
            ],
            labels: vec![("org.opencontainers.image.base.name", "debian:bookworm")],
            working_dir: "",
            exposed: vec!["5432/tcp"],
        },
        _ => MockImageMeta {
            tags: vec![],
            created: base - 345600,
            size: 5_000_000,
            arch: "amd64",
            author: "",
            entrypoint: vec![],
            cmd: vec!["/bin/sh"],
            env: vec![PATH_ENV],
            labels: vec![],
            working_dir: "",
            exposed: vec![],
        },
    }
}

fn image_inspect_for(id: &str) -> Value {
    let key = resolve_image_key(id).unwrap_or_else(|| "ddd444".to_string());
    let key = key.as_str();
    let base = now() as i64;
    let meta = mock_image_meta(key, base);

    json!({
        "Id": format!("sha256:{key}"),
        "RepoTags": meta.tags,
        "RepoDigests": if meta.tags.is_empty() { json!([]) } else {
            json!([format!("{}@sha256:{key}feedfacecafe", meta.tags[0])])
        },
        "Parent": "",
        "Comment": "",
        "Created": chrono_like_rfc3339(meta.created),
        "Container": "",
        "DockerVersion": "27.3.1",
        "Author": meta.author,
        "Architecture": meta.arch,
        "Os": "linux",
        "Size": meta.size,
        "VirtualSize": meta.size,
        "GraphDriver": { "Name": "overlay2", "Data": {} },
        "RootFS": { "Type": "layers", "Layers": [] },
        "Metadata": { "LastTagTime": chrono_like_rfc3339(meta.created) },
        "Config": {
            "Hostname": "",
            "Domainname": "",
            "User": "",
            "AttachStdin": false,
            "AttachStdout": false,
            "AttachStderr": false,
            "Tty": false,
            "OpenStdin": false,
            "StdinOnce": false,
            "Env": meta.env,
            "Cmd": meta.cmd,
            "Image": "",
            "Volumes": null,
            "WorkingDir": meta.working_dir,
            "Entrypoint": meta.entrypoint,
            "OnBuild": null,
            "Labels": meta.labels.into_iter().collect::<std::collections::BTreeMap<_,_>>(),
            "ExposedPorts": meta.exposed.into_iter().map(|p| (p.to_string(), json!({}))).collect::<std::collections::BTreeMap<_,_>>(),
        },
    })
}

/// 生成一个 Docker 风格的 RFC3339 时间串（带 9 位纳秒），
/// 让面板的 `parse_rfc3339` 走真实解析路径而不是被 mock 简化掉。
fn chrono_like_rfc3339(unix: i64) -> String {
    use chrono::TimeZone;
    match chrono::Utc.timestamp_opt(unix, 123_456_789) {
        chrono::LocalResult::Single(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.9fZ").to_string(),
        _ => "1970-01-01T00:00:00.000000000Z".to_string(),
    }
}

/// `/images/{*name}` 同时承载 inspect 与 history（通配路由只能有一个 handler）。
///
/// 真实 Docker 的两个端点是 `/images/{name}/json` 与 `/images/{name}/history`，
/// name 本身可能含斜杠，所以这里按结尾的 `/json`、`/history` 分流。
async fn inspect_image_or_history(st: State<MockState>, req: axum::extract::Request) -> Response {
    let path = req.uri().path().to_string();
    let raw = path.trim_start_matches("/images/");
    if let Some(name) = raw.strip_suffix("/history") {
        return image_history_by_name(st, percent_decode(name)).await;
    }
    let name = raw.strip_suffix("/json").unwrap_or(raw);
    inspect_image_by_name(st, percent_decode(name)).await
}

/// 简单百分号解码（镜像名里的 `/` 在 URL 里是 `%2F`）。
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

async fn inspect_image_by_name(st: State<MockState>, id: String) -> Response {
    if resolve_image_key(&id).is_none() {
        // 构建产物：按 ID 或任意一个 RepoTag 命中
        let built = st.built_images.lock().unwrap();
        let found = built.iter().find(|img| image_matches(img, &id)).cloned();
        return match found {
            Some(img) => Json(img).into_response(),
            None => (
                StatusCode::NOT_FOUND,
                Json(json!({ "message": format!("No such image: {id}") })),
            )
                .into_response(),
        };
    }
    Json(image_inspect_for(&id)).into_response()
}

/// 构建产物是否匹配用户传入的引用（完整 ID / 短 ID / repo:tag）
fn image_matches(inspect: &Value, want: &str) -> bool {
    let want = want.trim();
    let want_bare = want.trim_start_matches("sha256:");
    let id = inspect
        .get("Id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim_start_matches("sha256:");
    if !id.is_empty() && (id == want_bare || id.starts_with(want_bare)) {
        return true;
    }
    inspect
        .get("RepoTags")
        .and_then(Value::as_array)
        .map(|tags| tags.iter().any(|t| t.as_str() == Some(want)))
        .unwrap_or(false)
}

async fn image_history_by_name(st: State<MockState>, id: String) -> Response {
    if resolve_image_key(&id).is_none() {
        // 构建产物的分层历史：由 Dockerfile 指令推导，真实 Docker 也是这么来的
        let built = st.built_images.lock().unwrap();
        if let Some(img) = built.iter().find(|img| image_matches(img, &id)) {
            let created = img
                .get("Created")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let tag = img
                .get("RepoTags")
                .and_then(Value::as_array)
                .and_then(|t| t.first())
                .and_then(Value::as_str)
                .unwrap_or("built")
                .to_string();
            return Json(Value::Array(vec![
                json!({
                    "Id": format!("sha256:{}layer0", short_hash(&tag)),
                    "Created": chrono::Utc::now().timestamp(),
                    "CreatedBy": "/bin/sh -c #(nop) ADD file in / ",
                    "Tags": [tag],
                    "Size": 8_000_000,
                    "Comment": ""
                }),
                json!({
                    "Id": format!("sha256:{}layer1", short_hash(&tag)),
                    "Created": chrono::Utc::now().timestamp(),
                    "CreatedBy": "/bin/sh -c #(nop) CMD [\"/bin/sh\"]",
                    "Tags": Value::Null,
                    "Size": 4_582_912,
                    "Comment": format!("built at {created}")
                }),
            ]))
            .into_response();
        }
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": format!("No such image: {id}") })),
        )
            .into_response();
    }
    Json(Value::Array(image_history_for(&id))).into_response()
}

// ---------- 网络 ----------

/// 给网络补充详情页字段：接入的容器端点、bridge 选项、第二段子网（IPv6 演示）。
fn enrich_network_detail(net: &mut Value, idx: usize) {
    if let Some(obj) = net.as_object_mut() {
        let name = obj
            .get("Name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        // 端点：只给 app-net 和 bridge 填真实感的数据
        if name == "app-net" {
            obj.insert(
                "Containers".into(),
                json!({
                    "a1b2c3d4e5f6a7b8c9d0e1f2": { "Name": "web-frontend", "EndpointID": "ep-web-001", "MacAddress": "02:42:ac:14:00:02", "IPv4Address": "172.20.0.11/16", "IPv6Address": "" },
                    "b2c3d4e5f6a7b8c9d0e1f2a3": { "Name": "api-server", "EndpointID": "ep-api-002", "MacAddress": "02:42:ac:14:00:03", "IPv4Address": "172.20.0.12/16", "IPv6Address": "" },
                    "c3d4e5f6a7b8c9d0e1f2a3b4": { "Name": "postgres", "EndpointID": "ep-pg-003", "MacAddress": "02:42:ac:14:00:04", "IPv4Address": "172.20.0.13/16", "IPv6Address": "" }
                }),
            );
        } else if name == "bridge" {
            obj.insert(
                "Containers".into(),
                json!({
                    "d4e5f6a7b8c9d0e1f2a3b4c5": { "Name": "redis-cache", "EndpointID": "ep-redis-001", "MacAddress": "02:42:ac:11:00:04", "IPv4Address": "172.17.0.4/16", "IPv6Address": "" }
                }),
            );
            obj.insert(
                "Options".into(),
                json!({ "com.docker.network.bridge.name": "docker0", "com.docker.network.bridge.default_bridge": "true" }),
            );
        }
        // 演示多段 IPAM：只有 app-net 同时有 IPv6 段
        if name == "app-net" {
            obj.insert(
                "IPAM".into(),
                json!({
                    "Driver": "default",
                    "Options": {},
                    "Config": [
                        { "Subnet": "172.20.0.0/16", "Gateway": "172.20.0.1" },
                        { "Subnet": "fd00:dead:beef::/64", "Gateway": "fd00:dead:beef::1" }
                    ]
                }),
            );
            if let Some(o) = obj.get_mut("EnableIPv6") {
                *o = json!(true);
            }
            obj.insert(
                "Options".into(),
                json!({ "com.docker.network.bridge.name": "br-appnet" }),
            );
            obj.insert(
                "Labels".into(),
                json!({ "com.docker.compose.network": "app-net" }),
            );
        }
        // 标签：让详情页有内容
        if idx == 0 {
            obj.insert(
                "Labels".into(),
                json!({ "com.docker.compose.project": "demo" }),
            );
        }
    }
}

fn network_list() -> Vec<Value> {
    vec![
        json!({ "Name": "bridge", "Id": "net-bridge-001", "Created": "2024-01-01T00:00:00Z", "Scope": "local", "Driver": "bridge", "EnableIPv6": false, "Internal": false, "Attachable": false, "Ingress": false, "Containers": { "a1b2": {} }, "Options": {}, "Labels": {}, "IPAM": { "Driver": "default", "Config": [{ "Subnet": "172.17.0.0/16", "Gateway": "172.17.0.1" }] } }),
        json!({ "Name": "app-net", "Id": "net-app-002", "Created": "2024-01-02T00:00:00Z", "Scope": "local", "Driver": "bridge", "EnableIPv6": false, "Internal": false, "Attachable": true, "Ingress": false, "Containers": {}, "Options": {}, "Labels": {}, "IPAM": { "Driver": "default", "Config": [{ "Subnet": "172.20.0.0/16", "Gateway": "172.20.0.1" }] } }),
    ]
}

async fn list_networks(State(st): State<MockState>) -> Json<Value> {
    let mut list = network_list();
    // 把运行时创建的网络也列出来（带用户指定的 IPAM 配置），
    // 这样前端新建后刷新能看到真实的驱动/子网/网关。
    for net in st.networks.lock().unwrap().iter() {
        list.push(net.clone());
    }
    Json(Value::Array(list))
}

async fn create_network(State(st): State<MockState>, Json(body): Json<Value>) -> Response {
    let name = body
        .get("Name")
        .and_then(|v| v.as_str())
        .unwrap_or("mock-net")
        .to_string();
    let driver = body
        .get("Driver")
        .and_then(|v| v.as_str())
        .unwrap_or("bridge")
        .to_string();
    let ipam_config = body
        .get("IPAM")
        .and_then(|i| i.get("Config"))
        .and_then(|c| c.as_array())
        .cloned()
        .unwrap_or_default();

    let net = json!({
        "Name": name,
        "Id": format!("net-{name}"),
        "Created": "2024-01-02T00:00:00Z",
        "Scope": "local",
        "Driver": driver,
        "EnableIPv6": body.get("EnableIPv6").and_then(|v| v.as_bool()).unwrap_or(false),
        "Internal": body.get("Internal").and_then(|v| v.as_bool()).unwrap_or(false),
        "Attachable": body.get("Attachable").and_then(|v| v.as_bool()).unwrap_or(false),
        "Ingress": false,
        "Containers": {},
        "Options": {},
        "Labels": {},
        "IPAM": { "Driver": "default", "Config": ipam_config }
    });
    st.networks.lock().unwrap().push(net);

    (
        StatusCode::CREATED,
        Json(json!({ "Id": format!("net-{name}"), "Warning": "" })),
    )
        .into_response()
}

async fn prune_networks() -> Json<Value> {
    Json(json!({ "NetworksDeleted": ["net-unused-1"] }))
}

async fn remove_network(State(st): State<MockState>, Path(path_id): Path<String>) -> Response {
    // 路径里的既可能是 Id（`net-app-002`）也可能是 Name（`app-net`），
    // 真实 Docker 两种都接受，所以要同时拿两者去比对。
    let (by_name, by_id) = {
        // 静态演示网络（bridge / app-net）不在 st.networks 里，必须连同
        // network_list() 一起查，否则「删在用网络该 403」这条规则对它们失效。
        let dynamic = st.networks.lock().unwrap().clone();
        let all: Vec<Value> = network_list().into_iter().chain(dynamic).collect();
        let hit = all.iter().find(|n| {
            n.get("Name").and_then(|v| v.as_str()) == Some(path_id.as_str())
                || n.get("Id").and_then(|v| v.as_str()) == Some(path_id.as_str())
        });
        match hit {
            Some(n) => (
                n.get("Name")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                n.get("Id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            ),
            None => (path_id.clone(), path_id.clone()),
        }
    };

    // 真实 Docker 拒绝删除仍有容器接入的网络（除非先断开）。
    // mock 以前删总成功，让「在用网络不可删」在 mock 上测不出来。
    let in_use = {
        let containers = st.containers.lock().unwrap();
        containers.iter().any(|c| {
            container_network_names(c)
                .iter()
                .any(|n| n == &by_name || n == &by_id)
        })
    };
    if in_use {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({
                "message": format!("network {} has active endpoints", by_name)
            })),
        )
            .into_response();
    }
    st.networks.lock().unwrap().retain(|n| {
        let name = n.get("Name").and_then(|v| v.as_str());
        let id = n.get("Id").and_then(|v| v.as_str());
        name != Some(by_name.as_str()) && id != Some(by_id.as_str())
    });
    StatusCode::NO_CONTENT.into_response()
}

// ---------- 容器文件系统（/archive）----------

/// 把路径归一化：绝对路径、合并多余斜杠、去掉结尾斜杠（根目录除外）。
fn norm_archive_path(raw: &str) -> String {
    let p = raw.trim();
    if p.is_empty() {
        return "/".to_string();
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

/// 列出某目录的**直接子项**，按面板 `dp-ls` 脚本的 TSV 格式输出。
///
/// 面板的目录列举走容器内 `sh -c <脚本>`（Docker 的 archive 接口没有「只列一层」，
/// 列 `/` 会把整棵树打包）。mock 必须能执行同一段脚本，否则文件面板在
/// mock 环境里永远走回退路径，测不到真正的行为。
fn fs_list_tsv(tree: &FsTree, dir: &str) -> String {
    let dir = norm_archive_path(dir);
    let prefix = if dir == "/" {
        "/".to_string()
    } else {
        format!("{dir}/")
    };
    let mut rows: Vec<(String, bool, u64, u32, i64)> = Vec::new();
    for (full, node) in tree.iter() {
        let Some(rest) = full.strip_prefix(&prefix) else {
            continue;
        };
        if rest.is_empty() {
            continue;
        }
        // 只取第一层：rest 里不能再有斜杠（目录 key 以 / 结尾，去掉后判断）
        let name = rest.trim_end_matches('/');
        if name.contains('/') {
            continue;
        }
        rows.push((
            name.to_string(),
            node.is_dir,
            node.data.len() as u64,
            node.mode,
            node.mtime,
        ));
    }
    // 目录在前、名字升序（与真实 ls 的默认排序口径一致）
    rows.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let mut out = String::new();
    for (name, is_dir, size, mode, mtime) in rows {
        let kind = if is_dir { "d" } else { "f" };
        // 与真实 `ls -ld | cut -c1-10` 一致：首字符是类型位
        let perms = perms_string(mode, is_dir);
        let size = if is_dir { 0 } else { size };
        out.push_str(&format!("{name}\t{kind}\t{size}\t{perms}\t{mtime}\t\n"));
    }
    out
}

/// `0o755` → `drwxr-xr-x`（与 `ls -l` 对齐：首字符表示类型）。
fn perms_string(mode: u32, is_dir: bool) -> String {
    const BITS: [(u32, char); 9] = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut s = String::from(if is_dir { "d" } else { "-" });
    for (bit, ch) in BITS {
        s.push(if mode & bit != 0 { ch } else { '-' });
    }
    s
}

/// 模拟 `test -d` / `test -e`：返回 `d` / `f` / `x`。
fn fs_type_of(tree: &FsTree, path: &str) -> &'static str {
    let path = norm_archive_path(path);
    if path == "/" || tree.contains_key(&format!("{path}/")) {
        return "d";
    }
    if tree.contains_key(&path) {
        return "f";
    }
    "x"
}

/// 该路径是否存在于 mock 文件树里（文件与目录都算）。
fn fs_exists(tree: &FsTree, path: &str) -> bool {
    if path == "/" {
        return true;
    }
    tree.contains_key(path) || tree.contains_key(&format!("{path}/"))
}

/// 从内存文件系统里删除路径（目录则整棵子树），返回删掉的节点数。
/// 面板的删除接口走 `exec rm`，mock 用这个函数模拟真实效果。
fn fs_remove(tree: &mut FsTree, path: &str, recursive: bool) -> usize {
    if path == "/" || path.is_empty() {
        return 0;
    }
    let dir_key = format!("{path}/");
    let is_dir = tree.contains_key(&dir_key);
    let is_file = tree.contains_key(path);
    if !is_dir && !is_file {
        return 0;
    }
    if is_dir && !recursive {
        // 非递归删目录：只有空目录才允许
        let prefix = dir_key.clone();
        if tree.keys().any(|k| k.starts_with(&prefix) && k != &prefix) {
            return 0;
        }
    }
    let prefix = path.to_string();
    let keys: Vec<String> = tree
        .keys()
        .filter(|k| *k == &prefix || k.starts_with(&format!("{prefix}/")))
        .cloned()
        .collect();
    let n = keys.len();
    for k in keys {
        tree.remove(&k);
    }
    n
}

/// 生成某路径的 tar 归档（目录 → 整棵子树；文件 → 单条目）。
fn build_archive(tree: &FsTree, path: &str) -> Result<Vec<u8>, String> {
    let mut builder = tar::Builder::new(Vec::new());
    let is_dir = path == "/" || tree.contains_key(&format!("{path}/"));
    let base = if path == "/" { "" } else { path };
    let prefix = if path == "/" {
        "/".to_string()
    } else {
        format!("{path}/")
    };

    fn push_file(
        builder: &mut tar::Builder<Vec<u8>>,
        name: &str,
        node: &FsNode,
    ) -> Result<(), String> {
        let mut header = tar::Header::new_gnu();
        header.set_path(name).map_err(|e| e.to_string())?;
        header.set_size(node.data.len() as u64);
        header.set_mode(node.mode);
        header.set_mtime(node.mtime.max(0) as u64);
        header.set_cksum();
        builder
            .append(&header, node.data.as_slice())
            .map_err(|e| e.to_string())
    }

    if !is_dir {
        // 单文件：归档里用「相对于父目录」的名字
        let name = path.rsplit('/').next().unwrap_or("file");
        let Some(node) = tree.get(path) else {
            return Err(format!("no such file: {path}"));
        };
        push_file(&mut builder, name, node)?;
        return builder.into_inner().map_err(|e| e.to_string());
    }

    // 真实 Docker 的归档条目以「请求路径自身的 basename」开头，
    // 例如 GET /archive?path=/app 会得到 app/、app/index.html……
    // 面板靠「第一个条目是不是目录」判断请求的是目录还是文件，
    // mock 必须保持同样的形状，否则目录下载会被当成单文件。
    let base_name = if path == "/" {
        String::new()
    } else {
        path.rsplit('/').next().unwrap_or("").to_string()
    };
    if !base_name.is_empty() {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Directory);
        header
            .set_path(format!("{base_name}/"))
            .map_err(|e| e.to_string())?;
        header.set_size(0);
        header.set_mode(0o755);
        header.set_cksum();
        builder
            .append(&header, std::io::empty())
            .map_err(|e| e.to_string())?;
    }

    for (full, node) in tree.iter() {
        let Some(rest) = full.strip_prefix(&prefix) else {
            continue;
        };
        if rest.is_empty() {
            continue;
        }
        // 归档内路径相对于被请求路径的父目录
        let inner = rest.trim_end_matches('/');
        let rel = if base_name.is_empty() {
            inner.to_string()
        } else {
            format!("{base_name}/{inner}")
        };
        let rel = rel.as_str();
        if node.is_dir {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Directory);
            header
                .set_path(format!("{rel}/"))
                .map_err(|e| e.to_string())?;
            header.set_size(0);
            header.set_mode(node.mode);
            header.set_mtime(node.mtime.max(0) as u64);
            header.set_cksum();
            builder
                .append(&header, std::io::empty())
                .map_err(|e| e.to_string())?;
        } else {
            push_file(&mut builder, rel, node)?;
        }
    }
    let _ = base;
    builder.into_inner().map_err(|e| e.to_string())
}

/// 把上传的 tar 解到内存文件树里（模拟 Docker 的「解包到目录」语义）。
fn extract_into(tree: &mut FsTree, dir: &str, data: &[u8]) -> Result<usize, String> {
    let mut archive = tar::Archive::new(std::io::Cursor::new(data));
    let entries = archive.entries().map_err(|e| e.to_string())?;
    let mut count = 0usize;
    for entry in entries {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let header = entry.header().clone();
        let raw_path = entry
            .path()
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .to_string();
        let rel = norm_archive_path(&raw_path);
        let full = if dir == "/" {
            rel.clone()
        } else {
            format!("{dir}{rel}")
        };
        // 确保**父**目录存在。
        // 关键：不能把条目自身也建成目录，否则同一个路径会同时有文件节点和目录节点，
        // 之后读文件时会被误判成目录（表现为「写入成功但预览说这是目录」）。
        let owner = full.trim_end_matches('/');
        if let Some(idx) = owner.rfind('/') {
            let parent = &owner[..idx];
            let mut cur = String::new();
            for seg in parent.split('/') {
                if seg.is_empty() {
                    continue;
                }
                cur.push('/');
                cur.push_str(seg);
                if !tree.contains_key(&format!("{cur}/")) && !tree.contains_key(&cur) {
                    tree.insert(
                        format!("{cur}/"),
                        FsNode {
                            is_dir: true,
                            data: Vec::new(),
                            mode: 0o755,
                            mtime: now() as i64,
                        },
                    );
                }
            }
        }
        if header.entry_type().is_dir() {
            tree.insert(
                format!("{full}/"),
                FsNode {
                    is_dir: true,
                    data: Vec::new(),
                    mode: header.mode().unwrap_or(0o755),
                    mtime: now() as i64,
                },
            );
        } else {
            let mut buf = Vec::new();
            std::io::Read::read_to_end(&mut entry, &mut buf).map_err(|e| e.to_string())?;
            tree.insert(
                full.clone(),
                FsNode {
                    is_dir: false,
                    data: buf,
                    mode: header.mode().unwrap_or(0o644),
                    mtime: now() as i64,
                },
            );
        }
        count += 1;
    }
    Ok(count)
}

#[derive(serde::Deserialize)]
struct ArchiveQuery {
    path: String,
}

/// GET /containers/{id}/archive?path= —— 返回该路径的 tar 流
async fn get_archive(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Query(q): Query<ArchiveQuery>,
) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    let path = norm_archive_path(&q.path);
    let guard = st.files.lock().unwrap();
    let Some(tree) = guard.get(&id) else {
        return not_found(&id);
    };
    if !fs_exists(tree, &path) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": format!("no such file or directory: {path}") })),
        )
            .into_response();
    }
    match build_archive(tree, &path) {
        Ok(bytes) => (
            [(axum::http::header::CONTENT_TYPE, "application/x-tar")],
            bytes,
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "message": e })),
        )
            .into_response(),
    }
}

/// HEAD /containers/{id}/archive?path= —— Docker 用它返回打包后大小
async fn head_archive(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Query(q): Query<ArchiveQuery>,
) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    let path = norm_archive_path(&q.path);
    let guard = st.files.lock().unwrap();
    let Some(tree) = guard.get(&id) else {
        return not_found(&id);
    };
    if !fs_exists(tree, &path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let size = build_archive(tree, &path).map(|b| b.len()).unwrap_or(0);
    (
        StatusCode::OK,
        [(
            axum::http::header::HeaderName::from_static("x-docker-container-path-stat"),
            axum::http::header::HeaderValue::from_str(&format!(
                "{{\"name\":\"{}\",\"size\":{size},\"mode\":0,\"mtime\":\"2024-01-01T00:00:00Z\",\"linkTarget\":\"\"}}",
                path.rsplit('/').next().unwrap_or("")
            ))
            .unwrap_or(axum::http::header::HeaderValue::from_static("{}")),
        )],
    )
        .into_response()
}

/// PUT /containers/{id}/archive?path= —— 把 tar 解包进指定目录
async fn put_archive(
    State(st): State<MockState>,
    Path(id): Path<String>,
    Query(q): Query<ArchiveQuery>,
    body: axum::body::Bytes,
) -> Response {
    if find_container(&st, &id).is_none() {
        return not_found(&id);
    }
    let dir = norm_archive_path(&q.path);
    let mut guard = st.files.lock().unwrap();
    let Some(tree) = guard.get_mut(&id) else {
        return not_found(&id);
    };
    match extract_into(tree, &dir, &body) {
        Ok(_) => StatusCode::OK.into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "message": e })),
        )
            .into_response(),
    }
}

// ---------- 卷 ----------

fn volume_list() -> Vec<Value> {
    vec![
        json!({ "Name": "pgdata", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/pgdata/_data", "CreatedAt": "2024-01-01T00:00:00Z", "Scope": "local",
                "Labels": { "com.docker.compose.project": "demo", "com.docker.compose.volume": "pgdata" },
                "Options": {},
                "UsageData": { "Size": 120_000_000, "RefCount": 1 } }),
        json!({ "Name": "redisdata", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/redisdata/_data", "CreatedAt": "2024-01-02T00:00:00Z", "Scope": "local",
                "Labels": { "com.docker.compose.project": "demo", "com.docker.compose.volume": "redisdata" },
                "Options": {},
                "UsageData": { "Size": 4_000_000, "RefCount": 1 } }),
        // NFS 卷：演示 driver_opts 在详情页里的呈现
        json!({ "Name": "nfs-share", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/nfs-share/_data", "CreatedAt": "2024-01-04T00:00:00Z", "Scope": "local",
                "Labels": { "env": "prod", "team": "infra" },
                "Options": { "type": "nfs", "o": "addr=10.0.0.10,rw,nfsvers=4", "device": ":/export/data" },
                "UsageData": { "Size": 0, "RefCount": 0 } }),
        json!({ "Name": "orphan-vol", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/orphan-vol/_data", "CreatedAt": "2024-01-03T00:00:00Z", "Scope": "local",
                "Labels": {}, "Options": {}, "UsageData": { "Size": 0, "RefCount": 0 } }),
    ]
}

/// 存储卷详情。真实 Docker 的 inspect 返回与列表同一结构，只是 Labels/Options 完整。
async fn inspect_volume(State(st): State<MockState>, Path(name): Path<String>) -> Response {
    match st
        .volumes
        .lock()
        .unwrap()
        .iter()
        .find(|v| v.get("Name").and_then(|n| n.as_str()) == Some(name.as_str()))
    {
        Some(v) => Json(v.clone()).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": format!("no such volume: {name}") })),
        )
            .into_response(),
    }
}

/// 网络详情：在列表项基础上补多段 IPAM 与选项，覆盖详情页要展示的字段。
async fn inspect_network(State(st): State<MockState>, Path(id): Path<String>) -> Response {
    let mut all = network_list();
    // 运行时创建的网络也要能查详情
    all.extend(st.networks.lock().unwrap().iter().cloned());
    for (idx, net) in all.iter_mut().enumerate() {
        enrich_network_detail(net, idx);
    }
    match all.into_iter().find(|n| {
        n.get("Id").and_then(|v| v.as_str()) == Some(id.as_str())
            || n.get("Name").and_then(|v| v.as_str()) == Some(id.as_str())
    }) {
        Some(n) => Json(n).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(json!({ "message": format!("network {id} not found") })),
        )
            .into_response(),
    }
}

async fn list_volumes(State(st): State<MockState>) -> Json<Value> {
    Json(json!({ "Volumes": st.volumes.lock().unwrap().clone(), "Warnings": [] }))
}

/// 创建卷。真实 Docker 会把 Driver/DriverOpts/Labels 原样存在卷上并在 inspect 里返回，
/// mock 也保持有状态，否则前端建完再打开详情页会 404。
async fn create_volume(State(st): State<MockState>, Json(body): Json<Value>) -> Response {
    let name = body
        .get("Name")
        .and_then(|v| v.as_str())
        .unwrap_or("mock-vol")
        .to_string();
    let mut guard = st.volumes.lock().unwrap();
    if let Some(existing) = guard
        .iter()
        .find(|v| v.get("Name").and_then(|n| n.as_str()) == Some(name.as_str()))
    {
        // 真实 Docker 对同名卷不报错，直接返回已有卷
        return Json(existing.clone()).into_response();
    }
    let driver = body
        .get("Driver")
        .and_then(|v| v.as_str())
        .unwrap_or("local");
    let opts = body.get("DriverOpts").cloned().unwrap_or_else(|| json!({}));
    let labels = body.get("Labels").cloned().unwrap_or_else(|| json!({}));
    let vol = json!({
        "Name": name,
        "Driver": driver,
        "Mountpoint": format!("/var/lib/docker/volumes/{name}/_data"),
        "CreatedAt": "2024-01-01T00:00:00Z",
        "Scope": "local",
        "Labels": labels,
        "Options": opts,
        "UsageData": { "Size": 0, "RefCount": 0 }
    });
    guard.push(vol.clone());
    (StatusCode::CREATED, Json(vol)).into_response()
}

async fn prune_volumes(State(st): State<MockState>) -> Json<Value> {
    let mut guard = st.volumes.lock().unwrap();
    // 未被任何容器引用的卷才算孤立卷（真实 Docker 也是这个语义）
    let mut deleted: Vec<String> = Vec::new();
    guard.retain(|v| {
        let refs = v
            .get("UsageData")
            .and_then(|u| u.get("RefCount"))
            .and_then(|r| r.as_i64())
            .unwrap_or(0);
        if refs == 0 {
            if let Some(n) = v.get("Name").and_then(|n| n.as_str()) {
                deleted.push(n.to_string());
            }
            false
        } else {
            true
        }
    });
    Json(json!({ "VolumesDeleted": deleted, "SpaceReclaimed": 0 }))
}

async fn remove_volume(State(st): State<MockState>, Path(name): Path<String>) -> Response {
    // 真实 Docker 默认拒绝删除仍被容器引用的卷（除非 force）。
    // mock 以前无条件删成功，导致「在用卷不能被删」这条规则在 mock 上测不出来。
    let volume_in_use = {
        let containers = st.containers.lock().unwrap();
        containers
            .iter()
            .any(|c| c.volumes.iter().any(|m| m == &name))
    };
    if volume_in_use {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "message": format!("remove {name}: volume is in use - [{}]", name)
            })),
        )
            .into_response();
    }
    st.volumes
        .lock()
        .unwrap()
        .retain(|v| v.get("Name").and_then(|n| n.as_str()) != Some(name.as_str()));
    StatusCode::NO_CONTENT.into_response()
}
