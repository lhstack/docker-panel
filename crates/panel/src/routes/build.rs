//! 镜像构建：把构建上下文送到**指定的集群**上执行 `docker build`。
//!
//! # 工作方式
//!
//! 浏览器上传构建上下文 → 面板在内存里打成 tar → 交给目标 daemon 的 `POST /build`
//! → 逐行把构建日志以 SSE 推回前端。
//!
//! 关键点：tar 由**面板**生成并直接交给目标 daemon，因此
//! - 目标 Docker 不需要能访问浏览器，浏览器也不需要能访问 Docker；
//! - 同一份 tar 可以**并发**发给多个集群，实现「一次构建，多集群各自产出」。
//!
//! # 上下文来源（两种都支持）
//!
//! - 单个 `.zip` / `.tar` / `.tar.gz` 压缩包：解包后使用
//! - 多个普通文件（含在线编辑过的 Dockerfile）：按字段名作为上下文内路径
//!
//! # 为什么用经典构建器（BuilderV1）
//!
//! BuildKit 的进度是 protobuf 风格事件流，还要额外建立 session 通道；
//! 经典构建器输出稳定 JSON（`stream` / `aux.ID` / `error`），更适合原样转发。
//! BuildKit 留作后续增强，不影响接口形状。
//!
//! # 上下文暂存
//!
//! 上下文只放进程内存（[`ContextStore`]），带 TTL 与条目上限。
//! 不落磁盘：里面可能有 `.env`、证书等敏感文件，落盘就要处理权限与残留清理，
//! 而它只需要活到「上传 → 发起构建」这几十秒。

use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Multipart, Path as AxumPath, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bollard::image::{BuildImageOptions, BuilderVersion};
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

use crate::auth::AuthUser;
use crate::db::now;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

/// 单次构建上下文上限（打包后的 tar 大小）。与其他接口的 2MB 限制分开。
pub const MAX_CONTEXT_BYTES: usize = 64 * 1024 * 1024;
/// 上下文在内存里保留多久（上传后到发起构建之间）。
const CONTEXT_TTL: Duration = Duration::from_secs(30 * 60);
/// 最多同时存在多少份待用上下文，防止内存被堆满。
const MAX_CONTEXTS: usize = 16;
/// 单次构建日志最多保留多少条（用于失败时落库，避免长日志把库撑大）。
const MAX_LOG_LINES: usize = 400;

/// 一份已打包好的构建上下文。
#[derive(Clone)]
pub struct BuildContext {
    pub id: String,
    /// 已打包的 tar 字节，可重复发给多个 daemon
    pub tar: bytes::Bytes,
    /// 上下文内的文件清单（解包后的真实路径）
    pub files: Vec<String>,
    pub created: Instant,
}

/// 进程内的上下文暂存区。
#[derive(Default)]
pub struct ContextStore {
    map: tokio::sync::Mutex<HashMap<String, BuildContext>>,
    seq: AtomicU64,
}

impl ContextStore {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// 存入并顺手清理过期 / 超量的旧条目。
    pub async fn put(&self, tar: bytes::Bytes, files: Vec<String>) -> String {
        let mut map = self.map.lock().await;
        map.retain(|_, c| c.created.elapsed() < CONTEXT_TTL);
        while map.len() >= MAX_CONTEXTS {
            let oldest = map
                .iter()
                .min_by_key(|(_, c)| c.created)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    map.remove(&k);
                }
                None => break,
            }
        }
        let n = self.seq.fetch_add(1, Ordering::Relaxed);
        let id = format!("ctx-{}-{}", n, now_millis());
        map.insert(
            id.clone(),
            BuildContext {
                id: id.clone(),
                tar,
                files,
                created: Instant::now(),
            },
        );
        id
    }

    pub async fn get(&self, id: &str) -> Option<BuildContext> {
        let map = self.map.lock().await;
        map.get(id)
            .filter(|c| c.created.elapsed() < CONTEXT_TTL)
            .cloned()
    }
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 归一化上下文内的相对路径：去掉前导 `/`、`./`，拒绝 `..`。
fn normalize_entry(raw: &str) -> Option<String> {
    let cleaned = raw.trim().replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in cleaned.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return None,
            s => parts.push(s),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// 把一组「路径 → 内容」打成 Docker 构建上下文 tar。
fn pack_context(files: Vec<(String, Vec<u8>)>) -> Result<(Vec<u8>, Vec<String>), String> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut names = Vec::new();
    for (raw, data) in files {
        let Some(name) = normalize_entry(&raw) else {
            return Err(format!("上下文内路径非法: {raw}"));
        };
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_mtime(0);
        header
            .set_path(&name)
            .map_err(|e| format!("路径过长或非法（{name}）: {e}"))?;
        header.set_cksum();
        builder
            .append(&header, data.as_slice())
            .map_err(|e| format!("打包 {name} 失败: {e}"))?;
        names.push(name);
    }
    let tar = builder.into_inner().map_err(|e| e.to_string())?;
    if names.is_empty() {
        return Err("构建上下文为空：至少需要 Dockerfile".into());
    }
    Ok((tar, names))
}

