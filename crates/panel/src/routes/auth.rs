//! 登录、登出、个人信息与改密。

use axum::extract::State;
use axum::Json;
use serde::Serialize;

use crate::auth::{hash_password, issue_token, AuthUser, Role};
use crate::db::{now, ChangePasswordReq, LoginReq, User};
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

#[derive(Serialize)]
pub struct LoginResp {
    pub token: String,
    pub expires_at: i64,
    pub user: UserProfile,
}

#[derive(Serialize)]
pub struct UserProfile {
    pub id: i64,
    pub username: String,
    pub display_name: Option<String>,
    pub role: String,
    pub last_login_at: Option<i64>,
}

impl From<User> for UserProfile {
    fn from(u: User) -> Self {
        Self {
            id: u.id,
            username: u.username,
            display_name: u.display_name,
            role: u.role,
            last_login_at: u.last_login_at,
        }
    }
}

pub async fn login(
    State(state): State<AppState>,
    Json(req): Json<LoginReq>,
) -> ApiResult<Json<LoginResp>> {
    if req.username.trim().is_empty() || req.password.is_empty() {
        return Err(ApiError::BadRequest("用户名和密码不能为空".into()));
    }

    // 爆破防护：同一「账号 + 来源 IP」在窗口内失败过多则直接拒绝，
    // 不进入密码校验，避免 CPU 被 Argon2 打满。
    let limit_key = crate::ratelimit::key(&req.username, crate::client_ip::current().as_deref());
    if let Err(wait) = state.login_limiter.check(&limit_key, now()) {
        record(
            &state,
            None,
            Some(req.username.clone()),
            "auth.login",
            None,
            Some(format!("触发登录限流，剩余 {wait}s")),
            "denied",
        )
        .await;
        return Err(ApiError::TooManyRequests);
    }

    let user = sqlx::query_as::<_, User>("SELECT * FROM users WHERE username = ?")
        .bind(req.username.trim())
        .fetch_optional(&state.db)
        .await?;

    let user = match user {
        Some(u) if crate::auth::verify_password(&req.password, &u.password_hash) => u,
        _ => {
            crate::ratelimit::RateLimiter::record_failure(&state.login_limiter, &limit_key, now());
            record(
                &state,
                None,
                Some(req.username.clone()),
                "auth.login",
                None,
                Some("登录失败".into()),
                "denied",
            )
            .await;
            return Err(ApiError::Unauthorized);
        }
    };

    if user.disabled != 0 {
        return Err(ApiError::Forbidden("账号已被禁用".into()));
    }

    // 成功登录立即清零，避免偶发输错后持续受限
    state.login_limiter.reset(&limit_key);

    let role = Role::parse(&user.role);
    let (token, expires_at) = issue_token(
        &state.secret,
        user.id,
        &user.username,
        role,
        state.config.token_ttl_hours,
    )
    .map_err(|e| ApiError::Internal(e.to_string()))?;

    let ts = now();
    sqlx::query("UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?")
        .bind(ts)
        .bind(ts)
        .bind(user.id)
        .execute(&state.db)
        .await?;

    record(
        &state,
        Some(user.id),
        Some(user.username.clone()),
        "auth.login",
        None,
        None,
        "ok",
    )
    .await;

    let mut profile = UserProfile::from(user);
    profile.last_login_at = Some(ts);

    Ok(Json(LoginResp {
        token,
        expires_at,
        user: profile,
    }))
}

pub async fn logout(
    State(state): State<AppState>,
    user: AuthUser,
) -> ApiResult<Json<serde_json::Value>> {
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "auth.logout",
        None,
        None,
        "ok",
    )
    .await;
    // 无状态 JWT：前端丢弃 token 即可；此处仅记录审计
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn me(State(state): State<AppState>, user: AuthUser) -> ApiResult<Json<UserProfile>> {
    // 桌面端的隐式身份在 users 表里没有对应行，直接用构造好的资料返回。
    if user.is_local_admin() {
        return Ok(Json(UserProfile {
            id: user.id,
            username: user.username.clone(),
            display_name: Some("本机用户".into()),
            role: user.role.as_str().to_string(),
            last_login_at: None,
        }));
    }
    let u = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(user.id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError::Unauthorized)?;
    Ok(Json(UserProfile::from(u)))
}

pub async fn change_password(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<ChangePasswordReq>,
) -> ApiResult<Json<serde_json::Value>> {
    // 桌面端没有登录概念，不存在「当前密码」可改，直接告知不需要。
    if user.is_local_admin() {
        return Err(ApiError::BadRequest("桌面端免登录，无需修改密码".into()));
    }
    if req.new_password.len() < 8 {
        return Err(ApiError::BadRequest("新密码至少 8 位".into()));
    }
    let row = sqlx::query_as::<_, User>("SELECT * FROM users WHERE id = ?")
        .bind(user.id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError::Unauthorized)?;

    if !crate::auth::verify_password(&req.old_password, &row.password_hash) {
        return Err(ApiError::BadRequest("原密码不正确".into()));
    }
    if req.old_password == req.new_password {
        return Err(ApiError::BadRequest("新密码不能与原密码相同".into()));
    }

    let hash = hash_password(&req.new_password).map_err(|e| ApiError::Internal(e.to_string()))?;
    sqlx::query("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?")
        .bind(hash)
        .bind(now())
        .bind(user.id)
        .execute(&state.db)
        .await?;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "auth.change_password",
        None,
        None,
        "ok",
    )
    .await;

    Ok(Json(serde_json::json!({ "ok": true })))
}
