//! 指标：历史查询 + 手动触发采样。

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::auth::AuthUser;
use crate::db::MetricSample;
use crate::error::ApiResult;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct MetricQuery {
    pub host_id: Option<i64>,
    pub scope: Option<String>,
    pub target: Option<String>,
    pub hours: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Serialize)]
pub struct MetricPoint {
    pub ts: i64,
    pub cpu: f64,
    pub mem: f64,
    pub mem_limit: f64,
    pub rx: f64,
    pub tx: f64,
}

pub async fn history(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<MetricQuery>,
) -> ApiResult<Json<Vec<MetricPoint>>> {
    let hours = q.hours.unwrap_or(1).clamp(1, 720);
    let limit = q.limit.unwrap_or(500).clamp(1, 5000);
    let since = crate::db::now() - hours * 3600;

    let rows = sqlx::query_as::<_, MetricSample>(
        "SELECT * FROM metrics
         WHERE (?1 IS NULL OR host_id = ?1)
           AND scope = ?2
           AND (?3 IS NULL OR target = ?3)
           AND created_at >= ?4
         ORDER BY created_at ASC LIMIT ?5",
    )
    .bind(q.host_id)
    .bind(q.scope.as_deref().unwrap_or("host"))
    .bind(q.target.as_deref())
    .bind(since)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(
        rows.into_iter()
            .map(|r| MetricPoint {
                ts: r.created_at,
                cpu: r.cpu,
                mem: r.mem,
                mem_limit: r.mem_limit,
                rx: r.rx,
                tx: r.tx,
            })
            .collect(),
    ))
}

/// 手动触发一次采集（前端「刷新」按钮使用）
pub async fn snapshot(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<MetricQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let n = crate::tasks::collect_once(&state, q.host_id).await?;
    Ok(Json(serde_json::json!({ "collected": n })))
}
