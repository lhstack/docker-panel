//! 网络管理。

use axum::extract::{Path, Query, State};
use axum::Json;
use bollard::models::{Ipam, IpamConfig};
use bollard::network::{CreateNetworkOptions, ListNetworksOptions, PruneNetworksOptions};
use serde::Deserialize;
use std::collections::HashMap;

use crate::auth::AuthUser;
use crate::db::CreateNetworkReq;
use crate::docker::NetworkDto;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct NetworkQuery {
    pub host_id: Option<i64>,
    pub keyword: Option<String>,
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<NetworkQuery>,
) -> ApiResult<Json<Vec<NetworkDto>>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let nets = docker
        .list_networks(Some(ListNetworksOptions::<String> {
            filters: Default::default(),
        }))
        .await?;
    let mut items: Vec<NetworkDto> = nets.into_iter().map(NetworkDto::from_model).collect();
    if let Some(kw) = q
        .keyword
        .as_ref()
        .map(|k| k.trim().to_lowercase())
        .filter(|k| !k.is_empty())
    {
        items.retain(|n| {
            n.name.to_lowercase().contains(&kw) || n.driver.to_lowercase().contains(&kw)
        });
    }

    // 修正「列表容器数为 0、点进详情却有容器」：
    // Docker 的 `GET /networks`（list）**不填充** `Containers` 字段，只有
    // `GET /networks/{id}`（inspect）才有端点信息。之前列表直接用 list 响应换算，
    // 所以容器数恒为 0；详情走 inspect 却是对的。
    // 这里对筛选后的网络并发 inspect 一次补齐（网络数量通常是几十个量级，
    // 并发 8 路足够快；单个失败不影响其他行，只是该行保持 0）。
    fill_container_counts(&docker, &mut items).await;

    items.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Json(items))
}

/// 并发 inspect 补齐每个网络的容器数与端点列表。
///
/// 失败时不报错：列表页的核心信息（名称/驱动/子网）仍然可用，
/// 个别网络 inspect 失败（如权限受限的 overlay）不应该让整页打不开。
async fn fill_container_counts(docker: &bollard::Docker, items: &mut [NetworkDto]) {
    let futures = items.iter().enumerate().map(|(idx, n)| {
        let id = n.id.clone();
        async move {
            let inspected = docker
                .inspect_network(&id, None::<bollard::network::InspectNetworkOptions<String>>)
                .await
                .ok()
                .map(NetworkDto::from_model);
            (idx, inspected)
        }
    });

    // 总并发收敛到 8：每个请求会新建一个 HTTP 连接，几十个网络同时发会瞬破 daemon 连接数
    let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
    let results = futures::future::join_all(futures.map(|fut| {
        let sem = semaphore.clone();
        async move {
            let _permit = sem.acquire().await;
            fut.await
        }
    }))
    .await;

    for (idx, inspected) in results {
        if let (Some(target), Some(src)) = (items.get_mut(idx), inspected) {
            // 只覆盖容器相关字段，其余以 list 响应为准
            target.containers = src.containers;
            target.endpoints = src.endpoints;
        }
    }
}

/// GET /api/networks/{id} —— 网络详情（IPAM 多段配置、选项、标签、接入的容器）。
///
/// 复用 `list` 会漏掉"不在列表页展示"的信息（多段子网、auxiliary addresses、
/// bridge 选项、每个端点的 MAC/IPv6），所以详情单独走 `inspect_network`。
pub async fn detail(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<NetworkDto>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let net = docker
        .inspect_network(&id, None::<bollard::network::InspectNetworkOptions<String>>)
        .await?;
    Ok(Json(NetworkDto::from_model(net)))
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
    Json(req): Json<CreateNetworkReq>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    if req.name.trim().is_empty() {
        return Err(ApiError::BadRequest("网络名称不能为空".into()));
    }

    let subnet = req
        .subnet
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let gateway = req
        .gateway
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    // 网关必须和网段配套：只填网关没有网段时 Docker 会报错，这里提前给出可读提示
    if gateway.is_some() && subnet.is_none() {
        return Err(ApiError::BadRequest(
            "指定网关时必须同时指定子网（网段）".into(),
        ));
    }
    if let Some(sn) = subnet {
        validate_cidr(sn)?;
    }
    if let Some(gw) = gateway {
        validate_ipv4(gw)?;
        // 网关必须落在子网内，否则 Docker 侧报错信息不友好
        if let Some(sn) = subnet {
            if !cidr_contains(sn, gw) {
                return Err(ApiError::BadRequest(format!(
                    "网关 {gw} 不在子网 {sn} 范围内"
                )));
            }
        }
    }

    // 只有显式给了网段/网关时才下发 IPAM，否则交给 Docker 自动分配，
    // 避免把空 Config 传下去导致行为变化。
    let ipam = if subnet.is_some() {
        Ipam {
            driver: Some("default".into()),
            config: Some(vec![IpamConfig {
                subnet: subnet.map(str::to_string),
                ip_range: None,
                gateway: gateway.map(str::to_string),
                auxiliary_addresses: None,
            }]),
            options: None,
        }
    } else {
        Ipam::default()
    };

    let driver = req.driver.clone().unwrap_or_else(|| "bridge".into());
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let res = docker
        .create_network(CreateNetworkOptions {
            name: req.name.clone(),
            check_duplicate: true,
            driver: driver.clone(),
            internal: req.internal,
            attachable: req.attachable,
            ingress: false,
            ipam,
            enable_ipv6: req.enable_ipv6,
            options: HashMap::new(),
            labels: HashMap::new(),
        })
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "network.create",
        Some(req.name.clone()),
        Some(format!(
            "driver={driver}{}",
            subnet.map(|s| format!(", subnet={s}")).unwrap_or_default()
        )),
        "ok",
    )
    .await;
    Ok(Json(
        serde_json::json!({ "id": res.id, "warning": res.warning }),
    ))
}

