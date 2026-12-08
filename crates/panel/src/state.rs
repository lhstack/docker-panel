//! 共享状态与 Docker 连接池。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bollard::Docker;
use sqlx::SqlitePool;
use tokio::sync::RwLock;

use crate::config::Config;

#[derive(Clone)]
pub struct AppState {
    pub db: SqlitePool,
    pub config: Arc<Config>,
    pub secret: Arc<String>,
    pub docker_cache: DockerCache,
    /// 登录失败限流（每实例一份）
    pub login_limiter: crate::ratelimit::RateLimiter,
    /// `docker_timeout_s` 设置的短期缓存（因为每个 Docker 请求都要用到）
    settings_memo: Arc<tokio::sync::Mutex<Option<(i64, i64)>>>,
    /// 待构建的上下文（内存暂存，见 routes::build::ContextStore）
    pub build_contexts: Arc<crate::routes::build::ContextStore>,
    /// 后台镜像拉取任务表（内存，见 pulls）
    pub pulls: Arc<crate::pulls::PullRegistry>,
}

impl AppState {
    pub fn new(db: SqlitePool, config: Config) -> anyhow::Result<Self> {
        let secret = match &config.secret {
            Some(s) => s.clone(),
            None => {
                // 未显式配置时使用数据目录内的持久化密钥，避免重启后所有会话失效
                load_or_create_secret(&config)?
            }
        };
        Ok(Self {
            db,
            config: Arc::new(config),
            secret: Arc::new(secret),
            docker_cache: DockerCache::default(),
            login_limiter: crate::ratelimit::RateLimiter::default(),
            settings_memo: Arc::new(tokio::sync::Mutex::new(None)),
            build_contexts: crate::routes::build::ContextStore::new(),
            pulls: crate::pulls::PullRegistry::new(),
        })
    }

    /// Docker 请求超时（秒），来自 `docker_timeout_s` 设置，带 60s 缓存。
    ///
    /// 之前这里是硬编码 30s，即使管理员在设置页改了 `docker_timeout_s` 也不会生效。
    pub async fn docker_timeout_s(&self) -> u64 {
        let now = crate::db::now();
        {
            let guard = self.settings_memo.lock().await;
            if let Some((value, at)) = *guard {
                if now - at < 60 {
                    return value.clamp(5, 600) as u64;
                }
            }
        }
        let value = sqlx::query_scalar::<_, String>(
            "SELECT value FROM settings WHERE key = 'docker_timeout_s'",
        )
        .fetch_optional(&self.db)
        .await
        .ok()
        .flatten()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(30)
        .clamp(5, 600);

        *self.settings_memo.lock().await = Some((value, now));
        value as u64
    }

    /// 桌面端的隐式本地管理员身份。
    ///
    /// 只在 `is_desktop()` 为真时被 `AuthUser` 的 extractor 注入，
    /// 服务端模式永远不会调用它。见 `crate::auth::AuthUser::local_admin`。
    pub fn local_admin(&self) -> crate::auth::AuthUser {
        crate::auth::AuthUser::local_admin()
    }

    /// 设置变更后使超时缓存失效（由 settings 路由调用）。
    pub async fn invalidate_settings_memo(&self) {
        *self.settings_memo.lock().await = None;
    }
}

fn load_or_create_secret(config: &Config) -> anyhow::Result<String> {
    let path = config.data_dir.join("secret.key");
    if let Ok(s) = std::fs::read_to_string(&path) {
        let s = s.trim().to_string();
        if s.len() >= 32 {
            return Ok(s);
        }
    }
    let secret = crate::db::random_password(64);
    std::fs::write(&path, &secret)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(secret)
}

/// Docker 客户端缓存：同一主机复用连接，避免每次请求重建 TLS/连接池。
#[derive(Default, Clone)]
pub struct DockerCache {
    inner: Arc<RwLock<HashMap<String, CachedClient>>>,
}

struct CachedClient {
    client: Docker,
    created: Instant,
}

