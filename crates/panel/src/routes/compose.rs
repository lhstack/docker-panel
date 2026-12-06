//! Docker Compose 编排：解析 compose YAML，按依赖顺序创建并启动服务。
//!
//! 这里刻意不依赖外部 `docker compose` CLI（面板可能部署在没装它的机器上），
//! 而是直接翻译成 Docker Engine API 调用。支持的子集：
//! `services.{image,command,environment,ports,volumes,depends_on,restart,container_name,labels,networks}`
//! 以及顶层 `name / networks / volumes`。
//!
//! 不支持 `build`（面板里没有构建上下文的概念），遇到时返回明确的 400 而不是静默忽略。

use axum::extract::{Query, State};
use axum::Json;
use bollard::container::{Config, CreateContainerOptions, NetworkingConfig, StartContainerOptions};
use bollard::models::{
    EndpointSettings, HostConfig, PortBinding, RestartPolicy, RestartPolicyNameEnum,
};
use bollard::network::CreateNetworkOptions;
use bollard::volume::CreateVolumeOptions;
use serde::Deserialize;
use serde_json::{json, Value};
use serde_yaml::Value as YamlValue;
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::auth::AuthUser;
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

/// compose 项目在容器上打的标签（与官方 compose 保持一致）
const LABEL_PROJECT: &str = "com.docker.compose.project";
const LABEL_SERVICE: &str = "com.docker.compose.service";

#[derive(Debug, Deserialize)]
pub struct ComposeReq {
    pub host_id: Option<i64>,
    /// compose 文件内容（YAML）
    pub yaml: String,
    /// 项目名；留空时取 YAML 顶层 name，再退回 "default"
    pub project: Option<String>,
}

// ---------- YAML 结构 ----------

#[derive(Debug, Deserialize, Default)]
struct ComposeFile {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    services: BTreeMap<String, ComposeService>,
    #[serde(default)]
    networks: BTreeMap<String, YamlValue>,
    /// 顶层命名卷声明。实际创建时以服务里引用的卷名为准
    /// （compose 允许只声明不用，也允许隐式引用），这里保留以便未来做校验。
    #[serde(default)]
    #[allow(dead_code)]
    volumes: BTreeMap<String, YamlValue>,
}

#[derive(Debug, Deserialize, Default)]
struct ComposeService {
    image: Option<String>,
    /// 面板不支持构建上下文，存在即报错
    build: Option<YamlValue>,
    command: Option<YamlValue>,
    entrypoint: Option<YamlValue>,
    environment: Option<YamlValue>,
    ports: Option<Vec<YamlValue>>,
    volumes: Option<Vec<String>>,
    depends_on: Option<YamlValue>,
    restart: Option<String>,
    container_name: Option<String>,
    labels: Option<YamlValue>,
    networks: Option<YamlValue>,
}

/// 解析后的单个服务（已完成格式校验与归一化）
#[derive(Debug, Clone)]
struct Plan {
    service: String,
    container_name: String,
    image: String,
    cmd: Option<Vec<String>>,
    entrypoint: Option<Vec<String>>,
    env: Vec<String>,
    port_bindings: HashMap<String, Option<Vec<PortBinding>>>,
    exposed: HashMap<String, HashMap<(), ()>>,
    binds: Vec<String>,
    named_volumes: Vec<String>,
    restart: RestartPolicyNameEnum,
    labels: HashMap<String, String>,
    networks: Vec<String>,
    depends_on: Vec<String>,
}

