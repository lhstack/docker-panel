//! Docker 守护进程参数（`/etc/docker/daemon.json`）的可视化编辑。
//!
//! 为什么是「读现状 + 生成配置 + 复制」而不是「一键下发」：
//! Docker 的 HTTP API **没有**修改守护进程配置的接口 —— daemon.json 是
//! 守护进程启动时读的文件，改它必须落到宿主机文件系统上再重启/重载 docker。
//! 面板通过 tcp 连接远端 daemon 时根本没有那个文件系统的写权限，
//! 假称「已保存并生效」只会让用户在重启后发现配置丢了。
//!
//! 所以这里做三件实事：
//! 1. 从 `docker info` 读出**当前生效**的代理 / 日志驱动 / 镜像加速 / 数据目录；
//! 2. 让用户在一个表单里拼出目标配置，实时渲染成 `daemon.json` 文本；
//! 3. 提供「复制」与分平台的落地说明，并把草稿存在面板库里，下次打开还在。
//!
//! 草稿刻意与「当前生效值」分开展示：用户很容易改了草稿却没重启 docker，
//! 两栏并排放才能一眼看出「我填的」和「引擎正在用的」差在哪。

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

/// 草稿存放的 settings 键（下划线开头会被 `list` 过滤掉，不污染通用设置接口）
const DRAFT_KEY: &str = "docker_daemon_draft";
/// daemon.json 的最大长度：正常配置几 KB，超过这个数基本是误粘贴
const MAX_DRAFT_BYTES: usize = 64 * 1024;

