//! 系统设置（键值对），仅管理员可写。

use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use std::collections::HashMap;

use crate::auth::AuthUser;
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

/// 允许写入的键白名单，避免被用作任意数据存储
const ALLOWED_KEYS: [&str; 8] = [
    "site_name",
    "metrics_enabled",
    "metrics_interval_s",
    "metrics_retention_h",
    "alert_enabled",
    "login_notice",
    "default_theme",
    "docker_timeout_s",
];

/// 公开配置：登录页与顶栏在未鉴权时也需要读取（仅暴露非敏感字段）。
pub async fn public_config(State(state): State<AppState>) -> ApiResult<Json<serde_json::Value>> {
    let site_name: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'site_name'")
            .fetch_optional(&state.db)
            .await?;
    // 默认主题与登录公告都属于「外观/提示」，不含敏感信息，
    // 但登录页也要用，因此与站点名称一起下发。
    let default_theme: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'default_theme'")
            .fetch_optional(&state.db)
            .await?;
    let default_theme = default_theme.filter(|t| matches!(t.as_str(), "light" | "dark" | "system"));
    let login_notice: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = 'login_notice'")
            .fetch_optional(&state.db)
            .await?;
    Ok(Json(serde_json::json!({
        "site_name": site_name.unwrap_or_else(|| "Docker Panel".into()),
        "version": env!("CARGO_PKG_VERSION"),
        "default_theme": default_theme,
        "login_notice": login_notice.filter(|s| !s.trim().is_empty()),
        // 桌面端免登录：前端据此跳过登录页、隐藏「退出登录」
        "desktop": state.config.is_desktop(),
    })))
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
) -> ApiResult<Json<HashMap<String, String>>> {
    // 下划线开头的键是服务端内部标记（如 _cluster_seeded），不对外暴露
    let rows: Vec<(String, String)> =
        sqlx::query_as("SELECT key, value FROM settings WHERE key NOT LIKE '\\_%' ESCAPE '\\'")
            .fetch_all(&state.db)
            .await?;
    Ok(Json(rows.into_iter().collect()))
}

#[derive(Debug, Deserialize)]
pub struct UpdateSettingsReq {
    pub values: HashMap<String, String>,
}

pub async fn update(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<UpdateSettingsReq>,
) -> ApiResult<Json<HashMap<String, String>>> {
    user.require_admin()?;

    for key in req.values.keys() {
        if !ALLOWED_KEYS.contains(&key.as_str()) {
            return Err(ApiError::BadRequest(format!("未知设置项: {key}")));
        }
    }
    validate_values(&req.values)?;

    let ts = now();
    let mut tx = state.db.begin().await?;
    for (k, v) in &req.values {
        sqlx::query(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(k)
        .bind(v)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    // 超时类设置变更后需刷新客户端缓存（否则旧客户端仍用旧超时）
    if req.values.contains_key("docker_timeout_s") {
        state.invalidate_settings_memo().await;
        state.docker_cache.invalidate().await;
    }

    record(
        &state,
        Some(user.id),
        Some(user.username.clone()),
        "settings.update",
        None,
        Some(format!("{:?}", req.values.keys().collect::<Vec<_>>())),
        "ok",
    )
    .await;

    list(State(state), user).await
}

fn validate_values(values: &HashMap<String, String>) -> ApiResult<()> {
    if let Some(interval) = values.get("metrics_interval_s") {
        let n: i64 = interval
            .parse()
            .map_err(|_| ApiError::BadRequest("采样间隔必须是整数".into()))?;
        if !(5..=3600).contains(&n) {
            return Err(ApiError::BadRequest("采样间隔应在 5-3600 秒之间".into()));
        }
    }
    if let Some(ret) = values.get("metrics_retention_h") {
        let n: i64 = ret
            .parse()
            .map_err(|_| ApiError::BadRequest("保留时长必须是整数".into()))?;
        if !(1..=8760).contains(&n) {
            return Err(ApiError::BadRequest("保留时长应在 1-8760 小时之间".into()));
        }
    }
    if let Some(timeout) = values.get("docker_timeout_s") {
        let n: i64 = timeout
            .parse()
            .map_err(|_| ApiError::BadRequest("Docker 超时必须是整数".into()))?;
        if !(5..=600).contains(&n) {
            return Err(ApiError::BadRequest("Docker 超时应在 5-600 秒之间".into()));
        }
    }
    for flag in ["metrics_enabled", "alert_enabled"] {
        if let Some(v) = values.get(flag) {
            if v != "0" && v != "1" {
                return Err(ApiError::BadRequest(format!("{flag} 只能是 0 或 1")));
            }
        }
    }
    if let Some(name) = values.get("site_name") {
        if name.trim().is_empty() || name.chars().count() > 40 {
            return Err(ApiError::BadRequest("站点名称长度应为 1-40 字符".into()));
        }
    }
    if let Some(theme) = values.get("default_theme") {
        if !matches!(theme.as_str(), "light" | "dark" | "system") {
            return Err(ApiError::BadRequest(
                "默认主题只能是 light / dark / system".into(),
            ));
        }
    }
    if let Some(notice) = values.get("login_notice") {
        // 登录页空间有限，超长公告会撑爆卡片
        if notice.chars().count() > 200 {
            return Err(ApiError::BadRequest("登录公告最多 200 个字符".into()));
        }
    }
    Ok(())
}
