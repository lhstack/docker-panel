//! 配置加载：环境变量 + 默认值，便于容器化部署与桌面端内嵌运行。

use std::net::SocketAddr;
use std::path::PathBuf;

/// 运行模式，影响静态资源来源与部分默认行为。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunMode {
    /// 独立服务器：静态资源来自磁盘目录或内嵌资源
    Server,
    /// 桌面端（Tauri）：默认只监听 127.0.0.1
    Desktop,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub database_url: String,
    pub secret: Option<String>,
    pub static_dir: Option<PathBuf>,
    /// 仅作为**首次启动的引导候选**：用于在数据库为空时探测本机 Docker。
    ///
    /// 集群定义以 SQLite 里的 `hosts` 表为准，运行时不会再读这个值；
    /// 后续增删改查全部走 `/api/hosts`。
    pub docker_host: Option<String>,
    pub log_level: String,
    pub token_ttl_hours: i64,
    pub mode: RunMode,
    pub admin_password: Option<String>,
    /// 是否信任反向代理传入的 X-Forwarded-For / X-Real-IP。
    ///
    /// 默认关闭：只有部署在可信代理之后才应开启，否则客户端可伪造来源 IP，
    /// 使审计日志与登录限流失效。
    pub trust_proxy: bool,
    /// 文件预览/读取的单次上限（字节）。
    ///
    /// 预览要把内容整体读进内存再转成 JSON，所以必须有上限；
    /// 超过就让用户下载，而不是把面板的内存打满。
    pub fs_max_read_bytes: usize,
    /// 复制/移动/改名时允许搬运的子树上限（字节）。
    ///
    /// 这三个操作都得把归档读进内存再重新打包上传，无法真的流式。
    pub fs_max_transfer_bytes: usize,
    /// 下载时的流式转发上限（字节）。
    ///
    /// 下载是流式转发的（内存 O(1)），上限只是防跑飞的安全阀。
    pub fs_max_download_bytes: usize,
    /// 首次启动时是否自动探活并登记本机 Docker（仅 bootstrap 用）。
    ///
    /// 集群本身是 SQLite 里的一等公民（见 `hosts` 表与 `/api/hosts`），
    /// 可以随时增删改查；这里只决定「要不要在初次启动时预置一批发现项」，
    /// 避免把部署配置当成集群定义的唯一来源。
    pub auto_discover: bool,
}

/// 解析布尔型开关，接受 1/true/yes/on（大小写不敏感）。
fn env_flag(key: &str) -> bool {
    std::env::var(key)
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn env_or<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<T>().ok())
        .unwrap_or(default)
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let mode = match std::env::var("DP_MODE").unwrap_or_default().as_str() {
            "desktop" => RunMode::Desktop,
            _ => RunMode::Server,
        };

        let data_dir = std::env::var("DP_DATA_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| default_data_dir());

        let default_addr = if mode == RunMode::Desktop {
            "127.0.0.1:8787"
        } else {
            "0.0.0.0:8787"
        };
        let listen: SocketAddr = std::env::var("DP_LISTEN")
            .unwrap_or_else(|_| default_addr.to_string())
            .parse()
            .map_err(|e| anyhow::anyhow!("DP_LISTEN 解析失败: {e}"))?;

        let database_url = std::env::var("DP_DATABASE_URL")
            .unwrap_or_else(|_| format!("sqlite://{}/panel.db?mode=rwc", data_dir.display()));

        Ok(Self {
            listen,
            database_url,
            secret: std::env::var("DP_SECRET").ok().filter(|s| !s.is_empty()),
            static_dir: std::env::var("DP_STATIC_DIR").ok().map(PathBuf::from),
            docker_host: std::env::var("DP_DOCKER_HOST")
                .ok()
                .filter(|s| !s.is_empty()),
            log_level: std::env::var("DP_LOG").unwrap_or_else(|_| "info,tower_http=warn".into()),
            token_ttl_hours: env_or("DP_TOKEN_TTL_HOURS", 12_i64),
            mode,
            admin_password: std::env::var("DP_ADMIN_PASSWORD")
                .ok()
                .filter(|s| !s.is_empty()),
            trust_proxy: env_flag("DP_TRUST_PROXY"),
            fs_max_read_bytes: env_or("DP_FS_MAX_READ_MB", 32_usize) * 1024 * 1024,
            fs_max_transfer_bytes: env_or("DP_FS_MAX_TRANSFER_MB", 64_usize) * 1024 * 1024,
            fs_max_download_bytes: env_or("DP_FS_MAX_DOWNLOAD_MB", 4096_usize) * 1024 * 1024,
            auto_discover: !matches!(
                std::env::var("DP_AUTO_DISCOVER").as_deref().map(str::trim),
                Ok("0") | Ok("false") | Ok("no") | Ok("off")
            ),
            data_dir,
        })
    }

    pub fn ensure_dirs(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        std::fs::create_dir_all(self.data_dir.join("certs"))?;
        Ok(())
    }

    pub fn is_desktop(&self) -> bool {
        self.mode == RunMode::Desktop
    }
}

fn default_data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("DP_HOME") {
        return PathBuf::from(dir);
    }
    // Linux/macOS: ~/.local/share/docker-panel；Windows: %APPDATA%\docker-panel
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("docker-panel");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        return PathBuf::from(xdg).join("docker-panel");
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".local/share/docker-panel");
    }
    PathBuf::from("./data")
}
