//! 统一错误类型与 HTTP 响应映射。

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("{0}")]
    BadRequest(String),

    #[error("未认证")]
    Unauthorized,

    #[error("{0}")]
    Forbidden(String),

    #[error("{0} 不存在")]
    NotFound(String),

    #[error("{0}")]
    Conflict(String),

    #[error("请求过于频繁，请稍后再试")]
    TooManyRequests,

    #[error("Docker 错误: {0}")]
    Docker(String),

    #[error("数据库错误: {0}")]
    Database(String),

    #[error("内部错误: {0}")]
    Internal(String),
}

impl ApiError {
    pub fn status(&self) -> StatusCode {
        match self {
            ApiError::BadRequest(_) => StatusCode::BAD_REQUEST,
            ApiError::Unauthorized => StatusCode::UNAUTHORIZED,
            ApiError::Forbidden(_) => StatusCode::FORBIDDEN,
            ApiError::NotFound(_) => StatusCode::NOT_FOUND,
            ApiError::Conflict(_) => StatusCode::CONFLICT,
            ApiError::TooManyRequests => StatusCode::TOO_MANY_REQUESTS,
            ApiError::Docker(_) => StatusCode::BAD_GATEWAY,
            ApiError::Database(_) | ApiError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            ApiError::BadRequest(_) => "bad_request",
            ApiError::Unauthorized => "unauthorized",
            ApiError::Forbidden(_) => "forbidden",
            ApiError::NotFound(_) => "not_found",
            ApiError::Conflict(_) => "conflict",
            ApiError::TooManyRequests => "too_many_requests",
            ApiError::Docker(_) => "docker_error",
            ApiError::Database(_) => "database_error",
            ApiError::Internal(_) => "internal_error",
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.status();
        if status.is_server_error() {
            tracing::error!(error = %self, "请求处理失败");
        }
        let body = Json(json!({
            "error": {
                "code": self.code(),
                "message": self.to_string(),
            }
        }));
        (status, body).into_response()
    }
}

/// 未匹配的路由：直接构造一个标准 JSON 404，不走 ApiError 的文案模板。
pub fn not_found_response(message: String) -> Response {
    let body = Json(json!({ "error": { "code": "not_found", "message": message } }));
    (StatusCode::NOT_FOUND, body).into_response()
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        match e {
            sqlx::Error::RowNotFound => ApiError::NotFound("记录".into()),
            sqlx::Error::Database(db) if db.is_unique_violation() => {
                ApiError::Conflict("记录已存在".into())
            }
            other => ApiError::Database(other.to_string()),
        }
    }
}

impl From<bollard::errors::Error> for ApiError {
    fn from(e: bollard::errors::Error) -> Self {
        match &e {
            bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            } => ApiError::NotFound("Docker 资源".into()),
            bollard::errors::Error::DockerResponseServerError {
                status_code: 409, ..
            } => ApiError::Conflict(human_docker_error(&e)),
            _ => ApiError::Docker(human_docker_error(&e)),
        }
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError::Internal(e.to_string())
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        ApiError::Internal(e.to_string())
    }
}

fn human_docker_error(e: &bollard::errors::Error) -> String {
    match e {
        bollard::errors::Error::DockerResponseServerError {
            status_code,
            message,
        } => format!("({status_code}) {message}"),
        // 连接层面的失败（地址不可达 / 被系统拦下）bollard 只会给一句
        // "hyper legacy client: client error (Connect)"，对排障毫无帮助。
        // 这里补上可能的原因：最常见的就是 macOS 14+ 的「本地网络」隐私权限
        // —— 终端能连、面板内徽的服务进程连不上，就是它。
        bollard::errors::Error::HyperLegacyError { err } => format!(
            "无法连接到 Docker 守护进程（{err}）。请确认地址与端口可达、守护进程已开启 TCP 监听；\
             macOS 14+ 还需在「系统设置 → 隐私与安全性 → 本地网络」中授权本应用（终端里的 \
             curl 正常、面板却报 Connect 失败，基本就是这个原因）"
        ),
        bollard::errors::Error::RequestTimeoutError => {
            "连接 Docker 守护进程超时：地址可达但没有响应，检查是不是项目防火墙/安保组挡了端口"
                .into()
        }
        bollard::errors::Error::SocketNotFoundError(path) => {
            format!("找不到 Docker socket：{path}（容器里部署时记得挂载 /var/run/docker.sock）")
        }
        other => other.to_string(),
    }
}
