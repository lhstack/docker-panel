//! 后台任务：指标采样、告警判定与通知、历史数据清理。

use std::time::Duration;

use bollard::container::{ListContainersOptions, StatsOptions};
use futures::StreamExt;

use crate::db::Host;
use crate::docker::stats::ContainerStats;
use crate::error::ApiResult;
use crate::state::AppState;

/// 启动后台任务：采样循环 + 清理循环。
pub fn spawn(state: AppState) {
    tokio::spawn(collector_loop(state.clone()));
    tokio::spawn(retention_loop(state));
}

async fn collector_loop(state: AppState) {
    // 启动后稍等，避免与迁移/初始化争抢
    tokio::time::sleep(Duration::from_secs(10)).await;
    loop {
        let interval = settings_i64(&state, "metrics_interval_s", 30)
            .await
            .clamp(5, 3600) as u64;
        let enabled = settings_i64(&state, "metrics_enabled", 1).await == 1;
        if enabled {
            match collect_all(&state).await {
                Ok(n) if n > 0 => tracing::debug!(samples = n, "指标采样完成"),
                Ok(_) => {}
                Err(e) => tracing::warn!(error = %e, "指标采样失败"),
            }
        }
        tokio::time::sleep(Duration::from_secs(interval)).await;
    }
}

async fn retention_loop(state: AppState) {
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
        let hours = settings_i64(&state, "metrics_retention_h", 72)
            .await
            .clamp(1, 8760);
        let cutoff = crate::db::now() - hours * 3600;
        match sqlx::query("DELETE FROM metrics WHERE created_at < ?")
            .bind(cutoff)
            .execute(&state.db)
            .await
        {
            Ok(r) if r.rows_affected() > 0 => {
                tracing::info!(deleted = r.rows_affected(), "清理历史指标");
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "清理历史指标失败"),
        }
        // 审计日志保留 90 天
        let audit_cutoff = crate::db::now() - 90 * 24 * 3600;
        let _ = sqlx::query("DELETE FROM audit_logs WHERE created_at < ?")
            .bind(audit_cutoff)
            .execute(&state.db)
            .await;
    }
}

/// 对所有启用主机采样一次，返回写入条数。
pub async fn collect_all(state: &AppState) -> anyhow::Result<usize> {
    let hosts = sqlx::query_as::<_, Host>("SELECT * FROM hosts WHERE enabled = 1")
        .fetch_all(&state.db)
        .await?;

    let mut written = 0usize;
    for host in hosts {
        match collect_host(state, &host).await {
            Ok(n) => written += n,
            Err(e) => tracing::debug!(host = %host.name, error = %e, "主机采样跳过"),
        }
    }
    Ok(written)
}

/// 采集指定主机（None 表示默认主机）一次。
pub async fn collect_once(state: &AppState, host_id: Option<i64>) -> ApiResult<usize> {
    let host = crate::docker::resolve_host(state, host_id).await?;
    let n = collect_host(state, &host)
        .await
        .map_err(|e| crate::error::ApiError::Internal(e.to_string()))?;
    Ok(n)
}

/// 对一个容器采样：取**两帧** stats 算 CPU 增量，并用 inspect 拿到容器内存限额。
///
/// 之前只取一帧（`one_shot: true`），Docker 在这种模式下 `precpu_stats` 为空，
/// CPU 永远是 0（真实集群上「集群列表 CPU 一直 0%」就是这个原因）。
/// 两帧之间必须有一点时间差，否则 system_cpu_usage 增量也可能为 0。
async fn sample_container(docker: &bollard::Docker, id: &str) -> Option<ContainerStats> {
    // 第一帧：拿到基线（同时用来等一个采样窗口）
    let mut stream = docker.stats(
        id,
        Some(StatsOptions {
            stream: true,
            one_shot: false,
        }),
    );
    let first = stream.next().await?.ok()?;
    let first_json = serde_json::to_value(&first).ok()?;

    // 等一个采样窗口，让 cpu/system 计数真实增长后再取第二帧。
    // 不要用 one-shot：它在很多场景（cgroup v2 + 低负载）返回的仍是同一时刻的快照。
    // 第二帧拿不到（引擎只回单帧 / 连接提前结束 / 2s 内无新帧）时
    // 不能直接丢弃整个样本：内存与网络数据在单帧里就是有效的，
    // 丢掉会让「集群 CPU/内存」整列空白。此时退化为单帧解析（CPU 用
    // 帧内 precpu_stats 差分，拿到 0 也是真实值）。
    let mut s = match tokio::time::timeout(std::time::Duration::from_secs(2), stream.next()).await {
        Ok(Some(Ok(second))) => {
            let second_json = serde_json::to_value(&second).ok()?;
            crate::docker::stats::parse_two_frames(&second_json, &first_json)
        }
        _ => crate::docker::stats::parse_value(&first_json),
    };

    // 内存百分比：Docker 的 memory_stats.limit 在未设限额时等于宿主机内存，
    // 于是 5MB 会被算成 0.1%，看起来像没加载。
    // 容器设了上限时改用「占上限的比例」，没设才回退到宿主机总量。
    if let Ok(inspect) = docker.inspect_container(id, None).await {
        let cfg = serde_json::to_value(inspect.host_config).unwrap_or_default();
        let limit = crate::docker::stats::container_mem_limit(&cfg);
        if limit > 0 {
            s.mem_limit = limit;
            s.mem_percent = if s.mem_usage <= limit {
                s.mem_usage as f64 / limit as f64 * 100.0
            } else {
                100.0
            };
        }
    }

    Some(s)
}

