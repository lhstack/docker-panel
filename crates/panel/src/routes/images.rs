//! 镜像：列表、拉取（后台任务 + 进度轮询）、删除、清理。

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::Json;
use bollard::image::{ListImagesOptions, PruneImagesOptions, RemoveImageOptions};
use serde::Deserialize;

use crate::auth::AuthUser;
use crate::db::PullImageReq;
use crate::docker::{ImageDetailDto, ImageDto, ImageLayerDto};
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::routes::containers::HostOnly;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct ImageQuery {
    pub host_id: Option<i64>,
    pub all: Option<bool>,
    pub keyword: Option<String>,
}

pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<ImageQuery>,
) -> ApiResult<Json<Vec<ImageDto>>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let images = docker
        .list_images(Some(ListImagesOptions::<String> {
            all: q.all.unwrap_or(true),
            ..Default::default()
        }))
        .await?;

    let mut items: Vec<ImageDto> = images.into_iter().map(ImageDto::from_summary).collect();
    if let Some(kw) = q
        .keyword
        .as_ref()
        .map(|k| k.trim().to_lowercase())
        .filter(|k| !k.is_empty())
    {
        items.retain(|i| {
            i.tags.iter().any(|t| t.to_lowercase().contains(&kw))
                || i.short_id.contains(&kw)
                || i.id.contains(&kw)
        });
    }
    items.sort_by_key(|i| std::cmp::Reverse(i.created));
    Ok(Json(items))
}

#[derive(Debug, Deserialize)]
pub struct PullQuery {
    pub host_id: Option<i64>,
}

/// 拉取镜像。
///
/// 改造前这里是一个 SSE 一路到底的接口：进度流包着 bollard 的 `create_image`，
/// 前端一关弹窗 / 切页就把连接断了，axum drop 掉 future，Docker 侧的拉取随之停。
/// 现在改为**启动后台任务**立即返回 202 + 任务快照，拉取与连接生命周期解除绑定；
/// 进度由 `GET /api/images/pulls` 轮询，SSE 退化为可选的订阅通道。
pub async fn pull(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<PullQuery>,
    Json(req): Json<PullImageReq>,
) -> ApiResult<(StatusCode, Json<crate::pulls::PullTask>)> {
    user.require_operate()?;
    let image = crate::pulls::normalize_image(&req.image).map_err(ApiError::BadRequest)?;
    let (host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let task = crate::pulls::spawn_pull(&state, host.id, docker, image.clone())
        .await
        .map_err(ApiError::Conflict)?;

    record(
        &state,
        Some(user.id),
        Some(user.username.clone()),
        "image.pull",
        Some(image),
        None,
        "ok",
    )
    .await;

    Ok((StatusCode::ACCEPTED, Json(task)))
}

/// 查询拉取任务：不带 `image` 则返回该集群全部任务（列表页直接展示「拉取中」）。
#[derive(Debug, Deserialize)]
pub struct PullStatusQuery {
    pub host_id: Option<i64>,
    pub image: Option<String>,
}

pub async fn pull_status(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<PullStatusQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let host = crate::docker::resolve_host(&state, q.host_id).await?;

    if let Some(raw) = q.image.as_ref().filter(|s| !s.trim().is_empty()) {
        // 单查：既接受原样，也接受补全 latest 后的写法
        let direct = state.pulls.get(host.id, raw.trim()).await;
        let normalized = crate::pulls::normalize_image(raw).ok();
        let task = match direct {
            Some(t) => Some(t),
            None => match normalized.as_deref() {
                Some(n) => state.pulls.get(host.id, n).await,
                None => None,
            },
        };
        return Ok(Json(serde_json::json!({ "task": task })));
    }

    Ok(Json(serde_json::json!({
        "tasks": state.pulls.list_by_host(host.id).await
    })))
}

#[derive(Debug, Deserialize)]
pub struct ImageDetailQuery {
    pub host_id: Option<i64>,
}

/// GET /api/images/{id} —— 镜像详情 + 分层历史（每层执行的命令、时间、大小）。
///
/// 用 `{id}` 匹配需要注册在 `/images/{id}`（DELETE）旁边，axum 允许同路径不同方法。
pub async fn detail(
    State(state): State<AppState>,
    _user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<ImageDetailQuery>,
) -> ApiResult<Json<ImageDetailDto>> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let inspect = docker.inspect_image(&id).await?;
    let history = docker.image_history(&id).await?;

    let layers: Vec<ImageLayerDto> = history
        .into_iter()
        .map(ImageLayerDto::from_history)
        .collect();
    let history_size = layers.iter().map(|l| l.size).sum();
    let labels: std::collections::BTreeMap<String, String> = inspect
        .config
        .as_ref()
        .and_then(|c| c.labels.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    let reconstructed = crate::docker::reconstruct_dockerfile(&layers, &labels);

    let config = inspect.config.clone().unwrap_or_default();
    let tags: Vec<String> = inspect
        .repo_tags
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t != "<none>:<none>")
        .collect();
    let image_id = inspect.id.clone().unwrap_or_else(|| id.clone());
    let short_id: String = image_id.replace("sha256:", "").chars().take(12).collect();

    Ok(Json(ImageDetailDto {
        id: image_id,
        short_id,
        tags,
        repo_digests: inspect.repo_digests.clone().unwrap_or_default(),
        digests_digest: inspect
            .repo_digests
            .as_ref()
            .and_then(|d| d.first().cloned())
            .and_then(|d| d.rsplit_once('@').map(|(_, digest)| digest.to_string())),
        size: inspect.size.unwrap_or(0),
        virtual_size: inspect.virtual_size.unwrap_or(0),
        containers: inspect
            .container
            .as_ref()
            .map(|c| if c.is_empty() { 0 } else { 1 })
            .unwrap_or(0),
        created: inspect.created.as_deref().and_then(parse_rfc3339),
        architecture: inspect.architecture,
        os: inspect.os,
        author: inspect.author.filter(|a| !a.is_empty()),
        comment: inspect.comment.filter(|c| !c.is_empty()),
        docker_version: inspect.docker_version,
        entrypoint: config.entrypoint.unwrap_or_default(),
        cmd: config.cmd.unwrap_or_default(),
        working_dir: config.working_dir.filter(|w| !w.is_empty()),
        user: config.user.filter(|u| !u.is_empty()),
        exposed_ports: config
            .exposed_ports
            .unwrap_or_default()
            .into_keys()
            .collect(),
        env: config.env.unwrap_or_default(),
        labels,
        reconstructed,
        layers,
        history_size,
    }))
}

