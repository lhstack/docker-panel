//! Docker 领域层：主机解析、客户端获取、DTO 转换。

use bollard::Docker;
use serde::Serialize;
use std::collections::BTreeMap;

use crate::db::Host;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

pub mod stats;

/// 解析目标集群：未指定时使用默认集群（已启用的第一台）。
///
/// 集群完全由 `hosts` 表定义，没有「隐式回退到本机 socket」这条路径：
/// 当用户把集群删空时，接口返回明确错误，引导他去集群管理页添加，
/// 而不是让请求成功打到一个用户从未配置过的 Docker 上。
pub async fn resolve_host(state: &AppState, host_id: Option<i64>) -> ApiResult<Host> {
    let host = match host_id {
        Some(id) => sqlx::query_as::<_, Host>("SELECT * FROM hosts WHERE id = ?")
            .bind(id)
            .fetch_optional(&state.db)
            .await?
            .ok_or_else(|| ApiError::NotFound("集群".into()))?,
        None => sqlx::query_as::<_, Host>(
            "SELECT * FROM hosts WHERE enabled = 1 ORDER BY is_default DESC, id ASC LIMIT 1",
        )
        .fetch_optional(&state.db)
        .await?
        .ok_or_else(|| {
            ApiError::BadRequest(
                "尚未配置可用的 Docker 集群，请先在「集群管理」中添加并启用一台".into(),
            )
        })?,
    };
    if host.enabled == 0 {
        return Err(ApiError::BadRequest(format!(
            "集群 {} 已禁用，请先在集群管理中启用",
            host.name
        )));
    }
    Ok(host)
}

/// 获取主机对应的 Docker 客户端（带连接缓存）。
pub async fn client_for(state: &AppState, host: &Host) -> ApiResult<Docker> {
    let timeout_s = state.docker_timeout_s().await;
    state
        .docker_cache
        .get(
            &host.kind,
            &host.address,
            host.tls == 1,
            host.cert_dir.as_deref(),
            timeout_s,
        )
        .await
}

/// 一次性解析主机并返回客户端。
pub async fn connect(state: &AppState, host_id: Option<i64>) -> ApiResult<(Host, Docker)> {
    let host = resolve_host(state, host_id).await?;
    let docker = client_for(state, &host).await?;
    Ok((host, docker))
}