/// 从已打包的上下文 tar 里取出某个文件的内容（用于记录 Dockerfile 原文）。
///
/// 上下文只存在内存里，构建开始时把它顺手取出来写进 `build_history`，
/// 镜像详情页才能回答「这个镜像是用什么 Dockerfile 构建的」。
fn extract_from_tar(tar: &[u8], path: &str) -> Option<String> {
    let mut archive = tar::Archive::new(Cursor::new(tar));
    let entries = archive.entries().ok()?;
    for entry in entries.flatten() {
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let name = entry.path().ok()?.to_string_lossy().to_string();
        if name.trim_start_matches("./") != path.trim_start_matches("./") {
            continue;
        }
        let mut buf = Vec::new();
        let mut entry = entry;
        entry.read_to_end(&mut buf).ok()?;
        return String::from_utf8(buf)
            .ok()
            .map(|s| s.trim_end().to_string());
    }
    None
}

/// POST /api/build/dockerfile —— 只提供 Dockerfile 内容就得到一个上下文
///
/// 「只是想微调某个镜像」是最常见的构建场景：没有源码、没有 Dockerfile 文件，
/// 只有几行 FROM / RUN。这种情况下强制上传文件纯属添堵。
/// 这里在服务端把内容包成单文件上下文（与上传链路同一份 `pack_context`），
/// 后续 `GET /build/stream` 完全不用改。
#[derive(Debug, Deserialize)]
pub struct DockerfileReq {
    /// Dockerfile 原文
    pub content: String,
    /// 上下文内路径，默认 `Dockerfile`
    pub filename: Option<String>,
}

pub async fn context_from_dockerfile(
    State(state): State<AppState>,
    user: AuthUser,
    Json(req): Json<DockerfileReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let content = req.content;
    if content.trim().is_empty() {
        return Err(ApiError::BadRequest("Dockerfile 内容不能为空".into()));
    }
    if content.len() > MAX_CONTEXT_BYTES {
        return Err(ApiError::BadRequest("Dockerfile 内容过大".into()));
    }
    let name = req
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Dockerfile")
        .to_string();

    let (tar, names) =
        pack_context(vec![(name, content.into_bytes())]).map_err(ApiError::BadRequest)?;
    let size = tar.len();
    let id = state
        .build_contexts
        .put(bytes::Bytes::from(tar), names.clone())
        .await;

    Ok(Json(json!({
        "context_id": id,
        "files": names,
        "bytes": size,
        "ttl_seconds": CONTEXT_TTL.as_secs(),
    })))
}

/// 从 zip / tar / tar.gz 压缩包里取出文件列表。
fn unpack_archive(name: &str, data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        unpack_zip(data)
    } else {
        // .tar / .tar.gz / .tgz 都走 tar（是否为 gzip 由魔数判断）
        unpack_tar(data)
    }
}

fn unpack_zip(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut zip =
        zip::ZipArchive::new(Cursor::new(data)).map_err(|e| format!("不是合法的 zip 文件: {e}"))?;
    let mut out = Vec::new();
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| format!("读取 zip 条目失败: {e}"))?;
        if entry.is_dir() {
            continue;
        }
        let Some(path) = normalize_entry(entry.name()) else {
            return Err(format!("压缩包里有非法路径: {}", entry.name()));
        };
        // 压缩包常见的「顶层目录包裹」不算问题，这里保留原始层级
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取 {path} 失败: {e}"))?;
        out.push((path, buf));
    }
    Ok(out)
}

