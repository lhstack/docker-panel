//! 用户管理（仅管理员）。

use axum::extract::{Path, State};
use axum::Json;

use crate::auth::{hash_password, Role};
use crate::db::{now, CreateUserReq, UpdateUserReq, User};
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::auth::UserProfile;
use crate::state::AppState;

pub async fn list(
    State(state): State<AppState>,
    user: crate::auth::AuthUser,
) -> ApiResult<Json<Vec<UserProfile>>> {
    user.require_admin()?;
    let users = sqlx::query_as::<_, User>("SELECT * FROM users ORDER BY id ASC")
        .fetch_all(&state.db)
        .await?;
    Ok(Json(users.into_iter().map(UserProfile::from).collect()))
}

pub async fn create(
    State(state): State<AppState>,
    operator: crate::auth::AuthUser,
    Json(req): Json<CreateUserReq>,
) -> ApiResult<Json<UserProfile>> {
    operator.require_admin()?;

    let username = req.username.trim().to_string();
    if username.len() < 3 {
        return Err(ApiError::BadRequest("用户名至少 3 个字符".into()));
    }
    if req.password.len() < 8 {
        return Err(ApiError::BadRequest("密码至少 8 位".into()));
    }
    let role = Role::parse(&req.role);
    if !["admin", "operator", "viewer"].contains(&req.role.as_str()) {
        return Err(ApiError::BadRequest("角色非法".into()));
    }

    let hash = hash_password(&req.password).map_err(|e| ApiError::Internal(e.to_string()))?;
    let ts = now();
    let id = sqlx::query(
        "INSERT INTO users (username, password_hash, display_name, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&username)
    .bind(hash)
    .bind(req.display_name)
    .bind(role.as_str())
    .bind(ts)
    .bind(ts)
    .execute(&state.db)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::Conflict(format!("用户名 {username} 已存在"))
        }
        other => ApiError::from(other),
    })?
    .last_insert_rowid();

    record(
        &state,
        Some(operator.id),
        Some(operator.username),
        "user.create",
        Some(username.clone()),
        None,
        "ok",
    )
    .await;

    let created = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(UserProfile::from(created)))
}

pub async fn update(
    State(state): State<AppState>,
    operator: crate::auth::AuthUser,
    Path(id): Path<i64>,
    Json(req): Json<UpdateUserReq>,
) -> ApiResult<Json<UserProfile>> {
    operator.require_admin()?;

    let target = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound("用户".into()))?;

    // 防止管理员误操作锁死系统：不能禁用/降级自己，且必须至少保留一名可用管理员
    if id == operator.id {
        if req.disabled == Some(true) {
            return Err(ApiError::BadRequest("不能禁用当前登录账号".into()));
        }
        if let Some(role) = &req.role {
            if role != "admin" {
                return Err(ApiError::BadRequest("不能降低当前登录账号的权限".into()));
            }
        }
    }
    if (req.disabled == Some(true) || req.role.as_deref().is_some_and(|r| r != "admin"))
        && target.role == "admin"
    {
        let admins: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0")
                .fetch_one(&state.db)
                .await?;
        if admins <= 1 {
            return Err(ApiError::Conflict("系统至少需要保留一名管理员".into()));
        }
    }

    let ts = now();
    if let Some(pw) = &req.password {
        if pw.len() < 8 {
            return Err(ApiError::BadRequest("密码至少 8 位".into()));
        }
        let hash = hash_password(pw).map_err(|e| ApiError::Internal(e.to_string()))?;
        sqlx::query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
            .bind(hash)
            .bind(ts)
            .bind(id)
            .execute(&state.db)
            .await?;
    }
    if let Some(name) = &req.display_name {
        sqlx::query("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?")
            .bind(name)
            .bind(ts)
            .bind(id)
            .execute(&state.db)
            .await?;
    }
    if let Some(role) = &req.role {
        if !["admin", "operator", "viewer"].contains(&role.as_str()) {
            return Err(ApiError::BadRequest("角色非法".into()));
        }
        sqlx::query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
            .bind(role)
            .bind(ts)
            .bind(id)
            .execute(&state.db)
            .await?;
    }
    if let Some(disabled) = req.disabled {
        sqlx::query("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?")
            .bind(disabled as i64)
            .bind(ts)
            .bind(id)
            .execute(&state.db)
            .await?;
    }

    record(
        &state,
        Some(operator.id),
        Some(operator.username),
        "user.update",
        Some(target.username.clone()),
        None,
        "ok",
    )
    .await;

    let updated = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?;
    Ok(Json(UserProfile::from(updated)))
}

pub async fn remove(
    State(state): State<AppState>,
    operator: crate::auth::AuthUser,
    Path(id): Path<i64>,
) -> ApiResult<Json<serde_json::Value>> {
    operator.require_admin()?;
    if id == operator.id {
        return Err(ApiError::BadRequest("不能删除当前登录账号".into()));
    }
    let target = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| ApiError::NotFound("用户".into()))?;

    if target.role == "admin" {
        let admins: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0")
                .fetch_one(&state.db)
                .await?;
        if admins <= 1 {
            return Err(ApiError::Conflict("系统至少需要保留一名管理员".into()));
        }
    }

    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(id)
        .execute(&state.db)
        .await?;

    record(
        &state,
        Some(operator.id),
        Some(operator.username),
        "user.delete",
        Some(target.username),
        None,
        "ok",
    )
    .await;

    Ok(Json(serde_json::json!({ "ok": true })))
}
