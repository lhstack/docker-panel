//! 系统信息：版本、磁盘占用、健康检查。

use axum::extract::{Query, State};
use axum::Json;
use serde::Serialize;

use crate::auth::AuthUser;
use crate::error::ApiResult;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

#[derive(Serialize)]
pub struct HealthResp {
    pub status: &'static str,
    pub version: &'static str,
    pub db: bool,
    pub uptime_s: i64,
}

pub async fn health(State(state): State<AppState>) -> Json<HealthResp> {
    let db_ok = sqlx::query_scalar::<_, i64>("SELECT 1")
        .fetch_one(&state.db)
        .await
        .is_ok();
    Json(HealthResp {
        status: if db_ok { "ok" } else { "degraded" },
        version: env!("CARGO_PKG_VERSION"),
        db: db_ok,
        uptime_s: state_uptime(),
    })
}

fn state_uptime() -> i64 {
    use std::sync::OnceLock;
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    let start = START.get_or_init(std::time::Instant::now);
    start.elapsed().as_secs() as i64
}

#[derive(Serialize)]
pub struct VersionResp {
    pub panel: &'static str,
    pub api: Option<String>,
    pub engine: Option<String>,
    pub os: Option<String>,
    pub arch: Option<String>,
    pub kernel: Option<String>,
}

pub async fn version(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<VersionResp>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let v = docker.version().await?;
    Ok(Json(VersionResp {
        panel: env!("CARGO_PKG_VERSION"),
        api: v.api_version,
        engine: v.version,
        os: v.os,
        arch: v.arch,
        kernel: v.kernel_version,
    }))
}

#[derive(Serialize)]
pub struct InfoResp {
    pub name: Option<String>,
    pub server_version: Option<String>,
    pub operating_system: Option<String>,
    pub architecture: Option<String>,
    pub cpus: Option<i64>,
    pub mem_total: Option<i64>,
    pub containers: i64,
    pub containers_running: i64,
    pub containers_paused: i64,
    pub containers_stopped: i64,
    pub images: i64,
    pub driver: Option<String>,
    pub logging_driver: Option<String>,
    pub cgroup_version: Option<String>,
}

pub async fn info(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<InfoResp>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let i = docker.info().await?;
    Ok(Json(InfoResp {
        name: i.name,
        server_version: i.server_version,
        operating_system: i.operating_system,
        architecture: i.architecture,
        cpus: i.ncpu,
        mem_total: i.mem_total,
        containers: i.containers.unwrap_or(0),
        containers_running: i.containers_running.unwrap_or(0),
        containers_paused: i.containers_paused.unwrap_or(0),
        containers_stopped: i.containers_stopped.unwrap_or(0),
        images: i.images.unwrap_or(0),
        driver: i.driver,
        logging_driver: i.logging_driver,
        cgroup_version: i.cgroup_version.map(|c| c.to_string()),
    }))
}

#[derive(Serialize)]
pub struct DfResp {
    pub layers_size: i64,
    pub images_size: i64,
    pub images_count: usize,
    pub containers_size: i64,
    pub volumes_size: i64,
    pub build_cache_size: i64,
}

/// 磁盘占用概览（用于「清理」页面）
pub async fn df(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<DfResp>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let df = docker.df().await?;

    let images = df.images.unwrap_or_default();
    let images_size: i64 = images.iter().map(|i| i.size).sum();
    let containers = df.containers.unwrap_or_default();
    let containers_size: i64 = containers
        .iter()
        .map(|c| c.size_rw.unwrap_or(0) + c.size_root_fs.unwrap_or(0))
        .sum();
    let volumes = df.volumes.unwrap_or_default();
    let volumes_size: i64 = volumes
        .iter()
        .map(|v| v.usage_data.as_ref().map(|u| u.size).unwrap_or(0))
        .sum();
    let build_cache = df.build_cache.unwrap_or_default();
    let build_cache_size: i64 = build_cache.iter().map(|b| b.size.unwrap_or(0)).sum();

    Ok(Json(DfResp {
        layers_size: df.layers_size.unwrap_or(0),
        images_size,
        images_count: images.len(),
        containers_size,
        volumes_size,
        build_cache_size,
    }))
}