fn unpack_tar(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let is_gzip = data.len() > 2 && data[0] == 0x1f && data[1] == 0x8b;
    let reader: Box<dyn Read> = if is_gzip {
        Box::new(flate2::read::GzDecoder::new(Cursor::new(data.to_vec())))
    } else {
        Box::new(Cursor::new(data.to_vec()))
    };
    let mut archive = tar::Archive::new(reader);
    let mut out = Vec::new();
    let entries = archive
        .entries()
        .map_err(|e| format!("不是合法的 tar 文件: {e}"))?;
    for entry in entries {
        let mut entry = entry.map_err(|e| format!("读取 tar 条目失败: {e}"))?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let raw = entry
            .path()
            .map_err(|e| format!("tar 条目路径非法: {e}"))?
            .to_string_lossy()
            .to_string();
        let Some(path) = normalize_entry(&raw) else {
            return Err(format!("压缩包里有非法路径: {raw}"));
        };
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("读取 {path} 失败: {e}"))?;
        out.push((path, buf));
    }
    Ok(out)
}

/// 上传里如果是这些扩展名，就当成压缩包解包。
fn is_archive(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".zip") || n.ends_with(".tar") || n.ends_with(".tar.gz") || n.ends_with(".tgz")
}

/// POST /api/build/context —— 上传构建上下文
///
/// - 多文件：字段名即上下文内路径（`field.name()`），文件名作为回退
/// - 单压缩包：字段文件名以 `.zip` / `.tar` / `.tar.gz` / `.tgz` 结尾时自动解包
pub async fn upload_context(
    State(state): State<AppState>,
    user: AuthUser,
    mut mp: Multipart,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;

    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total = 0usize;
    let mut archive: Option<(String, Vec<u8>)> = None;

    while let Some(field) = mp
        .next_field()
        .await
        .map_err(|e| ApiError::BadRequest(format!("解析上传内容失败: {e}")))?
    {
        let filename = field.file_name().map(str::to_string);
        let fname = field.name().map(str::to_string);
        let path = fname
            .clone()
            .filter(|s| !s.is_empty() && s != "file" && s != "files")
            .or_else(|| filename.clone())
            .unwrap_or_default();
        if path.is_empty() {
            continue;
        }
        let data = field
            .bytes()
            .await
            .map_err(|e| ApiError::BadRequest(format!("读取 {path} 失败: {e}")))?
            .to_vec();
        total += data.len();
        if total > MAX_CONTEXT_BYTES {
            return Err(ApiError::BadRequest(format!(
                "构建上下文超过 {} MB 上限",
                MAX_CONTEXT_BYTES / 1024 / 1024
            )));
        }
        // 压缩包：记录后统一解包（此时还不知道它是不是唯一的输入）
        let archive_name = filename.clone().unwrap_or_else(|| path.clone());
        if is_archive(&archive_name) {
            archive = Some((archive_name, data));
        } else {
            files.push((path, data));
        }
    }

    if let Some((name, data)) = archive {
        if !files.is_empty() {
            return Err(ApiError::BadRequest(
                "压缩包和多文件不能混用：要么上传一个 .zip/.tar，要么逐个上传文件".into(),
            ));
        }
        files = unpack_archive(&name, &data).map_err(ApiError::BadRequest)?;
    }

    let (tar, names) = pack_context(files).map_err(ApiError::BadRequest)?;
    let size = tar.len();
    let id = state
        .build_contexts
        .put(bytes::Bytes::from(tar), names.clone())
        .await;

    Ok(Json(json!({
        "context_id": id,
        "files": names,
        "bytes": size,
        "ttl_seconds": CONTEXT_TTL.as_secs(),
    })))
}

/// GET /api/build/contexts/{id} —— 查看暂存上下文内容（确认传对了没）
pub async fn context_info(
    State(state): State<AppState>,
    _user: AuthUser,
    AxumPath(id): AxumPath<String>,
) -> ApiResult<Json<Value>> {
    match state.build_contexts.get(&id).await {
        Some(c) => Ok(Json(json!({
            "context_id": c.id,
            "files": c.files,
            "bytes": c.tar.len(),
            "age_seconds": c.created.elapsed().as_secs(),
        }))),
        None => Err(ApiError::NotFound(format!(
            "构建上下文 {id} 不存在或已过期，请重新上传"
        ))),
    }
}