impl DockerCache {
    /// 以「地址 + 证书目录 + 超时」为 key 缓存客户端
    pub async fn get(
        &self,
        kind: &str,
        address: &str,
        tls: bool,
        cert_dir: Option<&str>,
        timeout_s: u64,
    ) -> Result<Docker, crate::error::ApiError> {
        let key = format!(
            "{kind}|{address}|{tls}|{}|{timeout_s}",
            cert_dir.unwrap_or("")
        );
        if let Some(entry) = self.inner.read().await.get(&key) {
            if entry.created.elapsed() < Duration::from_secs(3600) {
                return Ok(entry.client.clone());
            }
        }
        let client = connect(kind, address, tls, cert_dir, timeout_s)?;
        let mut guard = self.inner.write().await;
        guard.insert(
            key,
            CachedClient {
                client: client.clone(),
                created: Instant::now(),
            },
        );
        Ok(client)
    }

    pub async fn invalidate(&self) {
        self.inner.write().await.clear();
    }
}

fn connect(
    kind: &str,
    address: &str,
    tls: bool,
    cert_dir: Option<&str>,
    timeout_s: u64,
) -> Result<Docker, crate::error::ApiError> {
    use crate::error::ApiError;
    let version = bollard::API_DEFAULT_VERSION;

    match kind {
        "tcp" => {
            let addr = if address.starts_with("tcp://") || address.starts_with("http://") {
                address.to_string()
            } else {
                format!("tcp://{address}")
            };
            if tls {
                let dir = cert_dir
                    .ok_or_else(|| ApiError::BadRequest("启用 TLS 时必须指定证书目录".into()))?;
                let p = std::path::Path::new(dir);
                let ca = first_existing(&[p.join("ca.pem")])
                    .ok_or_else(|| ApiError::BadRequest(format!("未找到 {dir}/ca.pem")))?;
                let cert = first_existing(&[p.join("cert.pem")])
                    .ok_or_else(|| ApiError::BadRequest(format!("未找到 {dir}/cert.pem")))?;
                let key = first_existing(&[p.join("key.pem")])
                    .ok_or_else(|| ApiError::BadRequest(format!("未找到 {dir}/key.pem")))?;
                // 统一走 `ApiError::from`：它会把 bollard 那句
                // "hyper legacy client: client error (Connect)" 翻译成可诊断的提示
                // （含 macOS 本地网络授权的排查方向）。直接 `e.to_string()` 会绕过
                // 这层翻译，用户看到的就还是原始报错。
                Docker::connect_with_ssl(&addr, &key, &cert, &ca, timeout_s, version)
                    .map_err(ApiError::from)
            } else {
                Docker::connect_with_http(&addr, timeout_s, version).map_err(ApiError::from)
            }
        }
        _ => connect_local(address, timeout_s, version).map_err(ApiError::from),
    }
}

/// 平台默认的本机 Docker 地址。
///
/// bollard 把这两个常量定义在私有模块 `docker` 里没有导出，只能自己写一份；
/// 值与 `bollard::DEFAULT_SOCKET` / `bollard::DEFAULT_NAMED_PIPE` 保持一致。
#[cfg(unix)]
const DEFAULT_UNIX_SOCKET: &str = "unix:///var/run/docker.sock";
#[cfg(windows)]
const DEFAULT_WINDOWS_PIPE: &str = "npipe:////./pipe/docker_engine";

/// 把集群表里存的地址归一化成 bollard 在**当前平台**能直接用的形式。
///
/// 允许用户在「集群管理」里沿用 Docker CLI 的习惯写法：
/// - Unix 下：`/var/run/docker.sock`、`unix:///var/run/docker.sock` 均可
/// - Windows 下：`//./pipe/docker_engine`、`npipe:////./pipe/docker_engine` 均可
///
/// 空地址回退到平台默认值，这样 `kind=unix` 但没填地址的旧记录也能连上。
fn normalize_local_addr(address: &str) -> String {
    let addr = address.trim();
    #[cfg(unix)]
    {
        if addr.is_empty() {
            return DEFAULT_UNIX_SOCKET.to_string();
        }
        if let Some(rest) = addr.strip_prefix("npipe://") {
            // 把 Windows 管道写法折算成同名 socket，避免直接报「找不到文件」
            let name = rest
                .rsplit('/')
                .find(|s| !s.is_empty())
                .unwrap_or("docker_engine");
            return format!("unix:///var/run/{name}.sock");
        }
        if addr.starts_with("unix://") {
            return addr.to_string();
        }
        format!("unix://{addr}")
    }
    #[cfg(windows)]
    {
        if addr.is_empty() {
            return DEFAULT_WINDOWS_PIPE.to_string();
        }
        if addr.starts_with("npipe://") {
            return addr.to_string();
        }
        // `unix:///var/run/docker.sock` 或裸路径都折算成同名命名管道
        let name = addr
            .trim_start_matches("unix://")
            .rsplit(['/', '\\'])
            .find(|s| !s.is_empty())
            .unwrap_or("docker_engine");
        let name = name.strip_suffix(".sock").unwrap_or(name);
        format!("npipe:////./pipe/{name}")
    }
}

