//! 容器：列表、详情、启停、日志、实时统计、进程。

use axum::extract::{Path, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::Json;
use bollard::container::{
    Config, CreateContainerOptions, KillContainerOptions, ListContainersOptions, LogsOptions,
    NetworkingConfig, RemoveContainerOptions, RestartContainerOptions, StartContainerOptions,
    StatsOptions, StopContainerOptions,
};
use bollard::models::{EndpointSettings, HostConfig, HostConfigLogConfig, PortBinding};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::auth::AuthUser;
use crate::db::{CreateContainerReq, NetworkAttachment};
use crate::docker::stats::ContainerStats;
use crate::docker::ContainerDto;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct ContainerQuery {
    pub host_id: Option<i64>,
    pub all: Option<bool>,
    pub keyword: Option<String>,
    pub status: Option<String>,
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<ContainerQuery>,
) -> ApiResult<Json<Vec<ContainerDto>>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let mut filters: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(status) = q.status.as_ref().filter(|s| !s.is_empty() && *s != "all") {
        filters.insert("status".into(), vec![status.clone()]);
    }

    let opts = ListContainersOptions {
        all: q.all.unwrap_or(true),
        filters,
        ..Default::default()
    };

    let mut items: Vec<ContainerDto> = docker
        .list_containers(Some(opts))
        .await?
        .into_iter()
        .map(ContainerDto::from_summary)
        .collect();

    if let Some(kw) = q
        .keyword
        .as_ref()
        .map(|k| k.trim().to_lowercase())
        .filter(|k| !k.is_empty())
    {
        items.retain(|c| {
            c.name.to_lowercase().contains(&kw)
                || c.image.to_lowercase().contains(&kw)
                || c.id.starts_with(&kw)
        });
    }

    // 运行中的排在前面，其次按创建时间倒序
    items.sort_by(|a, b| {
        let rank = |s: &str| match s {
            "running" => 0,
            "paused" => 1,
            "restarting" => 2,
            "created" => 3,
            _ => 4,
        };
        rank(&a.state)
            .cmp(&rank(&b.state))
            .then(b.created.cmp(&a.created))
    });

    Ok(Json(items))
}

pub async fn inspect(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<serde_json::Value>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let info = docker.inspect_container(&id, None).await?;
    let json = serde_json::to_value(&info).map_err(|e| ApiError::Internal(e.to_string()))?;
    Ok(Json(json))
}

#[derive(Debug, Deserialize)]
pub struct HostOnly {
    pub host_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct ActionReq {
    pub host_id: Option<i64>,
    /// start | stop | restart | pause | unpause | kill | remove
    pub action: String,
    pub force: Option<bool>,
}

pub async fn action(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ActionReq>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;

    let result = match req.action.as_str() {
        "start" => {
            docker
                .start_container(&id, None::<StartContainerOptions<String>>)
                .await
        }
        "stop" => {
            docker
                .stop_container(&id, Some(StopContainerOptions { t: 10 }))
                .await
        }
        "restart" => {
            docker
                .restart_container(&id, Some(RestartContainerOptions { t: 10 }))
                .await
        }
        "pause" => docker.pause_container(&id).await,
        "unpause" => docker.unpause_container(&id).await,
        "kill" => {
            docker
                .kill_container(&id, Some(KillContainerOptions { signal: "SIGKILL" }))
                .await
        }
        "remove" => {
            docker
                .remove_container(
                    &id,
                    Some(RemoveContainerOptions {
                        force: req.force.unwrap_or(false),
                        v: true,
                        ..Default::default()
                    }),
                )
                .await
        }
        other => {
            return Err(ApiError::BadRequest(format!("不支持的操作: {other}")));
        }
    };

    match result {
        Ok(()) => {
            record(
                &state,
                Some(user.id),
                Some(user.username),
                &format!("container.{}", req.action),
                Some(id),
                None,
                "ok",
            )
            .await;
            Ok(Json(serde_json::json!({ "ok": true })))
        }
        Err(e) => {
            record(
                &state,
                Some(user.id),
                Some(user.username),
                &format!("container.{}", req.action),
                Some(id.clone()),
                Some(e.to_string()),
                "error",
            )
            .await;
            Err(e.into())
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct LogQuery {
    pub host_id: Option<i64>,
    pub tail: Option<i64>,
    pub follow: Option<bool>,
    pub timestamps: Option<bool>,
    pub since: Option<i64>,
}

/// 日志流：SSE 推送，适合 Web 与 H5 直接消费。
pub async fn logs(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<LogQuery>,
) -> ApiResult<impl IntoResponse> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let opts = LogsOptions::<String> {
        follow: q.follow.unwrap_or(false),
        stdout: true,
        stderr: true,
        timestamps: q.timestamps.unwrap_or(false),
        tail: q.tail.unwrap_or(200).to_string(),
        since: q.since.unwrap_or(0),
        until: 0,
    };

    let stream = docker.logs(&id, Some(opts)).filter_map(|item| async move {
        match item {
            Ok(chunk) => {
                let is_err = matches!(chunk, bollard::container::LogOutput::StdErr { .. });
                let text = String::from_utf8_lossy(chunk.as_ref()).to_string();
                let payload = serde_json::json!({
                    "stream": if is_err { "stderr" } else { "stdout" },
                    "text": text,
                });
                Some(Ok::<_, std::convert::Infallible>(
                    Event::default().event("log").data(payload.to_string()),
                ))
            }
            Err(e) => {
                let payload = serde_json::json!({ "error": e.to_string() });
                Some(Ok(Event::default()
                    .event("error")
                    .data(payload.to_string())))
            }
        }
    });

    let _ = user;
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15))))
}

