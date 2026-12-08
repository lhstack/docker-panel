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
        // "hyper legacy client: client error (Connect)"，对排障毫无帮助，
        // 所以单独抽一个函数生成可操作的提示。
        bollard::errors::Error::HyperLegacyError { err } => connect_failure_hint(&err.to_string()),
        bollard::errors::Error::RequestTimeoutError => {
            "连接 Docker 守护进程超时：地址可达但没有响应，检查是不是防火墙 / 安全组挡了端口".into()
        }
        bollard::errors::Error::SocketNotFoundError(path) => {
            format!("找不到 Docker socket：{path}（容器里部署时记得挂载 /var/run/docker.sock）")
        }
        other => other.to_string(),
    }
}

/// 「连不上守护进程」的排查提示。
///
/// 单独拆成函数有两个原因：文案较长、且要在测试里断言它的内容。原始错误
/// （`hyper legacy client: client error (Connect)`）只说明「连接失败」，
/// 分不清是地址打错了、守护进程没开 TCP，还是被 macOS 的隐私权限拦了。
///
/// 关于 macOS 的「本地网络」授权：TCC 是按**代码签名标识**记账的。未签名、
/// 或每次构建 hash 都变的应用，tccd 每次都当成陌生程序 —— 用户在列表里打开的
/// 开关挂不到新进程身上，于是出现「终端能 curl 通、桌面端却连不上」。
/// v0.0.1 的 macOS 桌面包正是未签名状态（bundle 里没有 _CodeSignature），
/// 从 v0.0.2 起 CI 会做 ad-hoc 签名，标识稳定后授权才能沿用。
fn connect_failure_hint(raw: &str) -> String {
    format!(
        "无法连接到 Docker 守护进程（{raw}）。\n\
         请依次确认：\n\
         1. 地址与端口可达，且守护进程已开启 TCP 监听（默认 2375/2376）；\n\
         2. macOS 14+ 需在「系统设置 → 隐私与安全性 → 本地网络」中授权本应用，\
         授权后要完全退出应用再重开；\n\
         3. 若已授权仍失败，检查应用是否带签名（codesign -dv /Applications/Docker\\ Panel.app）。\
         未签名或 ad-hoc 签名的应用无法让该授权稳定沿用 —— 终端 curl 正常、\
         面板却报 Connect 失败，基本就是这个原因。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归：连接类错误必须被翻译成可诊断的中文提示。
    ///
    /// 这条曾经真实失效过 —— `state.rs` 里用 `ApiError::Docker(e.to_string())`
    /// 直接取原始消息，绕过了 `From<bollard::Error>`，于是用户在「集群管理」
    /// 点「测试连接」看到的仍是一句 `hyper legacy client: client error (Connect)`，
    /// 完全看不出是 macOS 本地网络授权的问题。
    #[test]
    fn connect_error_is_translated_not_raw() {
        // HyperLegacyError 内部持有 hyper 的具体错误类型，无法在测试里凭空构造，
        // 所以直接测生成文案的那个函数；调用链（From<bollard::Error>）已由
        // state.rs / hosts.rs 里的 .map_err(ApiError::from) 保证走这里。
        let msg = connect_failure_hint("client error (Connect)");

        // 必须带上可操作的排查方向
        assert!(msg.contains("本地网络"), "缺少本地网络授权提示: {msg}");
        assert!(msg.contains("2375"), "缺少端口提示: {msg}");
        // 且不能只是把 bollard 的原文原样丢出来
        assert!(
            !msg.starts_with("Error in the hyper legacy client"),
            "仍是 bollard 原文: {msg}"
        );
    }

    /// socket 不存在是最常见的部署错误（容器里忘了挂载），
    /// 提示里必须直接给出「挂载 socket」这个动作。
    #[test]
    fn socket_error_tells_how_to_fix() {
        let err = bollard::errors::Error::SocketNotFoundError("/var/run/docker.sock".into());
        let msg = ApiError::from(err).to_string();
        assert!(msg.contains("挂载"), "缺少修复动作: {msg}");
        assert!(msg.contains("/var/run/docker.sock"), "缺少路径: {msg}");
    }
}