async fn collect_host(state: &AppState, host: &Host) -> anyhow::Result<usize> {
    let docker = crate::docker::client_for(state, host)
        .await
        .map_err(|e| anyhow::anyhow!("{e}"))?;

    let list = docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: false,
            ..Default::default()
        }))
        .await?;

    let info = docker.info().await?;
    let cpus = info.ncpu.unwrap_or(1).max(1) as f64;

    let mut stats: Vec<(String, ContainerStats)> = Vec::new();
    for c in list.iter() {
        let id = c.id.clone().unwrap_or_default();
        if id.is_empty() {
            continue;
        }
        if let Some(mut s) = sample_container(&docker, &id).await {
            // 统一归一化，保证存储、概览与告警口径一致
            crate::docker::stats::normalize(&mut s, cpus);
            stats.push((id, s));
        }
    }

    let all: Vec<ContainerStats> = stats.iter().map(|(_, s)| s.clone()).collect();
    let agg = crate::docker::stats::aggregate(&all);
    let cpu_percent = agg.cpu_percent.clamp(0.0, 100.0);

    // 主机维度内存口径：**已用 = 各容器真实用量之和**，**上限 = 宿主机总内存**。
    //
    // 不能沿用 aggregate 的「用量之和 / 各容器限额之和」：未设 `--memory` 的容器
    // 报告的 limit 就是宿主机内存，N 个容器相加会变成 N 倍宿主机内存，
    // 于是 5MB 占用被算成 0.1%（这正是「集群看不到内存使用」的成因）。
    let host_mem_total = info.mem_total.unwrap_or(0).max(0) as u64;
    let mem_used_bytes: u64 = all.iter().map(|s| s.mem_usage).sum();
    let (host_mem_limit, host_mem_percent) = crate::docker::stats::host_memory(
        mem_used_bytes,
        host_mem_total,
        agg.mem_limit,
        agg.mem_percent,
    );

    let ts = crate::db::now();
    let mut tx = state.db.begin().await?;

    sqlx::query(
        "INSERT INTO metrics (host_id, scope, target, cpu, mem, mem_limit, rx, tx, created_at)
         VALUES (?, 'host', '', ?, ?, ?, ?, ?, ?)",
    )
    .bind(host.id)
    .bind(cpu_percent)
    .bind(host_mem_percent)
    .bind(host_mem_limit)
    .bind(agg.net_rx as f64)
    .bind(agg.net_tx as f64)
    .bind(ts)
    .execute(&mut *tx)
    .await?;

    for (id, s) in &stats {
        let name = list
            .iter()
            .find(|c| c.id.as_deref() == Some(id.as_str()))
            .and_then(|c| c.names.as_ref().and_then(|n| n.first()))
            .map(|n| n.trim_start_matches('/').to_string())
            .unwrap_or_else(|| id.chars().take(12).collect());

        sqlx::query(
            "INSERT INTO metrics (host_id, scope, target, cpu, mem, mem_limit, rx, tx, created_at)
             VALUES (?, 'container', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(host.id)
        .bind(&name)
        .bind(s.cpu_percent)
        .bind(s.mem_percent)
        .bind(s.mem_limit as f64)
        .bind(s.net_rx as f64)
        .bind(s.net_tx as f64)
        .bind(ts)
        .execute(&mut *tx)
        .await?;
    }

    tx.commit().await?;

    // 采样后执行一次告警判定
    if settings_i64(state, "alert_enabled", 1).await == 1 {
        if let Err(e) = crate::alerts::evaluate_host(state, host, cpu_percent, &stats, &list).await
        {
            tracing::debug!(error = %e, "告警判定跳过");
        }
    }

    Ok(stats.len() + 1)
}

pub async fn settings_i64(state: &AppState, key: &str, default: i64) -> i64 {
    sqlx::query_scalar::<_, String>("SELECT value FROM settings WHERE key = ?")
        .bind(key)
        .fetch_optional(&state.db)
        .await
        .ok()
        .flatten()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}