/// 容器实时资源摘要。
///
/// 必须取两帧：`one_shot` 单帧的 `precpu_stats` 为空，CPU 会恒为 0。
pub async fn stats(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<ContainerStats>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let mut stream = docker.stats(
        &id,
        Some(StatsOptions {
            stream: true,
            one_shot: false,
        }),
    );

    let first = match stream.next().await {
        Some(Ok(s)) => s,
        Some(Err(e)) => return Err(e.into()),
        None => return Ok(Json(ContainerStats::default())),
    };
    let first_json = serde_json::to_value(&first).unwrap_or_default();

    // 等第二帧（采样窗口），拿不到就用单帧结果兼容处理
    let second_json =
        match tokio::time::timeout(std::time::Duration::from_secs(2), stream.next()).await {
            Ok(Some(Ok(s))) => serde_json::to_value(&s).unwrap_or_default(),
            _ => {
                drop(stream);
                return Ok(Json(crate::docker::stats::parse(&first)));
            }
        };
    drop(stream);

    let mut s = crate::docker::stats::parse_two_frames(&second_json, &first_json);

    // 内存百分比按容器自己的限额算（未设限额时回退到宿主机内存）
    if let Ok(inspect) = docker.inspect_container(&id, None).await {
        let cfg = serde_json::to_value(inspect.host_config).unwrap_or_default();
        let limit = crate::docker::stats::container_mem_limit(&cfg);
        if limit > 0 {
            s.mem_limit = limit;
            s.mem_percent = if s.mem_usage <= limit {
                s.mem_usage as f64 / limit as f64 * 100.0
            } else {
                100.0
            };
        }
    }

    Ok(Json(s))
}

#[derive(Serialize)]
pub struct ProcessDto {
    pub titles: Vec<String>,
    pub processes: Vec<Vec<String>>,
}

pub async fn processes(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<ProcessDto>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let top = docker
        .top_processes(&id, None::<bollard::container::TopOptions<String>>)
        .await?;
    Ok(Json(ProcessDto {
        titles: top.titles.unwrap_or_default(),
        processes: top.processes.unwrap_or_default(),
    }))
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
    Json(req): Json<CreateContainerReq>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    if req.image.trim().is_empty() {
        return Err(ApiError::BadRequest("镜像不能为空".into()));
    }
    let (host, docker) = crate::docker::connect(&state, q.host_id).await?;

    // 镜像不在本地时先拉取，而不是把 Docker 的 “No such image” 直接抛给用户。
    // 用户填一个合法镜像名但尚未 pull 是最常见的路径，这属于预期行为而非错误。
    let image = crate::pulls::normalize_image(&req.image).map_err(ApiError::BadRequest)?;
    crate::pulls::ensure_image(&state, &docker, host.id, &image)
        .await
        .map_err(ApiError::Docker)?;

    let config = build_container_config(&req, &image);

    let options = req.name.as_ref().map(|n| CreateContainerOptions {
        name: n.as_str(),
        platform: None,
    });

    let created = docker
        .create_container(options, config)
        .await
        .map_err(|e| ApiError::Docker(humanize(e)))?;

    if req.auto_start {
        docker
            .start_container(&created.id, None::<StartContainerOptions<String>>)
            .await
            .map_err(|e| ApiError::Docker(humanize(e)))?;
    }

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "container.create",
        Some(created.id.clone()),
        Some(format!("image={}", image)),
        "ok",
    )
    .await;

    Ok(Json(serde_json::json!({
        "id": created.id,
        "warnings": created.warnings,
    })))
}