/// 解析并校验 compose 文件，返回按依赖排序后的服务计划。
fn parse_compose(yaml: &str, project_override: Option<&str>) -> ApiResult<(String, Vec<Plan>)> {
    let file: ComposeFile = serde_yaml::from_str(yaml)
        .map_err(|e| ApiError::BadRequest(format!("YAML 解析失败: {e}")))?;

    if file.services.is_empty() {
        return Err(ApiError::BadRequest(
            "compose 文件里没有任何 services".into(),
        ));
    }

    let project = project_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| file.name.clone().map(|n| n.trim().to_string()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "default".to_string());
    validate_project_name(&project)?;

    let mut plans = Vec::new();
    for (name, svc) in &file.services {
        validate_service_name(name)?;
        if svc.build.is_some() {
            return Err(ApiError::BadRequest(format!(
                "服务 {name} 使用了 build：面板不支持构建上下文，请先在别处构建镜像并改用 image"
            )));
        }
        let image = svc
            .image
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::BadRequest(format!("服务 {name} 缺少 image（面板不支持 build）"))
            })?
            .to_string();

        let mut exposed: HashMap<String, HashMap<(), ()>> = HashMap::new();
        let mut port_bindings: HashMap<String, Option<Vec<PortBinding>>> = HashMap::new();
        for p in svc.ports.clone().unwrap_or_default() {
            let (host_ip, host_port, container_port, proto) = parse_port(&p).ok_or_else(|| {
                ApiError::BadRequest(format!(
                    "服务 {name} 的端口格式不正确: {}",
                    yaml_display(&p)
                ))
            })?;
            let key = format!("{container_port}/{proto}");
            exposed.insert(key.clone(), HashMap::new());
            if let Some(hp) = host_port {
                port_bindings.insert(
                    key,
                    Some(vec![PortBinding {
                        host_ip: Some(host_ip),
                        host_port: Some(hp.to_string()),
                    }]),
                );
            }
        }

        let mut binds = Vec::new();
        let mut named_volumes = Vec::new();
        for v in svc.volumes.clone().unwrap_or_default() {
            let parsed = parse_volume(&v).ok_or_else(|| {
                ApiError::BadRequest(format!("服务 {name} 的挂载格式不正确: {v}"))
            })?;
            if is_host_path(&parsed.0) {
                binds.push(format!(
                    "{}:{}{}",
                    parsed.0,
                    parsed.1,
                    if parsed.2 { ":ro" } else { "" }
                ));
            } else {
                // 命名卷：容器侧路径直接引用卷名
                named_volumes.push(parsed.0.clone());
                binds.push(format!(
                    "{}:{}{}",
                    parsed.0,
                    parsed.1,
                    if parsed.2 { ":ro" } else { "" }
                ));
            }
        }

        let mut labels = parse_kv_map(svc.labels.clone(), name, "labels")?;
        labels.insert(LABEL_PROJECT.to_string(), project.clone());
        labels.insert(LABEL_SERVICE.to_string(), name.clone());

        let networks = parse_networks(svc.networks.clone(), &file, name)?;

        plans.push(Plan {
            service: name.clone(),
            container_name: svc
                .container_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{project}-{name}-1")),
            image,
            cmd: parse_command(svc.command.clone()),
            entrypoint: parse_command(svc.entrypoint.clone()),
            env: parse_kv_list(svc.environment.clone(), name, "environment")?,
            port_bindings,
            exposed,
            binds,
            named_volumes,
            restart: match svc.restart.as_deref().unwrap_or("unless-stopped") {
                "always" => RestartPolicyNameEnum::ALWAYS,
                "no" => RestartPolicyNameEnum::NO,
                "on-failure" => RestartPolicyNameEnum::ON_FAILURE,
                "unless-stopped" => RestartPolicyNameEnum::UNLESS_STOPPED,
                other => {
                    return Err(ApiError::BadRequest(format!(
                        "服务 {name} 的 restart 值不支持: {other}"
                    )))
                }
            },
            labels,
            networks,
            depends_on: parse_depends_on(svc.depends_on.clone()),
        });
    }

    // depends_on 必须指向真实存在的服务
    let names: HashSet<&str> = plans.iter().map(|p| p.service.as_str()).collect();
    for p in &plans {
        for d in &p.depends_on {
            if !names.contains(d.as_str()) {
                return Err(ApiError::BadRequest(format!(
                    "服务 {} 依赖了不存在的服务 {d}",
                    p.service
                )));
            }
        }
    }

    let ordered = topo_sort(plans)?;
    Ok((project, ordered))
}

fn validate_project_name(name: &str) -> ApiResult<()> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::BadRequest(format!(
            "项目名只能包含字母、数字、_ 和 -：{name}"
        )));
    }
    Ok(())
}

