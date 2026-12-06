//! 后台镜像拉取任务。
//!
//! 改造前 `POST /api/images/pull` 是一个「SSE 一路到底」的接口：进度流直接
//! 包着 bollard 的 `create_image` 流，前端一旦关闭弹窗 / 切页 / 断网，
//! axum 就把 future drop 掉，`create_image` 的流随之取消 —— Docker 侧拉取也停了。
//! 用户看到的就是「点了开始拉取，关掉就不动了，也没地方看进度」。
//!
//! 现在拆成两层：
//! - **执行**：`spawn_pull` 把拉取扔进 tokio 后台任务，与 HTTP 连接生命周期解耦；
//! - **观测**：任务状态存在 `PullRegistry` 里（按 `(host_id, image)` 聚合），
//!   前端轮询 `GET /api/images/pulls` 拿进度，SSE 只作为可选的实时订阅通道。
//!
//! 进度按镜像层合并：Docker 对同一层会推多条事件（Pulling fs layer → Downloading
//! → Extracting → Pull complete），同一层必须覆盖而不是追加，否则层列表会暴涨，
//! 总进度也会算错。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use bollard::image::CreateImageOptions;
use futures::StreamExt;
use serde::Serialize;
use tokio::sync::Mutex;

use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PullState {
    /// 已登记，尚未收到 Docker 第一条事件
    Pending,
    /// 正在下载 / 解压
    Pulling,
    Done,
    Failed,
}

