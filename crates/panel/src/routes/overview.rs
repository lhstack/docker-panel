//! 概览：主机信息 + 容器统计 + 资源汇总，一次请求返回首页所需数据。

use axum::extract::{Query, State};
use axum::Json;
use bollard::container::{ListContainersOptions, StatsOptions};
use futures::StreamExt;
use serde::{Deserialize, Serialize};

use crate::auth::AuthUser;
use crate::db::MetricSample;
use crate::docker::stats::ContainerStats;
use crate::docker::ContainerDto;
use crate::error::ApiResult;
use crate::state::AppState;

#[derive(Debug, Deserialize)]
pub struct OverviewQuery {
    pub host_id: Option<i64>,
}

#[derive(Serialize)]
pub struct ContainerBrief {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub cpu: f64,
    pub mem: f64,
    pub mem_usage: u64,
    pub mem_limit: u64,
}

#[derive(Serialize)]
pub struct Overview {
    pub host: HostInfo,
    pub containers: Counts,
    pub images: i64,
    pub resources: Resources,
    pub top: Vec<ContainerBrief>,
    pub generated_at: i64,
}

#[derive(Serialize)]
pub struct HostInfo {
    pub id: i64,
    pub name: String,
    pub address: String,
    pub online: bool,
    pub server_version: Option<String>,
    pub operating_system: Option<String>,
    pub architecture: Option<String>,
    pub cpus: Option<i64>,
    pub mem_total: Option<i64>,
    pub driver: Option<String>,
}

#[derive(Serialize, Default)]
pub struct Counts {
    pub total: i64,
    pub running: i64,
    pub paused: i64,
    pub stopped: i64,
}

#[derive(Serialize, Default)]
pub struct Resources {
    pub cpu_percent: f64,
    pub mem_usage: u64,
    pub mem_limit: u64,
    pub mem_percent: f64,
    pub net_rx: u64,
    pub net_tx: u64,
    pub blk_read: u64,
    pub blk_write: u64,
}