#[derive(Debug, Deserialize)]
pub struct DockerfileQuery {
    pub host_id: Option<i64>,
    /// 镜像标签，如 `myapp:1.0`；也接受不带 tag 的写法
    pub tag: String,
}

/// GET /api/images/dockerfile —— 取「构建这个 tag 时用的 Dockerfile 原文」
///
/// Docker 的 inspect / image history 都**不保存 Dockerfile 原文**，
/// 只保存每条指令执行后的 shell 片段。所以要展示完整 Dockerfile，
/// 唯一可靠的来源是面板自己在构建时写下的 `build_history.dockerfile_content`。
///
/// 匹配顺序（越靠后越宽松）：
/// 1. 精确 tag + 同一集群，取最近一次**成功**构建
/// 2. 精确 tag（任意集群）最近一次成功构建
/// 3. 精确 tag 最近一次构建（失败也认：用户往往正是要看看失败那次写了什么）
/// 4. 补 `:latest` 的 tag 再走一遍 1~3
///
/// 找不到时返回 `{ found: false }` 而不是 404：调用方（镜像详情页）用它决定
/// 按钮置灰并解释原因，不该被当成请求错误弹红色提示。
pub async fn dockerfile(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<DockerfileQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let raw = q.tag.trim();
    if raw.is_empty() {
        return Err(ApiError::BadRequest("必须指定镜像标签".into()));
    }
    let mut candidates: Vec<String> = vec![raw.to_string()];
    if !raw.contains(':')
        && !raw.contains('@')
        && !raw.rsplit('/').next().unwrap_or("").contains(':')
    {
        candidates.push(format!("{raw}:latest"));
    }

    for tag in &candidates {
        // 同一集群的成功构建优先
        if let Some(hid) = q.host_id {
            if let Some(row) = fetch_history(&state, tag, Some(hid), true).await? {
                return Ok(Json(row));
            }
        }
        if let Some(row) = fetch_history(&state, tag, None, true).await? {
            return Ok(Json(row));
        }
        if let Some(row) = fetch_history(&state, tag, None, false).await? {
            return Ok(Json(row));
        }
    }
    Ok(Json(serde_json::json!({
        "found": false,
        "tag": raw,
        "message": "没有找到该镜像的构建记录，面板只对「经本面板构建」的镜像保存 Dockerfile 原文",
    })))
}

