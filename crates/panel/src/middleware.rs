//! 请求来源 IP 中间件：写入 task-local 供审计日志使用。

use std::net::{IpAddr, SocketAddr};

use axum::extract::{ConnectInfo, Request, State};
use axum::middleware::Next;
use axum::response::Response;

use crate::client_ip;
use crate::state::AppState;

/// 把客户端 IP 绑定到当前请求的 task-local 作用域。
///
/// 需要在 `into_make_service_with_connect_info` 下运行才能拿到对端地址；
/// 单元测试直接 `oneshot` 时该值缺失，返回 None 即可（不影响业务）。
pub async fn capture_client_ip(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    let forwarded = header(req.headers(), "x-forwarded-for");
    let real_ip = header(req.headers(), "x-real-ip");

    let ip = resolve(state.config.trust_proxy, forwarded, real_ip, peer);
    client_ip::scope(ip, next.run(req)).await
}

fn header(headers: &axum::http::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

/// 解析客户端 IP。
///
/// - 仅在显式开启 `trust_proxy` 时才采信 `X-Forwarded-For` / `X-Real-IP`，
///   否则任意外部请求都能伪造来源，审计日志将失去意义。
/// - `X-Forwarded-For` 取最左侧（原始客户端）且必须能解析成合法 IP。
pub fn resolve(
    trust_proxy: bool,
    forwarded: Option<String>,
    real_ip: Option<String>,
    peer: Option<IpAddr>,
) -> Option<String> {
    let peer = peer.map(normalize);
    if trust_proxy {
        if let Some(raw) = forwarded {
            if let Some(ip) = raw
                .split(',')
                .next()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .and_then(|s| s.parse::<IpAddr>().ok())
            {
                return Some(normalize(ip));
            }
        }
        if let Some(ip) = real_ip.and_then(|s| s.trim().parse::<IpAddr>().ok()) {
            return Some(normalize(ip));
        }
    }
    peer
}

/// IPv4-mapped IPv6（::ffff:127.0.0.1）折叠为 IPv4，避免审计里出现两种写法。
fn normalize(ip: IpAddr) -> String {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4.to_string(),
            None => v6.to_string(),
        },
        v4 => v4.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn peer(s: &str) -> Option<IpAddr> {
        Some(s.parse().unwrap())
    }

    #[test]
    fn ignores_forwarded_headers_by_default() {
        let got = resolve(
            false,
            Some("1.2.3.4".into()),
            Some("5.6.7.8".into()),
            peer("192.0.2.9"),
        );
        assert_eq!(got.as_deref(), Some("192.0.2.9"));
    }

    #[test]
    fn trusts_forwarded_header_when_enabled() {
        let got = resolve(
            true,
            Some("203.0.113.7, 10.0.0.1".into()),
            None,
            peer("10.0.0.1"),
        );
        assert_eq!(got.as_deref(), Some("203.0.113.7"), "应取最左侧真实客户端");
    }

    #[test]
    fn malformed_forwarded_value_falls_back_to_peer() {
        let got = resolve(true, Some("not-an-ip".into()), None, peer("192.0.2.5"));
        assert_eq!(got.as_deref(), Some("192.0.2.5"));
        let got = resolve(true, Some("1.2.3.4".into()), None, peer("192.0.2.5"));
        assert_eq!(got.as_deref(), Some("1.2.3.4"));
    }

    #[test]
    fn ipv4_mapped_v6_is_normalized() {
        let got = resolve(false, None, None, peer("::ffff:127.0.0.1"));
        assert_eq!(got.as_deref(), Some("127.0.0.1"));
    }

    #[test]
    fn missing_peer_yields_none() {
        assert!(resolve(false, None, None, None).is_none());
    }
}
