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
                Docker::connect_with_ssl(&addr, &key, &cert, &ca, timeout_s, version)
                    .map_err(|e| ApiError::Docker(e.to_string()))
            } else {
                Docker::connect_with_http(&addr, timeout_s, version)
                    .map_err(|e| ApiError::Docker(e.to_string()))
            }
        }
        _ => {
            // unix socket（Windows 下 bollard 会自动走 npipe）
            Docker::connect_with_unix(address, timeout_s, version)
                .map_err(|e| ApiError::Docker(e.to_string()))
        }
    }
}

fn first_existing(candidates: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    candidates.iter().find(|p| p.exists()).cloned()
}