/// `build_history` 里与 Dockerfile 有关的一行：id / host_id / host_name / message / created_at / content
type DockerfileRow = (
    i64,
    Option<i64>,
    String,
    Option<String>,
    i64,
    Option<String>,
);

async fn fetch_history(
    state: &AppState,
    tag: &str,
    host_id: Option<i64>,
    only_success: bool,
) -> ApiResult<Option<serde_json::Value>> {
    let row: Option<DockerfileRow> = sqlx::query_as(
        "SELECT id, host_id, host_name, message, created_at, dockerfile_content
             FROM build_history
             WHERE tag = ?1
               AND (?2 IS NULL OR host_id = ?2)
               AND (?3 = 0 OR status = 'success')
               AND dockerfile_content <> ''
             ORDER BY id DESC LIMIT 1",
    )
    .bind(tag)
    .bind(host_id)
    .bind(if only_success { 1 } else { 0 })
    .fetch_optional(&state.db)
    .await?;

    Ok(
        row.map(|(id, hid, host_name, message, created_at, content)| {
            serde_json::json!({
                "found": true,
                "id": id,
                "host_id": hid,
                "host_name": host_name,
                "tag": tag,
                "message": message,
                "created_at": created_at,
                "content": content.unwrap_or_default(),
            })
        }),
    )
}

pub async fn remove(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<RemoveImageQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    docker
        .remove_image(
            &id,
            Some(RemoveImageOptions {
                force: q.force.unwrap_or(false),
                noprune: false,
            }),
            None,
        )
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "image.remove",
        Some(id),
        None,
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Debug, Deserialize)]
pub struct RemoveImageQuery {
    pub host_id: Option<i64>,
    pub force: Option<bool>,
}

pub async fn prune(
    State(state): State<AppState>,
    user: AuthUser,
    Query(q): Query<HostOnly>,
) -> ApiResult<Json<serde_json::Value>> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let res = docker
        .prune_images(None::<PruneImagesOptions<String>>)
        .await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "image.prune",
        None,
        res.images_deleted
            .as_ref()
            .map(|d| format!("{} 个镜像", d.len())),
        "ok",
    )
    .await;
    Ok(Json(serde_json::json!({
        "deleted": res.images_deleted.unwrap_or_default(),
        "space_reclaimed": res.space_reclaimed.unwrap_or(0),
    })))
}

/// 解析 Docker 返回的 RFC3339 时间（带纳秒），返回 Unix 秒。
///
/// Docker 的 `Created` 可能是 `2024-01-01T00:00:00.123456789Z` 这类值，
/// 纳秒位数超过 chrono 默认能直观处理的精度时用 `%.f` 兜底。
fn parse_rfc3339(s: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp())
        .or_else(|_| {
            chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S%.f")
                .map(|d| d.and_utc().timestamp())
        })
        .ok()
}

#[cfg(test)]
mod tests {

    /// 镜像名规范化的权威实现在 `crate::pulls`，这里只锁住它在本路由的包装行为。
    #[test]
    fn image_tag_normalization() {
        assert_eq!(
            crate::pulls::normalize_image("nginx").unwrap(),
            "nginx:latest"
        );
        assert_eq!(
            crate::pulls::normalize_image("nginx:1.25").unwrap(),
            "nginx:1.25"
        );
        assert_eq!(
            crate::pulls::normalize_image("registry.local:5000/team/app").unwrap(),
            "registry.local:5000/team/app:latest"
        );
        assert!(crate::pulls::normalize_image("bad image").is_err());
    }
}