/// 校验 CIDR 形式（IPv4），例如 `172.28.0.0/16`
fn validate_cidr(s: &str) -> Result<(), ApiError> {
    let (addr, prefix) = s.split_once('/').ok_or_else(|| {
        ApiError::BadRequest(format!("子网格式应为 CIDR，例如 172.28.0.0/16，收到: {s}"))
    })?;
    validate_ipv4(addr)?;
    let prefix: u8 = prefix
        .parse()
        .map_err(|_| ApiError::BadRequest(format!("子网掩码不合法: {s}")))?;
    if prefix > 32 {
        return Err(ApiError::BadRequest(format!("子网掩码超出范围: {s}")));
    }
    Ok(())
}

fn validate_ipv4(s: &str) -> Result<std::net::Ipv4Addr, ApiError> {
    s.parse::<std::net::Ipv4Addr>()
        .map_err(|_| ApiError::BadRequest(format!("不是合法的 IPv4 地址: {s}")))
}

/// 判断 `ip` 是否落在 `cidr` 覆盖的网段内
fn cidr_contains(cidr: &str, ip: &str) -> bool {
    let (net, prefix) = match cidr.split_once('/') {
        Some(v) => v,
        None => return false,
    };
    let net: std::net::Ipv4Addr = match net.parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let ip: std::net::Ipv4Addr = match ip.parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    let prefix: u32 = match prefix.parse() {
        Ok(v) => v,
        Err(_) => return false,
    };
    if prefix > 32 {
        return false;
    }
    let mask = if prefix == 0 {
        0
    } else {
        u32::MAX << (32 - prefix)
    };
    (u32::from(net) & mask) == (u32::from(ip) & mask)
}

pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    docker.remove_network(&id).await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "network.remove",
        Some(id),
        None,
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn prune(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let res = docker
        .prune_networks(None::<PruneNetworksOptions<String>>)
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "network.prune",
        None,
        res.networks_deleted
            .as_ref()
            .map(|n| format!("{} 个网络", n.len())),
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({
        "deleted": res.networks_deleted.unwrap_or_default(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cidr_validation_accepts_normal_input() {
        assert!(validate_cidr("172.28.0.0/16").is_ok());
        assert!(validate_cidr("10.0.0.0/8").is_ok());
        assert!(validate_cidr("192.168.1.0/24").is_ok());
    }

    #[test]
    fn cidr_validation_rejects_bad_input() {
        for bad in ["172.28.0.0", "172.28.0.0/33", "abc/16", "172.28.0.0/xx", ""] {
            assert!(validate_cidr(bad).is_err(), "应拒绝: {bad}");
        }
    }

    #[test]
    fn gateway_must_be_inside_subnet() {
        assert!(cidr_contains("172.28.0.0/16", "172.28.0.1"));
        assert!(cidr_contains("172.28.0.0/16", "172.28.255.254"));
        assert!(!cidr_contains("172.28.0.0/16", "172.29.0.1"));
        assert!(!cidr_contains("192.168.1.0/24", "192.168.2.1"));
        assert!(!cidr_contains("bad", "1.2.3.4"));
    }

    #[test]
    fn ipv4_validation_rejects_ipv6_and_garbage() {
        assert!(validate_ipv4("172.28.0.1").is_ok());
        assert!(validate_ipv4("::1").is_err());
        assert!(validate_ipv4("999.1.1.1").is_err());
    }
}
