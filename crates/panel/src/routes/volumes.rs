//! 存储卷管理。

use axum::extract::{Path, Query, State};
use axum::Json;
use bollard::volume::{CreateVolumeOptions, ListVolumesOptions, PruneVolumesOptions};
use serde::Deserialize;
use std::collections::HashMap;

use crate::auth::AuthUser;
use crate::db::CreateVolumeReq;
use crate::docker::VolumeDto;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct VolumeQuery {
    pub host_id: Option<i64>,
    pub keyword: Option<String>,
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<VolumeQuery>,
) -> ApiResult<Json<Vec<VolumeDto>>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let res = docker
        .list_volumes(Some(ListVolumesOptions::<String> {
            filters: Default::default(),
        }))
        .await?;
    let mut items: Vec<VolumeDto> = res
        .volumes
        .unwrap_or_default()
        .into_iter()
        .map(VolumeDto::from_model)
        .collect();
    if let Some(kw) = q
        .keyword
        .as_ref()
        .map(|k| k.trim().to_lowercase())
        .filter(|k| !k.is_empty())
    {
        items.retain(|v| v.name.to_lowercase().contains(&kw));
    }
    items.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Json(items))
}

/// GET /api/volumes/{name} —— 存储卷详情（驱动选项、标签、挂载点、使用状态）。
///
/// 列表接口不返回 `Options`/`Labels` 的完整内容，详情单独 inspect。
pub async fn detail(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(name): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<VolumeDto>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let vol = docker.inspect_volume(&name).await?;
    Ok(Json(VolumeDto::from_model(vol)))
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
    Json(req): Json<CreateVolumeReq>,
) -> ApiResult<Json<VolumeDto>> {
    user.require_operate()?;
    if req.name.trim().is_empty() {
        return Err(ApiError::BadRequest("卷名称不能为空".into()));
    }
    if !req
        .name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
    {
        return Err(ApiError::BadRequest(
            "卷名称只能包含字母、数字、下划线、点和短横线".into(),
        ));
    }
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    // 驱动选项与标签必须透传给 Docker，否则 NFS/CIFS 这类远端卷建出来是空壳
    // （只有名字，没有 addr/device，挂载时会失败）。
    let driver_opts: HashMap<String, String> = req.driver_opts.clone().into_iter().collect();
    let labels: HashMap<String, String> = req.labels.clone().into_iter().collect();
    let vol = docker
        .create_volume(CreateVolumeOptions {
            name: req.name.clone(),
            driver: req.driver.clone().unwrap_or_else(|| "local".into()),
            driver_opts,
            labels,
        })
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "volume.create",
        Some(req.name),
        Some(format!(
            "driver={} opts={} labels={}",
            req.driver.as_deref().unwrap_or("local"),
            req.driver_opts.len(),
            req.labels.len()
        )),
        "ok",
    )
    .await;
    Ok(Json(VolumeDto::from_model(vol)))
}

pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(name): Path<String>,
    Query(q): Query<RemoveVolumeQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    docker
        .remove_volume(
            &name,
            Some(bollard::volume::RemoveVolumeOptions {
                force: q.force.unwrap_or(false),
            }),
        )
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "volume.remove",
        Some(name),
        None,
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct RemoveVolumeQuery {
    pub host_id: Option<i64>,
    pub force: Option<bool>,
}

pub async fn prune(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let res = docker
        .prune_volumes(None::<PruneVolumesOptions<String>>)
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "volume.prune",
        None,
        res.volumes_deleted
            .as_ref()
            .map(|v| format!("{} 个卷", v.len())),
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({
        "deleted": res.volumes_deleted.unwrap_or_default(),
        "space_reclaimed": res.space_reclaimed.unwrap_or(0),
    })))
}
