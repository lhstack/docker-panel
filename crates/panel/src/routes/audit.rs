//! 操作审计日志：写库 + 分页查询。

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::auth::AuthUser;
use crate::db::{now, AuditLog, Paged};
use crate::error::ApiResult;
use crate::state::AppState;

/// 记录一条审计日志。失败仅打日志，不影响主流程。
pub async fn record(
    state: &AppState,
    user_id: Option<i64>,
    username: Option<String>,
    action: &str,
    target: Option<String>,
    detail: Option<String>,
    status: &str,
) {
    let res = sqlx::query(
        "INSERT INTO audit_logs (user_id, username, action, target, detail, ip, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(user_id)
    .bind(username)
    .bind(action)
    .bind(target)
    .bind(detail)
    .bind(crate::client_ip::current())
    .bind(status)
    .bind(now())
    .execute(&state.db)
    .await;

    if let Err(e) = res {
        tracing::warn!(error = %e, action, "写入审计日志失败");
    }
}

#[derive(Debug, Deserialize)]
pub struct AuditQuery {
    pub page: Option<i64>,
    pub page_size: Option<i64>,
    pub keyword: Option<String>,
    pub action: Option<String>,
}

impl AuditQuery {
    fn limit_offset(&self) -> (i64, i64) {
        let page = self.page.unwrap_or(1).max(1);
        let size = self.page_size.unwrap_or(20).clamp(1, 200);
        (size, (page - 1) * size)
    }
}

#[derive(Serialize)]
pub struct AuditPage {
    pub items: Vec<AuditLog>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}

pub async fn list(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<AuditQuery>,
) -> ApiResult<Json<Paged<AuditLog>>> {
    user.require_admin()?;
    let (limit, offset) = q.limit_offset();
    let keyword = q
        .keyword
        .as_ref()
        .map(|k| format!("%{}%", k.trim()))
        .filter(|k| k != "%%");

    let items = sqlx::query_as::<_, AuditLog>(
        "SELECT * FROM audit_logs
         WHERE (?1 IS NULL OR username LIKE ?1 OR action LIKE ?1 OR target LIKE ?1)
           AND (?2 IS NULL OR action = ?2)
         ORDER BY id DESC LIMIT ?3 OFFSET ?4",
    )
    .bind(keyword.as_deref())
    .bind(q.action.as_deref())
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.db)
    .await?;

    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_logs
         WHERE (?1 IS NULL OR username LIKE ?1 OR action LIKE ?1 OR target LIKE ?1)
           AND (?2 IS NULL OR action = ?2)",
    )
    .bind(keyword.as_deref())
    .bind(q.action.as_deref())
    .fetch_one(&state.db)
    .await?;

    Ok(Json(Paged {
        items,
        total,
        page: q.page.unwrap_or(1).max(1),
        page_size: limit,
    }))
}