#[derive(Debug, Clone, Serialize)]
pub struct PortDto {
    pub host_ip: Option<String>,
    pub host_port: Option<u16>,
    pub container_port: u16,
    pub protocol: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkEndpointDto {
    pub name: String,
    pub ip_address: Option<String>,
    pub gateway: Option<String>,
    pub mac_address: Option<String>,
    pub prefix_len: Option<i64>,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContainerDto {
    pub id: String,
    pub short_id: String,
    pub name: String,
    pub image: String,
    pub image_id: String,
    pub command: String,
    pub state: String,
    pub status: String,
    pub created: i64,
    pub ports: Vec<PortDto>,
    /// 首个网络的 IPv4 地址（列表页展示用），无网络时为 None
    pub ip: Option<String>,
    /// 容器接入的每个网络的详细端点信息
    pub networks: Vec<NetworkEndpointDto>,
    pub labels: std::collections::HashMap<String, String>,
}

impl ContainerDto {
    pub fn from_summary(c: bollard::models::ContainerSummary) -> Self {
        let id = c.id.clone().unwrap_or_default();
        let short_id = id.chars().take(12).collect::<String>();
        let name = c
            .names
            .as_ref()
            .and_then(|n| n.first())
            .map(|n| n.trim_start_matches('/').to_string())
            .unwrap_or_else(|| short_id.clone());
        let ports = c
            .ports
            .unwrap_or_default()
            .into_iter()
            .map(|p| PortDto {
                host_ip: p.ip,
                host_port: p.public_port,
                container_port: p.private_port,
                protocol: p.typ.map(|t| t.to_string()).unwrap_or_else(|| "tcp".into()),
            })
            .collect();

        // 列表接口的 NetworkSettings 只带 Networks 里的端点信息（IP/网关/MAC），
        // 这里把它整理成可直接展示的结构，顺带取第一个 IPv4 作为列表页的「IP」列。
        let mut networks: Vec<NetworkEndpointDto> = c
            .network_settings
            .and_then(|s| s.networks)
            .map(|map| {
                let mut list: Vec<NetworkEndpointDto> = map
                    .into_iter()
                    .map(|(name, ep)| NetworkEndpointDto {
                        name,
                        ip_address: ep.ip_address.filter(|s| !s.is_empty()),
                        gateway: ep.gateway.filter(|s| !s.is_empty()),
                        mac_address: ep.mac_address.filter(|s| !s.is_empty()),
                        prefix_len: ep.ip_prefix_len,
                        aliases: ep.aliases.unwrap_or_default(),
                    })
                    .collect();
                list.sort_by(|a, b| a.name.cmp(&b.name));
                list
            })
            .unwrap_or_default();
        networks.retain(|n| n.ip_address.is_some());
        let ip = networks
            .iter()
            .find(|n| n.ip_address.is_some())
            .and_then(|n| n.ip_address.clone());

        let state = c.state.clone().unwrap_or_else(|| "unknown".into());
        let status = c.status.clone().unwrap_or_default();
        Self {
            id,
            short_id,
            name,
            image: c.image.clone().unwrap_or_default(),
            image_id: c.image_id.clone().unwrap_or_default(),
            command: c.command.clone().unwrap_or_default(),
            state,
            status,
            created: c.created.unwrap_or(0),
            ports,
            ip,
            networks,
            labels: c.labels.unwrap_or_default(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageDto {
    pub id: String,
    pub short_id: String,
    pub tags: Vec<String>,
    pub size: i64,
    pub created: i64,
    pub containers: i64,
    pub dangling: bool,
}

impl ImageDto {
    pub fn from_summary(i: bollard::models::ImageSummary) -> Self {
        let id = i.id.replace("sha256:", "");
        let short_id = id.chars().take(12).collect::<String>();
        let tags: Vec<String> = i
            .repo_tags
            .into_iter()
            .filter(|t| t != "<none>:<none>")
            .collect();
        Self {
            id: i.id,
            short_id,
            dangling: tags.is_empty(),
            tags,
            size: i.size,
            created: i.created,
            containers: i.containers,
        }
    }
}

/// 接入某个网络的容器（网络视角，与容器视角的 `NetworkEndpointDto` 不同）。
#[derive(Debug, Clone, Serialize)]
pub struct NetworkMemberDto {
    pub container_id: String,
    pub name: String,
    pub ipv4: Option<String>,
    pub ipv6: Option<String>,
    pub mac: Option<String>,
    pub endpoint_id: Option<String>,
}

/// 子网配置（一个网络可以有多段 IPAM 配置，例如同时有 IPv4 与 IPv6）。
#[derive(Debug, Clone, Serialize)]
pub struct SubnetDto {
    pub subnet: Option<String>,
    pub gateway: Option<String>,
    pub ip_range: Option<String>,
    pub auxiliary: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct NetworkDto {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub created: Option<String>,
    pub internal: bool,
    pub attachable: bool,
    pub enable_ipv6: bool,
    pub ingress: bool,
    pub containers: usize,
    pub subnet: Option<String>,
    pub gateway: Option<String>,
    /// 完整 IPAM 配置（可能多段）
    pub subnets: Vec<SubnetDto>,
    /// 网络选项（如 com.docker.network.bridge.name）
    pub options: std::collections::BTreeMap<String, String>,
    pub labels: std::collections::BTreeMap<String, String>,
    /// 接入的容器列表（详情页展示）
    pub endpoints: Vec<NetworkMemberDto>,
}

impl NetworkDto {
    pub fn from_model(n: bollard::models::Network) -> Self {
        let subnets: Vec<SubnetDto> = n
            .ipam
            .as_ref()
            .and_then(|i| i.config.as_ref())
            .map(|c| {
                c.iter()
                    .map(|cfg| SubnetDto {
                        subnet: cfg.subnet.clone(),
                        gateway: cfg.gateway.clone(),
                        ip_range: cfg.ip_range.clone(),
                        auxiliary: cfg
                            .auxiliary_addresses
                            .clone()
                            .unwrap_or_default()
                            .into_iter()
                            .collect(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        // 兼容旧字段：取第一段子网/网关
        let (subnet, gateway) = subnets
            .first()
            .map(|s| (s.subnet.clone(), s.gateway.clone()))
            .unwrap_or((None, None));

        let mut endpoints: Vec<NetworkMemberDto> = n
            .containers
            .as_ref()
            .map(|c| {
                c.iter()
                    .map(|(cid, ep)| NetworkMemberDto {
                        container_id: cid.clone(),
                        name: ep.name.clone().unwrap_or_default(),
                        ipv4: ep.ipv4_address.clone().filter(|v| !v.is_empty()),
                        ipv6: ep.ipv6_address.clone().filter(|v| !v.is_empty()),
                        mac: ep.mac_address.clone().filter(|v| !v.is_empty()),
                        endpoint_id: ep.endpoint_id.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        // 按容器名排序，让详情页列表稳定可读
        endpoints.sort_by(|a, b| a.name.cmp(&b.name));

        Self {
            id: n.id.unwrap_or_default(),
            name: n.name.unwrap_or_default(),
            driver: n.driver.unwrap_or_else(|| "bridge".into()),
            scope: n.scope.unwrap_or_default(),
            created: n.created,
            internal: n.internal.unwrap_or(false),
            attachable: n.attachable.unwrap_or(false),
            enable_ipv6: n.enable_ipv6.unwrap_or(false),
            ingress: n.ingress.unwrap_or(false),
            containers: endpoints.len(),
            subnet,
            gateway,
            subnets,
            options: n.options.unwrap_or_default().into_iter().collect(),
            labels: n.labels.unwrap_or_default().into_iter().collect(),
            endpoints,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct VolumeDto {
    pub name: String,
    pub driver: String,
    pub mountpoint: String,
    pub created: Option<String>,
    pub scope: String,
    pub in_use: bool,
    pub driver_opts: std::collections::BTreeMap<String, String>,
    pub labels: std::collections::BTreeMap<String, String>,
}

impl VolumeDto {
    pub fn from_model(v: bollard::models::Volume) -> Self {
        Self {
            name: v.name,
            driver: v.driver,
            mountpoint: v.mountpoint,
            created: v.created_at,
            scope: v.scope.map(|s| s.to_string()).unwrap_or_default(),
            in_use: v
                .usage_data
                .as_ref()
                .map(|u| u.ref_count > 0)
                .unwrap_or(false),
            driver_opts: v.options.into_iter().collect(),
            labels: v.labels.into_iter().collect(),
        }
    }
}

/// 单层镜像历史（`GET /images/{id}/history` 的条目）。
///
/// `created_by` 是构建时执行的命令，Docker 保存的是原始 shell 片段
/// （常带 `/bin/sh -c #(nop) ` 前缀或 `|1 VAR=value` 之类的环境注入记录），
/// 由前端做可读化处理，后端只透传原文，避免猜测丢失信息。
#[derive(Debug, Clone, Serialize)]
pub struct ImageLayerDto {
    pub id: String,
    pub short_id: String,
    pub created: i64,
    pub created_by: String,
    pub tags: Vec<String>,
    pub size: i64,
    pub comment: String,
}

impl ImageLayerDto {
    pub fn from_history(h: bollard::models::HistoryResponseItem) -> Self {
        let short_id: String = h.id.replace("sha256:", "").chars().take(12).collect();
        Self {
            id: h.id,
            short_id,
            created: h.created,
            created_by: h.created_by,
            tags: h
                .tags
                .into_iter()
                .filter(|t| t != "<none>:<none>")
                .collect(),
            size: h.size,
            comment: h.comment,
        }
    }
}

/// 单层历史条目反解析出的一行 Dockerfile 指令。
#[derive(Debug, Clone, PartialEq)]
pub enum DfLine {
    /// 可直接写进 Dockerfile 的指令原文
    Instruction(String),
    /// 语义无法还原（ADD 上下文文件等），只能留注释
    Comment(String),
    /// 空层（元数据层），跳过
    Skip,
}

fn strip_nop(raw: &str) -> Option<&str> {
    raw.strip_prefix("/bin/sh -c #(nop) ")
        .or_else(|| raw.strip_prefix("/bin/sh -c #(nop)"))
        .map(str::trim_start)
}

/// 把一层 `CreatedBy` 还原成 Dockerfile 语法。
///
/// Docker 只保存实际执行的 shell 片段，还原必然是「等价改写」而非原文：
/// - `/bin/sh -c #(nop)  CMD ["nginx", ...]` → 指令原文 `CMD [...]`
/// - `/bin/sh -c apt-get update && ...`     → `RUN apt-get update && ...`
/// - `|1 FOO=bar`                            → `ENV FOO=bar`
/// - `/bin/sh -c #(nop) ADD file:abc in /`   → 无法还原源文件，留注释
///
/// 已带指令关键字（BuildKit 记录的 `RUN ...` / `COPY ...`）原样保留。
/// BuildKit 会在 `CreatedBy` 末尾追加 ` # buildkit` 标记，它不是 Dockerfile 的一部分。
fn strip_buildkit_marker(s: &str) -> &str {
    let t = s.trim_end();
    match t.strip_suffix("# buildkit") {
        Some(head) => head.trim_end(),
        None => t,
    }
}

/// `EXPOSE map[80/tcp:{} 443/tcp:{}]`（Go map 的打印形式）→ `EXPOSE 80/tcp 443/tcp`。
///
/// 老构建器记录的是 Go 结构体的 `fmt` 输出，直接抄进 Dockerfile 是不合法的语法。
fn normalize_expose(body: &str) -> Option<String> {
    let inner = body
        .trim()
        .strip_prefix("map[")
        .and_then(|r| r.strip_suffix(']'))?;
    let ports: Vec<String> = inner
        .split_whitespace()
        .filter_map(|kv| kv.split_once(':').map(|(p, _)| p.trim()))
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect();
    if ports.is_empty() {
        None
    } else {
        Some(format!("EXPOSE {}", ports.join(" ")))
    }
}

/// `CMD ["nginx" "-g" "daemon off;"]` → `CMD ["nginx", "-g", "daemon off;"]`。
///
/// BuildKit（以及部分版本的经典构建器）在 `CreatedBy` 里用空格分隔 JSON 数组元素，
/// 那是 Go 结构体的输出习惯，**不是合法 JSON** —— 直接抄进 Dockerfile 会构建失败。
fn normalize_json_array(body: &str) -> Option<String> {
    let inner = body.trim().strip_prefix('[')?.strip_suffix(']')?;
    let mut items: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for ch in inner.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        match quote {
            Some(q) => {
                cur.push(ch);
                if ch == '\\' {
                    escaped = true;
                } else if ch == q {
                    quote = None;
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    cur.push(ch);
                } else if ch == ',' || ch.is_whitespace() {
                    if !cur.trim().is_empty() {
                        items.push(cur.trim().to_string());
                        cur.clear();
                    }
                } else {
                    cur.push(ch);
                }
            }
        }
    }
    if !cur.trim().is_empty() {
        items.push(cur.trim().to_string());
    }
    if items.is_empty() {
        return None;
    }
    Some(format!("[{}]", items.join(", ")))
}

/// 把一条「已经是 Dockerfile 指令」的文本清理成合法语法。
fn clean_instruction(raw: &str) -> String {
    let text = strip_buildkit_marker(raw);
    // 只有 EXPOSE 存在 Go map 形式的记录，其它指令原样返回
    if let Some(body) = text.strip_prefix("EXPOSE ") {
        if let Some(fixed) = normalize_expose(body) {
            return fixed;
        }
    }
    // CMD / ENTRYPOINT / VOLUME 的 exec 形式必须是合法 JSON 数组
    for keyword in ["CMD", "ENTRYPOINT", "VOLUME"] {
        if let Some(body) = text
            .strip_prefix(keyword)
            .and_then(|rest| rest.strip_prefix(' '))
        {
            let body = body.trim();
            if body.starts_with('[') {
                if let Some(fixed) = normalize_json_array(body) {
                    return format!("{keyword} {fixed}");
                }
            }
            return text.to_string();
        }
    }
    text.to_string()
}

pub fn layer_to_dockerfile(created_by: &str) -> DfLine {
    let raw = created_by.trim();
    if raw.is_empty() || raw == "<missing>" {
        return DfLine::Skip;
    }

    // 以 `#` 开头的记录是构建器内部脚本的自述（debuerreotype 的
    // `# debian.sh --arch 'amd64' out/ 'trixie'`），不是用户写的指令。
    // 直接抄成 `RUN # debian.sh ...` 只会得到一条空跑的命令，改为交给
    // `base_hint` 用来推断基础发行版。
    if raw.starts_with('#') {
        return DfLine::Skip;
    }

    // 环境变量注入伪层：|1 VAR=value（多行时携带 \n）
    if raw.starts_with('|') {
        let body = raw
            .split_once(char::is_whitespace)
            .map(|(_, rest)| rest)
            .unwrap_or("")
            .trim();
        if body.is_empty() {
            return DfLine::Skip;
        }
        // 一次性注入多个变量时保证每行一个 ENV
        return DfLine::Instruction(
            body.lines()
                .filter(|l| !l.trim().is_empty())
                .map(|l| format!("ENV {}", l.trim()))
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }

    if let Some(instr) = strip_nop(raw) {
        if instr.is_empty() {
            return DfLine::Skip;
        }
        // ADD 的构建上下文文件在镜像里只剩一个 hash，源不可考
        if instr.starts_with("ADD file:") {
            return DfLine::Comment(format!(
                "# 原始指令：{instr}（构建上下文中的文件未随镜像保存，无法还原来源，请改写成 COPY / ADD）"
            ));
        }
        // `#(nop)` 后面的内容同样可能是 Go 打印形式（`EXPOSE map[80/tcp:{}]`），
        // 或带 `# buildkit` 尾巴，统一走一遍清理
        return DfLine::Instruction(clean_instruction(instr));
    }

    // 已经是 `RUN` 的记录（BuildKit 会写成 `RUN /bin/sh -c <cmd>`）：
    // 里面的 `/bin/sh -c` 是构建器执行 shell 的形式，不是用户写的 Dockerfile 语法，
    // 抄进 Dockerfile 只会多一层 shell 嵌套，去掉它。
    if let Some(rest) = raw.strip_prefix("RUN ") {
        let rest = strip_buildkit_marker(rest.trim());
        // 带环境前缀的记录写作 `RUN |2 VAR=value VAR2=value /bin/sh -c <cmd>`：
        // `|N KEY=VAL` 是 BuildKit 的「该步骤带了这些环境变量」，这些变量本身
        // 已经作为 ENV / ARG 出现在历史里，留着只会拼出 `RUN |2 ...` 这种非法语法。
        let rest = strip_env_prefix(rest);
        let body = rest.strip_prefix("/bin/sh -c ").unwrap_or(rest).trim_end();
        if body.is_empty() {
            return DfLine::Skip;
        }
        return DfLine::Instruction(format!("RUN {body}"));
    }

    // 经典构建器的 shell 形式（没有 RUN 前缀）
    if let Some(cmd) = raw.strip_prefix("/bin/sh -c ") {
        let cmd = strip_buildkit_marker(cmd.trim()).trim_end();
        if cmd.is_empty() {
            return DfLine::Skip;
        }
        return DfLine::Instruction(format!("RUN {cmd}"));
    }

    // BuildKit / 早期格式里已经是 Dockerfile 指令
    if raw.split_whitespace().next().is_some_and(|w| {
        matches!(
            w,
            "RUN"
                | "CMD"
                | "COPY"
                | "ADD"
                | "ENV"
                | "ARG"
                | "LABEL"
                | "EXPOSE"
                | "VOLUME"
                | "USER"
                | "WORKDIR"
                | "ENTRYPOINT"
                | "SHELL"
                | "HEALTHCHECK"
                | "ONBUILD"
                | "STOPSIGNAL"
                | "MAINTAINER"
        )
    }) {
        return DfLine::Instruction(clean_instruction(raw));
    }

    DfLine::Instruction(format!("RUN {}", strip_buildkit_marker(raw)))
}

/// `|2 A=b C=d /bin/sh -c make` → `/bin/sh -c make`；没有 `/bin/sh -c` 时只去掉 `|N`。
fn strip_env_prefix(rest: &str) -> &str {
    if !rest.starts_with('|') {
        return rest;
    }
    if let Some(idx) = rest.find("/bin/sh -c ") {
        return &rest[idx..];
    }
    // 没有 shell 形式时，`|N` 后紧跟的是变量列表，命令无从判断，整条丢掉
    ""
}

/// 从 debuerreotype 的自述里认出发行版与代号。
///
/// 官方 debian 系基础镜像（postgres / node / python …）的最底层就是这种记录：
/// `# debian.sh --arch 'amd64' out/ 'trixie' '@1795392000'`，`Comment` 为
/// `debuerreotype 0.x`。它等价于 `FROM debian:trixie`。
fn distro_from_debuerreotype(created_by: &str) -> Option<String> {
    let raw = created_by.trim();
    let (_, after_out) = raw.split_once("out/ ")?;
    let suite = after_out.trim_start().strip_prefix('\'')?;
    let suite = suite.split('\'').next()?.trim();
    if suite.is_empty() {
        return None;
    }
    Some(format!("debian:{suite}"))
}

/// 推断基础镜像。
///
/// 优先级：
/// 1. OCI 标签 `org.opencontainers.image.base.name`（最可靠，镜像自报）；
/// 2. 最底层指令是 `ADD alpine-minirootfs-3.24.4-x86_64.tar.gz /` —— 这是
///    「把发行版 rootfs 直接铺进空镜像」的标准写法，等价于 `FROM alpine:3.24.4`，
///    能还原出比 `<base-image>` 有用得多的结果；
/// 3. 最底层是 debuerreotype 的 `# debian.sh --arch 'amd64' out/ 'trixie'`，
///    等价于 `FROM debian:trixie`；
/// 4. 占位符 `<base-image>`，并在说明里要求用户自己填。
///
/// **刻意不用「镜像自己的 tag」兜底**：那个 tag 指的是当前镜像，写成
/// `FROM docker.1ms.run/nginx:alpine` 会变成一个引用自身的循环，毫无意义。
fn base_hint(layers: &[ImageLayerDto], labels: &BTreeMap<String, String>) -> String {
    for key in [
        "org.opencontainers.image.base.name",
        "org.opencontainers.image.base.digest",
    ] {
        if let Some(v) = labels.get(key).map(|v| v.trim()).filter(|v| !v.is_empty()) {
            return v.to_string();
        }
    }

    // 最底层（layers 里最后一条）若是 ADD alpine-minirootfs-<ver>-<arch>.tar.gz
    if let Some(oldest) = layers.last() {
        if let Some(dist) = distro_from_rootfs_add(&oldest.created_by) {
            return dist;
        }
        if let Some(dist) = distro_from_debuerreotype(&oldest.created_by) {
            return dist;
        }
    }
    "<base-image>".to_string()
}

/// 从 `ADD alpine-minirootfs-3.24.4-x86_64.tar.gz /` 里认出发行版与版本。
fn distro_from_rootfs_add(created_by: &str) -> Option<String> {
    let raw = created_by.trim();
    // 经典构建器会把它写成 `#(nop) ADD file:...`（源文件名已丢失），
    // 只有 BuildKit 保留了文件名才有机会还原
    let name = raw.split_whitespace().find(|w| w.contains("minirootfs"))?;
    let name = name.rsplit('/').next().unwrap_or(name);
    let rest = name.strip_prefix("alpine-minirootfs-")?;
    let version = rest.split('-').next()?;
    if version.is_empty() {
        return None;
    }
    Some(format!("alpine:{version}"))
}

/// 由分层历史反解析出的 Dockerfile（等价语义，非原文）。
#[derive(Debug, Clone, Serialize)]
pub struct ReconstructedDockerfile {
    pub dockerfile: String,
    /// 反解析过程中的局限说明（无法还原的指令、推断的 FROM 等）
    pub notes: Vec<String>,
    /// 是否包含无法还原的注释行
    pub lossy: bool,
}

/// 把 `docker image history`（新层在前）反解析成 Dockerfile（旧层在前）。
///
/// # 为什么不能简单「跳过 `<missing>`」
///
/// Docker 用 `Id == "<missing>"` 表示「这一层没有独立的 layer 文件」—— 它只是
/// 构建时的元数据步骤（ENV / CMD / LABEL / COPY...），**并不意味着它属于基础镜像**。
/// 实测 `docker.1ms.run/nginx:alpine` 只有 1 条带真实 ID 的层，其余 19 条全是
/// `<missing>`：把它们全当成「基础镜像历史」丢掉，反解析结果就只剩一条 RUN。
///
/// 真正的边界判据是**构建器标记**：经典构建器的历史 `Comment` 为空且
/// `CreatedBy` 带 `#(nop)` 前缀；BuildKit 的记录 `Comment` 为
/// `buildkit.dockerfile.v0`。基础镜像自己的历史则来自它当初的构建，
/// 保留着同样的标记 —— 所以「标记」区分不了本镜像与基础镜像。
///
/// 最终采用的策略：**保留全部指令**，只把最后一条 `CMD ["/bin/sh"]` 这类
/// 「基础镜像的默认入口」识别为 FROM 的来源线索。理由：
/// - 用户要的是「这一串命令按顺序倒过来拼成的 Dockerfile」，漏指令比多一条更糟；
/// - 基础镜像的 ENV / RUN 重复写入多数是幂等的（重复 apk add 不会坏）；
/// - 真正的风险是 CMD / ENTRYPOINT 被覆盖，单独处理这两类即可。
pub fn reconstruct_dockerfile(
    layers: &[ImageLayerDto],
    labels: &BTreeMap<String, String>,
) -> ReconstructedDockerfile {
    let mut notes: Vec<String> = Vec::new();
    let base = base_hint(layers, labels);
    // 若 FROM 是由「铺发行版 rootfs」的 ADD 推断出来的（base_hint 的规则 2），
    // 那条 ADD 已经被 FROM 代表，留在正文里等于「FROM alpine 之后又铺一遍 alpine rootfs」。
    // 这里用一个标记在生成正文时把它剔除（只剔第一条）。
    let mut lose_rootfs_add = false;
    let mut lossy = false;
    let mut skipped_base_entries: Vec<String> = Vec::new();

    // history 是新的在前，Dockerfile 是从旧到新。
    // 先收集成 (原始层, 指令) 便于从头尾做「基础镜像入口」判定。
    let mut parsed: Vec<(bool, String)> = Vec::new(); // (是否 <missing>, 指令文本)
    for layer in layers.iter().rev() {
        match layer_to_dockerfile(&layer.created_by) {
            DfLine::Skip => {}
            DfLine::Comment(c) => {
                lossy = true;
                parsed.push((layer.id == "<missing>", c));
            }
            DfLine::Instruction(text) => {
                for line in text.lines() {
                    parsed.push((layer.id == "<missing>", line.to_string()));
                }
            }
        }
    }

    // 最底层（最旧）若是「基础镜像的默认入口」，说明 FROM 指向的就是那个镜像，
    // 这条指令已在基础镜像里生效；但它也可能是本镜像显式写的最后一条，无法区分，
    // 所以保留指令、只补一条说明，让用户知道可以去核对 FROM。
    let base_entry = parsed
        .first()
        .filter(|(missing, line)| {
            *missing
                && (line.starts_with("CMD [")
                    || line.starts_with("ENTRYPOINT [")
                    || line.starts_with("CMD ")
                    || line.starts_with("ENTRYPOINT "))
        })
        .map(|(_, line)| line.clone());
    if let Some(entry) = base_entry.clone() {
        skipped_base_entries.push(entry);
    }

    let body: Vec<String> = parsed
        .into_iter()
        .map(|(_, line)| line)
        .filter(|line| {
            // 第一条 `ADD <distro>.tar.gz /` 已经变成 FROM，不再重复
            if !lose_rootfs_add && line.starts_with("ADD ") && line.contains("minirootfs") {
                lose_rootfs_add = true;
                return false;
            }
            true
        })
        // 相邻重复（BuildKit 会把一条 ENV 拆成多条记录）只留一份
        .fold(Vec::<String>::new(), |mut acc, line| {
            if acc.last() != Some(&line) {
                acc.push(line);
            }
            acc
        });

    if labels.contains_key("org.opencontainers.image.base.name") {
        notes.push(format!(
            "FROM {base} 取自镜像标签 org.opencontainers.image.base.name"
        ));
    } else {
        notes.push(format!(
            "基础镜像推断为 {base}：Docker 历史不记录父镜像，请按需替换 FROM 行"
        ));
    }
    if let Some(entry) = skipped_base_entries.first() {
        notes.push(format!(
            "历史最底层的 {entry} 通常来自基础镜像自身，若它同时也写在你的 Dockerfile 里则可以删除"
        ));
    }
    if lossy {
        notes.push("部分 ADD/COPY 指令的源文件未随镜像保存，已保留为注释，需人工补全".to_string());
    }
    if lose_rootfs_add {
        notes.push(format!(
            "基础镜像是通过「铺开发行版 rootfs」构建的，那条 ADD 已还原成 FROM {base}，不再重复"
        ));
    }
    notes.push(
        "层顺序已按「最旧 → 最新」排列；BuildKit 会把多条指令合并进同一条历史记录，\
         因此顺序可能与原始 Dockerfile 略有出入，注释与空行无法还原"
            .to_string(),
    );

    let mut out = String::new();
    out.push_str("# 由镜像分层历史反解析（Docker 不保存 Dockerfile 原文）\n");
    out.push_str("# 语义等价，但注释 / 空白 / 指令合并方式可能与原始 Dockerfile 不同\n");
    out.push_str(&format!("FROM {base}\n"));
    if !body.is_empty() {
        out.push('\n');
        for line in body {
            out.push_str(&line);
            if !line.ends_with('\\') {
                out.push('\n');
            }
        }
    }

    ReconstructedDockerfile {
        dockerfile: out,
        notes,
        lossy,
    }
}

/// 镜像详情：inspect 元数据 + 分层历史。
#[derive(Debug, Clone, Serialize)]
pub struct ImageDetailDto {
    pub id: String,
    pub short_id: String,
    pub tags: Vec<String>,
    pub repo_digests: Vec<String>,
    pub digests_digest: Option<String>,
    pub size: i64,
    pub virtual_size: i64,
    pub containers: i64,
    pub created: Option<i64>,
    pub architecture: Option<String>,
    pub os: Option<String>,
    pub author: Option<String>,
    pub comment: Option<String>,
    pub docker_version: Option<String>,
    /// 运行配置里的入口命令
    pub entrypoint: Vec<String>,
    pub cmd: Vec<String>,
    pub working_dir: Option<String>,
    pub user: Option<String>,
    pub exposed_ports: Vec<String>,
    pub env: Vec<String>,
    pub labels: std::collections::BTreeMap<String, String>,
    /// 构建历史（Docker 返回是从新到旧，这里保持原顺序）
    pub layers: Vec<ImageLayerDto>,
    /// 历史里各层大小之和，用于和 `size` 对照说明「共享层」差异
    pub history_size: i64,
    /// 由分层历史反解析出的 Dockerfile（等价语义，外部拉取的镜像也能用）
    pub reconstructed: ReconstructedDockerfile,
}

#[cfg(test)]
mod reconstruct_tests {
    use super::*;

    fn layer(id: &str, created_by: &str) -> ImageLayerDto {
        ImageLayerDto {
            id: id.into(),
            short_id: id.chars().take(12).collect(),
            created: 0,
            created_by: created_by.into(),
            tags: vec![],
            size: 0,
            comment: String::new(),
        }
    }

    #[test]
    fn nop_instructions_keep_their_original_text() {
        assert_eq!(
            layer_to_dockerfile("/bin/sh -c #(nop)  CMD [\"nginx\", \"-g\", \"daemon off;\"]"),
            DfLine::Instruction("CMD [\"nginx\", \"-g\", \"daemon off;\"]".into())
        );
        assert_eq!(
            layer_to_dockerfile("/bin/sh -c #(nop)  ENV PATH=/usr/bin"),
            DfLine::Instruction("ENV PATH=/usr/bin".into())
        );
    }

    #[test]
    fn shell_commands_become_run_and_env_pseudo_layers_become_env() {
        assert_eq!(
            layer_to_dockerfile("/bin/sh -c apt-get update && apt-get install -y curl"),
            DfLine::Instruction("RUN apt-get update && apt-get install -y curl".into())
        );
        assert_eq!(
            layer_to_dockerfile("|1 FOO=bar BAZ=qux"),
            DfLine::Instruction("ENV FOO=bar BAZ=qux".into())
        );
        // BuildKit 记录 `RUN /bin/sh -c <cmd> # buildkit`：
        // 去掉构建器标记，并去掉多余的 /bin/sh -c 嵌套（那是执行方式，不是 Dockerfile 语法）
        assert_eq!(
            layer_to_dockerfile("RUN /bin/sh -c make build # buildkit"),
            DfLine::Instruction("RUN make build".into())
        );
    }

    #[test]
    fn base_image_is_derived_from_rootfs_add_or_label() {
        // CreateKit/BuildKit 把发行版 rootfs 直接铺开时，最底层是一条 ADD <distro>.tar.gz，
        // 据此还原成 `FROM alpine:<ver>`，比 `<base-image>` 有用得多
        let layers = vec![
            layer("b", "CMD [\"nginx\"]"),
            layer(
                "<missing>",
                "ADD alpine-minirootfs-3.24.4-x86_64.tar.gz / # buildkit",
            ),
        ];
        let df = reconstruct_dockerfile(&layers, &BTreeMap::new());
        assert!(
            df.dockerfile.contains("FROM alpine:3.24.4"),
            "{}",
            df.dockerfile
        );
        // 有 OCI 标签时标签优先（比 ADD 更权威）
        let labels: BTreeMap<String, String> = [(
            "org.opencontainers.image.base.name".to_string(),
            "debian:bookworm".to_string(),
        )]
        .into_iter()
        .collect();
        let df = reconstruct_dockerfile(&layers, &labels);
        assert!(
            df.dockerfile.contains("FROM debian:bookworm"),
            "{}",
            df.dockerfile
        );
        // 绝不把「镜像自己的 tag」当成 FROM —— 那会变成引用自身的循环
        let layers = vec![layer("a", "/bin/sh -c #(nop) CMD [\"/bin/sh\"]")];
        let mut with_tag = layers;
        with_tag[0].tags = vec!["docker.1ms.run/nginx:alpine".to_string()];
        let df = reconstruct_dockerfile(&with_tag, &BTreeMap::new());
        assert!(
            !df.dockerfile.contains("FROM docker.1ms.run/nginx"),
            "{}",
            df.dockerfile
        );
        assert!(
            df.dockerfile.contains("FROM <base-image>"),
            "{}",
            df.dockerfile
        );
    }

    #[test]
    fn build_context_add_cannot_be_restored_and_is_commented() {
        let out = layer_to_dockerfile("/bin/sh -c #(nop) ADD file:abc123 in / ");
        match out {
            DfLine::Comment(c) => assert!(c.contains("无法还原"), "{c}"),
            other => panic!("应为注释，实际 {other:?}"),
        }
        // 空 / 占位层跳过
        assert_eq!(layer_to_dockerfile(""), DfLine::Skip);
        assert_eq!(layer_to_dockerfile("<missing>"), DfLine::Skip);
    }

    #[test]
    fn history_is_reversed_and_from_prefers_image_labels() {
        // Docker 的 history 是新层在前
        let layers = vec![
            layer("c", "/bin/sh -c #(nop)  CMD [\"nginx\"]"),
            layer("b", "/bin/sh -c apt-get update"),
            layer("a", "/bin/sh -c #(nop)  ENV A=1"),
        ];
        let labels: BTreeMap<String, String> = [(
            "org.opencontainers.image.base.name".to_string(),
            "docker.1ms.run/nginx:alpine".to_string(),
        )]
        .into_iter()
        .collect();
        let df = reconstruct_dockerfile(&layers, &labels);
        let lines: Vec<&str> = df
            .dockerfile
            .lines()
            .filter(|l| !l.starts_with('#'))
            .filter(|l| !l.is_empty())
            .collect();
        assert_eq!(
            lines,
            vec![
                "FROM docker.1ms.run/nginx:alpine",
                "ENV A=1",
                "RUN apt-get update",
                "CMD [\"nginx\"]",
            ]
        );
        assert!(!df.lossy);
        assert!(df.notes[0].contains("org.opencontainers.image.base.name"));
    }

    #[test]
    fn missing_id_layers_are_still_real_instructions() {
        // Docker 用 `<missing>` 表示「该步没有独立 layer 文件」（ENV/CMD/COPY…），
        // 不代表它属于基础镜像 —— 外部拉来的镜像几乎全部指令都是 `<missing>`。
        // 把它们丢掉会导致反解析只剩一条 RUN（实测 nginx:alpine 22 层只剩 1 条）。
        let layers = vec![
            layer("b", "CMD [\"nginx\"]"),
            layer("<missing>", "COPY docker-entrypoint.sh / # buildkit"),
            layer("<missing>", "EXPOSE map[80/tcp:{}]"),
            layer(
                "<missing>",
                "RUN /bin/sh -c apk add --no-cache curl # buildkit",
            ),
            layer("<missing>", "CMD [\"/bin/sh\"]"),
        ];
        let df = reconstruct_dockerfile(&layers, &BTreeMap::new());
        let lines: Vec<&str> = df
            .dockerfile
            .lines()
            .filter(|l| !l.starts_with('#') && !l.is_empty())
            .collect();
        assert_eq!(
            lines,
            vec![
                "FROM <base-image>",
                // 最旧的一条是基础镜像的默认入口，保留但提示可删
                "CMD [\"/bin/sh\"]",
                "RUN apk add --no-cache curl",
                "EXPOSE 80/tcp",
                "COPY docker-entrypoint.sh /",
                "CMD [\"nginx\"]",
            ],
            "{}",
            df.dockerfile
        );
        assert!(
            df.notes.iter().any(|n| n.contains("通常来自基础镜像")),
            "{:?}",
            df.notes
        );
    }

    #[test]
    fn buildkit_env_prefixed_run_loses_the_pipe_prefix() {
        // 真实 redis:7-alpine 的记录：`RUN |2 KEY=VAL ... /bin/sh -c <cmd>`。
        // `|2` 是 BuildKit 的「本步带了这些环境变量」，抄进 Dockerfile 是非法语法。
        assert_eq!(
            layer_to_dockerfile(
                "RUN |2 A=1 B=https://x/y.tar.gz /bin/sh -c mkdir /data && chown redis:redis /data # buildkit"
            ),
            DfLine::Instruction("RUN mkdir /data && chown redis:redis /data".into())
        );
        // 没有 shell 形式的纯变量前缀无命令可还原，整条跳过
        assert_eq!(layer_to_dockerfile("RUN |1 A=1"), DfLine::Skip);
    }

    #[test]
    fn debuerreotype_self_description_is_not_an_instruction_but_yields_base() {
        // 官方 debian 系镜像最底层是构建器自述，不是用户指令：both skip it and
        // 用它还原出 `FROM debian:trixie`（比 `<base-image>` 有用得多）
        assert_eq!(
            layer_to_dockerfile("# debian.sh --arch 'amd64' out/ 'trixie' '@1795392000'"),
            DfLine::Skip
        );
        let layers = vec![
            layer("b", "CMD [\"postgres\"]"),
            layer("<missing>", "ENV PG_MAJOR=16"),
            layer(
                "<missing>",
                "# debian.sh --arch 'amd64' out/ 'trixie' '@1795392000'",
            ),
        ];
        let df = reconstruct_dockerfile(&layers, &BTreeMap::new());
        assert!(
            df.dockerfile.contains("FROM debian:trixie"),
            "{}",
            df.dockerfile
        );
        assert!(
            !df.dockerfile.contains("debian.sh"),
            "构建器自述不该变成指令：{}",
            df.dockerfile
        );
    }

    #[test]
    fn buildkit_markers_and_go_syntax_are_cleaned() {
        // Go map 形式的 EXPOSE 与空格分隔的 JSON 数组都不是合法 Dockerfile 语法
        assert_eq!(
            layer_to_dockerfile("/bin/sh -c #(nop)  EXPOSE map[80/tcp:{} 443/tcp:{}]"),
            DfLine::Instruction("EXPOSE 80/tcp 443/tcp".into())
        );
        assert_eq!(
            layer_to_dockerfile("CMD [\"nginx\" \"-g\" \"daemon off;\"]"),
            DfLine::Instruction("CMD [\"nginx\", \"-g\", \"daemon off;\"]".into())
        );
        assert_eq!(
            layer_to_dockerfile("ENTRYPOINT [\"/docker-entrypoint.sh\"]"),
            DfLine::Instruction("ENTRYPOINT [\"/docker-entrypoint.sh\"]".into())
        );
        // 已经合法的不改
        assert_eq!(
            layer_to_dockerfile("CMD [\"nginx\", \"-g\", \"daemon off;\"]"),
            DfLine::Instruction("CMD [\"nginx\", \"-g\", \"daemon off;\"]".into())
        );
    }

    #[test]
    fn missing_base_label_falls_back_to_placeholder_and_warns() {
        let layers = vec![layer("a", "/bin/sh -c #(nop) ADD file:dead in / ")];
        let df = reconstruct_dockerfile(&layers, &BTreeMap::new());
        assert!(
            df.dockerfile.contains("FROM <base-image>"),
            "{}",
            df.dockerfile
        );
        assert!(df.lossy);
        assert!(
            df.notes.iter().any(|n| n.contains("基础镜像推断")),
            "{:?}",
            df.notes
        );
    }
}
