//! 集群（Docker 主机）管理：一等公民的 CRUD + 探活 + 指标概览。
//!
//! 集群的连接信息、启停状态、默认标记与标签全部持久化在 SQLite 的 `hosts` 表里，
//! 可以在页面上随时增删改查；部署期环境变量只在数据库为空时提供一次「引导候选」，
//! 不再作为集群定义的来源。

use axum::extract::{Path, State};
use axum::Json;
use serde::Serialize;
use std::time::Instant;

use crate::auth::AuthUser;
use crate::db::{now, CreateHostReq, Host, UpdateHostReq};
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

/// 集群视图：主机记录 + 探活结果 + 最近一次采样的指标汇总。
#[derive(Serialize)]
pub struct HostView {
    #[serde(flatten)]
    pub host: Host,
    pub online: bool,
    pub containers: Option<i64>,
    pub containers_running: Option<i64>,
    pub images: Option<i64>,
    pub cpu: Option<f64>,
    /// 内存使用率（0-100，已用 / 宿主机总内存）
    pub mem: Option<f64>,
    /// 宿主机总内存（字节）
    pub mem_limit: Option<f64>,
    /// 已用内存（字节）。由 `mem% × mem_limit` 反算，
    /// 给前端展示「13.6 MB / 3.7 GB」这种绝对值用 —— 空闲主机上百分比
    /// 只有 0.2%，单看数字容易以为没采到。
    pub mem_used: Option<f64>,
    pub last_sample_at: Option<i64>,
}

/// 最近一次 host 维度采样（每台主机取最新一条）。
async fn latest_samples(state: &AppState) -> Result<Vec<(i64, f64, f64, f64, i64)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT m.host_id, m.cpu, m.mem, m.mem_limit, m.created_at
         FROM metrics m
         JOIN (
             SELECT host_id, MAX(created_at) AS ts
             FROM metrics WHERE scope = 'host' GROUP BY host_id
         ) t ON t.host_id = m.host_id AND t.ts = m.created_at
         WHERE m.scope = 'host'",
    )
    .fetch_all(&state.db)
    .await
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
) -> ApiResult<Json<Vec<HostView>>> {
    let hosts = sqlx::query_as::<_, Host>("SELECT * FROM hosts ORDER BY is_default DESC, id ASC")
        .fetch_all(&state.db)
        .await?;
    let samples = latest_samples(&state).await?;

    // 并发探活，并且给列表页一个**短超时**：
    // 若直接用 docker_timeout_s（默认 30s），一个有 N 台离线集群的列表页会被拖到 N×30s，
    // 集群管理页就失去了「一眼看清全局」的意义。
    let probe_deadline = std::time::Duration::from_secs(state.docker_timeout_s().await.min(5));
    let probes = hosts.iter().map(|host| {
        let state = state.clone();
        async move {
            if host.enabled == 0 {
                return (host.id, Probe::Skipped);
            }
            let client = state
                .docker_cache
                .get(
                    &host.kind,
                    &host.address,
                    host.tls == 1,
                    host.cert_dir.as_deref(),
                    state.docker_timeout_s().await,
                )
                .await;
            let probe = match client {
                Ok(docker) => {
                    let started = Instant::now();
                    match tokio::time::timeout(probe_deadline, docker.info()).await {
                        Ok(Ok(info)) => Probe::Online {
                            containers: info.containers,
                            running: info.containers_running,
                            images: info.images,
                            version: info.server_version,
                            latency_ms: started.elapsed().as_millis() as i64,
                        },
                        Ok(Err(e)) => Probe::Failed(e.to_string()),
                        Err(_) => Probe::Failed("探活超时".into()),
                    }
                }
                Err(e) => Probe::Failed(e.to_string()),
            };
            (host.id, probe)
        }
    });
    let probes = futures::future::join_all(probes).await;

    let mut out = Vec::with_capacity(hosts.len());
    for mut host in hosts {
        let probe = probes
            .iter()
            .find(|(id, _)| *id == host.id)
            .map(|(_, p)| p.clone())
            .unwrap_or(Probe::Skipped);
        let sample = samples.iter().find(|s| s.0 == host.id);

        // 探活结果同时回写到库与本响应的结构体：
        // 否则刚添加/刚恢复的集群在首次列表里会显示上次的陈旧值，
        // 需要等下一次轮询才正确。
        apply_probe(&state, &mut host, &probe).await;

        let (online, containers, running, images) = match &probe {
            Probe::Online {
                containers,
                running,
                images,
                ..
            } => (true, *containers, *running, *images),
            // 禁用或探活失败：无在线数据可展示
            _ => (false, None, None, None),
        };

        out.push(HostView {
            online,
            containers,
            containers_running: running,
            images,
            cpu: sample.map(|s| s.1),
            mem: sample.map(|s| s.2),
            mem_limit: sample.map(|s| s.3),
            mem_used: sample.map(|s| s.2 / 100.0 * s.3),
            last_sample_at: sample.map(|s| s.4),
            host,
        });
    }
    Ok(Json(out))
}

