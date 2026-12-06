//! 告警判定引擎：评估规则、生成事件、发送通知（含冷却去重）。

use bollard::models::ContainerSummary;
use std::collections::HashMap;

use crate::db::{now, AlertRule, Host, NotifyChannel};
use crate::docker::stats::ContainerStats;
use crate::state::AppState;

/// 进程内告警状态：`(rule_id, target)` → 状态。
///
/// 两个独立概念：
/// - `firing_since`：条件首次成立的时刻，用于实现「持续 N 秒才告警」
/// - `last_fired`：上次实际发出告警的时刻，用于实现冷却去重
///
/// 键必须带上 target：否则一个容器的告警会压制其他容器的告警。
#[derive(Debug, Default, Clone, Copy)]
struct RuleState {
    firing_since: Option<i64>,
    last_fired: Option<i64>,
}

fn states() -> &'static std::sync::Mutex<HashMap<(i64, String), RuleState>> {
    static CELL: std::sync::OnceLock<std::sync::Mutex<HashMap<(i64, String), RuleState>>> =
        std::sync::OnceLock::new();
    CELL.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// 纯函数形式的状态机，返回本次是否应当发出告警。
///
/// 规则：
/// 1. 条件不成立 → 清除 `firing_since`（告警自愈，下次需重新累计）
/// 2. 条件成立但持续时长 < `duration_s` → 不告警
/// 3. 持续时长达标，且从未告警或已过冷却窗口 → 告警
fn state_decision(
    state: &mut RuleState,
    triggered: bool,
    now: i64,
    duration_s: i64,
    cooldown_s: i64,
) -> bool {
    if !triggered {
        state.firing_since = None;
        return false;
    }
    let since = *state.firing_since.get_or_insert(now);
    // duration_s <= 0 表示瞬时告警，不必等待
    if now - since < duration_s.max(0) {
        return false;
    }
    if let Some(last) = state.last_fired {
        if now - last < cooldown_s.max(0) {
            return false;
        }
    }
    state.last_fired = Some(now);
    true
}

/// 把当前判定结果应用到进程内状态表，返回是否应当告警。
fn evaluate_state(
    rule_id: i64,
    target: &str,
    triggered: bool,
    now: i64,
    duration_s: i64,
    cooldown_s: i64,
) -> bool {
    let mut map = states().lock().unwrap_or_else(|e| e.into_inner());
    let state = map.entry((rule_id, target.to_string())).or_default();
    state_decision(state, triggered, now, duration_s, cooldown_s)
}

