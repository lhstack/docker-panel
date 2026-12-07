//! 认证：密码哈希、JWT 签发校验、角色权限。

use argon2::password_hash::rand_core::OsRng;
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;
use crate::state::AppState;

/// 桌面端隐式管理员的固定身份。
///
/// 用负数 id 与真实用户区分：`users` 表自增主键从 1 开始，不会撞号；
/// 审计日志写这个 id 也能明确看出是「本机桌面端」而非某个登录用户。
pub const LOCAL_ADMIN_ID: i64 = -1;
pub const LOCAL_ADMIN_NAME: &str = "local";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Operator,
    Admin,
}

impl Role {
    pub fn parse(s: &str) -> Role {
        match s {
            "admin" => Role::Admin,
            "operator" => Role::Operator,
            _ => Role::Viewer,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::Operator => "operator",
            Role::Viewer => "viewer",
        }
    }

    /// 是否具备执行写操作（启停容器、拉镜像等）的权限
    pub fn can_operate(&self) -> bool {
        *self >= Role::Operator
    }

    /// 是否具备管理权限（用户、主机、告警、系统设置）
    pub fn can_admin(&self) -> bool {
        *self == Role::Admin
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: i64,
    pub username: String,
    pub role: String,
    pub exp: i64,
    pub iat: i64,
}

/// 已通过鉴权的调用者信息，作为 extractor 注入 handler。
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: i64,
    pub username: String,
    pub role: Role,
}

impl AuthUser {
    /// 桌面端使用的隐式本地管理员身份。
    ///
    /// 只有在 `is_desktop()` 为真时才会被注入，服务端模式永远不会走到这里。
    pub fn local_admin() -> Self {
        Self {
            id: LOCAL_ADMIN_ID,
            username: LOCAL_ADMIN_NAME.into(),
            role: Role::Admin,
        }
    }

    /// 是否为桌面端隐式身份（审计日志里据此区分「谁操作的」）
    pub fn is_local_admin(&self) -> bool {
        self.id == LOCAL_ADMIN_ID && self.username == LOCAL_ADMIN_NAME
    }

    /// 从 URL query 中的 token 认证（WebSocket / EventSource 无法自定义请求头时使用）。
    pub async fn from_query(state: &AppState, token: Option<&str>) -> Result<Self, ApiError> {
        // 桌面端免登录，WebSocket / SSE 与普通请求保持一致
        if state.config.is_desktop() {
            return Ok(state.local_admin());
        }
        let token = token.ok_or(ApiError::Unauthorized)?;
        let claims = verify_token(&state.secret, token)?;
        Ok(AuthUser {
            id: claims.sub,
            username: claims.username,
            role: Role::parse(&claims.role),
        })
    }

    pub fn require_operate(&self) -> Result<(), ApiError> {
        if self.role.can_operate() {
            Ok(())
        } else {
            Err(ApiError::Forbidden("需要运维或管理员权限".into()))
        }
    }

    pub fn require_admin(&self) -> Result<(), ApiError> {
        if self.role.can_admin() {
            Ok(())
        } else {
            Err(ApiError::Forbidden("需要管理员权限".into()))
        }
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        // 桌面端免登录：服务只监听 127.0.0.1 的随机端口，且由本机用户自己启动，
        // 登录在这一场景下只是多余的摩擦。这里直接注入一个隐式管理员身份，
        // 使所有 handler 的权限判断（can_operate / can_admin）自然通过。
        if state.config.is_desktop() {
            return Ok(state.local_admin());
        }

        // 优先读取 Authorization 头；WebSocket 等场景回退到 query token
        let token = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(|s| s.to_string())
            .or_else(|| {
                parts.uri.query().and_then(|q| {
                    q.split('&')
                        .find_map(|kv| kv.strip_prefix("token=").map(|v| v.to_string()))
                })
            })
            .ok_or(ApiError::Unauthorized)?;

        let claims = verify_token(&state.secret, &token)?;
        Ok(AuthUser {
            id: claims.sub,
            username: claims.username,
            role: Role::parse(&claims.role),
        })
    }
}

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| anyhow::anyhow!("密码哈希失败: {e}"))
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    match PasswordHash::new(hash) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

pub fn issue_token(
    secret: &str,
    user_id: i64,
    username: &str,
    role: Role,
    ttl_hours: i64,
) -> anyhow::Result<(String, i64)> {
    let now = chrono::Utc::now();
    let exp = (now + chrono::Duration::hours(ttl_hours)).timestamp();
    let claims = Claims {
        sub: user_id,
        username: username.to_string(),
        role: role.as_str().to_string(),
        exp,
        iat: now.timestamp(),
    };
    let token = encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )?;
    Ok((token, exp))
}

fn verify_token(secret: &str, token: &str) -> Result<Claims, ApiError> {
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .map_err(|_| ApiError::Unauthorized)?;
    Ok(data.claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_roundtrip() {
        let hash = hash_password("S3cret!pass").unwrap();
        assert!(verify_password("S3cret!pass", &hash));
        assert!(!verify_password("wrong", &hash));
    }

    #[test]
    fn token_roundtrip() {
        let (token, _exp) = issue_token("k", 7, "bob", Role::Operator, 1).unwrap();
        let claims = verify_token("k", &token).unwrap();
        assert_eq!(claims.sub, 7);
        assert_eq!(claims.role, "operator");
        assert!(verify_token("other", &token).is_err());
    }

    #[test]
    fn role_ordering() {
        assert!(Role::Admin > Role::Operator);
        assert!(Role::Operator >= Role::Viewer);
        assert!(!Role::Viewer.can_operate());
        assert!(Role::Admin.can_admin());
    }
}