#[derive(Clone, Debug)]
enum Probe {
    /// 主机被禁用，未发起探活
    Skipped,
    Online {
        containers: Option<i64>,
        running: Option<i64>,
        images: Option<i64>,
        version: Option<String>,
        latency_ms: i64,
    },
    Failed(String),
}

/// 把探活结果同时应用到内存中的记录与数据库，便于离线诊断与「上次在线时间」展示。
///
/// 写库只在**内容确实变化**时发生（在线时间节流到 60s，错误信息去重），
/// 避免列表页的轮询把 SQLite 变成高频写入源。失败只记 debug：
/// 列表接口的核心职责是返回数据，不应因诊断字段写入失败而报错。
async fn apply_probe(state: &AppState, host: &mut Host, probe: &Probe) {
    match probe {
        Probe::Skipped => {}
        Probe::Online {
            latency_ms,
            version,
            ..
        } => {
            let seen_at = now();
            // 先拿旧值判断是否需要写库，再更新内存里的字段（顺序不能反）
            let unchanged = host.last_seen_at.map(|t| seen_at - t < 60).unwrap_or(false)
                && host.server_version == *version
                && host.last_error.is_none()
                && host.last_latency_ms == Some(*latency_ms);

            // 响应体始终带上本次探活结果
            host.last_seen_at = Some(seen_at);
            host.last_latency_ms = Some(*latency_ms);
            host.last_error = None;
            host.server_version = version.clone();

            if unchanged {
                return;
            }
            let _ = sqlx::query(
                "UPDATE hosts SET last_seen_at = ?, last_latency_ms = ?, last_error = NULL,
                 server_version = ? WHERE id = ?",
            )
            .bind(seen_at)
            .bind(latency_ms)
            .bind(version)
            .bind(host.id)
            .execute(&state.db)
            .await;
        }
        Probe::Failed(err) => {
            let err: String = err.chars().take(500).collect();
            let unchanged = host.last_error.as_deref() == Some(err.as_str());
            host.last_error = Some(err.clone());
            if unchanged {
                return;
            }
            let _ = sqlx::query("UPDATE hosts SET last_error = ? WHERE id = ?")
                .bind(&err)
                .bind(host.id)
                .execute(&state.db)
                .await;
        }
    }
}

pub async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<CreateHostReq>,
) -> ApiResult<Json<HostView>> {
    user.require_admin()?;
    validate_host(&req.kind, &req.address, req.tls, req.cert_dir.as_deref())?;
    if !req.enabled && req.is_default {
        return Err(ApiError::BadRequest("默认集群必须处于启用状态".into()));
    }

    let ts = now();
    let id = sqlx::query(
        "INSERT INTO hosts (name, kind, address, tls, cert_dir, enabled, is_default, remark, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(req.name.trim())
    .bind(&req.kind)
    .bind(req.address.trim())
    .bind(req.tls as i64)
    .bind(&req.cert_dir)
    .bind(req.enabled as i64)
    .bind(req.is_default as i64)
    .bind(&req.remark)
    .bind(normalize_tags(&req.tags))
    .bind(ts)
    .bind(ts)
    .execute(&state.db)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::Conflict(format!("集群名 {} 已存在", req.name))
        }
        other => ApiError::from(other),
    })?
    .last_insert_rowid();

    if req.is_default {
        set_default(&state, id).await?;
    }
    state.docker_cache.invalidate().await;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "host.create",
        Some(req.name),
        None,
        "ok",
    )
    .await;

    let host = fetch(&state, id).await?;
    Ok(Json(HostView {
        host,
        online: false,
        containers: None,
        containers_running: None,
        images: None,
        cpu: None,
        mem: None,
        mem_limit: None,
        mem_used: None,
        last_sample_at: None,
    }))
}