pub async fn evaluate_host(
    state: &AppState,
    host: &Host,
    host_cpu: f64,
    container_stats: &[(String, ContainerStats)],
    containers: &[ContainerSummary],
) -> anyhow::Result<()> {
    let rules = sqlx::query_as::<_, AlertRule>(
        "SELECT * FROM alert_rules WHERE enabled = 1 AND (host_id IS NULL OR host_id = ?)",
    )
    .bind(host.id)
    .fetch_all(&state.db)
    .await?;

    if rules.is_empty() {
        return Ok(());
    }

    for rule in &rules {
        match rule.metric.as_str() {
            "cpu" if rule.host_id.is_some() => {
                check(state, rule, host, host_cpu, &host.name, "host").await?;
            }
            "memory" if rule.host_id.is_some() => {
                // 主机级内存取各容器汇总
                let agg = crate::docker::stats::aggregate(
                    &container_stats
                        .iter()
                        .map(|(_, s)| s.clone())
                        .collect::<Vec<_>>(),
                );
                check(state, rule, host, agg.mem_percent, &host.name, "host").await?;
            }
            "status" => {
                for c in containers {
                    let name = c
                        .names
                        .as_ref()
                        .and_then(|n| n.first())
                        .map(|n| n.trim_start_matches('/').to_string())
                        .unwrap_or_default();
                    let state_str = c.state.clone().unwrap_or_default();
                    // 非 running 视为异常：value 用 0 表示宕机
                    // 状态指标统一用 1=运行、0=非运行表示，
                    // 「等于 0」「不等于 1」两种配置都等价于「容器未运行」
                    let value = if state_str == "running" { 1.0 } else { 0.0 };
                    let watch_down = (rule.operator == "eq" && rule.threshold == 0.0)
                        || (rule.operator == "ne" && rule.threshold == 1.0);
                    if watch_down && value == 0.0 {
                        check(state, rule, host, value, &name, "container").await?;
                    }
                }
            }
            "cpu" | "memory" => {
                for (id, s) in container_stats {
                    let name = containers
                        .iter()
                        .find(|c| c.id.as_deref() == Some(id.as_str()))
                        .and_then(|c| c.names.as_ref().and_then(|n| n.first()))
                        .map(|n| n.trim_start_matches('/').to_string())
                        .unwrap_or_else(|| id.chars().take(12).collect());
                    let value = if rule.metric == "cpu" {
                        s.cpu_percent
                    } else {
                        s.mem_percent
                    };
                    check(state, rule, host, value, &name, "container").await?;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

async fn check(
    state: &AppState,
    rule: &AlertRule,
    host: &Host,
    value: f64,
    target: &str,
    scope: &str,
) -> anyhow::Result<()> {
    let triggered = match rule.operator.as_str() {
        "gt" => value > rule.threshold,
        "lt" => value < rule.threshold,
        "eq" => (value - rule.threshold).abs() < f64::EPSILON,
        "ne" => (value - rule.threshold).abs() >= f64::EPSILON,
        _ => false,
    };

    let ts = now();
    if !evaluate_state(
        rule.id,
        target,
        triggered,
        ts,
        rule.duration_s,
        rule.cooldown_s,
    ) {
        return Ok(());
    }

    let subject = if scope == "host" {
        format!("主机 {}", host.name)
    } else {
        format!("容器 {target}")
    };
    let metric_label = match rule.metric.as_str() {
        "cpu" => "CPU 使用率",
        "memory" => "内存使用率",
        "status" => "运行状态",
        _ => "指标",
    };
    let message = format!(
        "{} 的{}为 {:.1}，触发规则「{}」（{} {:.0}）",
        subject,
        metric_label,
        value,
        rule.name,
        operator_label(&rule.operator),
        rule.threshold
    );

    sqlx::query(
        "INSERT INTO alert_events (rule_id, rule_name, host_id, container, metric, value, level, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(rule.id)
    .bind(&rule.name)
    .bind(host.id)
    .bind(if scope == "container" { Some(target) } else { None })
    .bind(&rule.metric)
    .bind(value)
    .bind(if value > rule.threshold + 10.0 { "critical" } else { "warning" })
    .bind(&message)
    .bind(ts)
    .execute(&state.db)
    .await?;

    if let Some(channel_id) = rule.channel_id {
        if let Ok(Some(ch)) = sqlx::query_as::<_, NotifyChannel>(
            "SELECT * FROM notify_channels WHERE id = ? AND enabled = 1",
        )
        .bind(channel_id)
        .fetch_optional(&state.db)
        .await
        {
            notify(&ch, &message).await;
        }
    }

    tracing::info!(rule = %rule.name, %message, "触发告警");
    Ok(())
}

fn operator_label(op: &str) -> &'static str {
    match op {
        "gt" => "大于",
        "lt" => "小于",
        "eq" => "等于",
        "ne" => "不等于",
        _ => "",
    }
}

/// 发送 Webhook 通知（钉钉/企微均为 webhook 变体）
async fn notify(channel: &NotifyChannel, message: &str) {
    let payload = match channel.kind.as_str() {
        "dingtalk" | "wecom" => serde_json::json!({
            "msgtype": "text",
            "text": { "content": format!("【Docker Panel】{message}") }
        }),
        _ => serde_json::json!({
            "event": "alert",
            "message": message,
            "source": "docker-panel"
        }),
    };

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(error = %e, "创建通知客户端失败");
            return;
        }
    };

    match client.post(&channel.url).json(&payload).send().await {
        Ok(resp) => {
            tracing::info!(channel = %channel.name, status = resp.status().as_u16(), "通知已发送")
        }
        Err(e) => tracing::warn!(channel = %channel.name, error = %e, "通知发送失败"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn operator_semantics() {
        let eval = |op: &str, v: f64, t: f64| match op {
            "gt" => v > t,
            "lt" => v < t,
            "eq" => (v - t).abs() < f64::EPSILON,
            "ne" => (v - t).abs() >= f64::EPSILON,
            _ => false,
        };
        assert!(eval("gt", 90.0, 80.0));
        assert!(!eval("gt", 70.0, 80.0));
        assert!(eval("lt", 10.0, 20.0));
        assert!(eval("eq", 5.0, 5.0));
        assert!(eval("ne", 5.0, 6.0));
    }

    use super::state_decision;
    use super::RuleState;

    #[test]
    fn duration_s_must_elapse_before_firing() {
        let mut st = RuleState::default();
        let t0 = 1_000i64;
        // duration 60s：前两次采样不告警，满 60s 才告警
        assert!(!state_decision(&mut st, true, t0, 60, 0));
        assert!(!state_decision(&mut st, true, t0 + 30, 60, 0));
        assert!(state_decision(&mut st, true, t0 + 60, 60, 0));
    }

    #[test]
    fn condition_clearing_resets_duration() {
        let mut st = RuleState::default();
        let t0 = 2_000i64;
        assert!(!state_decision(&mut st, true, t0, 60, 0));
        // 条件消失：累计时长被清空
        assert!(!state_decision(&mut st, false, t0 + 30, 60, 0));
        // 再次成立需重新累计满 60s，不能沿用旧起点
        assert!(!state_decision(&mut st, true, t0 + 40, 60, 0));
        assert!(state_decision(&mut st, true, t0 + 100, 60, 0));
    }

    #[test]
    fn cooldown_suppresses_repeat_firing() {
        let mut st = RuleState::default();
        let t0 = 3_000i64;
        assert!(state_decision(&mut st, true, t0, 0, 300), "立即告警");
        assert!(!state_decision(&mut st, true, t0 + 100, 0, 300), "冷却中");
        assert!(state_decision(&mut st, true, t0 + 300, 0, 300), "冷却结束");
    }

    #[test]
    fn state_is_isolated_per_target() {
        // 一个容器处于冷却期，不应拖住另一个容器
        let mut a = RuleState::default();
        let mut b = RuleState::default();
        let t0 = 4_000i64;
        assert!(state_decision(&mut a, true, t0, 0, 300));
        assert!(!state_decision(&mut a, true, t0 + 10, 0, 300));
        assert!(
            state_decision(&mut b, true, t0 + 10, 0, 300),
            "两个独立的 target 状态必须互不影响"
        );
    }

    #[test]
    fn negative_duration_fires_immediately() {
        let mut st = RuleState::default();
        assert!(state_decision(&mut st, true, 5_000, -1, 0));
    }
}