pub async fn overview(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<OverviewQuery>,
) -> ApiResult<Json<Overview>> {
    let host = crate::docker::resolve_host(&state, q.host_id).await?;
    let docker = crate::docker::client_for(&state, &host).await?;

    let list = docker
        .list_containers(Some(ListContainersOptions::<String> {
            all: true,
            ..Default::default()
        }))
        .await?;

    let dtos: Vec<ContainerDto> = list.into_iter().map(ContainerDto::from_summary).collect();
    let mut counts = Counts {
        total: dtos.len() as i64,
        ..Default::default()
    };
    for c in &dtos {
        match c.state.as_str() {
            "running" => counts.running += 1,
            "paused" => counts.paused += 1,
            _ => counts.stopped += 1,
        }
    }

    // 只对运行中的容器采样（最多 12 个，避免串行过慢）
    let running: Vec<&ContainerDto> = dtos.iter().filter(|c| c.state == "running").collect();
    let mut stats_map: Vec<(String, ContainerStats)> = Vec::new();
    for c in running.iter().take(12) {
        let mut stream = docker.stats(
            &c.id,
            Some(StatsOptions {
                stream: false,
                one_shot: true,
            }),
        );
        if let Some(Ok(resp)) = stream.next().await {
            stats_map.push((c.id.clone(), crate::docker::stats::parse(&resp)));
        }
    }

    let all_stats: Vec<ContainerStats> = stats_map.iter().map(|(_, s)| s.clone()).collect();
    let agg = crate::docker::stats::aggregate(&all_stats);

    // CPU 需要按主机核数归一化到 0-100
    let info = docker.info().await.ok();
    let cpus = info.as_ref().and_then(|i| i.ncpu).unwrap_or(1).max(1) as f64;
    let cpu_percent = if cpus > 0.0 {
        (agg.cpu_percent / cpus).clamp(0.0, 100.0)
    } else {
        0.0
    };

    let mut top: Vec<ContainerBrief> = stats_map
        .iter()
        .filter_map(|(id, s)| {
            let c = dtos.iter().find(|c| &c.id == id)?;
            Some(ContainerBrief {
                id: c.id.clone(),
                name: c.name.clone(),
                image: c.image.clone(),
                state: c.state.clone(),
                status: c.status.clone(),
                cpu: (s.cpu_percent / cpus).clamp(0.0, 100.0),
                mem: s.mem_percent,
                mem_usage: s.mem_usage,
                mem_limit: s.mem_limit,
            })
        })
        .collect();
    top.sort_by(|a, b| {
        b.cpu
            .partial_cmp(&a.cpu)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    top.truncate(8);

    Ok(Json(Overview {
        host: HostInfo {
            id: host.id,
            name: host.name.clone(),
            address: host.address.clone(),
            online: info.is_some(),
            server_version: info.as_ref().and_then(|i| i.server_version.clone()),
            operating_system: info.as_ref().and_then(|i| i.operating_system.clone()),
            architecture: info.as_ref().and_then(|i| i.architecture.clone()),
            cpus: info.as_ref().and_then(|i| i.ncpu),
            mem_total: info.as_ref().and_then(|i| i.mem_total),
            driver: info.as_ref().and_then(|i| i.driver.clone()),
        },
        containers: counts,
        images: info.as_ref().and_then(|i| i.images).unwrap_or(0),
        resources: Resources {
            cpu_percent,
            mem_usage: agg.mem_usage,
            mem_limit: agg.mem_limit,
            mem_percent: agg.mem_percent,
            net_rx: agg.net_rx,
            net_tx: agg.net_tx,
            blk_read: agg.blk_read,
            blk_write: agg.blk_write,
        },
        top,
        generated_at: crate::db::now(),
    }))
}

#[derive(Debug, Deserialize)]
pub struct TrendQuery {
    pub host_id: Option<i64>,
    pub hours: Option<i64>,
}

#[derive(Serialize)]
pub struct TrendPoint {
    pub ts: i64,
    pub cpu: f64,
    pub mem: f64,
    pub rx: f64,
    pub tx: f64,
}

/// 历史趋势：来自后台采样任务写入的 metrics 表
pub async fn trend(
    State(state): State<AppState>,
    _user: AuthUser,
    Query(q): Query<TrendQuery>,
) -> ApiResult<Json<Vec<TrendPoint>>> {
    let host = crate::docker::resolve_host(&state, q.host_id).await?;
    let hours = q.hours.unwrap_or(1).clamp(1, 168);
    let since = crate::db::now() - hours * 3600;

    // 按时间桶聚合（每桶 1 分钟），避免返回过密数据
    let rows: Vec<MetricSample> = sqlx::query_as::<_, MetricSample>(
        "SELECT * FROM metrics
         WHERE host_id = ? AND scope = 'host' AND created_at >= ?
         ORDER BY created_at ASC",
    )
    .bind(host.id)
    .bind(since)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(downsample(rows, 120)))
}

fn downsample(rows: Vec<MetricSample>, buckets: usize) -> Vec<TrendPoint> {
    if rows.is_empty() {
        return Vec::new();
    }
    let chunk = (rows.len() as f64 / buckets as f64).ceil().max(1.0) as usize;
    rows.chunks(chunk)
        .map(|group| {
            let n = group.len() as f64;
            TrendPoint {
                ts: group.first().map(|r| r.created_at).unwrap_or(0),
                cpu: group.iter().map(|r| r.cpu).sum::<f64>() / n,
                mem: group.iter().map(|r| r.mem).sum::<f64>() / n,
                rx: group.iter().map(|r| r.rx).sum::<f64>() / n,
                tx: group.iter().map(|r| r.tx).sum::<f64>() / n,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(ts: i64, cpu: f64) -> MetricSample {
        MetricSample {
            id: 0,
            host_id: 1,
            scope: "host".into(),
            target: String::new(),
            cpu,
            mem: cpu,
            mem_limit: 100.0,
            rx: 0.0,
            tx: 0.0,
            created_at: ts,
        }
    }

    #[test]
    fn empty_trend() {
        assert!(downsample(vec![], 10).is_empty());
    }

    #[test]
    fn averages_buckets() {
        let rows = vec![
            sample(1, 10.0),
            sample(2, 20.0),
            sample(3, 30.0),
            sample(4, 40.0),
        ];
        let out = downsample(rows, 2);
        assert_eq!(out.len(), 2);
        assert!((out[0].cpu - 15.0).abs() < 0.001);
        assert!((out[1].cpu - 35.0).abs() < 0.001);
    }
}
