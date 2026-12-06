//! 告警：规则 CRUD、事件列表、通知渠道。

use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;

use crate::auth::AuthUser;
use crate::db::{now, AlertEvent, AlertRule, CreateAlertRuleReq, CreateChannelReq, NotifyChannel};
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

const METRICS: [&str; 4] = ["cpu", "memory", "status", "restart"];
const OPERATORS: [&str; 4] = ["gt", "lt", "eq", "ne"];

pub async fn list_rules(
    State(state): State<AppState>,
    _user: AuthUser,
) -> ApiResult<Json<Vec<AlertRule>>> {
    let items = sqlx::query_as::<_, AlertRule>("SELECT * FROM alert_rules ORDER BY id DESC")
        .fetch_all(&state.db)
        .await?;
    Ok(Json(items))
}

pub async fn create_rule(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<CreateAlertRuleReq>,
) -> ApiResult<Json<AlertRule>> {
    user.require_admin()?;
    validate_rule(&req)?;

    let ts = now();
    let id = sqlx::query(
        "INSERT INTO alert_rules (name, host_id, metric, operator, threshold, duration_s, cooldown_s, channel_id, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(req.name.trim())
    .bind(req.host_id)
    .bind(&req.metric)
    .bind(&req.operator)
    .bind(req.threshold)
    .bind(req.duration_s)
    .bind(req.cooldown_s)
    .bind(req.channel_id)
    .bind(req.enabled as i64)
    .bind(ts)
    .bind(ts)
    .execute(&state.db)
    .await?
    .last_insert_rowid();

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "alert.create",
        Some(req.name),
        None,
        "ok",
    )
    .await;

    let rule = sqlx::query_as::<_, AlertRule>("SELECT * FROM alert_rules WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(rule))
}

pub async fn update_rule(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<CreateAlertRuleReq>,
) -> ApiResult<Json<AlertRule>> {
    user.require_admin()?;
    validate_rule(&req)?;
    let existing = sqlx::query_as::<_, AlertRule>("SELECT * FROM alert_rules WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound("告警规则".into()))?;

    sqlx::query(
        "UPDATE alert_rules SET name = ?, host_id = ?, metric = ?, operator = ?, threshold = ?,
         duration_s = ?, cooldown_s = ?, channel_id = ?, enabled = ?, updated_at = ? WHERE id = ?",
    )
    .bind(req.name.trim())
    .bind(req.host_id)
    .bind(&req.metric)
    .bind(&req.operator)
    .bind(req.threshold)
    .bind(req.duration_s)
    .bind(req.cooldown_s)
    .bind(req.channel_id)
    .bind(req.enabled as i64)
    .bind(now())
    .bind(id)
    .execute(&state.db)
    .await?;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "alert.update",
        Some(existing.name),
        None,
        "ok",
    )
    .await;

    let rule = sqlx::query_as::<_, AlertRule>("SELECT * FROM alert_rules WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(rule))
}

pub async fn remove_rule(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_admin()?;
    sqlx::query("DELETE FROM alert_rules WHERE id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "alert.delete",
        Some(id.to_string()),
        None,
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct EventQuery {
    pub limit: Option<i64>,
    pub level: Option<String>,
}

pub async fn list_events(
    State(state): State<AppState>,
    _user: AuthUser,
    axum::extract::Query(q): axum::extract::Query<EventQuery>,
) -> ApiResult<Json<Vec<AlertEvent>>> {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let items = sqlx::query_as::<_, AlertEvent>(
        "SELECT * FROM alert_events
         WHERE (?1 IS NULL OR level = ?1)
         ORDER BY id DESC LIMIT ?2",
    )
    .bind(q.level.as_deref())
    .bind(limit)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(items))
}

pub async fn list_channels(
    State(state): State<AppState>,
    user: AuthUser,
) -> ApiResult<Json<Vec<NotifyChannel>>> {
    user.require_admin()?;
    let items = sqlx::query_as::<_, NotifyChannel>("SELECT * FROM notify_channels ORDER BY id")
        .fetch_all(&state.db)
        .await?;
    Ok(Json(items))
}

pub async fn create_channel(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<CreateChannelReq>,
) -> ApiResult<Json<NotifyChannel>> {
    user.require_admin()?;
    if !["webhook", "dingtalk", "wecom"].contains(&req.kind.as_str()) {
        return Err(ApiError::BadRequest("通知类型非法".into()));
    }
    if !req.url.starts_with("http://") && !req.url.starts_with("https://") {
        return Err(ApiError::BadRequest(
            "Webhook 地址必须以 http(s):// 开头".into(),
        ));
    }
    let id = sqlx::query(
        "INSERT INTO notify_channels (name, kind, url, secret, enabled, created_at)
         VALUES (?, ?, ?, ?, 1, ?)",
    )
    .bind(req.name.trim())
    .bind(&req.kind)
    .bind(req.url.trim())
    .bind(&req.secret)
    .bind(now())
    .execute(&state.db)
    .await?
    .last_insert_rowid();

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "channel.create",
        Some(req.name),
        None,
        "ok",
    )
    .await;

    let ch = sqlx::query_as::<_, NotifyChannel>("SELECT * FROM notify_channels WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(ch))
}

pub async fn remove_channel(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_admin()?;
    sqlx::query("DELETE FROM notify_channels WHERE id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

fn validate_rule(req: &CreateAlertRuleReq) -> ApiResult<()> {
    if req.name.trim().is_empty() {
        return Err(ApiError::BadRequest("规则名称不能为空".into()));
    }
    if !METRICS.contains(&req.metric.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "指标必须是 {} 之一",
            METRICS.join("/")
        )));
    }
    if !OPERATORS.contains(&req.operator.as_str()) {
        return Err(ApiError::BadRequest("比较符非法".into()));
    }
    if req.threshold < 0.0 || req.threshold > 100.0 {
        return Err(ApiError::BadRequest("阈值应在 0-100 之间".into()));
    }
    if req.duration_s < 0 || req.cooldown_s < 0 {
        return Err(ApiError::BadRequest("持续时间/冷却时间不能为负".into()));
    }
    Ok(())
}