fn validate_service_name(name: &str) -> ApiResult<()> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::BadRequest(format!(
            "服务名只能包含字母、数字、_ 和 -：{name}"
        )));
    }
    Ok(())
}

/// Kahn 拓扑排序；依赖先启动。存在环时返回明确错误。
fn topo_sort(plans: Vec<Plan>) -> ApiResult<Vec<Plan>> {
    let index: HashMap<String, usize> = plans
        .iter()
        .enumerate()
        .map(|(i, p)| (p.service.clone(), i))
        .collect();
    let mut indeg = vec![0usize; plans.len()];
    let mut edges: Vec<Vec<usize>> = vec![Vec::new(); plans.len()];
    for (i, p) in plans.iter().enumerate() {
        for d in &p.depends_on {
            let j = index[d];
            edges[j].push(i);
            indeg[i] += 1;
        }
    }

    let mut queue: Vec<usize> = (0..plans.len()).filter(|&i| indeg[i] == 0).collect();
    queue.sort_unstable();
    let mut order = Vec::with_capacity(plans.len());
    let mut head = 0;
    while head < queue.len() {
        let i = queue[head];
        head += 1;
        order.push(i);
        for &next in &edges[i] {
            indeg[next] -= 1;
            if indeg[next] == 0 {
                queue.push(next);
            }
        }
    }

    if order.len() != plans.len() {
        let stuck: Vec<&str> = plans
            .iter()
            .enumerate()
            .filter(|(i, _)| indeg[*i] > 0)
            .map(|(_, p)| p.service.as_str())
            .collect();
        return Err(ApiError::BadRequest(format!(
            "depends_on 存在循环依赖: {}",
            stuck.join(", ")
        )));
    }

    let mut slots: Vec<Option<Plan>> = plans.into_iter().map(Some).collect();
    Ok(order.into_iter().filter_map(|i| slots[i].take()).collect())
}

fn parse_command(v: Option<YamlValue>) -> Option<Vec<String>> {
    match v? {
        YamlValue::String(s) => Some(s.split_whitespace().map(str::to_string).collect()),
        YamlValue::Sequence(seq) => Some(
            seq.into_iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect(),
        ),
        _ => None,
    }
}

/// environment 既可以是 `KEY=VALUE` 列表，也可以是 map
fn parse_kv_list(v: Option<YamlValue>, svc: &str, field: &str) -> ApiResult<Vec<String>> {
    let Some(v) = v else {
        return Ok(Vec::new());
    };
    let num_of = |e: &YamlValue| {
        ApiError::BadRequest(format!(
            "服务 {svc} 的 {field} 格式不正确: {}",
            yaml_display(e)
        ))
    };
    match v {
        YamlValue::Sequence(seq) => {
            let mut out = Vec::new();
            for item in seq {
                match item {
                    YamlValue::String(s) => out.push(s),
                    // `- KEY: value` 这种写法在 compose 里等价于 KEY=value
                    YamlValue::Mapping(m) => {
                        for (k, val) in m {
                            let k = k.as_str().unwrap_or_default();
                            out.push(format!("{k}={}", scalar_to_string(&val)));
                        }
                    }
                    other => return Err(num_of(&other)),
                }
            }
            Ok(out)
        }
        YamlValue::Mapping(m) => Ok(m
            .into_iter()
            .map(|(k, val)| {
                format!(
                    "{}={}",
                    k.as_str().unwrap_or_default(),
                    scalar_to_string(&val)
                )
            })
            .collect()),
        other => Err(num_of(&other)),
    }
}