pub async fn update(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<UpdateHostReq>,
) -> ApiResult<Json<HostView>> {
    user.require_admin()?;
    let existing = fetch(&state, id).await?;

    let kind = req.kind.clone().unwrap_or(existing.kind.clone());
    let address = req.address.clone().unwrap_or(existing.address.clone());
    let tls = req.tls.unwrap_or(existing.tls == 1);
    let cert_dir = req.cert_dir.clone().or(existing.cert_dir.clone());
    validate_host(&kind, &address, tls, cert_dir.as_deref())?;

    let enabled = req.enabled.map(|b| b as i64).unwrap_or(existing.enabled);
    let is_default = req
        .is_default
        .map(|b| b as i64)
        .unwrap_or(existing.is_default);

    // 所有校验必须在写库之前完成，否则会出现「已写入却返回错误」的不一致状态
    if enabled == 0 && is_default == 1 {
        return Err(ApiError::BadRequest(
            "默认集群不能禁用，请先把其他集群设为默认".into(),
        ));
    }

    let ts = now();
    sqlx::query(
        "UPDATE hosts SET name = ?, kind = ?, address = ?, tls = ?, cert_dir = ?,
         enabled = ?, is_default = ?, remark = ?, tags = ?, updated_at = ? WHERE id = ?",
    )
    .bind(req.name.clone().unwrap_or(existing.name.clone()))
    .bind(&kind)
    .bind(&address)
    .bind(tls as i64)
    .bind(&cert_dir)
    .bind(enabled)
    .bind(is_default)
    .bind(req.remark.clone().or(existing.remark.clone()))
    .bind(
        req.tags
            .clone()
            .map(|t| normalize_tags(&t))
            .unwrap_or(existing.tags.clone()),
    )
    .bind(ts)
    .bind(id)
    .execute(&state.db)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::Conflict("集群名已存在".into())
        }
        other => ApiError::from(other),
    })?;

    // 设为默认时需把其他集群降为非默认（事务内完成）
    if req.is_default == Some(true) {
        set_default(&state, id).await?;
    }

    // 配置变化后使连接缓存失效
    state.docker_cache.invalidate().await;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "host.update",
        Some(existing.name),
        None,
        "ok",
    )
    .await;

    let host = fetch(&state, id).await?;
    Ok(Json(HostView {
        host,
        online: false,
        containers: None,
        containers_running: None,
        images: None,
        cpu: None,
        mem: None,
        mem_limit: None,
        mem_used: None,
        last_sample_at: None,
    }))
}

/// 删除集群：允许删到 0 台。
///
/// 集群是用户自己维护的资源，不再强制「至少保留一台」——
/// 强制保留会诱导用户把部署配置当成不可变清单。删空后界面会提示去添加集群，
/// 所有依赖集群的接口会返回明确的「尚未配置集群」错误，而不是悄悄回退到本机 socket。
pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_admin()?;
    let host = fetch(&state, id).await?;

    sqlx::query("DELETE FROM hosts WHERE id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;
    // 集群的采样数据、告警状态一并清理
    sqlx::query("DELETE FROM metrics WHERE host_id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;

    // 删除默认集群后自动提升另一台（若还有），否则保持「无默认」
    if host.is_default == 1 {
        if let Some(next) = sqlx::query_scalar::<_, i64>(
            "SELECT id FROM hosts WHERE enabled = 1 ORDER BY id LIMIT 1",
        )
        .fetch_optional(&state.db)
        .await?
        {
            set_default(&state, next).await?;
        }
    }
    state.docker_cache.invalidate().await;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "host.delete",
        Some(host.name),
        None,
        "ok",
    )
    .await;

    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Serialize)]
