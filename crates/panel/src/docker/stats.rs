//! 容器资源占用解析。
//!
//! Docker 的 stats 载荷在 cgroup v1 / v2、Docker / Podman 之间字段差异较大，
//! bollard 的强类型结构对未知字段敏感（`deny_unknown_fields`），
//! 因此这里先降级为 `serde_json::Value` 再容错读取，避免不同引擎下解析失败。

use serde::Serialize;

#[derive(Debug, Clone, Default, Serialize)]
pub struct ContainerStats {
    /// CPU 使用率（按主机核数归一化后的百分比）
    pub cpu_percent: f64,
    pub mem_usage: u64,
    pub mem_limit: u64,
    /// 内存使用率（0-100）
    pub mem_percent: f64,
    pub net_rx: u64,
    pub net_tx: u64,
    pub blk_read: u64,
    pub blk_write: u64,
    pub pids: u64,
}

/// 从两帧 stats 计算容器资源占用。
///
/// 为什么必须两帧：Docker 的 `GET /containers/{id}/stats` 只有在**连续两帧**之间
/// 才有意义 —— CPU 占用是 `(cpu_total 增量) / (system_total 增量)`，
/// 而 `one-shot=true` 返回的单帧里 `precpu_stats` 要么全 0 要么直接缺失，
/// 算出来永远是 0（真实集群上表现为「CPU 一直 0.00%」）。
/// 内存也有同样问题：单帧的 `memory_stats.limit` 是**宿主机内存**（cgroup 未启用限额时），
/// 直接相除会得到 0.1% 这种看起来像没加载的数字。
///
/// 所以这里用两帧的差值计算，内存 limit 取容器自己的 `HostConfig.Memory`。
pub fn parse_two_frames(cur: &serde_json::Value, pre: &serde_json::Value) -> ContainerStats {
    let mut out = parse_value(cur);

    // ---------- CPU：用两帧差重算，覆盖 parse_value 的单帧结果 ----------
    let cur_total = num(cur, &["cpu_stats", "cpu_usage", "total_usage"]);
    let pre_total = num(pre, &["cpu_stats", "cpu_usage", "total_usage"]);
    let cur_sys = num(cur, &["cpu_stats", "system_cpu_usage"]);
    let pre_sys = num(pre, &["cpu_stats", "system_cpu_usage"]);

    let cpu_delta = cur_total.saturating_sub(pre_total) as f64;
    let sys_delta = cur_sys.saturating_sub(pre_sys) as f64;

    let online = cur
        .pointer("/cpu_stats/online_cpus")
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0)
        .or_else(|| {
            cur.pointer("/cpu_stats/cpu_usage/percpu_usage")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as u64)
        })
        .filter(|n| *n > 0)
        .unwrap_or(1) as f64;

    if sys_delta > 0.0 && cpu_delta > 0.0 {
        let v = cpu_delta / sys_delta * online * 100.0;
        if v.is_finite() {
            // 未归一化前上限是 online×100%，由调用方决定是否除以核数
            out.cpu_percent = v.clamp(0.0, 100.0 * online);
        }
    } else {
        out.cpu_percent = 0.0;
    }

    // ---------- 内存：limit 优先用容器限额，而不是宿主机总量 ----------
    let usage = num(cur, &["memory_stats", "usage"]);
    let cache = cur
        .pointer("/memory_stats/stats/total_inactive_file")
        .and_then(|v| v.as_u64())
        .or_else(|| {
            cur.pointer("/memory_stats/stats/inactive_file")
                .and_then(|v| v.as_u64())
        })
        .unwrap_or(0);
    let real_usage = usage.saturating_sub(cache);
    out.mem_usage = real_usage;

    let host_limit = num(cur, &["memory_stats", "limit"]);
    out.mem_limit = host_limit;
    if host_limit > 0 {
        out.mem_percent = real_usage as f64 / host_limit as f64 * 100.0;
    }

    out
}