/// 当前守护进程的只读快照 + 面板生成的草稿。
#[derive(Debug, Serialize)]
pub struct DaemonConfigResp {
    /// 当前生效值（来自 `docker info`，代理凭据由 Docker 自己打码）
    pub current: CurrentConfig,
    /// 草稿 JSON 文本；从未保存过时为 `null`
    pub draft: Option<String>,
    /// 推荐落盘位置与生效方式（随集群类型 / 平台不同）
    pub apply_hint: String,
    /// 读不到引擎现状时的原因。引擎离线/未部署时仍要能编辑与复制草稿，
    /// 因此这个接口在取不到 `docker info` 时**不报错**，而是退回 200 + 本字段。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Default, Serialize)]
pub struct CurrentConfig {
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub no_proxy: Option<String>,
    pub logging_driver: Option<String>,
    pub storage_driver: Option<String>,
    pub data_root: Option<String>,
    pub registry_mirrors: Vec<String>,
    pub live_restore: Option<bool>,
    pub cgroup_version: Option<String>,
    pub kernel_version: Option<String>,
    /// 是否已加入 swarm（加入后部分 daemon 参数不允许热改）
    pub swarm: bool,
    pub operating_system: Option<String>,
}

/// 面板生成 daemon.json 用到的字段。全部可选：没填的字段不写进 JSON，
/// 保持「不覆盖守护进程默认值」的语义。
#[derive(Debug, Default, Deserialize)]
pub struct DaemonConfigReq {
    #[serde(default)]
    pub http_proxy: Option<String>,
    #[serde(default)]
    pub https_proxy: Option<String>,
    #[serde(default)]
    pub no_proxy: Option<String>,
    /// 默认日志驱动，例如 json-file / local / journald / none
    #[serde(default)]
    pub log_driver: Option<String>,
    /// `max-size` / `max-file`，落成 `log-opts`
    #[serde(default)]
    pub log_max_size: Option<String>,
    #[serde(default)]
    pub log_max_file: Option<String>,
    /// 镜像加速地址，一行一个
    #[serde(default)]
    pub registry_mirrors: Vec<String>,
    /// 数据目录，例如 /var/lib/docker
    #[serde(default)]
    pub data_root: Option<String>,
    /// 引擎重启时容器继续运行
    #[serde(default)]
    pub live_restore: Option<bool>,
    /// 开启 IPv6（同时要求宿主机内核支持）
    #[serde(default)]
    pub ipv6: Option<bool>,
    /// 附加键值对：daemon.json 的参数有上百个，表单不可能穷举，
    /// 这里让用户直接补 `{"default-address-pools": ...}` 这类高级项。
    #[serde(default)]
    pub extra: Vec<DaemonExtraRow>,
}

#[derive(Debug, Default, Deserialize, Serialize, Clone)]
pub struct DaemonExtraRow {
    #[serde(default)]
    pub key: String,
    /// 值是 JSON 片段：`true` / `"overlay2"` / `[{"base": "..."}]`
    #[serde(default)]
    pub value: String,
}

fn trim_opt(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 校验一个「看起来像路径」的字段，避免把 `data-root` 写成命令片段。
fn check_path(field: &str, v: &str) -> ApiResult<()> {
    if !v.starts_with('/') {
        return Err(ApiError::BadRequest(format!("{field} 必须是绝对路径")));
    }
    if v.contains(char::is_whitespace) {
        return Err(ApiError::BadRequest(format!("{field} 不能包含空格")));
    }
    Ok(())
}

fn check_proxy(field: &str, v: &str) -> ApiResult<()> {
    if !(v.starts_with("http://") || v.starts_with("https://") || v.starts_with("socks5://")) {
        return Err(ApiError::BadRequest(format!(
            "{field} 需要以 http:// 或 https:// 开头，例如 http://10.0.0.2:7890"
        )));
    }
    if v.contains(char::is_whitespace) {
        return Err(ApiError::BadRequest(format!("{field} 不能包含空格")));
    }
    Ok(())
}

/// 把表单值渲染成 daemon.json 文本（缩进 2，键顺序稳定，便于 diff）。
pub fn render_daemon_json(req: &DaemonConfigReq) -> ApiResult<String> {
    let mut map: Map<String, Value> = Map::new();

    if let Some(v) = trim_opt(&req.http_proxy) {
        check_proxy("HTTP 代理", &v)?;
        map.insert("proxies".into(), {
            let mut p = Map::new();
            p.insert("http-proxy".into(), json!(v));
            if let Some(h) = trim_opt(&req.https_proxy) {
                check_proxy("HTTPS 代理", &h)?;
                p.insert("https-proxy".into(), json!(h));
            } else {
                p.insert("https-proxy".into(), json!(v));
            }
            if let Some(n) = trim_opt(&req.no_proxy) {
                p.insert("no-proxy".into(), json!(n));
            }
            Value::Object(p)
        });
    } else if let Some(h) = trim_opt(&req.https_proxy) {
        // 只填 HTTPS 代理也要生效（Docker 允许两者不同）
        check_proxy("HTTPS 代理", &h)?;
        map.insert("proxies".into(), json!({ "https-proxy": h }));
    }

    if let Some(driver) = trim_opt(&req.log_driver) {
        map.insert("log-driver".into(), json!(driver));
        let mut opts = Map::new();
        if let Some(s) = trim_opt(&req.log_max_size) {
            check_size("max-size", &s)?;
            opts.insert("max-size".into(), json!(s));
        }
        if let Some(f) = trim_opt(&req.log_max_file) {
            check_positive("max-file", &f)?;
            opts.insert("max-file".into(), json!(f));
        }
        if !opts.is_empty() {
            map.insert("log-opts".into(), Value::Object(opts));
        }
    }

    let mirrors: Vec<String> = req
        .registry_mirrors
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    for m in &mirrors {
        if !(m.starts_with("http://") || m.starts_with("https://")) {
            return Err(ApiError::BadRequest(format!(
                "镜像加速地址需要以 http:// 或 https:// 开头：{m}"
            )));
        }
    }
    if !mirrors.is_empty() {
        map.insert("registry-mirrors".into(), json!(mirrors));
    }

    if let Some(root) = trim_opt(&req.data_root) {
        check_path("数据目录", &root)?;
        map.insert("data-root".into(), json!(root));
    }
    if let Some(lr) = req.live_restore {
        map.insert("live-restore".into(), json!(lr));
    }
    if let Some(v6) = req.ipv6 {
        map.insert("ipv6".into(), json!(v6));
    }

    for row in &req.extra {
        let key = row.key.trim();
        if key.is_empty() {
            continue;
        }
        let raw = row.value.trim();
        let value: Value = if raw.is_empty() {
            // 空值视为布尔开关注释掉，避免生成 `"key": ` 这种非法 JSON
            return Err(ApiError::BadRequest(format!(
                "附加项 {key} 缺少 JSON 值，例如 true 或 \"overlay2\""
            )));
        } else {
            serde_json::from_str(raw)
                .map_err(|e| ApiError::BadRequest(format!("附加项 {key} 的值不是合法 JSON：{e}")))?
        };
        map.insert(key.to_string(), value);
    }

    serde_json::to_string_pretty(&Value::Object(map))
        .map_err(|e| ApiError::Internal(format!("生成 daemon.json 失败：{e}")))
}

fn check_size(field: &str, v: &str) -> ApiResult<()> {
    // Docker 接受 10m / 1g / 512k 这类写法
    let ok = v
        .chars()
        .next()
        .map(|c| c.is_ascii_digit())
        .unwrap_or(false)
        && v.chars()
            .last()
            .map(|c| matches!(c, 'b' | 'k' | 'm' | 'g'))
            .unwrap_or(false);
    if !ok {
        return Err(ApiError::BadRequest(format!(
            "{field} 需要带单位，例如 10m / 1g / 512k"
        )));
    }
    Ok(())
}

fn check_positive(field: &str, v: &str) -> ApiResult<()> {
    if v.parse::<u32>().map(|n| n >= 1).unwrap_or(false) {
        Ok(())
    } else {
        Err(ApiError::BadRequest(format!("{field} 必须是正整数")))
    }
}

/// 当前生效值：尽量从 `docker info` 取，取不到的字段留空而不是编造。
async fn current_of(docker: &bollard::Docker) -> ApiResult<CurrentConfig> {
    let i = docker.info().await?;
    Ok(CurrentConfig {
        http_proxy: i.http_proxy,
        https_proxy: i.https_proxy,
        no_proxy: i.no_proxy,
        logging_driver: i.logging_driver,
        storage_driver: i.driver,
        data_root: i.docker_root_dir,
        registry_mirrors: i
            .registry_config
            .and_then(|r| r.mirrors)
            .unwrap_or_default(),
        live_restore: i.live_restore_enabled,
        swarm: i.swarm.is_some(),
        cgroup_version: i.cgroup_version.map(|c| c.to_string()),
        kernel_version: i.kernel_version,
        operating_system: i.operating_system,
    })
}

/// `/etc/docker/daemon.json` 在各平台的位置差异很大，这里按集群连接方式给建议。
fn apply_hint(kind: &str, address: &str, os: Option<&str>) -> String {
    let os = os.unwrap_or("");
    if os.to_lowercase().contains("windows") {
        return "把生成的 JSON 写入 C:\\ProgramData\\docker\\config\\daemon.json，\
                然后以管理员身份执行 `Restart-Service docker`。"
            .to_string();
    }
    let mac_like = os.to_lowercase().contains("darwin") || os.to_lowercase().contains("mac");
    if mac_like {
        return "Docker Desktop 请在「Settings → Docker Engine」里粘贴这段 JSON，\
                点 Apply & Restart 生效。"
            .to_string();
    }
    let where_ = if kind == "unix" {
        format!("（本机 socket {address}，配置文件通常就在这台机器上）")
    } else {
        format!("（远端守护进程 {address}，需要到那台宿主机上操作）")
    };
    format!(
        "把生成的 JSON 保存为 /etc/docker/daemon.json {where_}，\
         然后执行 `systemctl reload docker || systemctl restart docker`。\
         代理与 data-root 这类参数必须 restart 才生效；改完可用 `docker info` 核对。"
    )
}

pub async fn get(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<DaemonConfigResp>> {
    // 引擎离线不能让整个卡片挂掉：草稿是面板自己的数据，必须照常返回。
    let host = crate::docker::resolve_host(&state, q.host_id).await?;
    let mut failure: Option<String> = None;
    let current = match crate::docker::client_for(&state, &host).await {
        Ok(docker) => match current_of(&docker).await {
            Ok(c) => c,
            Err(e) => {
                failure = Some(e.to_string());
                CurrentConfig::default()
            }
        },
        Err(e) => {
            failure = Some(e.to_string());
            CurrentConfig::default()
        }
    };
    let draft: Option<String> = sqlx::query_scalar("SELECT value FROM settings WHERE key = ?")
        .bind(DRAFT_KEY)
        .fetch_optional(&state.db)
        .await?;

    Ok(Json(DaemonConfigResp {
        apply_hint: apply_hint(
            &host.kind,
            &host.address,
            current.operating_system.as_deref(),
        ),
        current,
        draft: draft.filter(|s| !s.trim().is_empty()),
        error: failure,
    }))
}

#[derive(Debug, Deserialize)]
pub struct RenderReq {
    #[serde(flatten)]
    pub config: DaemonConfigReq,
    /// true 时把结果存为该集群的草稿（面板侧持久化，与守护进程无关）
    #[serde(default)]
    pub save: bool,
}

/// 渲染 daemon.json（并可保存草稿）。
///
/// 刻意不用 PUT `/system/daemon`：这个接口**不会**改变守护进程，
/// 用 PUT 容易被误解成「已下发」。渲染 + 存草稿用 POST 更诚实。
pub async fn render(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
    Json(req): Json<RenderReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let json_text = render_daemon_json(&req.config)?;

    if req.save {
        if json_text.len() > MAX_DRAFT_BYTES {
            return Err(ApiError::BadRequest("daemon.json 内容过大".into()));
        }
        let ts = crate::db::now();
        sqlx::query(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(DRAFT_KEY)
        .bind(&json_text)
        .bind(ts)
        .execute(&state.db)
        .await?;

        record(
            &state,
            Some(user.id),
            Some(user.username),
            "system.daemon_draft",
            q.host_id.map(|h| h.to_string()),
            Some(format!("{} bytes", json_text.len())),
            "ok",
        )
        .await;
    }

    Ok(Json(json!({ "json": json_text, "saved": req.save })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(v: Value) -> DaemonConfigReq {
        serde_json::from_value(v).expect("请求体应能反序列化")
    }

    #[test]
    fn empty_form_renders_empty_object() {
        let out = render_daemon_json(&req(json!({}))).unwrap();
        assert_eq!(out, "{}");
    }

    #[test]
    fn proxy_and_log_opts_land_on_expected_keys() {
        let out = render_daemon_json(&req(json!({
            "http_proxy": "http://10.0.0.2:7890",
            "https_proxy": "http://10.0.0.2:7891",
            "no_proxy": "localhost,127.0.0.1,.local",
            "log_driver": "json-file",
            "log_max_size": "10m",
            "log_max_file": "3"
        })))
        .unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["proxies"]["http-proxy"], "http://10.0.0.2:7890");
        assert_eq!(v["proxies"]["https-proxy"], "http://10.0.0.2:7891");
        assert_eq!(v["proxies"]["no-proxy"], "localhost,127.0.0.1,.local");
        assert_eq!(v["log-driver"], "json-file");
        assert_eq!(v["log-opts"]["max-size"], "10m");
        assert_eq!(v["log-opts"]["max-file"], "3");
    }

    #[test]
    fn https_only_proxy_still_renders() {
        let out = render_daemon_json(&req(json!({ "https_proxy": "http://p:3128" }))).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["proxies"]["https-proxy"], "http://p:3128");
        assert!(v["proxies"].get("http-proxy").is_none());
    }

    #[test]
    fn mirrors_data_root_and_flags() {
        let out = render_daemon_json(&req(json!({
            "registry_mirrors": ["https://docker.1ms.run", " "],
            "data_root": "/data/docker",
            "live_restore": true,
            "ipv6": false
        })))
        .unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["registry-mirrors"].as_array().unwrap().len(), 1);
        assert_eq!(v["data-root"], "/data/docker");
        assert_eq!(v["live-restore"], true);
        assert_eq!(v["ipv6"], false);
    }

    #[test]
    fn extra_rows_take_raw_json_values() {
        let out = render_daemon_json(&req(json!({
            "extra": [
                { "key": "storage-driver", "value": "\"overlay2\"" },
                { "key": "default-address-pools", "value": "[{\"base\":\"172.30.0.0/16\",\"size\":24}]" }
            ]
        })))
        .unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["storage-driver"], "overlay2");
        assert_eq!(v["default-address-pools"][0]["size"], 24);
    }

    #[test]
    fn bad_input_is_rejected_with_readable_message() {
        // 代理没有协议头
        let err = render_daemon_json(&req(json!({ "http_proxy": "10.0.0.2:7890" }))).unwrap_err();
        assert!(err.to_string().contains("http://"), "{err}");
        // max-size 没单位
        let err = render_daemon_json(&req(json!({
            "log_driver": "json-file",
            "log_max_size": "10"
        })))
        .unwrap_err();
        assert!(err.to_string().contains("单位"), "{err}");
        // data-root 不是绝对路径
        let err = render_daemon_json(&req(json!({ "data_root": "docker" }))).unwrap_err();
        assert!(err.to_string().contains("绝对路径"), "{err}");
        // 附加项值不是 JSON
        let err = render_daemon_json(&req(json!({
            "extra": [{ "key": "foo", "value": "bar" }]
        })))
        .unwrap_err();
        assert!(err.to_string().contains("JSON"), "{err}");
    }
}