/// 把请求参数翻译成 Docker 的 `Config`（create 与 rebuild 共用）。
fn build_container_config(req: &CreateContainerReq, image: &str) -> Config<String> {
    let mut exposed: HashMap<String, HashMap<(), ()>> = HashMap::new();
    let mut bindings: HashMap<String, Option<Vec<PortBinding>>> = HashMap::new();
    for p in &req.ports {
        let key = format!("{}/{}", p.container, p.protocol);
        exposed.insert(key.clone(), HashMap::new());
        if let Some(host_port) = p.host {
            bindings
                .entry(key)
                .or_insert_with(|| Some(Vec::new()))
                .get_or_insert_with(Vec::new)
                .push(PortBinding {
                    host_ip: Some("0.0.0.0".into()),
                    host_port: Some(host_port.to_string()),
                });
        }
    }

    // 挂载：统一用 `binds` 字符串表达（`src:dst[:mode]`）。
    // 路径以 `/` 开头 = 绑定挂载，否则视为具名卷 —— 与 docker CLI 的判定一致。
    let binds: Vec<String> = req
        .volumes
        .iter()
        .map(|v| {
            let mode = v
                .mode
                .as_deref()
                .map(|m| m.trim())
                .filter(|m| !m.is_empty())
                .map(|m| m.to_string())
                .unwrap_or_else(|| {
                    if v.readonly {
                        "ro".to_string()
                    } else {
                        "rw".to_string()
                    }
                });
            format!("{}:{}:{}", v.host, v.container, mode)
        })
        .collect();

    let restart = match req.restart_policy.as_deref().unwrap_or("unless-stopped") {
        "always" => bollard::models::RestartPolicyNameEnum::ALWAYS,
        "no" => bollard::models::RestartPolicyNameEnum::NO,
        "on-failure" => bollard::models::RestartPolicyNameEnum::ON_FAILURE,
        _ => bollard::models::RestartPolicyNameEnum::UNLESS_STOPPED,
    };

    // 网络：`host` / `none` 属于「网络模式」（整个容器只有一张网卡，
    // 不能再叠加其它端点）；`bridge` 和自定义网络都是端点，可以同时接多个。
    //
    // 多网卡的数据来源有两份：新版前端的 `networks` 数组，以及旧版 / 脚本
    // 仍在用的单值字段（`network` + `ipv4_address` + `aliases`）。后者只在
    // `networks` 为空时生效，避免同一个网络被配两次。
    let attachments: Vec<NetworkAttachment> = if !req.networks.is_empty() {
        req.networks
            .iter()
            .filter(|n| !n.name.trim().is_empty())
            .cloned()
            .collect()
    } else {
        match req.network.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() => vec![NetworkAttachment {
                name: n.to_string(),
                ipv4_address: req.ipv4_address.clone(),
                ipv6_address: req.ipv6_address.clone(),
                aliases: req.aliases.clone(),
            }],
            _ => Vec::new(),
        }
    };

    // 模式型网络（host / none）：只能有一个，且与端点互斥，后者优先被忽略
    let mode_net = attachments
        .iter()
        .find(|a| matches!(a.name.as_str(), "host" | "none"))
        .map(|a| a.name.clone());
    let network_mode = mode_net.clone();

    let endpoint_nets: Vec<&NetworkAttachment> = attachments
        .iter()
        .filter(|a| a.name != "host" && a.name != "none")
        .collect();

    // 行编辑器会留下「点了添加但没填」的空行：过滤后若一条都不剩，
    // 必须回落到 None，而不是把空 map / 空数组发给 Docker。
    let sysctls = {
        let map = req
            .sysctls
            .iter()
            .filter(|kv| !kv.key.trim().is_empty())
            .map(|kv| (kv.key.trim().to_string(), kv.value.clone()))
            .collect::<HashMap<String, String>>();
        if map.is_empty() {
            None
        } else {
            Some(map)
        }
    };

    let ulimits = {
        let list = req
            .ulimits
            .iter()
            .filter(|u| !u.name.trim().is_empty())
            .map(|u| bollard::models::ResourcesUlimits {
                name: Some(u.name.trim().to_string()),
                soft: Some(u.soft),
                hard: Some(u.hard),
            })
            .collect::<Vec<_>>();
        if list.is_empty() {
            None
        } else {
            Some(list)
        }
    };

    // `/tmp:size=64m` → { "/tmp": "size=64m" }；无选项时值留空
    let tmpfs = {
        let map = req
            .tmpfs
            .iter()
            .filter(|t| !t.trim().is_empty())
            .map(|t| {
                let t = t.trim();
                match t.split_once(':') {
                    Some((path, opts)) => (path.to_string(), opts.to_string()),
                    None => (t.to_string(), String::new()),
                }
            })
            .collect::<HashMap<String, String>>();
        if map.is_empty() {
            None
        } else {
            Some(map)
        }
    };

    let devices = {
        let list: Vec<bollard::models::DeviceMapping> = req
            .devices
            .iter()
            .filter(|d| !d.trim().is_empty())
            .map(|d| {
                let d = d.trim();
                // "/dev/sda:/dev/xvda" -> 容器内路径可改；不带冒号则同名映射
                match d.split_once(':') {
                    Some((host, container)) => bollard::models::DeviceMapping {
                        path_on_host: Some(host.to_string()),
                        path_in_container: Some(container.to_string()),
                        cgroup_permissions: Some("rwm".into()),
                    },
                    None => bollard::models::DeviceMapping {
                        path_on_host: Some(d.to_string()),
                        path_in_container: Some(d.to_string()),
                        cgroup_permissions: Some("rwm".into()),
                    },
                }
            })
            .collect::<Vec<_>>();
        if list.is_empty() {
            None
        } else {
            Some(list)
        }
    };

    let log_config = req.log_driver.as_deref().map(|driver| HostConfigLogConfig {
        typ: Some(driver.to_string()),
        config: {
            let map: HashMap<String, String> =
                req.log_options.iter().flat_map(|o| o.expand()).collect();
            if map.is_empty() {
                None
            } else {
                Some(map)
            }
        },
    });

    let host_config = HostConfig {
        port_bindings: if bindings.is_empty() {
            None
        } else {
            Some(bindings)
        },
        binds: if binds.is_empty() { None } else { Some(binds) },
        memory: req.memory_limit_mb.map(|m| m * 1024 * 1024),
        memory_reservation: req.memory_reservation_mb.map(|m| m * 1024 * 1024),
        memory_swap: req.memory_swap_mb.map(|m| m * 1024 * 1024),
        nano_cpus: req.cpu_limit.map(|c| (c * 1_000_000_000.0) as i64),
        cpu_shares: req.cpu_shares,
        cpuset_cpus: req.cpuset_cpus.clone().filter(|s| !s.trim().is_empty()),
        pids_limit: req.pids_limit,
        shm_size: req.shm_size_mb.map(|m| m * 1024 * 1024),
        privileged: if req.privileged { Some(true) } else { None },
        readonly_rootfs: if req.readonly_rootfs {
            Some(true)
        } else {
            None
        },
        auto_remove: if req.auto_remove { Some(true) } else { None },
        cap_add: if req.cap_add.is_empty() {
            None
        } else {
            Some(req.cap_add.clone())
        },
        cap_drop: if req.cap_drop.is_empty() {
            None
        } else {
            Some(req.cap_drop.clone())
        },
        security_opt: if req.security_opt.is_empty() {
            None
        } else {
            Some(req.security_opt.clone())
        },
        sysctls,
        ulimits,
        extra_hosts: {
            let list: Vec<String> = req
                .extra_hosts
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if list.is_empty() {
                None
            } else {
                Some(list)
            }
        },
        dns: {
            let list: Vec<String> = req
                .dns
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if list.is_empty() {
                None
            } else {
                Some(list)
            }
        },
        tmpfs,
        devices,
        log_config,
        network_mode,
        restart_policy: Some(bollard::models::RestartPolicy {
            name: Some(restart),
            maximum_retry_count: if req.restart_policy.as_deref() == Some("on-failure") {
                req.restart_max_retries
            } else {
                None
            },
        }),
        ..Default::default()
    };

    // 端点：一个网络 = 一张网卡。`bridge` 也可以出现在这里（它就是一个端点），
    // 只有 host / none 才必须走 network_mode。
    let networking = if mode_net.is_some() || endpoint_nets.is_empty() {
        None
    } else {
        let mut endpoints: HashMap<String, EndpointSettings> = HashMap::new();
        for att in &endpoint_nets {
            let has_ip = att
                .ipv4_address
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || att
                    .ipv6_address
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
            let aliases: Vec<String> = att
                .aliases
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            endpoints.insert(
                att.name.clone(),
                EndpointSettings {
                    ipam_config: if has_ip {
                        Some(bollard::models::EndpointIpamConfig {
                            ipv4_address: att.ipv4_address.clone().filter(|s| !s.trim().is_empty()),
                            ipv6_address: att.ipv6_address.clone().filter(|s| !s.trim().is_empty()),
                            link_local_ips: None,
                        })
                    } else {
                        None
                    },
                    aliases: if aliases.is_empty() {
                        None
                    } else {
                        Some(aliases)
                    },
                    ..Default::default()
                },
            );
        }
        Some(NetworkingConfig {
            endpoints_config: endpoints,
        })
    };

    let anonymous_volumes = {
        let map: HashMap<String, HashMap<(), ()>> = req
            .anonymous_volumes
            .iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .map(|s| (s, HashMap::new()))
            .collect();
        if map.is_empty() {
            None
        } else {
            Some(map)
        }
    };

    Config {
        image: Some(image.to_string()),
        hostname: req.hostname.clone().filter(|s| !s.trim().is_empty()),
        user: req.user.clone().filter(|s| !s.trim().is_empty()),
        working_dir: req.working_dir.clone().filter(|s| !s.trim().is_empty()),
        cmd: if req.cmd.is_empty() {
            None
        } else {
            Some(req.cmd.clone())
        },
        // Entrypoint：Some([]) 才表示「清空镜像的 ENTRYPOINT」，None 表示沿用
        entrypoint: req.entrypoint.clone(),
        env: {
            let list: Vec<String> = req
                .env
                .iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if list.is_empty() {
                None
            } else {
                Some(list)
            }
        },
        tty: if req.tty { Some(true) } else { None },
        open_stdin: if req.stdin_open { Some(true) } else { None },
        exposed_ports: if exposed.is_empty() {
            None
        } else {
            Some(exposed)
        },
        volumes: anonymous_volumes,
        host_config: Some(host_config),
        labels: req.labels.clone(),
        networking_config: networking,
        ..Default::default()
    }
}