/// 容器内存限额（`HostConfig.Memory`，0 表示不限制）。
/// 从 inspect/config 里取，用于把内存百分比换算成「占限额的比例」而不是「占宿主机内存的比例」。
pub fn container_mem_limit(host_config: &serde_json::Value) -> u64 {
    host_config
        .pointer("/HostConfig/Memory")
        .or_else(|| host_config.pointer("/Memory"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0)
}

/// 从 bollard 强类型 stats 解析。
pub fn parse(stats: &bollard::container::Stats) -> ContainerStats {
    match serde_json::to_value(stats) {
        Ok(v) => parse_value(&v),
        Err(_) => ContainerStats::default(),
    }
}

/// 从原始 JSON 解析，兼容各版本引擎。
pub fn parse_value(root: &serde_json::Value) -> ContainerStats {
    let mut out = ContainerStats::default();

    // ---------- CPU ----------
    let cur_total = num(root, &["cpu_stats", "cpu_usage", "total_usage"]);
    let pre_total = num(root, &["precpu_stats", "cpu_usage", "total_usage"]);
    let cur_sys = num(root, &["cpu_stats", "system_cpu_usage"]);
    let pre_sys = num(root, &["precpu_stats", "system_cpu_usage"]);

    let cpu_delta = cur_total.saturating_sub(pre_total) as f64;
    let sys_delta = cur_sys.saturating_sub(pre_sys) as f64;

    // 优先用 online_cpus，其次 percpu_usage 长度，最后回退 1
    let online = root
        .pointer("/cpu_stats/online_cpus")
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0)
        .or_else(|| {
            root.pointer("/cpu_stats/cpu_usage/percpu_usage")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as u64)
        })
        .filter(|n| *n > 0)
        .unwrap_or(1) as f64;

    if sys_delta > 0.0 && cpu_delta > 0.0 {
        let v = cpu_delta / sys_delta * online * 100.0;
        if v.is_finite() {
            out.cpu_percent = v.clamp(0.0, 100.0 * online);
        }
    }

    // ---------- 内存 ----------
    let usage = num(root, &["memory_stats", "usage"]);
    let limit = num(root, &["memory_stats", "limit"]);
    // cgroup v2 用 inactive_file，v1 用 total_inactive_file
    let cache = root
        .pointer("/memory_stats/stats/total_inactive_file")
        .and_then(|v| v.as_u64())
        .or_else(|| {
            root.pointer("/memory_stats/stats/inactive_file")
                .and_then(|v| v.as_u64())
        })
        .unwrap_or(0);

    let real_usage = usage.saturating_sub(cache);
    out.mem_usage = real_usage;
    out.mem_limit = limit;
    if limit > 0 && real_usage <= limit {
        out.mem_percent = real_usage as f64 / limit as f64 * 100.0;
    }

    out.pids = root
        .pointer("/pids_stats/current")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    // ---------- 网络 ----------
    if let Some(nets) = root.get("networks").and_then(|v| v.as_object()) {
        for n in nets.values() {
            out.net_rx += n.get("rx_bytes").and_then(|v| v.as_u64()).unwrap_or(0);
            out.net_tx += n.get("tx_bytes").and_then(|v| v.as_u64()).unwrap_or(0);
        }
    }

    // ---------- 块设备 IO ----------
    if let Some(entries) = root
        .pointer("/blkio_stats/io_service_bytes_recursive")
        .and_then(|v| v.as_array())
    {
        for e in entries {
            let op = e
                .get("op")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let value = e.get("value").and_then(|v| v.as_u64()).unwrap_or(0);
            match op.as_str() {
                "read" => out.blk_read += value,
                "write" => out.blk_write += value,
                _ => {}
            }
        }
    }

    out
}

/// 按 JSON 路径取值（缺失或类型不符时返回 0）
fn num(root: &serde_json::Value, path: &[&str]) -> u64 {
    let mut cur = root;
    for seg in path {
        match cur.get(*seg) {
            Some(next) => cur = next,
            None => return 0,
        }
    }
    cur.as_u64()
        .or_else(|| cur.as_f64().map(|f| f.max(0.0) as u64))
        .unwrap_or(0)
}

/// 将单核累计的 CPU 百分比按主机核数归一化到 0-100。
/// Docker 的 cpu_percent 是「所有核累加」的值，需要除以核数才是用户直觉上的占用率。
pub fn normalize(stats: &mut ContainerStats, cpus: f64) {
    if cpus > 0.0 {
        stats.cpu_percent = (stats.cpu_percent / cpus).clamp(0.0, 100.0);
    }
}

/// 主机维度的内存口径：**已用 = 各容器真实用量之和**，**上限 = 宿主机总内存**。
///
/// 不能直接把 `aggregate()` 的 `Σ用量 / Σ限额` 当成主机内存占用：
/// 未设 `--memory` 的容器报告的 limit 就是**宿主机总内存**，
/// 两个容器相加就变成两倍宿主机内存，5MB 占用会被算成 0.1%，
/// 界面上看起来像「根本没采到内存」。宿主机总量拿不到时才退回容器限额之和。
pub fn host_memory(
    used_bytes: u64,
    host_total: u64,
    fallback_limit: u64,
    fallback_pct: f64,
) -> (f64, f64) {
    if host_total > 0 {
        let pct = (used_bytes as f64 / host_total as f64 * 100.0).clamp(0.0, 100.0);
        (host_total as f64, pct)
    } else if fallback_limit > 0 {
        (fallback_limit as f64, fallback_pct)
    } else {
        (0.0, 0.0)
    }
}