impl PullState {
    pub fn is_active(self) -> bool {
        matches!(self, PullState::Pending | PullState::Pulling)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PullLayer {
    pub id: String,
    pub status: String,
    pub current: u64,
    pub total: u64,
}

/// 一个拉取任务的可序列化快照（直接作为接口响应体）。
#[derive(Debug, Clone, Serialize)]
pub struct PullTask {
    pub host_id: i64,
    pub image: String,
    pub state: PullState,
    /// 最近一条 Docker 状态文案（用于「正在做什么」）
    pub message: String,
    /// 0-100；层还没有 total 时为 None
    pub percent: Option<f64>,
    pub downloaded: u64,
    pub total: u64,
    pub layers: Vec<PullLayer>,
    pub error: Option<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

/// 终态任务保留时长：够前端轮询到结果，又不至于无限堆积内存
const KEEP_FINISHED: Duration = Duration::from_secs(300);
/// 单主机同时进行的拉取上限，防止被脚本刷爆
const MAX_ACTIVE_PER_HOST: usize = 4;
/// 单次拉取最长时长，避免仓库卡死时任务永挂
const PULL_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// 内存里的任务表。按 `(host_id, image)` 唯一，因此重复点击「拉取」是幂等的。
#[derive(Default)]
pub struct PullRegistry {
    tasks: Mutex<HashMap<String, PullTask>>,
}

impl PullRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn key(host_id: i64, image: &str) -> String {
        format!("{host_id}|{image}")
    }

    pub async fn get(&self, host_id: i64, image: &str) -> Option<PullTask> {
        self.tasks
            .lock()
            .await
            .get(&Self::key(host_id, image))
            .cloned()
    }

    /// 某主机的全部任务（在跑的在前，其次按开始时间倒序）
    pub async fn list_by_host(&self, host_id: i64) -> Vec<PullTask> {
        let mut out: Vec<PullTask> = self
            .tasks
            .lock()
            .await
            .values()
            .filter(|t| t.host_id == host_id)
            .cloned()
            .collect();
        out.sort_by(|a, b| {
            b.state
                .is_active()
                .cmp(&a.state.is_active())
                .then(b.started_at.cmp(&a.started_at))
        });
        out
    }

    /// 是否已存在同镜像的在跑任务（创建容器前用它判断「要不要等」）
    pub async fn active(&self, host_id: i64, image: &str) -> Option<PullTask> {
        self.get(host_id, image)
            .await
            .filter(|t| t.state.is_active())
    }

    /// 登记一个即将开始的任务。
    ///
    /// `Err(existing)` 表示同镜像已在拉取（调用方应直接复用而不是再起一路）；
    /// 若只是主机并发已满，返回 `Err` 且携带的是「占位」的已有任务，
    /// 调用方据此给出「该主机拉取任务过多」的提示。
    pub async fn try_begin(&self, host_id: i64, image: &str) -> Result<PullTask, PullTask> {
        let mut guard = self.tasks.lock().await;
        self.sweep_locked(&mut guard);

        if let Some(existing) = guard.get(&Self::key(host_id, image)) {
            if existing.state.is_active() {
                return Err(existing.clone());
            }
        }
        if let Some(busy) = guard
            .values()
            .filter(|t| t.host_id == host_id && t.state.is_active())
            .min_by_key(|t| t.started_at)
            .cloned()
        {
            let active = guard
                .values()
                .filter(|t| t.host_id == host_id && t.state.is_active())
                .count();
            if active >= MAX_ACTIVE_PER_HOST {
                return Err(busy);
            }
        }

        let task = PullTask {
            host_id,
            image: image.to_string(),
            state: PullState::Pending,
            message: "等待开始".into(),
            percent: None,
            downloaded: 0,
            total: 0,
            layers: Vec::new(),
            error: None,
            started_at: crate::db::now(),
            finished_at: None,
        };
        guard.insert(Self::key(host_id, image), task.clone());
        Ok(task)
    }

    /// 清掉过期的终态任务（在每次登记时顺带做，不必单开清理循环）
    fn sweep_locked(&self, guard: &mut HashMap<String, PullTask>) {
        let now = crate::db::now();
        let keep = KEEP_FINISHED.as_secs() as i64;
        guard.retain(|_, t| {
            if t.state.is_active() {
                // 在跑但开始太久的也清掉：Docker 侧多半已经断了
                return now - t.started_at < PULL_TIMEOUT.as_secs() as i64;
            }
            now - t.finished_at.unwrap_or(now) < keep
        });
    }

    async fn update<F>(&self, host_id: i64, image: &str, f: F)
    where
        F: FnOnce(&mut PullTask),
    {
        if let Some(t) = self.tasks.lock().await.get_mut(&Self::key(host_id, image)) {
            f(t);
        }
    }

    pub async fn finish_ok(&self, host_id: i64, image: &str, message: String) {
        let ts = crate::db::now();
        self.update(host_id, image, |t| {
            t.state = PullState::Done;
            t.message = message;
            t.percent = Some(100.0);
            t.error = None;
            t.finished_at = Some(ts);
        })
        .await;
    }

    pub async fn finish_err(&self, host_id: i64, image: &str, error: String) {
        let ts = crate::db::now();
        self.update(host_id, image, |t| {
            t.state = PullState::Failed;
            t.message = "拉取失败".into();
            t.error = Some(error);
            t.finished_at = Some(ts);
        })
        .await;
    }
}

/// 把镜像名规范化成 `repo:tag` 形式（补 latest），并校验字符集。
///
/// 与 `routes::images::normalize_image` 保持同一套规则：两处都要用，
/// 所以放在这里集中实现，避免「拉取时能过、创建时不能过」的口径分裂。
pub fn normalize_image(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("镜像名不能为空".into());
    }
    if trimmed.len() > 255
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || ".:/_-@".contains(c))
    {
        return Err("镜像名包含非法字符".into());
    }
    // 仅当「最后一段」不含冒号时才补 tag（避免误伤 registry:5000/foo 这类地址）
    let last_segment = trimmed.rsplit('/').next().unwrap_or("");
    if last_segment.contains(':') {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}:latest"))
    }
}

/// 拆出 `(tag, repo)`，容忍带端口的 registry。
pub fn split_tag(image: &str) -> (String, String) {
    match image.rsplit_once(':') {
        Some((repo, tag)) if !repo.is_empty() && !tag.contains('/') => {
            (tag.to_string(), repo.to_string())
        }
        _ => ("latest".to_string(), image.to_string()),
    }
}