#[derive(Debug, Deserialize)]
pub struct BuildQuery {
    pub context_id: String,
    /// 逗号分隔的 host_id；留空表示用默认集群
    pub hosts: Option<String>,
    /// 上下文里的 Dockerfile 路径，默认 `Dockerfile`
    pub dockerfile: Option<String>,
    /// 镜像标签，如 `myapp:1.0`
    pub tag: String,
    /// `linux/amd64` 之类
    pub platform: Option<String>,
    pub nocache: Option<bool>,
    /// 是否总是拉取基础镜像（默认 true，避免用到过期的 FROM）
    pub pull: Option<bool>,
    /// SSE 无法带 Authorization 头时用 query 传 token
    pub token: Option<String>,
}

/// 一个集群的构建结果（用于写历史 + 汇总事件）。
struct HostResult {
    host_id: Option<i64>,
    host: String,
    ok: bool,
    image_id: Option<String>,
    message: Option<String>,
}

/// GET /api/build/stream —— SSE 流式构建，一次可发往多个集群
pub async fn build_stream(
    State(state): State<AppState>,
    Query(q): Query<BuildQuery>,
    headers: axum::http::HeaderMap,
) -> ApiResult<Response> {
    // 两种鉴权都支持：EventSource 只能带 query token，
    // 而前端用 fetch+ReadableStream 时带的是 Authorization 头。
    let header_token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_string);
    let user = AuthUser::from_query(&state, header_token.as_deref().or(q.token.as_deref())).await?;
    user.require_operate()?;

    let tag = q.tag.trim().to_string();
    if tag.is_empty() {
        return Err(ApiError::BadRequest("必须指定镜像标签（tag）".into()));
    }
    if !tag.contains(|c: char| c.is_ascii_alphanumeric()) {
        return Err(ApiError::BadRequest(format!("镜像标签非法: {tag}")));
    }
    let dockerfile = q
        .dockerfile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Dockerfile")
        .to_string();

    let ctx = state
        .build_contexts
        .get(&q.context_id)
        .await
        .ok_or_else(|| ApiError::NotFound("构建上下文不存在或已过期，请重新上传".into()))?;
    if !ctx.files.iter().any(|f| f == &dockerfile) {
        return Err(ApiError::BadRequest(format!(
            "上下文里没有 {dockerfile}（已有文件: {}）",
            ctx.files.join(", ")
        )));
    }

    // 解析目标集群
    let host_ids: Vec<Option<i64>> = match q.hosts.as_deref().map(str::trim) {
        None | Some("") => vec![None],
        Some(list) => {
            let mut ids = Vec::new();
            for part in list.split(',') {
                let part = part.trim();
                if part.is_empty() {
                    continue;
                }
                let id: i64 = part
                    .parse()
                    .map_err(|_| ApiError::BadRequest(format!("非法 host_id: {part}")))?;
                ids.push(Some(id));
            }
            if ids.is_empty() {
                vec![None]
            } else {
                ids
            }
        }
    };

    record(
        &state,
        Some(user.id),
        Some(user.username.clone()),
        "image.build",
        Some(tag.clone()),
        Some(format!(
            "集群数={}, dockerfile={dockerfile}, context={}",
            host_ids.len(),
            q.context_id
        )),
        "ok",
    )
    .await;

    let (tx, rx) = mpsc::channel::<Result<Event, std::convert::Infallible>>(256);
    let nocache = q.nocache.unwrap_or(false);
    let pull = q.pull.unwrap_or(true);
    let platform = q.platform.clone().unwrap_or_default();
    let tar = ctx.tar.clone();
    let files = ctx.files.clone();
    // 上下文只活到构建结束前；顺手把 Dockerfile 原文抄进历史，
    // 镜像详情页日后才能预览/复制它（Docker 自己不保存原文）。
    let dockerfile_content = extract_from_tar(&tar, &dockerfile).unwrap_or_default();
    let user_id = user.id;
    let username = user.username.clone();

    let mut planned = Vec::new();
    let mut failed_hosts = 0usize;
    for hid in host_ids {
        match crate::docker::connect(&state, hid).await {
            Ok((host, docker)) => planned.push((hid, host.name, docker)),
            Err(e) => {
                // 连接失败也要单独报告，不能拖垮其他集群。
                // 这类集群不会有任何构建日志，但仍要落库，否则「这次构建到底发了几台」
                // 在历史里就对不上了。
                let msg = format!("连接集群失败: {e}");
                let _ = tx
                    .send(Ok(Event::default().event("host_error").data(
                        json!({"host_id": hid, "host": Value::Null, "message": msg}).to_string(),
                    )))
                    .await;
                record_build(
                    &state.db,
                    hid,
                    "（连接失败）",
                    &tag,
                    &dockerfile,
                    "",
                    &files,
                    false,
                    None,
                    Some(&msg),
                    None,
                    &username,
                    now(),
                )
                .await;
                failed_hosts += 1;
            }
        }
    }
    if planned.is_empty() {
        return Err(ApiError::BadRequest(
            "所有目标集群都连接失败，请检查集群配置".into(),
        ));
    }

    let total_hosts = planned.len() + failed_hosts;
    tokio::spawn(async move {
        let mut handles = Vec::new();
        for (hid, host_name, docker) in planned {
            let tx = tx.clone();
            let tag = tag.clone();
            let dockerfile = dockerfile.clone();
            let dockerfile_content = dockerfile_content.clone();
            let tar = tar.clone();
            let platform = platform.clone();
            let files = files.clone();
            let db = state.db.clone();
            let username = username.clone();

            handles.push(tokio::spawn(async move {
                let started = now();
                let mut log_lines: Vec<String> = Vec::new();
                let mut image_id: Option<String> = None;
                let mut error: Option<String> = None;

                let opts = BuildImageOptions {
                    dockerfile: dockerfile.clone(),
                    t: tag.clone(),
                    q: false,
                    nocache,
                    pull,
                    rm: true,
                    forcerm: true,
                    version: BuilderVersion::BuilderV1,
                    platform: platform.clone(),
                    ..Default::default()
                };

                let stream = docker.build_image(opts, None, Some(tar));
                futures::pin_mut!(stream);
                while let Some(item) = stream.next().await {
                    let payload = match item {
                        Ok(info) => {
                            if let Some(s) = &info.stream {
                                for line in s.lines() {
                                    let t = line.trim();
                                    if !t.is_empty() && log_lines.len() < MAX_LOG_LINES {
                                        log_lines.push(t.to_string());
                                    }
                                }
                            }
                            if let Some(aux) = &info.aux {
                                if aux.id.is_some() {
                                    image_id = aux.id.clone();
                                }
                            }
                            if let Some(e) = &info.error {
                                error = Some(e.clone());
                            }
                            let mut v = json!({
                                "host_id": hid,
                                "host": host_name,
                                "event": "progress",
                            });
                            if let Some(s) = info.stream {
                                v["stream"] = json!(s);
                            }
                            if let Some(s) = info.status {
                                v["status"] = json!(s);
                            }
                            if let Some(s) = info.id {
                                v["id"] = json!(s);
                            }
                            if let Some(p) = info.progress {
                                v["progress"] = json!(p);
                            }
                            if let Some(e) = info.error {
                                v["error"] = json!(e);
                            }
                            if let Some(d) = info.error_detail {
                                if let Some(m) = d.message {
                                    v["error_message"] = json!(m);
                                }
                            }
                            if let Some(aux) = info.aux {
                                if let Some(id) = aux.id {
                                    v["image_id"] = json!(id);
                                }
                            }
                            v
                        }
                        Err(e) => {
                            error = Some(e.to_string());
                            json!({
                                "host_id": hid,
                                "host": host_name,
                                "event": "progress",
                                "error": e.to_string(),
                            })
                        }
                    };
                    if tx
                        .send(Ok(Event::default()
                            .event("progress")
                            .data(payload.to_string())))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }

                let ok = error.is_none();
                if let Some(e) = &error {
                    let _ = tx
                        .send(Ok(Event::default().event("host_error").data(
                            json!({
                                "host_id": hid,
                                "host": host_name,
                                "event": "error",
                                "message": e,
                            })
                            .to_string(),
                        )))
                        .await;
                } else {
                    let _ = tx
                        .send(Ok(Event::default().event("host_done").data(
                            json!({
                                "host_id": hid,
                                "host": host_name,
                                "event": "done",
                                "image_id": image_id,
                                "tag": tag,
                            })
                            .to_string(),
                        )))
                        .await;
                }

                // 落库：每个集群一行，方便以后查「这个 tag 什么时候在哪个集群构建过」
                let detail = if log_lines.is_empty() {
                    None
                } else {
                    Some(log_lines.join("\n"))
                };
                record_build(
                    &db,
                    hid,
                    &host_name,
                    &tag,
                    &dockerfile,
                    &dockerfile_content,
                    &files,
                    ok,
                    image_id.as_deref(),
                    error.as_deref(),
                    detail.as_deref(),
                    &username,
                    started,
                )
                .await;

                HostResult {
                    host_id: hid,
                    host: host_name,
                    ok,
                    image_id,
                    message: error,
                }
            }));
        }

        // 汇总每个集群的结果；前端据此展示「哪几台成功、哪几台失败」
        let mut results = Vec::new();
        for h in handles {
            if let Ok(r) = h.await {
                results.push(r);
            }
        }
        let success = results.iter().filter(|r| r.ok).count();
        let summary = json!({
            "event": "summary",
            "tag": tag,
            "total": total_hosts,
            "success": success,
            "failed": total_hosts - success,
            "results": results.iter().map(|r| json!({
                "host_id": r.host_id,
                "host": r.host,
                "ok": r.ok,
                "image_id": r.image_id,
                "message": r.message,
            })).collect::<Vec<_>>(),
            "user_id": user_id,
        });
        let _ = tx
            .send(Ok(Event::default()
                .event("summary")
                .data(summary.to_string())))
            .await;
    });

    Ok(Sse::new(ReceiverStream::new(rx))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response())
}

