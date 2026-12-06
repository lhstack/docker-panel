//! 数据模型：与 SQLite 表结构一一对应。

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct User {
    pub id: i64,
    pub username: String,
    #[serde(skip_serializing)]
    pub password_hash: String,
    pub display_name: Option<String>,
    pub role: String,
    pub disabled: i64,
    pub last_login_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Host {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub address: String,
    pub tls: i64,
    pub cert_dir: Option<String>,
    pub enabled: i64,
    pub is_default: i64,
    pub remark: Option<String>,
    /// 逗号分隔的标签，用于分组展示（例如 `prod,北京`）
    pub tags: String,
    pub last_seen_at: Option<i64>,
    pub last_latency_ms: Option<i64>,
    pub last_error: Option<String>,
    pub server_version: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct AuditLog {
    pub id: i64,
    pub user_id: Option<i64>,
    pub username: Option<String>,
    pub action: String,
    pub target: Option<String>,
    pub detail: Option<String>,
    pub ip: Option<String>,
    pub status: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct AlertRule {
    pub id: i64,
    pub name: String,
    pub host_id: Option<i64>,
    pub metric: String,
    pub operator: String,
    pub threshold: f64,
    pub duration_s: i64,
    pub cooldown_s: i64,
    pub channel_id: Option<i64>,
    pub enabled: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct AlertEvent {
    pub id: i64,
    pub rule_id: Option<i64>,
    pub rule_name: Option<String>,
    pub host_id: Option<i64>,
    pub container: Option<String>,
    pub metric: Option<String>,
    pub value: Option<f64>,
    pub level: String,
    pub message: String,
    pub resolved_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct NotifyChannel {
    pub id: i64,
    pub name: String,
    pub kind: String,
    pub url: String,
    #[serde(skip_serializing)]
    pub secret: Option<String>,
    pub enabled: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct MetricSample {
    pub id: i64,
    pub host_id: i64,
    pub scope: String,
    pub target: String,
    pub cpu: f64,
    pub mem: f64,
    pub mem_limit: f64,
    pub rx: f64,
    pub tx: f64,
    pub created_at: i64,
}

// ---------- 请求体 ----------

#[derive(Debug, Deserialize)]
pub struct CreateHostReq {
    pub name: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub address: String,
    #[serde(default)]
    pub tls: bool,
    pub cert_dir: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub is_default: bool,
    pub remark: Option<String>,
    #[serde(default)]
    pub tags: String,
}

fn default_kind() -> String {
    "unix".into()
}
fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct UpdateHostReq {
    pub name: Option<String>,
    pub kind: Option<String>,
    pub address: Option<String>,
    pub tls: Option<bool>,
    pub cert_dir: Option<String>,
    pub enabled: Option<bool>,
    pub is_default: Option<bool>,
    pub remark: Option<String>,
    pub tags: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateUserReq {
    pub username: String,
    pub password: String,
    pub display_name: Option<String>,
    #[serde(default = "default_role")]
    pub role: String,
}

fn default_role() -> String {
    "viewer".into()
}

#[derive(Debug, Deserialize)]
pub struct UpdateUserReq {
    pub password: Option<String>,
    pub display_name: Option<String>,
    pub role: Option<String>,
    pub disabled: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct LoginReq {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Deserialize)]
pub struct ChangePasswordReq {
    pub old_password: String,
    pub new_password: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateContainerReq {
    pub name: Option<String>,
    pub image: String,
    #[serde(default)]
    pub cmd: Vec<String>,
    /// 覆盖镜像的 ENTRYPOINT。空数组 = 不覆盖（与 Docker 语义一致：`None` 才是「删掉」）
    #[serde(default)]
    pub entrypoint: Option<Vec<String>>,
    #[serde(default)]
    pub env: Vec<String>,
    #[serde(default)]
    pub ports: Vec<PortMap>,
    #[serde(default)]
    pub volumes: Vec<VolumeMap>,
    pub restart_policy: Option<String>,
    /// `on-failure` 时的最大重试次数；None = 无限重试
    pub restart_max_retries: Option<i64>,
    #[serde(default)]
    pub auto_start: bool,
    pub labels: Option<std::collections::HashMap<String, String>>,
    pub network: Option<String>,
    /// 静态 IPv4 / IPv6（接入 `network` 时生效）
    pub ipv4_address: Option<String>,
    pub ipv6_address: Option<String>,
    /// 网络别名
    #[serde(default)]
    pub aliases: Vec<String>,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub working_dir: Option<String>,
    pub memory_limit_mb: Option<i64>,
    /// 内存软限制（超过后开始回收，不 OOM）
    pub memory_reservation_mb: Option<i64>,
    /// 内存 + swap 的总上限（MB）；-1 表示不限制 swap
    pub memory_swap_mb: Option<i64>,
    pub cpu_limit: Option<f64>,
    /// CPU shares（相对权重，默认 1024）
    pub cpu_shares: Option<i64>,
    /// 绑定的 CPU 核，例如 `0-2,4`
    pub cpuset_cpus: Option<String>,
    /// 进程数上限
    pub pids_limit: Option<i64>,
    /// shm 大小（MB），默认 64
    pub shm_size_mb: Option<i64>,
    /// 特权模式
    #[serde(default)]
    pub privileged: bool,
    /// 只读根文件系统
    #[serde(default)]
    pub readonly_rootfs: bool,
    /// 自动清理（容器退出后删除）
    #[serde(default)]
    pub auto_remove: bool,
    /// 允许使用 TTY / stdin
    #[serde(default)]
    pub tty: bool,
    #[serde(default)]
    pub stdin_open: bool,
    #[serde(default)]
    pub cap_add: Vec<String>,
    #[serde(default)]
    pub cap_drop: Vec<String>,
    #[serde(default)]
    pub security_opt: Vec<String>,
    #[serde(default)]
    pub sysctls: Vec<KeyValuePair>,
    #[serde(default)]
    pub ulimits: Vec<UlimitMap>,
    #[serde(default)]
    pub extra_hosts: Vec<String>,
    #[serde(default)]
    pub dns: Vec<String>,
    #[serde(default)]
    pub tmpfs: Vec<String>,
    /// 透传宿主机设备，例如 /dev/fuse 或 /dev/sda:/dev/xvda
    #[serde(default)]
    pub devices: Vec<String>,
    /// 日志驱动，例如 json-file / journald / none
    pub log_driver: Option<String>,
    /// 日志选项，例如 `{key: "max-size", value: "10m"}`
    ///
    /// 前端传的是结构化的键值对；旧的「一整行字符串」写法也兼容
    /// （见 `normalize_log_options`），否则历史脚本 / 旧版前端会静默失效。
    #[serde(default)]
    pub log_options: Vec<LogOption>,
    /// 多网卡接入（每项 = 一个网络端点）。
    ///
    /// 为空时退回下面的单网络字段（`network` / `ipv4_address` …），
    /// 这样老请求体、旧前端与 compose 链路都还能用。
    #[serde(default)]
    pub networks: Vec<NetworkAttachment>,
    /// 容器内挂载的卷（匿名卷声明），例如 /var/lib/data
    #[serde(default)]
    pub anonymous_volumes: Vec<String>,
}

/// 通用键值对（sysctls、日志选项这类「名字 → 值」的配置）
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct KeyValuePair {
    pub key: String,
    pub value: String,
}

/// 一个容器的网络接入配置（一个网络 = 一个网卡）。
///
/// Docker 的 `NetworkingConfig.EndpointsConfig` 本身就是多键 map，
/// 所以「多网卡分别配置静态 IP / 别名」在守护进程侧是原生支持的，
/// 面板这边只要别把它压成单个字符串即可。
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct NetworkAttachment {
    /// 网络名；`host` / `none` 属于「模式」而非端点，单独处理
    pub name: String,
    #[serde(default)]
    pub ipv4_address: Option<String>,
    #[serde(default)]
    pub ipv6_address: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
}

/// 日志选项：既接受 `{key,value}`，也接受 `"max-size=10m"` 这种整行写法。
#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(untagged)]
pub enum LogOption {
    Pair(KeyValuePair),
    Line(String),
}

impl LogOption {
    /// 展开成若干 (key, value)。
    ///
    /// 用户常把多个选项挤在一格里（`max-size=10m / max-file=3`），
    /// 这种写法按 `/`、`,`、`;` 与换行拆开，逐段解析，避免整串被当成
    /// 一个 key 发给 Docker —— Docker 会直接报「unknown log option」。
    pub fn expand(&self) -> Vec<(String, String)> {
        match self {
            LogOption::Pair(kv) => {
                let key = kv.key.trim();
                if key.is_empty() {
                    return Vec::new();
                }
                // 结构化字段里也可能被塞进一整串（脚本或旧前端），
                // 只要 key 里出现分隔符就按「整行」重新解析，别整串发给 Docker。
                if key.contains(['/', ',', ';', '\n']) {
                    return LogOption::Line(key.to_string()).expand();
                }
                vec![(key.to_string(), kv.value.trim().to_string())]
            }
            LogOption::Line(line) => line
                .split(['/', ',', ';', '\n'])
                .filter_map(split_log_line)
                .collect(),
        }
    }
}

/// `max-size=10m` → (`max-size`, `10m`)；没有 `=` 时值是空串（Docker 允许布尔型选项）。
pub fn split_log_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    match line.find('=') {
        Some(i) => {
            let key = line[..i].trim();
            if key.is_empty() {
                None
            } else {
                Some((key.to_string(), line[i + 1..].trim().to_string()))
            }
        }
        None => Some((line.to_string(), String::new())),
    }
}

/// ulimit：`nofile=1024:2048`
#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct UlimitMap {
    /// nofile / nproc / memlock / core / stack ...
    pub name: String,
    pub soft: i64,
    pub hard: i64,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct PortMap {
    pub host: Option<u16>,
    pub container: u16,
    #[serde(default = "default_proto")]
    pub protocol: String,
}

fn default_proto() -> String {
    "tcp".into()
}

#[derive(Debug, Deserialize, Serialize, Clone)]
pub struct VolumeMap {
    pub host: String,
    pub container: String,
    #[serde(default)]
    pub readonly: bool,
    /// 挂载模式：rw / ro / z / Z / shared / rshared ...（留空按 readonly 推断）
    pub mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct CreateNetworkReq {
    pub name: String,
    pub driver: Option<String>,
    /// 子网，例如 `172.28.0.0/16`；留空则由 Docker 自动分配
    pub subnet: Option<String>,
    /// 网关，例如 `172.28.0.1`；留空则由 Docker 自动分配
    pub gateway: Option<String>,
    /// 仅内部访问（不接 NAT / 不出网）
    #[serde(default)]
    pub internal: bool,
    /// 允许普通容器手动接入
    #[serde(default)]
    pub attachable: bool,
    /// 开启 IPv6
    #[serde(default)]
    pub enable_ipv6: bool,
}

#[derive(Debug, Deserialize)]
pub struct CreateVolumeReq {
    pub name: String,
    pub driver: Option<String>,
    /// 驱动选项，例如 NFS 的 `type=nfs,o=addr=...,device=:/export`
    #[serde(default)]
    pub driver_opts: std::collections::BTreeMap<String, String>,
    /// 卷标签
    #[serde(default)]
    pub labels: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
pub struct PullImageReq {
    pub image: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateAlertRuleReq {
    pub name: String,
    pub host_id: Option<i64>,
    pub metric: String,
    #[serde(default = "default_operator")]
    pub operator: String,
    pub threshold: f64,
    #[serde(default = "default_duration")]
    pub duration_s: i64,
    #[serde(default = "default_cooldown")]
    pub cooldown_s: i64,
    pub channel_id: Option<i64>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_operator() -> String {
    "gt".into()
}
fn default_duration() -> i64 {
    60
}
fn default_cooldown() -> i64 {
    300
}

#[derive(Debug, Deserialize)]
pub struct CreateChannelReq {
    pub name: String,
    pub kind: String,
    pub url: String,
    pub secret: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Paged<T> {
    pub items: Vec<T>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}