/// 汇总多个容器指标（用于主机层面概览）
pub fn aggregate(list: &[ContainerStats]) -> ContainerStats {
    let mut acc = ContainerStats::default();
    for s in list {
        acc.cpu_percent += s.cpu_percent;
        acc.mem_usage += s.mem_usage;
        acc.mem_limit += s.mem_limit;
        acc.net_rx += s.net_rx;
        acc.net_tx += s.net_tx;
        acc.blk_read += s.blk_read;
        acc.blk_write += s.blk_write;
        acc.pids += s.pids;
    }
    if acc.mem_limit > 0 {
        acc.mem_percent = acc.mem_usage as f64 / acc.mem_limit as f64 * 100.0;
    }
    acc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_memory_uses_host_total_not_sum_of_container_limits() {
        // 两个未设限额的容器：各自 limit 都等于宿主机内存（8GB），
        // 合计 16GB。宿主机总量 8GB，实际用了 1GB → 应是 12.5%，不是 1GB/16GB。
        const GB: u64 = 1024 * 1024 * 1024;
        let (limit, pct) = host_memory(GB, 8 * GB, 16 * GB, 6.25);
        assert_eq!(limit, (8 * GB) as f64);
        assert!((pct - 12.5).abs() < 1e-9, "pct={pct}");
    }

    #[test]
    fn host_memory_falls_back_when_total_unknown() {
        let (limit, pct) = host_memory(100, 0, 1000, 10.0);
        assert_eq!(limit, 1000.0);
        assert_eq!(pct, 10.0);
        let (limit, pct) = host_memory(100, 0, 0, 0.0);
        assert_eq!((limit, pct), (0.0, 0.0));
    }

    #[test]
    fn host_memory_clamps_to_100() {
        const GB: u64 = 1024 * 1024 * 1024;
        let (_, pct) = host_memory(9 * GB, 8 * GB, 0, 0.0);
        assert_eq!(pct, 100.0);
    }

    #[test]
    fn cgroup_v2_stats() {
        let json = serde_json::json!({
            "cpu_stats": {
                "cpu_usage": { "total_usage": 2_000_000 },
                "system_cpu_usage": 20_000_000,
                "online_cpus": 4
            },
            "precpu_stats": {
                "cpu_usage": { "total_usage": 1_000_000 },
                "system_cpu_usage": 10_000_000
            },
            "memory_stats": {
                "usage": 300,
                "limit": 1000,
                "stats": { "inactive_file": 100 }
            },
            "networks": { "eth0": { "rx_bytes": 10, "tx_bytes": 20 } },
            "blkio_stats": {
                "io_service_bytes_recursive": [
                    { "op": "read", "value": 512 },
                    { "op": "Write", "value": 1024 }
                ]
            },
            "pids_stats": { "current": 7 }
        });
        let s = parse_value(&json);
        // 1_000_000 / 10_000_000 * 4 * 100 = 40%
        assert!((s.cpu_percent - 40.0).abs() < 0.01);
        assert_eq!(s.mem_usage, 200);
        assert_eq!(s.mem_limit, 1000);
        assert!((s.mem_percent - 20.0).abs() < 0.01);
        assert_eq!(s.net_rx, 10);
        assert_eq!(s.net_tx, 20);
        assert_eq!(s.blk_read, 512);
        assert_eq!(s.blk_write, 1024);
        assert_eq!(s.pids, 7);
    }

    #[test]
    fn cgroup_v1_stats() {
        let json = serde_json::json!({
            "cpu_stats": { "cpu_usage": { "total_usage": 0 }, "system_cpu_usage": 0 },
            "precpu_stats": { "cpu_usage": { "total_usage": 0 }, "system_cpu_usage": 0 },
            "memory_stats": {
                "usage": 500,
                "limit": 2000,
                "stats": { "total_inactive_file": 250 }
            }
        });
        let s = parse_value(&json);
        assert_eq!(s.mem_usage, 250);
        assert_eq!(s.cpu_percent, 0.0);
    }

    #[test]
    fn empty_is_zero() {
        let s = parse_value(&serde_json::json!({}));
        assert_eq!(s.cpu_percent, 0.0);
        assert_eq!(s.mem_usage, 0);
        assert_eq!(s.mem_percent, 0.0);
    }

    #[test]
    fn normalize_divides_by_cpu_count() {
        let mut s = ContainerStats {
            cpu_percent: 40.0,
            ..Default::default()
        };
        normalize(&mut s, 8.0);
        assert!((s.cpu_percent - 5.0).abs() < 0.001);
        // 非法核数时不应清零或 panic
        let mut t = ContainerStats {
            cpu_percent: 40.0,
            ..Default::default()
        };
        normalize(&mut t, 0.0);
        assert_eq!(t.cpu_percent, 40.0);
    }

    #[test]
    fn aggregate_sums() {
        let a = ContainerStats {
            cpu_percent: 10.0,
            mem_usage: 100,
            mem_limit: 1000,
            ..Default::default()
        };
        let b = ContainerStats {
            cpu_percent: 20.0,
            mem_usage: 50,
            mem_limit: 1000,
            ..Default::default()
        };
        let agg = aggregate(&[a, b]);
        assert_eq!(agg.cpu_percent, 30.0);
        assert_eq!(agg.mem_usage, 150);
        assert!((agg.mem_percent - 7.5).abs() < 0.001);
    }
}
