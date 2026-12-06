//! 登录失败限流（滑动窗口），用于阻断口令暴力破解。
//!
//! 设计取舍：
//! - 状态挂在 `AppState` 上而非全局静态：每个应用实例独立计数，测试之间、
//!   同进程多实例之间互不干扰，也能随实例一起释放。
//! - 以「用户名 + 来源 IP」为键：既防止针对单一账号的撞库，也不至于让
//!   同一出口 IP 的多个正常用户互相封锁。
//! - 全部只在内存中：重启即清零，对单实例部署足够，且不引入外部依赖。
//! - 成功登录立即清零，避免正常用户偶尔输错后持续受限。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// 统计窗口（秒）
pub const WINDOW_S: i64 = 300;
/// 窗口内允许的最大失败次数
pub const MAX_FAILURES: usize = 5;
/// 触发回收的键数量阈值，避免长期运行后无限增长
const GC_THRESHOLD: usize = 1024;

#[derive(Debug, Default)]
struct Bucket {
    /// 窗口内的失败时间戳（秒级，升序追加）
    failures: Vec<i64>,
}

impl Bucket {
    fn prune(&mut self, now: i64) {
        self.failures.retain(|t| now - *t < WINDOW_S);
    }
}

/// 限流器：由 `AppState` 持有，每个应用实例一份。
///
/// 内部用 `Arc` 包裹，`clone()` 共享同一份计数（`AppState` 会被大量克隆分发）。
#[derive(Debug, Default, Clone)]
pub struct RateLimiter {
    buckets: Arc<Mutex<HashMap<String, Bucket>>>,
}

/// 构造限流键。缺少来源 IP 时退化为仅按用户名计数（例如本地桌面模式）。
pub fn key(username: &str, ip: Option<&str>) -> String {
    let user = username.trim().to_lowercase();
    match ip {
        Some(ip) if !ip.is_empty() => format!("{user}@{ip}"),
        _ => user,
    }
}

impl RateLimiter {
    /// 当前是否已被限流。返回 `Err(剩余秒数)` 表示需要等待。
    pub fn check(&self, key: &str, now: i64) -> Result<(), i64> {
        let mut map = self.lock();
        let bucket = match map.get_mut(key) {
            Some(b) => b,
            None => return Ok(()),
        };
        bucket.prune(now);
        if bucket.failures.len() < MAX_FAILURES {
            return Ok(());
        }
        // 解锁时间 = 最早一次失败 + 窗口
        let oldest = bucket.failures.first().copied().unwrap_or(now);
        Err((oldest + WINDOW_S - now).max(1))
    }

    /// 记录一次失败，返回剩余可用次数（0 表示本次已触顶）。
    pub fn record_failure(&self, key: &str, now: i64) -> usize {
        let mut map = self.lock();
        // 顺带回收完全过期的键
        if map.len() > GC_THRESHOLD {
            map.retain(|_, b| {
                b.prune(now);
                !b.failures.is_empty()
            });
        }
        let bucket = map.entry(key.to_string()).or_default();
        bucket.prune(now);
        bucket.failures.push(now);
        MAX_FAILURES.saturating_sub(bucket.failures.len())
    }

    /// 登录成功后清零。
    pub fn reset(&self, key: &str) {
        self.lock().remove(key);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Bucket>> {
        // 计数逻辑不会在持锁时 panic；即便发生也不该让登录接口彻底不可用
        self.buckets.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_after_threshold_and_recovers_with_window() {
        let rl = RateLimiter::default();
        let k = key("alice", Some("192.0.2.10"));
        let t0 = 1_000_000i64;
        assert!(rl.check(&k, t0).is_ok());

        for i in 0..MAX_FAILURES as i64 {
            rl.record_failure(&k, t0 + i);
        }
        // 触顶后立刻应被拒绝，且提示需要等待
        let wait = rl.check(&k, t0 + 10).unwrap_err();
        assert!(wait > 0 && wait <= WINDOW_S, "剩余等待秒数异常: {wait}");

        // 窗口滑过后自动恢复
        assert!(rl.check(&k, t0 + WINDOW_S + 1).is_ok());
    }

    #[test]
    fn keys_are_isolated_per_user_and_ip() {
        let rl = RateLimiter::default();
        let a = key("bob", Some("198.51.100.1"));
        let b = key("bob", Some("198.51.100.2"));
        let c = key("carol", Some("198.51.100.1"));
        assert_ne!(a, b);
        assert_ne!(a, c);

        let t = 2_000_000i64;
        for i in 0..MAX_FAILURES as i64 {
            rl.record_failure(&a, t + i);
        }
        assert!(rl.check(&a, t + 10).is_err());
        assert!(rl.check(&b, t + 10).is_ok(), "其他 IP 不应被牵连");
        assert!(rl.check(&c, t + 10).is_ok(), "其他账号不应被牵连");
    }

    #[test]
    fn success_resets_counter() {
        let rl = RateLimiter::default();
        let k = key("dave", None);
        let t = 3_000_000i64;
        for i in 0..MAX_FAILURES as i64 {
            rl.record_failure(&k, t + i);
        }
        assert!(rl.check(&k, t + 10).is_err());
        rl.reset(&k);
        assert!(rl.check(&k, t + 10).is_ok());
    }

    #[test]
    fn instances_do_not_share_state() {
        let one = RateLimiter::default();
        let other = RateLimiter::default();
        let k = key("erin", Some("203.0.113.9"));
        let t = 4_000_000i64;
        for i in 0..MAX_FAILURES as i64 {
            one.record_failure(&k, t + i);
        }
        assert!(one.check(&k, t + 10).is_err());
        assert!(other.check(&k, t + 10).is_ok(), "实例之间必须隔离");
    }

    #[test]
    fn username_key_is_case_insensitive() {
        assert_eq!(key("Admin", None), key("admin", None));
    }

    #[test]
    fn record_failure_reports_remaining_attempts() {
        let rl = RateLimiter::default();
        let k = key("frank", None);
        let t = 5_000_000i64;
        assert_eq!(rl.record_failure(&k, t), MAX_FAILURES - 1);
        assert_eq!(rl.record_failure(&k, t + 1), MAX_FAILURES - 2);
        for i in 2..MAX_FAILURES as i64 {
            rl.record_failure(&k, t + i);
        }
        assert_eq!(rl.record_failure(&k, t + 99), 0, "触顶后剩余次数为 0");
    }
}