/// 启动一个后台拉取任务：立即返回任务快照，实际拉取在 tokio 里跑。
///
/// 无论前端是否还连着，任务都会跑完 —— 这是本次修复的核心。
pub async fn spawn_pull(
    state: &AppState,
    host_id: i64,
    docker: bollard::Docker,
    image: String,
) -> Result<PullTask, String> {
    let task = state
        .pulls
        .try_begin(host_id, &image)
        .await
        .map_err(|existing| {
            if existing.image == image {
                "该镜像已在拉取中，请稍候".to_string()
            } else {
                format!("该集群同时进行的拉取任务过多（{}）", existing.image)
            }
        })?;

    let registry = state.pulls.clone();
    let image_for_task = image.clone();
    tokio::spawn(async move {
        run_pull(registry, docker, host_id, image_for_task).await;
    });

    Ok(task)
}

/// 真正的拉取循环（在后台任务里跑）。
async fn run_pull(
    registry: Arc<PullRegistry>,
    docker: bollard::Docker,
    host_id: i64,
    image: String,
) {
    let (tag, repo) = split_tag(&image);

    let work = async {
        let mut stream = docker.create_image(
            Some(CreateImageOptions {
                from_image: repo.clone(),
                tag: tag.clone(),
                ..Default::default()
            }),
            None,
            None,
        );

        while let Some(item) = stream.next().await {
            match item {
                Ok(chunk) => {
                    let status = chunk.status.clone().unwrap_or_default();
                    let (cur, total) = chunk
                        .progress_detail
                        .as_ref()
                        .map(|d| {
                            (
                                d.current.unwrap_or(0).max(0) as u64,
                                d.total.unwrap_or(0).max(0) as u64,
                            )
                        })
                        .unwrap_or((0, 0));

                    registry
                        .update(host_id, &image, |t| {
                            t.state = PullState::Pulling;
                            if !status.is_empty() {
                                t.message = status.clone();
                            }
                            if let Some(lid) = chunk.id.clone().filter(|s| !s.is_empty()) {
                                merge_layer(t, &lid, &status, cur, total);
                            }
                            recompute(t, &status);
                        })
                        .await;
                }
                Err(e) => {
                    registry
                        .finish_err(host_id, &image, human_pull_error(&e))
                        .await;
                    return;
                }
            }
        }
    };

    match tokio::time::timeout(PULL_TIMEOUT, work).await {
        Ok(()) => {
            registry
                .finish_ok(host_id, &image, format!("拉取完成：{image}"))
                .await
        }
        Err(_) => {
            registry
                .finish_err(
                    host_id,
                    &image,
                    format!("拉取超时（超过 {} 分钟）", PULL_TIMEOUT.as_secs() / 60),
                )
                .await
        }
    }
}

/// 合并一层进度。同一 id 覆盖、不同 id 追加。
fn merge_layer(t: &mut PullTask, id: &str, status: &str, cur: u64, total: u64) {
    match t.layers.iter_mut().find(|l| l.id == id) {
        Some(l) => {
            l.status = status.to_string();
            if total > 0 {
                // Downloading 的 current 是单调增的，但 Extract 阶段会从 0 重来；
                // 取已有值与新值的较大者，避免进度条原地回跳。
                l.current = cur.max(l.current);
                l.total = total.max(l.total);
            }
        }
        None => t.layers.push(PullLayer {
            id: id.to_string(),
            status: status.to_string(),
            current: cur,
            total,
        }),
    }
}

/// 由各层汇总总进度。
fn recompute(t: &mut PullTask, status: &str) {
    let sum_total: u64 = t.layers.iter().map(|l| l.total).sum();
    let sum_cur: u64 = t
        .layers
        .iter()
        .map(|l| {
            if l.total > 0 {
                l.current.min(l.total)
            } else {
                0
            }
        })
        .sum();
    t.total = sum_total;
    t.downloaded = sum_cur;
    if sum_total > 0 {
        t.percent = Some((sum_cur as f64 / sum_total as f64 * 100.0).clamp(0.0, 100.0));
    }
    // Docker 用 "Status: ..." 作为收尾事件；此时各层可能没有 progressDetail，
    // 直接给 100% 比停在 0% 更符合直觉。
    if status.starts_with("Status:") {
        t.percent = Some(100.0);
    }
}