#[derive(Debug, Deserialize)]
pub struct HistoryQuery {
    pub limit: Option<i64>,
    pub host_id: Option<i64>,
}

/// 写一条构建历史。失败也不该拖垮构建本身，所以只能忽略错误。
#[allow(clippy::too_many_arguments)]
async fn record_build(
    db: &sqlx::SqlitePool,
    host_id: Option<i64>,
    host_name: &str,
    tag: &str,
    dockerfile: &str,
    dockerfile_content: &str,
    files: &[String],
    ok: bool,
    image_id: Option<&str>,
    message: Option<&str>,
    detail: Option<&str>,
    username: &str,
    started: i64,
) {
    let _ = sqlx::query(
        "INSERT INTO build_history
         (host_id, host_name, tag, dockerfile, dockerfile_content, context_files, status, image_id, message, detail, username, created_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(host_id)
    .bind(host_name)
    .bind(tag)
    .bind(dockerfile)
    .bind(dockerfile_content)
    .bind(files.join(","))
    .bind(if ok { "success" } else { "failed" })
    .bind(image_id)
    .bind(message)
    .bind(detail)
    .bind(username)
    .bind(started)
    .bind((now() - started) * 1000)
    .execute(db)
    .await;
}

/// GET /api/build/history —— 构建历史
pub async fn history(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<HistoryQuery>,
) -> ApiResult<Json<Value>> {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let rows: Vec<BuildHistoryRow> =
        match q.host_id {
            Some(hid) => sqlx::query_as(
                "SELECT id, host_id, host_name, tag, dockerfile, dockerfile_content, context_files,
                        status, image_id, message, detail, username, created_at, duration_ms
                 FROM build_history WHERE host_id = ? ORDER BY id DESC LIMIT ?",
            )
            .bind(hid)
            .bind(limit)
            .fetch_all(&state.db)
            .await?,
            None => sqlx::query_as(
                "SELECT id, host_id, host_name, tag, dockerfile, dockerfile_content, context_files,
                        status, image_id, message, detail, username, created_at, duration_ms
                 FROM build_history ORDER BY id DESC LIMIT ?",
            )
            .bind(limit)
            .fetch_all(&state.db)
            .await?,
        };

    let items: Vec<Value> = rows.into_iter().map(BuildHistoryRow::into_json).collect();

    Ok(Json(json!({ "items": items })))
}

/// `build_history` 的一行（字段顺序需与 SELECT 列表一致）
#[derive(sqlx::FromRow)]
struct BuildHistoryRow {
    id: i64,
    host_id: Option<i64>,
    host_name: String,
    tag: String,
    dockerfile: String,
    dockerfile_content: String,
    context_files: String,
    status: String,
    image_id: Option<String>,
    message: Option<String>,
    detail: Option<String>,
    username: String,
    created_at: i64,
    duration_ms: i64,
}

impl BuildHistoryRow {
    fn into_json(self) -> Value {
        let context_files: Vec<&str> = self
            .context_files
            .split(',')
            .filter(|s| !s.is_empty())
            .collect();
        json!({
            "id": self.id,
            "host_id": self.host_id,
            "host_name": self.host_name,
            "tag": self.tag,
            "dockerfile": self.dockerfile,
            "dockerfile_content": self.dockerfile_content,
            "context_files": context_files,
            "status": self.status,
            "image_id": self.image_id,
            "message": self.message,
            "detail": self.detail,
            "username": self.username,
            "created_at": self.created_at,
            "duration_ms": self.duration_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_entry_rejects_escape() {
        assert!(normalize_entry("../../etc/passwd").is_none());
        assert!(normalize_entry("a/../../b").is_none());
        assert!(normalize_entry("/").is_none());
    }

    #[test]
    fn normalize_entry_cleans() {
        assert_eq!(
            normalize_entry("/Dockerfile").as_deref(),
            Some("Dockerfile")
        );
        assert_eq!(normalize_entry("./a//b/./c").as_deref(), Some("a/b/c"));
        assert_eq!(
            normalize_entry("app\\src\\main.go").as_deref(),
            Some("app/src/main.go")
        );
    }

    #[test]
    fn pack_context_rejects_parent_escape() {
        assert!(pack_context(vec![("../../etc/passwd".into(), b"x".to_vec())]).is_err());
    }

    #[test]
    fn pack_context_requires_files() {
        assert!(pack_context(vec![]).is_err());
    }

    #[test]
    fn pack_context_writes_entries_in_order() {
        let (tar, names) = pack_context(vec![
            ("Dockerfile".into(), b"FROM alpine\n".to_vec()),
            ("app/main.go".into(), b"package main\n".to_vec()),
        ])
        .unwrap();
        assert_eq!(names, vec!["Dockerfile", "app/main.go"]);

        let mut archive = tar::Archive::new(Cursor::new(tar));
        let got: Vec<String> = archive
            .entries()
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path().unwrap().to_string_lossy().to_string())
            .collect();
        assert_eq!(got, vec!["Dockerfile", "app/main.go"]);
    }

    #[test]
    fn pack_context_strips_leading_slash() {
        let (_, names) = pack_context(vec![("/Dockerfile".into(), b"FROM x\n".to_vec())]).unwrap();
        assert_eq!(names, vec!["Dockerfile"]);
    }

    #[test]
    fn unpack_tar_roundtrip() {
        let (tar, _) = pack_context(vec![
            ("Dockerfile".into(), b"FROM alpine\n".to_vec()),
            ("dir/a.txt".into(), b"hello".to_vec()),
        ])
        .unwrap();
        let files = unpack_tar(&tar).unwrap();
        assert_eq!(files.len(), 2);
        assert!(files.iter().any(|(p, d)| p == "dir/a.txt" && d == b"hello"));
    }

    #[test]
    fn unpack_zip_roundtrip() {
        use std::io::Write;
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
            w.start_file("Dockerfile", opts).unwrap();
            w.write_all(b"FROM busybox\n").unwrap();
            w.start_file("sub/x.txt", opts).unwrap();
            w.write_all(b"data").unwrap();
            w.finish().unwrap();
        }
        let files = unpack_zip(&buf).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].0, "Dockerfile");
        assert_eq!(files[1].0, "sub/x.txt");
    }

    #[test]
    fn extract_from_tar_finds_dockerfile() {
        // 只填 Dockerfile 内容时，服务端会把它包成单文件上下文；
        // 构建开始时必须能从 tar 里把它读回来写进历史，镜像详情页才能预览。
        let (tar, _) = pack_context(vec![(
            "Dockerfile".into(),
            b"FROM alpine:3.20\nRUN echo hi\n".to_vec(),
        )])
        .unwrap();
        let got = extract_from_tar(&tar, "Dockerfile").unwrap();
        assert!(got.contains("FROM alpine:3.20"));
        // 行尾规范化：写库时不留尾部空行
        assert!(!got.ends_with('\n'));
    }

    #[test]
    fn extract_from_tar_missing_or_nested() {
        let (tar, _) = pack_context(vec![("app/Dockerfile".into(), b"FROM x\n".to_vec())]).unwrap();
        assert!(extract_from_tar(&tar, "Dockerfile").is_none());
        assert!(extract_from_tar(&tar, "app/Dockerfile").is_some());
        assert!(extract_from_tar(&tar, "nope").is_none());
    }

    #[test]
    fn archive_detection() {
        assert!(is_archive("ctx.zip"));
        assert!(is_archive("CTX.TAR.GZ"));
        assert!(is_archive("a.tgz"));
        assert!(!is_archive("Dockerfile"));
    }
}