pub struct TestResult {
    pub ok: bool,
    pub message: String,
    pub version: Option<String>,
    pub latency_ms: u64,
}

/// 探活并回写诊断字段（`last_seen_at` / `last_error` / `server_version`）。
pub async fn test(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> ApiResult<Json<TestResult>> {
    user.require_operate()?;
    let host = fetch(&state, id).await?;

    let started = Instant::now();
    let res = async {
        let docker = crate::docker::client_for(&state, &host).await?;
        // 走 `ApiError::from` 而不是 `e.to_string()`，让 human_docker_error
        // 的翻译生效；探活是用户最常看到的报错入口，裸消息最误导人。
        let v = docker.version().await.map_err(ApiError::from)?;
        Ok::<_, ApiError>(format!(
            "{}.{}",
            v.version.as_deref().unwrap_or("?"),
            v.api_version.as_deref().unwrap_or("?")
        ))
    }
    .await;

    let latency_ms = started.elapsed().as_millis() as u64;
    let result = match res {
        Ok(version) => {
            sqlx::query(
                "UPDATE hosts SET last_seen_at = ?, last_latency_ms = ?, last_error = NULL,
                 server_version = ? WHERE id = ?",
            )
            .bind(now())
            .bind(latency_ms as i64)
            .bind(&version)
            .bind(id)
            .execute(&state.db)
            .await?;
            TestResult {
                ok: true,
                message: "连接成功".into(),
                version: Some(version),
                latency_ms,
            }
        }
        Err(e) => {
            sqlx::query("UPDATE hosts SET last_error = ? WHERE id = ?")
                .bind(e.to_string().chars().take(500).collect::<String>())
                .bind(id)
                .execute(&state.db)
                .await?;
            TestResult {
                ok: false,
                message: e.to_string(),
                version: None,
                latency_ms,
            }
        }
    };
    Ok(Json(result))
}

async fn fetch(state: &AppState, id: i64) -> ApiResult<Host> {
    sqlx::query_as::<_, Host>("SELECT * FROM hosts WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound("集群".into()))
}

async fn set_default(state: &AppState, id: i64) -> ApiResult<()> {
    let mut tx = state.db.begin().await?;
    sqlx::query("UPDATE hosts SET is_default = 0")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE hosts SET is_default = 1 WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// 标签规范化：去空白、去重、保持顺序，逗号分隔。
fn normalize_tags(raw: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for tag in raw
        .split([',', '，'])
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        if !out.iter().any(|t| t == tag) {
            out.push(tag.chars().take(32).collect());
        }
    }
    out.join(",")
}

fn validate_host(kind: &str, address: &str, tls: bool, cert_dir: Option<&str>) -> ApiResult<()> {
    if !["unix", "tcp"].contains(&kind) {
        return Err(ApiError::BadRequest("集群类型只能是 unix 或 tcp".into()));
    }
    if address.trim().is_empty() {
        return Err(ApiError::BadRequest("地址不能为空".into()));
    }
    if kind == "tcp" {
        let stripped = address
            .trim_start_matches("tcp://")
            .trim_start_matches("http://")
            .trim_start_matches("https://");
        let host_port: Vec<&str> = stripped.split(':').collect();
        if host_port.len() != 2 || host_port[1].parse::<u16>().is_err() {
            return Err(ApiError::BadRequest(
                "TCP 地址格式应为 host:port，例如 127.0.0.1:2375".into(),
            ));
        }
        if tls && cert_dir.map(|d| d.trim().is_empty()).unwrap_or(true) {
            return Err(ApiError::BadRequest("启用 TLS 时必须指定证书目录".into()));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::normalize_tags;

    #[test]
    fn tags_are_deduped_and_trimmed() {
        assert_eq!(normalize_tags(" prod ,北京,prod ,, "), "prod,北京");
        assert_eq!(normalize_tags(""), "");
        // 全角逗号也应识别
        assert_eq!(normalize_tags("a，b"), "a,b");
    }
}