/// 把 bollard 错误翻成可操作的提示。
///
/// Docker 拉取失败最常见的两类是 404（标签不存在）与 401（需要登录），
/// 原始信息形如 `DockerResponseServerError { status_code: 404, message: "pull access denied..." }`，
/// 原样抛给用户等于没说清楚该怎么办。
fn human_pull_error(e: &bollard::errors::Error) -> String {
    match e {
        bollard::errors::Error::DockerResponseServerError {
            status_code,
            message,
        } => match status_code {
            404 => format!("镜像或标签不存在：{message}"),
            401 | 403 => format!("无权拉取该镜像（可能需要先 docker login）：{message}"),
            500..=599 => format!("镜像仓库服务端错误：{message}"),
            _ => message.clone(),
        },
        other => other.to_string(),
    }
}

/// 确保镜像存在：不存在则同步拉完再返回。
///
/// 创建容器 / compose 部署都走这里，替代「把 Docker 的 No such image 直接抛给用户」。
/// 语义是「保证镜像可用」而不是「发起一个任务」，所以这里**等待**拉取结束 ——
/// 否则返回成功但容器创建立刻失败，用户更困惑。
pub async fn ensure_image(
    state: &AppState,
    docker: &bollard::Docker,
    host_id: i64,
    image: &str,
) -> Result<(), String> {
    // 本地已有就直接过（inspect 比 list 便宜且能精确匹配 tag）
    if docker.inspect_image(image).await.is_ok() {
        return Ok(());
    }

    let normalized = normalize_image(image)?;

    // 已有同镜像的后台拉取任务在跑：等它，而不是再起一路（Docker 会重复下载）
    if state.pulls.active(host_id, &normalized).await.is_some() {
        return wait_for_pull(state, host_id, &normalized).await;
    }

    let (tag, repo) = split_tag(&normalized);

    let mut stream = docker.create_image(
        Some(CreateImageOptions {
            from_image: repo,
            tag,
            ..Default::default()
        }),
        None,
        None,
    );

    let mut last_error: Option<String> = None;
    let work = async {
        while let Some(item) = stream.next().await {
            match item {
                Ok(chunk) => {
                    if let Some(err) = chunk.error {
                        last_error = Some(err);
                    }
                }
                Err(e) => {
                    last_error = Some(human_pull_error(&e));
                    return;
                }
            }
        }
    };

    match tokio::time::timeout(PULL_TIMEOUT, work).await {
        Ok(()) => match last_error {
            Some(e) => Err(format!("拉取镜像 {normalized} 失败：{e}")),
            // 流结束不代表镜像一定到位（部分仓库会静默失败），再确认一次
            None => match docker.inspect_image(&normalized).await {
                Ok(_) => Ok(()),
                Err(_) => match docker.inspect_image(image).await {
                    Ok(_) => Ok(()),
                    Err(e) => Err(format!(
                        "拉取镜像 {normalized} 后仍不可用：{}",
                        human_pull_error(&e)
                    )),
                },
            },
        },
        Err(_) => Err(format!(
            "拉取镜像 {normalized} 超时（超过 {} 分钟）",
            PULL_TIMEOUT.as_secs() / 60
        )),
    }
}

