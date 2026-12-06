//! 请求来源 IP 的任务内传递：中间件写入，审计日志读取。
//!
//! 审计日志需要记录操作来源，但 `record()` 被 30 多处调用，逐个透传 IP 会让
//! 签名膨胀且容易漏改。这里用 tokio task-local：中间件在进入下游前建立作用域，
//! 处理函数内部任意深度都能读到同一份 IP；未挂中间件（例如单元测试）时返回 None。

tokio::task_local! {
    static CLIENT_IP: Option<String>;
}

/// 在作用域内执行下游 future。
pub async fn scope<F>(ip: Option<String>, f: F) -> F::Output
where
    F: std::future::Future,
{
    CLIENT_IP.scope(ip, f).await
}

/// 读取当前请求的来源 IP。
pub fn current() -> Option<String> {
    CLIENT_IP.try_with(|v| v.clone()).ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ip_is_visible_inside_scope() {
        assert!(current().is_none(), "作用域外应为空");
        let got = scope(Some("10.1.2.3".into()), async { current() }).await;
        assert_eq!(got.as_deref(), Some("10.1.2.3"));
        assert!(current().is_none(), "作用域结束后不应残留");
    }
}