#[derive(Debug, Deserialize)]
pub struct RebuildReq {
    #[serde(flatten)]
    pub spec: CreateContainerReq,
    /// 重建后是否立即启动（默认 true：用户改配置就是为了让它跑起来）
    pub start: Option<bool>,
    /// 新容器名。不传则沿用原名。
    /// 若要改名，必须通过 `rename` 而非新名字 —— 旧名字要先腾出来。
    pub name: Option<String>,
}

/// 重建容器：“停旧起新”。
///
/// Docker 不支持原地修改容器配置（镜像、端口、挂载、资源限制都是不可变的），
/// 所以「编辑容器」在实现上必然是：
/// 1. 用新配置在同名下创建新容器（先把旧容器 renaming 到临时名字腾出名字）；
/// 2. 启动新容器；
/// 3. 删除旧容器（保留卷，避免数据丢失）。
///
/// 任何一步失败都会把旧容器恢复原名并尝试重新启动 —— 不能让一次失败的编辑
/// 把用户正在跑的服务弄没。
pub async fn rebuild(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
    Json(req): Json<RebuildReq>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    if req.spec.image.trim().is_empty() {
        return Err(ApiError::BadRequest("镜像不能为空".into()));
    }
    let (host, docker) = crate::docker::connect(&state, q.host_id).await?;

    // 旧容器的现状：名字、是否在跑、以及它属于哪个 compose 项目
    let old = docker
        .inspect_container(&id, None)
        .await
        .map_err(|e| ApiError::Docker(humanize(e)))?;
    let old_name = old
        .name
        .clone()
        .unwrap_or_default()
        .trim_start_matches('/')
        .to_string();
    if old_name.is_empty() {
        return Err(ApiError::Internal("无法确定旧容器名称".into()));
    }
    let was_running = old.state.as_ref().and_then(|s| s.running).unwrap_or(false);

    // compose 托管的容器：重建会让它的配置与 compose 文件脱节，
    // 应该去编排页改 yaml 重新部署，而不是在这里单改一个容器。
    let compose_project = old
        .config
        .as_ref()
        .and_then(|c| c.labels.as_ref())
        .and_then(|l| l.get("com.docker.compose.project"))
        .cloned();
    if let Some(p) = compose_project {
        return Err(ApiError::Conflict(format!(
            "该容器由 compose 项目「{p}」管理，请在编排页修改 YAML 后重新部署"
        )));
    }

    let image = crate::pulls::normalize_image(&req.spec.image).map_err(ApiError::BadRequest)?;
    crate::pulls::ensure_image(&state, &docker, host.id, &image)
        .await
        .map_err(ApiError::Docker)?;

    let new_name = req
        .name
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(&old_name)
        .to_string();

    // ① 把旧容器改名腾出名字（若同名重建）。
    // 改名而不是先删：先删会让失败时无可回滚。
    let tmp_name = format!("{old_name}-old-{}", crate::db::now());
    if new_name == old_name {
        docker
            .rename_container(
                &id,
                bollard::container::RenameContainerOptions { name: &tmp_name },
            )
            .await
            .map_err(|e| ApiError::Docker(format!("腾出容器名失败: {}", humanize(e))))?;
    }

    // ② 用新配置创建并启动新容器
    let config = build_container_config(&req.spec, &image);
    let created = docker
        .create_container(
            Some(CreateContainerOptions {
                name: new_name.as_str(),
                platform: None,
            }),
            config,
        )
        .await;

    let created = match created {
        Ok(c) => c,
        Err(e) => {
            // 回滚：把旧容器名字改回去并重新启动，用户不会因此丢服务
            if new_name == old_name {
                let _ = docker
                    .rename_container(
                        &id,
                        bollard::container::RenameContainerOptions { name: &old_name },
                    )
                    .await;
                if was_running {
                    let _ = docker
                        .start_container(&id, None::<StartContainerOptions<String>>)
                        .await;
                }
            }
            return Err(ApiError::Docker(format!(
                "创建新容器失败: {}（已回滚到原容器）",
                humanize(e)
            )));
        }
    };

    let should_start = req.start.unwrap_or(true);
    if should_start {
        if let Err(e) = docker
            .start_container(&created.id, None::<StartContainerOptions<String>>)
            .await
        {
            // 新容器启动不起来：删掉它，把旧容器恢复，避免“两个都不能用”
            let _ = docker
                .remove_container(
                    &created.id,
                    Some(RemoveContainerOptions {
                        force: true,
                        ..Default::default()
                    }),
                )
                .await;
            if new_name == old_name {
                let _ = docker
                    .rename_container(
                        &id,
                        bollard::container::RenameContainerOptions { name: &old_name },
                    )
                    .await;
                if was_running {
                    let _ = docker
                        .start_container(&id, None::<StartContainerOptions<String>>)
                        .await;
                }
            }
            return Err(ApiError::Docker(format!(
                "启动新容器失败: {}（已回滚到原容器）",
                humanize(e)
            )));
        }
    }

    // ③ 删旧容器之前先核实新容器「真的跑住了」。
    //
    // 启动接口返回 200 只代表「容器被拉起过」，不代表它没在崩：配置里
    // CMD 拆分出错（`nginx -g daemon off;` 变成 4 段）时，nginx 打一行
    // `invalid option: "off;"` 就退出，配上 unless-stopped 就成了无限重启。
    // 用户只看到「一直重启中」，看不出原因。
    //
    // 注意不能「等一下再查一次」：`docker start` 后容器会有一段正常 running
    // 的窗口（数百毫秒），单次采样多半采不到重启状态。这里改成小步轮询，
    // 一旦发现 restarting / exited 立即收集日志返回；整整观察窗口都正常才算成功。
    let mut warning: Option<String> = None;
    let mut tail_log = String::new();
    if should_start {
        let mut last_exit: Option<(i64, Option<bool>)> = None;
        // 6 × 250ms = 1.5s 观察窗：崩溃的容器在这一窗口内必然已被 Docker 标成
        // restarting / exited；正常服务则一直 running，代价只是重建时多等 1.5s。
        for _ in 0..6 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let Ok(info) = docker.inspect_container(&created.id, None).await else {
                break;
            };
            let state = info.state.unwrap_or_default();
            let restarting = state.restarting.unwrap_or(false);
            let running = state.running.unwrap_or(false);
            if restarting || !running {
                last_exit = Some((state.exit_code.unwrap_or(-1), Some(restarting)));
                break;
            }
        }
        if let Some((exit_code, restarting)) = last_exit {
            let opts = LogsOptions::<String> {
                follow: false,
                stdout: true,
                stderr: true,
                timestamps: false,
                tail: "15".to_string(),
                since: 0,
                until: 0,
            };
            let mut stream = docker.logs(&created.id, Some(opts));
            while let Some(Ok(chunk)) = stream.next().await {
                tail_log.push_str(&String::from_utf8_lossy(chunk.as_ref()));
            }
            warning = Some(if restarting == Some(true) {
                "新容器已启动但正在重启循环（启动后立刻退出）。多半是启动命令 / 环境变量写错，"
                    .to_string()
            } else {
                format!("新容器启动后已退出（退出码 {exit_code}）。多半是启动命令 / 环境变量写错，")
            });
        }
    }

    // ④ 删掉旧容器。保留匿名卷（v: false）以免数据丢失。
    let _ = docker
        .remove_container(
            &id,
            Some(RemoveContainerOptions {
                force: true,
                v: false,
                ..Default::default()
            }),
        )
        .await;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "container.rebuild",
        Some(created.id.clone()),
        Some(format!("image={} from={}", image, old_name)),
        "ok",
    )
    .await;

    Ok(Json(serde_json::json!({
        "id": created.id,
        "name": new_name,
        "old_id": id,
        "started": should_start,
        // 启动后没跑住时给出原因提示 + 真实日志尾部（成功时为 null / 空串）
        "warning": warning.map(|w| format!("{w}请检查下面的日志。")),
        "log_tail": if tail_log.trim().is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::Value::String(tail_log.trim_end().to_string())
        },
    })))
}

pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<RemoveQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    docker
        .remove_container(
            &id,
            Some(RemoveContainerOptions {
                force: q.force.unwrap_or(false),
                v: q.volumes.unwrap_or(false),
                ..Default::default()
            }),
        )
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "container.remove",
        Some(id),
        None,
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct RemoveQuery {
    pub host_id: Option<i64>,
    pub force: Option<bool>,
    pub volumes: Option<bool>,
}

fn humanize(e: bollard::errors::Error) -> String {
    match &e {
        bollard::errors::Error::DockerResponseServerError { message, .. } => message.clone(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 用 JSON 构造请求体，确保测试覆盖的正是前端会发的那一坨字段
    /// （Serde 的反序列化别名/默认值也算在内）。
    fn req(body: serde_json::Value) -> CreateContainerReq {
        serde_json::from_value(body).expect("请求体应能反序列化")
    }

    fn base() -> serde_json::Value {
        serde_json::json!({ "image": "nginx:1.25-alpine" })
    }

    #[test]
    fn default_config_keeps_docker_defaults() {
        let cfg = build_container_config(&req(base()), "nginx:1.25-alpine");
        assert_eq!(cfg.image.as_deref(), Some("nginx:1.25-alpine"));
        let hc = cfg.host_config.expect("host_config");
        // 没填的字段不能凭空造值：None 表示「用 Docker 默认」
        assert!(hc.privileged.is_none());
        assert!(hc.memory.is_none());
        assert!(hc.binds.is_none());
        assert!(hc.sysctls.is_none());
        assert!(hc.ulimits.is_none());
        assert!(hc.devices.is_none());
        // 重启策略有默认值（unless-stopped），这是面板的行为约定
        assert_eq!(
            hc.restart_policy.and_then(|p| p.name),
            Some(bollard::models::RestartPolicyNameEnum::UNLESS_STOPPED)
        );
        assert!(cfg.networking_config.is_none());
    }

    #[test]
    fn system_parameters_reach_docker_config() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "privileged": true,
                "readonly_rootfs": true,
                "auto_remove": true,
                "tty": true,
                "stdin_open": true,
                "memory_limit_mb": 256,
                "memory_reservation_mb": 128,
                "memory_swap_mb": 512,
                "cpu_limit": 1.5,
                "cpu_shares": 512,
                "cpuset_cpus": "0-1",
                "pids_limit": 100,
                "shm_size_mb": 128,
                "cap_add": ["NET_ADMIN"],
                "cap_drop": ["NET_RAW"],
                "security_opt": ["no-new-privileges"],
                "sysctls": [{ "key": "net.core.somaxconn", "value": "1024" }],
                "ulimits": [{ "name": "nofile", "soft": 1024, "hard": 2048 }],
                "tmpfs": ["/run:size=64m"],
                "devices": ["/dev/fuse"],
                "dns": ["223.5.5.5"],
                "extra_hosts": ["db.local:10.0.0.5"],
                "log_driver": "json-file",
                "log_options": [{ "key": "max-size", "value": "10m" }],
                "hostname": "web-01",
                "user": "1000:1000",
                "working_dir": "/app",
                "entrypoint": ["/docker-entrypoint.sh"]
            })),
            "nginx:1.25-alpine",
        );

        assert_eq!(cfg.hostname.as_deref(), Some("web-01"));
        assert_eq!(cfg.user.as_deref(), Some("1000:1000"));
        assert_eq!(cfg.working_dir.as_deref(), Some("/app"));
        assert_eq!(
            cfg.entrypoint,
            Some(vec!["/docker-entrypoint.sh".to_string()])
        );
        assert_eq!(cfg.tty, Some(true));
        assert_eq!(cfg.open_stdin, Some(true));

        let hc = cfg.host_config.expect("host_config");
        assert_eq!(hc.privileged, Some(true));
        assert_eq!(hc.readonly_rootfs, Some(true));
        assert_eq!(hc.auto_remove, Some(true));
        assert_eq!(hc.memory, Some(256 * 1024 * 1024));
        assert_eq!(hc.memory_reservation, Some(128 * 1024 * 1024));
        assert_eq!(hc.memory_swap, Some(512 * 1024 * 1024));
        assert_eq!(hc.nano_cpus, Some(1_500_000_000));
        assert_eq!(hc.cpu_shares, Some(512));
        assert_eq!(hc.cpuset_cpus.as_deref(), Some("0-1"));
        assert_eq!(hc.pids_limit, Some(100));
        assert_eq!(hc.shm_size, Some(128 * 1024 * 1024));
        assert_eq!(hc.cap_add, Some(vec!["NET_ADMIN".to_string()]));
        assert_eq!(hc.cap_drop, Some(vec!["NET_RAW".to_string()]));
        assert_eq!(hc.security_opt, Some(vec!["no-new-privileges".to_string()]));
        assert_eq!(
            hc.sysctls,
            Some(HashMap::from([(
                "net.core.somaxconn".to_string(),
                "1024".to_string()
            )]))
        );
        let ulimits = hc.ulimits.expect("ulimits");
        assert_eq!(ulimits.len(), 1);
        assert_eq!(ulimits[0].name.as_deref(), Some("nofile"));
        assert_eq!(ulimits[0].soft, Some(1024));
        assert_eq!(ulimits[0].hard, Some(2048));
        assert_eq!(
            hc.tmpfs,
            Some(HashMap::from([(
                "/run".to_string(),
                "size=64m".to_string()
            )]))
        );
        let devices = hc.devices.expect("devices");
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0].path_on_host.as_deref(), Some("/dev/fuse"));
        assert_eq!(devices[0].path_in_container.as_deref(), Some("/dev/fuse"));
        assert_eq!(devices[0].cgroup_permissions.as_deref(), Some("rwm"));
        assert_eq!(hc.dns, Some(vec!["223.5.5.5".to_string()]));
        assert_eq!(hc.extra_hosts, Some(vec!["db.local:10.0.0.5".to_string()]));
        let log = hc.log_config.expect("log_config");
        assert_eq!(log.typ.as_deref(), Some("json-file"));
        assert_eq!(
            log.config,
            Some(HashMap::from([("max-size".to_string(), "10m".to_string())]))
        );
    }

    #[test]
    fn devices_allow_remapping_container_path() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "busybox:latest",
                "devices": ["/dev/sda:/dev/xvda"]
            })),
            "busybox:latest",
        );
        let devices = cfg.host_config.and_then(|h| h.devices).expect("devices");
        assert_eq!(devices[0].path_on_host.as_deref(), Some("/dev/sda"));
        assert_eq!(devices[0].path_in_container.as_deref(), Some("/dev/xvda"));
    }

    #[test]
    fn mounts_carry_readonly_mode() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "volumes": [
                    { "host": "/srv/www", "container": "/html", "readonly": true },
                    { "host": "data", "container": "/data", "mode": "rw" }
                ]
            })),
            "nginx:1.25-alpine",
        );
        assert_eq!(
            cfg.host_config.and_then(|h| h.binds),
            Some(vec![
                "/srv/www:/html:ro".to_string(),
                "data:/data:rw".to_string()
            ])
        );
    }

    #[test]
    fn multiple_host_ports_share_one_container_port() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "ports": [
                    { "host": 8080, "container": 80, "protocol": "tcp" },
                    { "host": 9090, "container": 80, "protocol": "tcp" },
                    { "container": 443, "protocol": "tcp" }
                ]
            })),
            "nginx:1.25-alpine",
        );
        assert!(cfg
            .exposed_ports
            .as_ref()
            .is_some_and(|e| e.contains_key("80/tcp") && e.contains_key("443/tcp")));
        let bindings = cfg
            .host_config
            .and_then(|h| h.port_bindings)
            .expect("port_bindings");
        let list = bindings
            .get("80/tcp")
            .and_then(|v| v.as_ref())
            .expect("80/tcp");
        assert_eq!(list.len(), 2, "同一容器端口应保留两个宿主端口");
        // 未指定宿主端口的映射不能凭空生成 binding（那样会撞端口）
        assert!(!bindings.contains_key("443/tcp"));
    }

    #[test]
    fn custom_network_gets_static_ip_and_aliases() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "network": "app-net",
                "ipv4_address": "172.20.0.99",
                "ipv6_address": "fd00::99",
                "aliases": ["web", "api"]
            })),
            "nginx:1.25-alpine",
        );
        let net = cfg.networking_config.expect("networking_config");
        let ep = net.endpoints_config.get("app-net").expect("app-net");
        let ipam = ep.ipam_config.as_ref().expect("ipam");
        assert_eq!(ipam.ipv4_address.as_deref(), Some("172.20.0.99"));
        assert_eq!(ipam.ipv6_address.as_deref(), Some("fd00::99"));
        assert_eq!(ep.aliases, Some(vec!["web".to_string(), "api".to_string()]));
    }

    #[test]
    fn host_network_uses_network_mode_not_endpoints() {
        let cfg = build_container_config(
            &req(serde_json::json!({ "image": "nginx:1.25-alpine", "network": "host" })),
            "nginx:1.25-alpine",
        );
        assert!(cfg.networking_config.is_none());
        assert_eq!(
            cfg.host_config.and_then(|h| h.network_mode),
            Some("host".to_string())
        );
    }

    #[test]
    fn restart_policy_retries_only_for_on_failure() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "restart_policy": "on-failure",
                "restart_max_retries": 3
            })),
            "nginx:1.25-alpine",
        );
        let rp = cfg
            .host_config
            .and_then(|h| h.restart_policy)
            .expect("restart");
        assert_eq!(
            rp.name,
            Some(bollard::models::RestartPolicyNameEnum::ON_FAILURE)
        );
        assert_eq!(rp.maximum_retry_count, Some(3));

        // 其它策略下重试次数无意义，不能塞进去
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "restart_policy": "always",
                "restart_max_retries": 3
            })),
            "nginx:1.25-alpine",
        );
        let rp = cfg
            .host_config
            .and_then(|h| h.restart_policy)
            .expect("restart");
        assert_eq!(rp.maximum_retry_count, None);
    }

    #[test]
    fn empty_rows_are_dropped_not_sent_as_blank() {
        // 行编辑器里「点了添加但没填」会产生空行；空白值不能变成真的 sysctl/ulimit/dns
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "sysctls": [{ "key": "", "value": "1" }, { "key": "  ", "value": "" }],
                "dns": ["", "  "],
                "env": ["", "A=1"],
                "tmpfs": [""],
                "devices": [""]
            })),
            "nginx:1.25-alpine",
        );
        assert!(cfg
            .host_config
            .as_ref()
            .and_then(|h| h.sysctls.as_ref())
            .is_none());
        assert!(cfg
            .host_config
            .as_ref()
            .and_then(|h| h.dns.as_ref())
            .is_none());
        assert!(cfg
            .host_config
            .as_ref()
            .and_then(|h| h.tmpfs.as_ref())
            .is_none());
        assert!(cfg
            .host_config
            .as_ref()
            .and_then(|h| h.devices.as_ref())
            .is_none());
        assert_eq!(cfg.env, Some(vec!["A=1".to_string()]));
    }

    #[test]
    fn multiple_networks_each_keep_their_own_endpoint() {
        // 多网卡：每个网络一张网卡，各自有静态 IP 与别名
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "networks": [
                    { "name": "app-net", "ipv4_address": "172.20.0.50", "aliases": ["web"] },
                    { "name": "db-net", "ipv4_address": "172.21.0.50", "ipv6_address": "fd00::50" }
                ]
            })),
            "nginx:1.25-alpine",
        );
        let net = cfg.networking_config.expect("networking_config");
        assert_eq!(net.endpoints_config.len(), 2);
        let app = net.endpoints_config.get("app-net").expect("app-net");
        assert_eq!(
            app.ipam_config
                .as_ref()
                .and_then(|i| i.ipv4_address.as_deref()),
            Some("172.20.0.50")
        );
        assert_eq!(app.aliases, Some(vec!["web".to_string()]));
        let db = net.endpoints_config.get("db-net").expect("db-net");
        assert_eq!(
            db.ipam_config
                .as_ref()
                .and_then(|i| i.ipv6_address.as_deref()),
            Some("fd00::50")
        );
        assert_eq!(db.aliases, None);
        // 多网卡时不能额外写 network_mode，否则 Docker 只认模式、端点被忽略
        assert!(cfg
            .host_config
            .as_ref()
            .and_then(|h| h.network_mode.clone())
            .is_none());
    }

    #[test]
    fn bridge_is_an_endpoint_not_only_a_mode() {
        // bridge 也可以与自定义网络并存（一个容器接默认桥 + 一个自建网络）
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "networks": [{ "name": "bridge" }, { "name": "app-net" }]
            })),
            "nginx:1.25-alpine",
        );
        let net = cfg.networking_config.expect("networking_config");
        assert!(net.endpoints_config.contains_key("bridge"));
        assert!(net.endpoints_config.contains_key("app-net"));
    }

    #[test]
    fn legacy_single_network_field_still_works() {
        // 旧请求体（脚本 / compose 链路）只有 network 字段，不能因此丢掉网络
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "network": "app-net",
                "ipv4_address": "172.20.0.99",
                "aliases": ["web"]
            })),
            "nginx:1.25-alpine",
        );
        let net = cfg.networking_config.expect("networking_config");
        assert_eq!(net.endpoints_config.len(), 1);
        let ep = net.endpoints_config.get("app-net").expect("app-net");
        assert_eq!(
            ep.ipam_config
                .as_ref()
                .and_then(|i| i.ipv4_address.as_deref()),
            Some("172.20.0.99")
        );
    }

    #[test]
    fn host_network_wins_over_endpoints() {
        // host / none 是模式：即便同时列了端点，也只能走 network_mode
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "networks": [{ "name": "host" }, { "name": "app-net" }]
            })),
            "nginx:1.25-alpine",
        );
        assert!(cfg.networking_config.is_none());
        assert_eq!(
            cfg.host_config.and_then(|h| h.network_mode),
            Some("host".to_string())
        );
    }

    #[test]
    fn log_options_accept_pairs_and_inline_lines() {
        // 用户常见的两种写法都要能落到 Docker 的 LogConfig.Config 上：
        //  1. 结构化键值对（新版前端行编辑器）
        //  2. 一整行 `max-size=10m / max-file=3`（旧版前端 / 手写脚本）
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "log_driver": "json-file",
                "log_options": ["max-size=10m / max-file=3", { "key": "compress", "value": "true" }]
            })),
            "nginx:1.25-alpine",
        );
        let lc = cfg
            .host_config
            .and_then(|h| h.log_config)
            .expect("log_config");
        assert_eq!(lc.typ.as_deref(), Some("json-file"));
        let map = lc.config.expect("config");
        assert_eq!(map.get("max-size").map(String::as_str), Some("10m"));
        assert_eq!(map.get("max-file").map(String::as_str), Some("3"));
        assert_eq!(map.get("compress").map(String::as_str), Some("true"));

        // 结构化字段里塞整串（脚本或旧前端）也必须拆开，不能整串发给 Docker
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "log_driver": "json-file",
                "log_options": [{ "key": "max-size=10m / max-file=3", "value": "" }]
            })),
            "nginx:1.25-alpine",
        );
        let map = cfg
            .host_config
            .and_then(|h| h.log_config)
            .and_then(|l| l.config)
            .expect("config");
        assert_eq!(
            map.get("max-size").map(String::as_str),
            Some("10m"),
            "{map:?}"
        );
        assert_eq!(
            map.get("max-file").map(String::as_str),
            Some("3"),
            "{map:?}"
        );
    }

    #[test]
    fn blank_log_options_do_not_create_empty_config() {
        let cfg = build_container_config(
            &req(serde_json::json!({
                "image": "nginx:1.25-alpine",
                "log_driver": "json-file",
                "log_options": ["", "   ", "/"]
            })),
            "nginx:1.25-alpine",
        );
        let lc = cfg
            .host_config
            .and_then(|h| h.log_config)
            .expect("log_config");
        assert!(lc.config.is_none());
    }
}