fn parse_kv_map(
    v: Option<YamlValue>,
    svc: &str,
    field: &str,
) -> ApiResult<HashMap<String, String>> {
    let mut out = HashMap::new();
    let Some(v) = v else {
        return Ok(out);
    };
    match v {
        YamlValue::Sequence(seq) => {
            for item in seq {
                if let Some(s) = item.as_str() {
                    if let Some((k, val)) = s.split_once('=') {
                        out.insert(k.trim().to_string(), val.trim().to_string());
                    }
                }
            }
        }
        YamlValue::Mapping(m) => {
            for (k, val) in m {
                out.insert(
                    k.as_str().unwrap_or_default().to_string(),
                    scalar_to_string(&val),
                );
            }
        }
        other => {
            return Err(ApiError::BadRequest(format!(
                "服务 {svc} 的 {field} 格式不正确: {}",
                yaml_display(&other)
            )))
        }
    }
    Ok(out)
}

/// YAML 值的人读形式（serde_yaml 的 Value 没有实现 Display）
fn yaml_display(v: &YamlValue) -> String {
    match v {
        YamlValue::String(s) => s.clone(),
        other => serde_yaml::to_string(other)
            .unwrap_or_default()
            .trim()
            .to_string(),
    }
}

fn scalar_to_string(v: &YamlValue) -> String {
    match v {
        YamlValue::String(s) => s.clone(),
        YamlValue::Number(n) => n.to_string(),
        YamlValue::Bool(b) => b.to_string(),
        YamlValue::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// depends_on 支持列表与 map 两种写法
fn parse_depends_on(v: Option<YamlValue>) -> Vec<String> {
    match v {
        Some(YamlValue::Sequence(seq)) => seq
            .into_iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect(),
        Some(YamlValue::Mapping(m)) => m
            .keys()
            .filter_map(|k| k.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    }
}

/// networks 支持列表、map、单字符串；返回要接入的网络名（项目内网络会加项目前缀）
fn parse_networks(v: Option<YamlValue>, file: &ComposeFile, svc: &str) -> ApiResult<Vec<String>> {
    let declared: Vec<String> = match v {
        None => file.networks.keys().cloned().collect(),
        Some(YamlValue::Sequence(seq)) => seq
            .into_iter()
            .filter_map(|x| x.as_str().map(str::to_string))
            .collect(),
        Some(YamlValue::Mapping(m)) => m
            .keys()
            .filter_map(|k| k.as_str().map(str::to_string))
            .collect(),
        Some(YamlValue::String(s)) => vec![s],
        Some(other) => {
            return Err(ApiError::BadRequest(format!(
                "服务 {svc} 的 networks 格式不正确: {}",
                yaml_display(&other)
            )))
        }
    };
    for n in &declared {
        if n == "default" {
            continue;
        }
        if !file.networks.is_empty() && !file.networks.contains_key(n) {
            return Err(ApiError::BadRequest(format!(
                "服务 {svc} 引用了未在顶层 networks 中声明的网络: {n}"
            )));
        }
    }
    Ok(declared)
}

/// 端口支持 `80`、`8080:80`、`127.0.0.1:8080:80`、`8080:80/udp`
fn parse_port(v: &YamlValue) -> Option<(String, Option<u16>, u16, String)> {
    // 长语法 { target: 80, published: 8080, protocol: tcp, host_ip: 0.0.0.0 }
    if let YamlValue::Mapping(m) = v {
        let get_str = |k: &str| {
            m.get(YamlValue::String(k.to_string()))
                .map(scalar_to_string)
                .filter(|s| !s.is_empty())
        };
        let target: u16 = get_str("target")?.parse().ok()?;
        let host_port = get_str("published").and_then(|p| p.parse().ok());
        let proto = get_str("protocol").unwrap_or_else(|| "tcp".into());
        let host_ip = get_str("host_ip").unwrap_or_else(|| "0.0.0.0".into());
        return Some((host_ip, host_port, target, proto));
    }

    let raw = v.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let (body, proto) = match raw.split_once('/') {
        Some((b, p)) => (b, p.to_string()),
        None => (raw, "tcp".to_string()),
    };
    if !matches!(proto.as_str(), "tcp" | "udp" | "sctp") {
        return None;
    }
    let parts: Vec<&str> = body.split(':').collect();
    match parts.as_slice() {
        [container] => {
            let c: u16 = container.parse().ok()?;
            Some(("0.0.0.0".into(), None, c, proto))
        }
        [host, container] => {
            let hp: u16 = host.parse().ok()?;
            let c: u16 = container.parse().ok()?;
            Some(("0.0.0.0".into(), Some(hp), c, proto))
        }
        [ip, host, container] => {
            let hp: u16 = host.parse().ok()?;
            let c: u16 = container.parse().ok()?;
            Some((ip.to_string(), Some(hp), c, proto))
        }
        _ => None,
    }
}

fn parse_volume(v: &str) -> Option<(String, String, bool)> {
    let parts: Vec<&str> = v.split(':').collect();
    match parts.as_slice() {
        [src, dst] => Some((src.to_string(), dst.to_string(), false)),
        [src, dst, mode] => Some((
            src.to_string(),
            dst.to_string(),
            mode.split(',').any(|m| m == "ro"),
        )),
        _ => None,
    }
}

fn is_host_path(src: &str) -> bool {
    src.starts_with('/') || src.starts_with('.') || src.starts_with('~')
}

// ---------- 接口 ----------

/// POST /api/compose/validate — 只解析和校验，不产生任何副作用
pub async fn validate(_user: AuthUser, Json(req): Json<ComposeReq>) -> ApiResult<Json<Value>> {
    let (project, plans) = parse_compose(&req.yaml, req.project.as_deref())?;
    Ok(Json(json!({
        "project": project,
        "services": plans.iter().map(|p| json!({
            "name": p.service,
            "container_name": p.container_name,
            "image": p.image,
            "depends_on": p.depends_on,
            "ports": p.port_bindings.keys().cloned().collect::<Vec<_>>(),
            "volumes": p.binds,
            "networks": p.networks,
        })).collect::<Vec<_>>(),
    })))
}

/// POST /api/compose/up — 按依赖顺序创建并启动服务
pub async fn up(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<ComposeReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let (project, plans) = parse_compose(&req.yaml, req.project.as_deref())?;
    let (host, docker) = crate::docker::connect(&state, req.host_id).await?;

    // 把原始 YAML 存下来：面板不依赖 docker compose CLI，
    // 项目文件只在本进程内存里出现过，不存就意味着事后无法回答「当初写了什么」。
    // 先落库（幂等 upsert），再编排；失败也不回滚文件，
    // 因为用户往往正是要看到「文件已存但部署失败」并据此修。
    // 存的是**实际连上的集群 id**，而不是请求里的 Option：
    // 否则「不带 host_id 部署」与「带 host_id 查询」会落到两套键上，容器详情读不到 YAML。
    save_project_yaml(&state, Some(host.id), &project, &req.yaml).await?;

    // 项目内网络：确保存在（`{project}_{net}`），已存在时复用
    let mut ensured: HashSet<String> = HashSet::new();
    for plan in &plans {
        for net in &plan.networks {
            let net_name = if net == "default" {
                format!("{project}_default")
            } else {
                format!("{project}_{net}")
            };
            if ensured.contains(&net_name) {
                continue;
            }
            let exists = docker
                .list_networks(Some(bollard::network::ListNetworksOptions::<String> {
                    filters: HashMap::from([("name".to_string(), vec![net_name.clone()])]),
                }))
                .await
                .map(|list| list.iter().any(|n| n.name.as_deref() == Some(&net_name)))
                .unwrap_or(false);
            if !exists {
                docker
                    .create_network(CreateNetworkOptions {
                        name: net_name.clone(),
                        check_duplicate: true,
                        driver: "bridge".to_string(),
                        ..Default::default()
                    })
                    .await
                    .map_err(|e| ApiError::Docker(format!("创建项目网络 {net_name} 失败: {e}")))?;
            }
            ensured.insert(net_name);
        }
    }

    let mut created: Vec<Value> = Vec::new();
    for plan in &plans {
        // 镜像不在本地时先拉取：compose 的镜像通常都是外部仓库引用，
        // 不先拉就必然报 “No such image”，而用户填写 yaml 时无从得知。
        // 同一项目内多个服务常常共享镜像，ensure_image 命中本地后会直接返回。
        if let Err(e) = crate::pulls::ensure_image(&state, &docker, host.id, &plan.image).await {
            // 单个服务镜像拉不下来不应拖垓整个项目：把失败信息带上服务名向上报，
            // 已创建的服务留原样（用户修正后重部署是幂等的）。
            return Err(ApiError::Docker(format!(
                "服务 {} 的镜像 {} 拉取失败: {e}",
                plan.service, plan.image
            )));
        }

        // 声明式：同名项目容器已存在则先移除，保证可重复执行
        if docker
            .inspect_container(&plan.container_name, None)
            .await
            .is_ok()
        {
            let _ = docker
                .remove_container(
                    &plan.container_name,
                    Some(bollard::container::RemoveContainerOptions {
                        force: true,
                        v: false,
                        ..Default::default()
                    }),
                )
                .await;
        }

        for vol in &plan.named_volumes {
            let _ = docker
                .create_volume(CreateVolumeOptions {
                    name: vol.clone(),
                    driver: "local".to_string(),
                    ..Default::default()
                })
                .await;
        }

        let networking = plan.networks.first().map(|net| NetworkingConfig {
            endpoints_config: HashMap::from([(
                if net == "default" {
                    format!("{project}_default")
                } else {
                    format!("{project}_{net}")
                },
                EndpointSettings::default(),
            )]),
        });

        let config = Config {
            image: Some(plan.image.clone()),
            cmd: plan.cmd.clone(),
            entrypoint: plan.entrypoint.clone(),
            env: if plan.env.is_empty() {
                None
            } else {
                Some(plan.env.clone())
            },
            exposed_ports: if plan.exposed.is_empty() {
                None
            } else {
                Some(plan.exposed.clone())
            },
            labels: Some(plan.labels.clone()),
            networking_config: networking,
            host_config: Some(HostConfig {
                port_bindings: if plan.port_bindings.is_empty() {
                    None
                } else {
                    Some(plan.port_bindings.clone())
                },
                binds: if plan.binds.is_empty() {
                    None
                } else {
                    Some(plan.binds.clone())
                },
                restart_policy: Some(RestartPolicy {
                    name: Some(plan.restart),
                    maximum_retry_count: None,
                }),
                ..Default::default()
            }),
            ..Default::default()
        };

        let res = docker
            .create_container(
                Some(CreateContainerOptions {
                    name: plan.container_name.as_str(),
                    platform: None,
                }),
                config,
            )
            .await
            .map_err(|e| ApiError::Docker(format!("创建服务 {} 失败: {e}", plan.service)))?;

        docker
            .start_container(&res.id, None::<StartContainerOptions<String>>)
            .await
            .map_err(|e| ApiError::Docker(format!("启动服务 {} 失败: {e}", plan.service)))?;

        created.push(json!({
            "service": plan.service,
            "container": plan.container_name,
            "id": res.id,
        }));
    }

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "compose.up",
        Some(project.clone()),
        Some(format!("{} 个服务", created.len())),
        "ok",
    )
    .await;

    Ok(Json(json!({ "project": project, "services": created })))
}

/// POST /api/compose/down — 停止并移除某个项目的全部容器
pub async fn down(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
    Json(req): Json<DownReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    if req.project.trim().is_empty() {
        return Err(ApiError::BadRequest("项目名不能为空".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let container_ids = project_containers(&docker, &req.project).await?;
    let mut removed = 0;
    for id in &container_ids {
        let _ = docker
            .stop_container(id, Some(bollard::container::StopContainerOptions { t: 10 }))
            .await;
        if docker
            .remove_container(
                id,
                Some(bollard::container::RemoveContainerOptions {
                    force: true,
                    v: req.volumes.unwrap_or(false),
                    ..Default::default()
                }),
            )
            .await
            .is_ok()
        {
            removed += 1;
        }
    }

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "compose.down",
        Some(req.project.clone()),
        Some(format!("移除 {removed} 个容器")),
        "ok",
    )
    .await;

    Ok(Json(json!({ "project": req.project, "removed": removed })))
}

#[derive(Debug, Deserialize)]
pub struct DownReq {
    pub project: String,
    #[serde(default)]
    pub volumes: Option<bool>,
}

/// GET /api/compose/projects — 列出带 compose 标签的项目及其容器状态
pub async fn projects(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<Value>> {
    // 已保存的原始文件：项目名 → yaml（列表里只需要告诉前端「有没有」）
    let saved = load_project_yaml_map(&state, q.host_id).await?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let containers = docker
        .list_containers(Some(bollard::container::ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await?;

    let mut grouped: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for c in containers {
        let labels = c.labels.clone().unwrap_or_default();
        let Some(project) = labels.get(LABEL_PROJECT) else {
            continue;
        };
        grouped.entry(project.clone()).or_default().push(json!({
            "service": labels.get(LABEL_SERVICE).cloned().unwrap_or_default(),
            "name": c.names.as_ref().and_then(|n| n.first()).map(|n| n.trim_start_matches('/').to_string()).unwrap_or_default(),
            "id": c.id.unwrap_or_default(),
            "image": c.image.unwrap_or_default(),
            "state": c.state.unwrap_or_default(),
            "status": c.status.unwrap_or_default(),
        }));
    }

    let list: Vec<Value> = grouped
        .into_iter()
        .map(|(project, services)| {
            let total = services.len();
            let running = services.iter().filter(|s| s["state"] == "running").count();
            json!({
                "project": project,
                "services": services,
                "total": total,
                "running": running,
                // 早期版本/外部 compose 创建的项目没有存过文件，前端按钮应置灰并说明原因
                "has_file": saved.contains_key(&project),
            })
        })
        .collect();

    Ok(Json(Value::Array(list)))
}

/// 保存项目的原始 compose 文件（按 host_id + project 幂等 upsert）。
async fn save_project_yaml(
    state: &AppState,
    host_id: Option<i64>,
    project: &str,
    yaml: &str,
) -> ApiResult<()> {
    let ts = now();
    sqlx::query(
        "INSERT INTO compose_projects (host_id, project, yaml, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(host_id, project) DO UPDATE SET yaml = excluded.yaml, updated_at = excluded.updated_at",
    )
    .bind(host_id)
    .bind(project)
    .bind(yaml)
    .bind(ts)
    .bind(ts)
    .execute(&state.db)
    .await?;
    Ok(())
}

/// 读出某集群下所有项目的原始文件（列表接口只需要知道「有没有」）。
async fn load_project_yaml_map(
    state: &AppState,
    host_id: Option<i64>,
) -> ApiResult<HashMap<String, String>> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT project, yaml FROM compose_projects WHERE host_id IS ?")
            .bind(host_id)
            .fetch_all(&state.db)
            .await?;
    Ok(rows.into_iter().collect())
}

/// GET /api/compose/projects/{project}/file —— 返回原始 compose 文件内容
pub async fn project_file(
    State(state): State<AppState>,
    _user: AuthUser,
    axum::extract::Path(project): axum::extract::Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<Value>> {
    let row: Option<(String, i64, i64)> = sqlx::query_as(
        "SELECT yaml, created_at, updated_at FROM compose_projects WHERE host_id IS ? AND project = ?",
    )
    .bind(q.host_id)
    .bind(&project)
    .fetch_optional(&state.db)
    .await?;

    match row {
        Some((yaml, created_at, updated_at)) => Ok(Json(json!({
            "project": project,
            "yaml": yaml,
            "created_at": created_at,
            "updated_at": updated_at,
        }))),
        None => Err(ApiError::NotFound(format!(
            "项目 {project} 的原始 compose 文件未保存（可能是外部 docker compose 创建的）"
        ))),
    }
}

/// 列出属于某个项目的容器 ID
async fn project_containers(docker: &bollard::Docker, project: &str) -> ApiResult<Vec<String>> {
    let containers = docker
        .list_containers(Some(bollard::container::ListContainersOptions::<String> {
            all: true,
            filters: HashMap::from([(
                "label".to_string(),
                vec![format!("{LABEL_PROJECT}={project}")],
            )]),
            ..Default::default()
        }))
        .await?;
    Ok(containers.into_iter().filter_map(|c| c.id).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
name: demo
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: secret
    volumes:
      - pgdata:/var/lib/postgresql/data
  web:
    image: nginx:1.25-alpine
    depends_on:
      - db
    ports:
      - "8080:80"
      - "127.0.0.1:8443:443/tcp"
    environment:
      - TZ=Asia/Shanghai
    command: nginx -g 'daemon off;'
    restart: always
volumes:
  pgdata: {}
"#;

    #[test]
    fn parses_sample_and_orders_by_dependency() {
        let (project, plans) = parse_compose(SAMPLE, None).unwrap();
        assert_eq!(project, "demo");
        assert_eq!(plans.len(), 2);
        // db 被 web 依赖，必须排在前面
        assert_eq!(plans[0].service, "db");
        assert_eq!(plans[1].service, "web");
        assert_eq!(plans[1].container_name, "demo-web-1");
        assert_eq!(plans[1].restart, RestartPolicyNameEnum::ALWAYS);
        assert!(plans[1].port_bindings.contains_key("80/tcp"));
        assert!(plans[1].port_bindings.contains_key("443/tcp"));
        assert_eq!(plans[0].named_volumes, vec!["pgdata".to_string()]);
    }

    #[test]
    fn build_is_rejected_with_clear_message() {
        let yaml = "services:\n  web:\n    build: .\n";
        let err = parse_compose(yaml, None).unwrap_err().to_string();
        assert!(err.contains("build"), "错误信息应提到 build: {err}");
    }

    #[test]
    fn circular_dependency_is_rejected() {
        let yaml = r#"
services:
  a:
    image: busybox
    depends_on: [b]
  b:
    image: busybox
    depends_on: [a]
"#;
        let err = parse_compose(yaml, None).unwrap_err().to_string();
        assert!(err.contains("循环"), "应提示循环依赖: {err}");
    }

    #[test]
    fn unknown_dependency_is_rejected() {
        let yaml = "services:\n  web:\n    image: nginx\n    depends_on: [db]\n";
        let err = parse_compose(yaml, None).unwrap_err().to_string();
        assert!(err.contains("不存在"), "应提示依赖不存在: {err}");
    }

    #[test]
    fn empty_services_is_rejected() {
        assert!(parse_compose("services: {}\n", None).is_err());
        assert!(parse_compose("not: [valid", None).is_err());
    }

    #[test]
    fn port_forms_are_parsed() {
        assert_eq!(
            parse_port(&YamlValue::String("80".into())),
            Some(("0.0.0.0".into(), None, 80, "tcp".into()))
        );
        assert_eq!(
            parse_port(&YamlValue::String("8080:80".into())),
            Some(("0.0.0.0".into(), Some(8080), 80, "tcp".into()))
        );
        assert_eq!(
            parse_port(&YamlValue::String("127.0.0.1:8080:80/udp".into())),
            Some(("127.0.0.1".into(), Some(8080), 80, "udp".into()))
        );
        assert_eq!(parse_port(&YamlValue::String("not-a-port".into())), None);
        assert_eq!(
            parse_port(&YamlValue::String("8080:80/sctp".into())),
            Some(("0.0.0.0".into(), Some(8080), 80, "sctp".into()))
        );
    }

    #[test]
    fn project_name_is_validated() {
        let ok = "services:\n  a:\n    image: busybox\n";
        assert_eq!(parse_compose(ok, Some("my-proj")).unwrap().0, "my-proj");
        assert!(parse_compose(ok, Some("bad name")).is_err());
        assert!(
            parse_compose(ok, Some("")).is_ok(),
            "空项目名应回退到默认值"
        );
    }

    #[test]
    fn depends_on_map_form_is_supported() {
        let yaml = r#"
services:
  db:
    image: postgres:16
  web:
    image: nginx
    depends_on:
      db:
        condition: service_started
"#;
        let (_, plans) = parse_compose(yaml, None).unwrap();
        assert_eq!(plans[0].service, "db");
        assert_eq!(plans[1].depends_on, vec!["db".to_string()]);
    }
}