/// 等一个已在跑的后台拉取任务结束，把它当成同步的 `ensure_image`。
async fn wait_for_pull(state: &AppState, host_id: i64, image: &str) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + PULL_TIMEOUT;
    loop {
        match state.pulls.get(host_id, image).await {
            Some(t) if !t.state.is_active() => {
                return match t.state {
                    PullState::Done => Ok(()),
                    _ => Err(t.error.unwrap_or_else(|| format!("拉取镜像 {image} 失败"))),
                };
            }
            Some(_) => {}
            // 任务被清理掉了（超过保留期）：当作未知结果，交给后续 create 去报错
            None => return Ok(()),
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("等待镜像 {image} 拉取超时"));
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_tag_handles_registry_port() {
        assert_eq!(
            split_tag("registry:5000/foo/bar"),
            ("latest".to_string(), "registry:5000/foo/bar".to_string())
        );
        assert_eq!(
            split_tag("nginx:1.25"),
            ("1.25".to_string(), "nginx".to_string())
        );
        assert_eq!(
            split_tag("nginx"),
            ("latest".to_string(), "nginx".to_string())
        );
    }

    #[test]
    fn normalize_adds_latest_only_for_bare_last_segment() {
        assert_eq!(normalize_image("nginx").unwrap(), "nginx:latest");
        assert_eq!(normalize_image("nginx:1.25").unwrap(), "nginx:1.25");
        // 带端口的 registry 不能被误判成 tag
        assert_eq!(
            normalize_image("registry:5000/foo").unwrap(),
            "registry:5000/foo:latest"
        );
        assert!(normalize_image("").is_err());
        assert!(normalize_image("bad image!").is_err());
    }

    #[test]
    fn layer_progress_does_not_regress() {
        let mut t = PullTask {
            host_id: 1,
            image: "x".into(),
            state: PullState::Pulling,
            message: String::new(),
            percent: None,
            downloaded: 0,
            total: 0,
            layers: Vec::new(),
            error: None,
            started_at: 0,
            finished_at: None,
        };
        merge_layer(&mut t, "l1", "Downloading", 50, 100);
        recompute(&mut t, "Downloading");
        assert_eq!(t.percent, Some(50.0));

        // 模拟 Extract 阶段 current 从 0 重来：进度不应回退
        merge_layer(&mut t, "l1", "Extracting", 0, 100);
        recompute(&mut t, "Extracting");
        assert_eq!(t.layers.len(), 1, "同一层必须覆盖而不是追加");
        assert_eq!(t.layers[0].current, 50);
        assert_eq!(t.percent, Some(50.0));
    }

    #[test]
    fn status_event_completes_percent() {
        let mut t = PullTask {
            host_id: 1,
            image: "x".into(),
            state: PullState::Pulling,
            message: String::new(),
            percent: None,
            downloaded: 0,
            total: 0,
            layers: Vec::new(),
            error: None,
            started_at: 0,
            finished_at: None,
        };
        recompute(&mut t, "Status: Downloaded newer image for nginx:latest");
        assert_eq!(t.percent, Some(100.0));
    }

    #[tokio::test]
    async fn duplicate_pull_is_rejected_while_active() {
        let reg = PullRegistry::new();
        assert!(reg.try_begin(1, "nginx:latest").await.is_ok());
        assert!(
            reg.try_begin(1, "nginx:latest").await.is_err(),
            "同镜像在跑时应拒绝重复发起"
        );
    }

    #[tokio::test]
    async fn finished_task_reports_terminal_state() {
        let reg = PullRegistry::new();
        reg.try_begin(1, "redis:7").await.unwrap();
        reg.finish_ok(1, "redis:7", "ok".into()).await;
        let t = reg.get(1, "redis:7").await.unwrap();
        assert_eq!(t.state, PullState::Done);
        assert_eq!(t.percent, Some(100.0));
        assert!(t.finished_at.is_some());
        assert!(reg.active(1, "redis:7").await.is_none());
    }

    #[tokio::test]
    async fn failed_task_records_error() {
        let reg = PullRegistry::new();
        reg.try_begin(1, "bad:x").await.unwrap();
        reg.finish_err(1, "bad:x", "镜像或标签不存在".into()).await;
        let t = reg.get(1, "bad:x").await.unwrap();
        assert_eq!(t.state, PullState::Failed);
        assert!(t.error.unwrap().contains("不存在"));
    }
}