/// 连接本机 Docker：Unix 走 unix socket，Windows 走命名管道。
///
/// bollard 的 `connect_with_unix` 只在 `cfg(unix)` 下存在，
/// `connect_with_named_pipe` 只在 `cfg(windows)` 下存在，
/// 直接写其中一个会在另一平台编译失败，因此按平台分派。
#[cfg(unix)]
fn connect_local(
    address: &str,
    timeout_s: u64,
    version: &bollard::ClientVersion,
) -> Result<Docker, bollard::errors::Error> {
    let addr = normalize_local_addr(address);
    Docker::connect_with_unix(&addr, timeout_s, version)
}

#[cfg(windows)]
fn connect_local(
    address: &str,
    timeout_s: u64,
    version: &bollard::ClientVersion,
) -> Result<Docker, bollard::errors::Error> {
    let addr = normalize_local_addr(address);
    Docker::connect_with_named_pipe(&addr, timeout_s, version)
}

fn first_existing(candidates: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    candidates.iter().find(|p| p.exists()).cloned()
}

#[cfg(test)]
mod tests {
    use super::normalize_local_addr;
    #[cfg(unix)]
    use super::DEFAULT_UNIX_SOCKET;
    #[cfg(windows)]
    use super::DEFAULT_WINDOWS_PIPE;

    // 这些断言按平台分开写：Windows 与 Unix 的期望值本就不同，
    // 用 cfg 分支而不是「两边都断言同一个值」，才能在 CI 的两个平台上都真正生效。

    #[cfg(unix)]
    #[test]
    fn unix_addr_keeps_prefixed_socket() {
        assert_eq!(
            normalize_local_addr("unix:///var/run/docker.sock"),
            "unix:///var/run/docker.sock"
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_addr_gains_prefix_for_bare_path() {
        assert_eq!(
            normalize_local_addr("/var/run/docker.sock"),
            "unix:///var/run/docker.sock"
        );
        assert_eq!(
            normalize_local_addr("/run/docker.sock"),
            "unix:///run/docker.sock"
        );
    }

    #[cfg(unix)]
    #[test]
    fn unix_addr_empty_falls_back_to_default_socket() {
        assert_eq!(normalize_local_addr(""), DEFAULT_UNIX_SOCKET);
        assert_eq!(normalize_local_addr("   "), DEFAULT_UNIX_SOCKET);
    }

    #[cfg(unix)]
    #[test]
    fn unix_addr_translates_named_pipe() {
        assert_eq!(
            normalize_local_addr("npipe:////./pipe/docker_engine"),
            "unix:///var/run/docker_engine.sock"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_addr_keeps_named_pipe() {
        assert_eq!(
            normalize_local_addr("npipe:////./pipe/docker_engine"),
            "npipe:////./pipe/docker_engine"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_addr_translates_unix_socket_path() {
        assert_eq!(
            normalize_local_addr("unix:///var/run/docker.sock"),
            "npipe:////./pipe/docker"
        );
        assert_eq!(
            normalize_local_addr("/var/run/docker.sock"),
            "npipe:////./pipe/docker"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_addr_empty_falls_back_to_default_pipe() {
        assert_eq!(normalize_local_addr(""), DEFAULT_WINDOWS_PIPE);
    }
}
