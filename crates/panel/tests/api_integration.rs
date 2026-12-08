//! 端到端集成测试：通过真实 HTTP 请求覆盖鉴权、权限与主要资源链路。
//!
//! 采用内存 SQLite + 注入式配置，无需 Docker 守护进程；
//! 涉及 Docker 引擎的接口仅在 Mock 引擎可用时断言（默认跳过）。

use axum::body::Body;
use axum::http::{Request, StatusCode};
use panel::{Config, RunMode};
use serde_json::{json, Value};
use tower::ServiceExt;

struct TestApp {
    router: axum::Router,
}

async fn setup() -> TestApp {
    setup_with(|_| {}).await
}

/// 允许用例在初始化前覆写配置（例如关闭引导发现 / 指定引导地址）。
async fn setup_with(patch: impl FnOnce(&mut Config)) -> TestApp {
    let dir = std::env::temp_dir().join(format!("dp-test-{}", uuid_like()));
    std::fs::create_dir_all(&dir).unwrap();

    let mut config = Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
        secret: Some("test-secret-key-for-integration-tests".into()),
        static_dir: None,
        docker_host: None,
        log_level: "error".into(),
        token_ttl_hours: 1,
        mode: RunMode::Server,
        admin_password: Some("admin12345".into()),
        trust_proxy: false,
        fs_max_read_bytes: 32 * 1024 * 1024,
        fs_max_transfer_bytes: 64 * 1024 * 1024,
        fs_max_download_bytes: 4096 * 1024 * 1024,
        auto_discover: true,
        data_dir: dir,
    };
    patch(&mut config);

    let (_state, router) = panel::init(config).await.expect("初始化失败");
    TestApp { router }
}

fn uuid_like() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{nanos:x}")
}

impl TestApp {
    async fn call(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(path);
        if let Some(t) = token {
            builder = builder.header("authorization", format!("Bearer {t}"));
        }
        let req = match body {
            Some(b) => builder
                .header("content-type", "application/json")
                .body(Body::from(b.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        };
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    async fn login(&self, username: &str, password: &str) -> Option<String> {
        let (status, body) = self
            .call(
                "POST",
                "/api/auth/login",
                None,
                Some(json!({ "username": username, "password": password })),
            )
            .await;
        if status != StatusCode::OK {
            return None;
        }
        body["token"].as_str().map(|s| s.to_string())
    }
}

#[tokio::test]
async fn health_endpoint_is_public() {
    let app = setup().await;
    let (status, body) = app.call("GET", "/api/health", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok");
    assert_eq!(body["db"], true);
}

#[tokio::test]
async fn protected_routes_require_token() {
    let app = setup().await;
    for path in ["/api/containers", "/api/images", "/api/hosts", "/api/users"] {
        let (status, _) = app.call("GET", path, None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} 应要求鉴权");
    }
}

#[tokio::test]
async fn invalid_token_is_rejected() {
    let app = setup().await;
    let (status, _) = app
        .call("GET", "/api/auth/me", Some("not-a-jwt"), None)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_with_wrong_password_fails() {
    let app = setup().await;
    assert!(app.login("admin", "wrong-password").await.is_none());
    let (status, body) = app
        .call(
            "POST",
            "/api/auth/login",
            None,
            Some(json!({ "username": "nobody", "password": "whatever" })),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"]["code"], "unauthorized");
}

#[tokio::test]
async fn seeded_admin_can_login_and_read_profile() {
    let app = setup().await;
    let token = app
        .login("admin", "admin12345")
        .await
        .expect("管理员登录失败");

    let (status, me) = app.call("GET", "/api/auth/me", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["username"], "admin");
    assert_eq!(me["role"], "admin");
    // 密码哈希绝不能出现在响应里
    assert!(me.get("password_hash").is_none());
}

#[tokio::test]
async fn default_host_is_seeded() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.unwrap();
    let (status, hosts) = app.call("GET", "/api/hosts", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
    let arr = hosts.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["is_default"], 1);
    assert_eq!(arr[0]["kind"], "unix");
}

#[tokio::test]
async fn viewer_role_cannot_perform_writes() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    // 创建只读用户
    let (status, created) = app
        .call(
            "POST",
            "/api/users",
            Some(&admin),
            Some(json!({
                "username": "viewer1",
                "password": "viewer12345",
                "role": "viewer"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "创建用户失败: {created}");

    let viewer = app.login("viewer1", "viewer12345").await.unwrap();

    // 只读用户可以看列表
    let (status, _) = app.call("GET", "/api/hosts", Some(&viewer), None).await;
    assert_eq!(status, StatusCode::OK);

    // 但不能改主机、建用户、改设置
    let cases = [
        ("PUT", "/api/hosts/1", json!({ "name": "hacked" })),
        (
            "POST",
            "/api/users",
            json!({ "username": "x1", "password": "xxxxxxxx", "role": "admin" }),
        ),
        (
            "PUT",
            "/api/settings",
            json!({ "values": { "site_name": "hacked" } }),
        ),
    ];
    for (method, path, body) in cases {
        let (status, _) = app.call(method, path, Some(&viewer), Some(body)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path} 应被拒绝");
    }
}

#[tokio::test]
async fn admin_cannot_delete_self() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app.call("DELETE", "/api/users/1", Some(&admin), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("当前登录账号"));
}

#[tokio::test]
async fn password_change_validates_old_password() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, _) = app
        .call(
            "POST",
            "/api/auth/password",
            Some(&admin),
            Some(json!({ "old_password": "wrong", "new_password": "newpass12345" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = app
        .call(
            "POST",
            "/api/auth/password",
            Some(&admin),
            Some(json!({ "old_password": "admin12345", "new_password": "short" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "过短密码应被拒绝");

    let (status, _) = app
        .call(
            "POST",
            "/api/auth/password",
            Some(&admin),
            Some(json!({ "old_password": "admin12345", "new_password": "NewSecure123" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    assert!(
        app.login("admin", "admin12345").await.is_none(),
        "旧密码应失效"
    );
    assert!(
        app.login("admin", "NewSecure123").await.is_some(),
        "新密码应生效"
    );
}

#[tokio::test]
async fn settings_whitelist_blocks_unknown_keys() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "evil_key": "x" } })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "metrics_interval_s": "1" } })),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "超出范围的采样间隔应被拒绝"
    );

    let (status, body) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "site_name": "测试面板" } })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["site_name"], "测试面板");
}

#[tokio::test]
async fn alert_rule_validation() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    // 指标非法
    let (status, _) = app
        .call(
            "POST",
            "/api/alerts/rules",
            Some(&admin),
            Some(json!({ "name": "bad", "metric": "disk", "threshold": 50 })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 阈值越界
    let (status, _) = app
        .call(
            "POST",
            "/api/alerts/rules",
            Some(&admin),
            Some(json!({ "name": "bad", "metric": "cpu", "threshold": 150 })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // 正常创建
    let (status, rule) = app
        .call(
            "POST",
            "/api/alerts/rules",
            Some(&admin),
            Some(json!({
                "name": "CPU 告警",
                "metric": "cpu",
                "operator": "gt",
                "threshold": 80,
                "cooldown_s": 60
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rule["metric"], "cpu");

    let (status, list) = app
        .call("GET", "/api/alerts/rules", Some(&admin), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn host_validation_rejects_bad_address() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, _) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({ "name": "bad", "kind": "tcp", "address": "没有端口" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({ "name": "bad", "kind": "ftp", "address": "1.2.3.4:21" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, host) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({ "name": "远程", "kind": "tcp", "address": "10.0.0.5:2375" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(host["address"], "10.0.0.5:2375");
}

#[tokio::test]
async fn audit_log_records_login_events() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    // 一次失败登录
    let _ = app.login("admin", "bad-password").await;

    let (status, page) = app
        .call("GET", "/api/audit?page=1&page_size=50", Some(&admin), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let items = page["items"].as_array().unwrap();
    assert!(!items.is_empty(), "应记录登录审计");
    assert!(items.iter().any(|i| i["action"] == "auth.login"));
    assert!(items.iter().any(|i| i["status"] == "denied"));
    assert!(page["total"].as_i64().unwrap() >= 2);
}

#[tokio::test]
async fn audit_pagination_query_parses() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    // 显式覆盖历史 bug：query string 的 i64 解析
    let (status, page) = app
        .call(
            "GET",
            "/api/audit?page=1&page_size=5&keyword=auth",
            Some(&admin),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["page"], 1);
    assert_eq!(page["page_size"], 5);
}

#[tokio::test]
async fn container_create_rejects_empty_image() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, _) = app
        .call(
            "POST",
            "/api/containers?host_id=1",
            Some(&admin),
            Some(json!({ "image": "  " })),
        )
        .await;
    // 空镜像应先被校验拦截
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn unknown_route_returns_404_or_index() {
    let app = setup().await;
    // 未构建前端时应是 404；构建后是 SPA 回退的 index.html
    let res = app
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/some/deep/path")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(res.status() == StatusCode::OK || res.status() == StatusCode::NOT_FOUND);
}

/// 未知的 /api 路径不能回退到 SPA 的 index.html：
/// 前端 fetch 拿到 HTML 会解析失败，报出一个莫名的 invalid_json。
#[tokio::test]
async fn unknown_api_route_returns_json_404() {
    let app = setup().await;
    for path in ["/api/nonexistent", "/api/foo/bar", "/api"] {
        let res = app
            .router
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND, "{path} 应返回 404");
        let ctype = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_string();
        assert!(ctype.starts_with("application/json"), "{path} 应为 JSON");
        let bytes = axum::body::to_bytes(res.into_body(), 64 * 1024)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).expect("应为合法 JSON");
        assert_eq!(v["error"]["code"], "not_found");
    }
}

// ---------- 以下为回归测试：覆盖本轮修复的缺陷 ----------

#[tokio::test]
async fn login_is_rate_limited_after_repeated_failures() {
    let app = setup().await;
    // 连续错误密码，应对同一「账号+IP」触发限流
    for _ in 0..5 {
        let (status, _) = app
            .call(
                "POST",
                "/api/auth/login",
                None,
                Some(json!({ "username": "admin", "password": "definitely-wrong" })),
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    // 第 6 次即便密码正确也应被限流拦截，说明计数生效
    let (status, body) = app
        .call(
            "POST",
            "/api/auth/login",
            None,
            Some(json!({ "username": "admin", "password": "admin12345" })),
        )
        .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "应触发登录限流");
    assert_eq!(body["error"]["code"], "too_many_requests");
}

#[tokio::test]
async fn successful_login_resets_rate_limit() {
    let app = setup().await;
    // 先失败两次（未达阈值）
    for _ in 0..2 {
        app.call(
            "POST",
            "/api/auth/login",
            None,
            Some(json!({ "username": "admin", "password": "wrong" })),
        )
        .await;
    }
    // 成功登录应清零计数
    assert!(app.login("admin", "admin12345").await.is_some());
    // 再失败 4 次不应立刻被限流（因为计数已重置，4 < 5）
    for _ in 0..4 {
        let (status, _) = app
            .call(
                "POST",
                "/api/auth/login",
                None,
                Some(json!({ "username": "admin", "password": "wrong" })),
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "未达阈值不应限流");
    }
}

#[tokio::test]
async fn disabling_default_host_is_rejected_without_persisting() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    // 先新建一台非默认主机，使「默认主机不可禁用」这条规则可验证
    let (status, _second) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({ "name": "备用集群", "kind": "tcp", "address": "127.0.0.1:2375" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // 试图禁用默认主机：应被拒绝
    let (status, body) = app
        .call(
            "PUT",
            "/api/hosts/1",
            Some(&admin),
            Some(json!({ "enabled": false })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "应拒绝禁用默认集群");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("默认集群"));

    // 关键：失败后该主机必须仍处于启用且仍是默认，说明校验发生在写库之前
    let (status, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    let first = hosts
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["id"] == 1)
        .expect("默认集群应存在");
    assert_eq!(first["enabled"], 1, "被拒绝的更新不应落库");
    assert_eq!(first["is_default"], 1, "默认标记不应被清掉");

    // 非法地址同样不应落库
    let (status, _) = app
        .call(
            "PUT",
            "/api/hosts/1",
            Some(&admin),
            Some(json!({ "address": "缺少端口", "kind": "tcp" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    let first = hosts
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["id"] == 1)
        .unwrap();
    assert_eq!(first["kind"], "unix", "非法更新不应改变原有配置");
}

#[tokio::test]
async fn creating_disabled_default_host_is_rejected() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, _) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({
                "name": "矛盾主机",
                "kind": "tcp",
                "address": "127.0.0.1:2375",
                "enabled": false,
                "is_default": true
            })),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "禁用的主机不能同时是默认主机"
    );
}

#[tokio::test]
async fn docker_timeout_setting_is_validated() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "docker_timeout_s": "1" } })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "超时过小应被拒绝");

    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "docker_timeout_s": "abc" } })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "非数字应被拒绝");

    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&admin),
            Some(json!({ "values": { "docker_timeout_s": "120" } })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "合法超时应被接受");
}

#[tokio::test]
async fn alert_rule_accepts_duration_field() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, rule) = app
        .call(
            "POST",
            "/api/alerts/rules",
            Some(&admin),
            Some(json!({
                "name": "持续高负载",
                "metric": "memory",
                "operator": "gt",
                "threshold": 90,
                "duration_s": 120,
                "cooldown_s": 600
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    // 持续时间必须真正持久化，否则规则形同「瞬时告警」
    assert_eq!(rule["duration_s"], 120);
    assert_eq!(rule["cooldown_s"], 600);
}

// ---------- 多集群：集群是 SQLite 里的一等公民 ----------

/// 集群列表应返回活跃度与最近采样汇总，供上层集群管理页直接使用。
#[tokio::test]
async fn cluster_list_reports_status_and_metrics_fields() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    let first = &hosts.as_array().unwrap()[0];
    // 这些字段是集群管理页（监控概览）的契约，缺失会导致前端无法渲染
    for key in [
        "online",
        "containers",
        "containers_running",
        "images",
        "cpu",
        "mem",
        "last_sample_at",
        "tags",
        "last_seen_at",
        "last_error",
        "server_version",
    ] {
        assert!(first.get(key).is_some(), "集群列表缺少字段 {key}");
    }
}

/// 集群可以增、改、删，全部通过 SQLite 持久化，不依赖任何环境变量。
#[tokio::test]
async fn cluster_crud_is_fully_dynamic() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    // 新增远程集群（带标签）
    let (status, created) = app
        .call(
            "POST",
            "/api/hosts",
            Some(&admin),
            Some(json!({
                "name": "生产集群",
                "kind": "tcp",
                "address": "10.0.0.9:2376",
                "tags": "prod, 北京 ,prod",
                "remark": "线上"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "创建集群失败: {created}");
    let id = created["id"].as_i64().unwrap();
    assert_eq!(created["tags"], "prod,北京", "标签应去重去空白");

    // 修改连接信息与启停
    let (status, updated) = app
        .call(
            "PUT",
            &format!("/api/hosts/{id}"),
            Some(&admin),
            Some(json!({ "address": "10.0.0.10:2376", "enabled": false, "tags": "staging" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "更新集群失败: {updated}");
    assert_eq!(updated["address"], "10.0.0.10:2376");
    assert_eq!(updated["enabled"], 0);
    assert_eq!(updated["tags"], "staging");

    // 重新启用并设为默认：默认标记必须互斥
    let (status, _) = app
        .call(
            "PUT",
            &format!("/api/hosts/{id}"),
            Some(&admin),
            Some(json!({ "enabled": true, "is_default": true })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    let defaults: Vec<&Value> = hosts
        .as_array()
        .unwrap()
        .iter()
        .filter(|h| h["is_default"] == 1)
        .collect();
    assert_eq!(defaults.len(), 1, "同时只能有一个默认集群");
    assert_eq!(defaults[0]["id"].as_i64().unwrap(), id);

    // 删除后列表里不应再出现
    let (status, _) = app
        .call("DELETE", &format!("/api/hosts/{id}"), Some(&admin), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    assert!(
        !hosts
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["id"].as_i64() == Some(id)),
        "删除后不应残留"
    );
}

/// 集群是用户维护的资源：允许删到 0 台，删空后依赖集群的接口给出明确错误。
#[tokio::test]
async fn clusters_can_be_deleted_to_zero_with_clear_error() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    let id = hosts.as_array().unwrap()[0]["id"].as_i64().unwrap();

    let (status, _) = app
        .call("DELETE", &format!("/api/hosts/{id}"), Some(&admin), None)
        .await;
    assert_eq!(status, StatusCode::OK, "应允许删除最后一台集群");

    let (status, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(hosts.as_array().unwrap().is_empty(), "集群列表应为空");

    // 没有集群时不能偷偷回退到本机 socket：必须明确告诉用户去添加集群
    let (status, body) = app.call("GET", "/api/containers", Some(&admin), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        body["error"]["message"].as_str().unwrap().contains("集群"),
        "错误信息应引导用户添加集群: {body}"
    );
}

/// 关闭引导发现后，空库启动应当没有任何集群，验证「集群定义不来自环境变量」。
#[tokio::test]
async fn no_cluster_is_invented_when_discovery_disabled() {
    let app = setup_with(|c| {
        c.docker_host = Some("10.9.9.9:2375".into());
        c.auto_discover = false;
    })
    .await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        hosts.as_array().unwrap().is_empty(),
        "关闭引导发现后不应由环境变量造出集群: {hosts}"
    );
}

/// 集群可以删到 0 台，这是合法状态；重启（再次 init 同一个库）不得把引导集群插回来，
/// 也不得把内部标记外泄到 /api/settings。
#[tokio::test]
async fn deleting_all_clusters_survives_restart() {
    let dir = std::env::temp_dir().join(format!("dp-test-restart-{}", uuid_like()));
    std::fs::create_dir_all(&dir).unwrap();

    let make_config = || Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
        secret: Some("test-secret-key-for-integration-tests".into()),
        static_dir: None,
        docker_host: Some("10.9.9.9:2375".into()),
        log_level: "error".into(),
        token_ttl_hours: 1,
        mode: RunMode::Server,
        admin_password: Some("admin12345".into()),
        trust_proxy: false,
        fs_max_read_bytes: 32 * 1024 * 1024,
        fs_max_transfer_bytes: 64 * 1024 * 1024,
        fs_max_download_bytes: 4096 * 1024 * 1024,
        auto_discover: true,
        data_dir: dir.clone(),
    };

    let (_state, router) = panel::init(make_config()).await.expect("首次初始化失败");
    let app = TestApp { router };
    let admin = app.login("admin", "admin12345").await.unwrap();

    // 内部标记只能用下划线私有键保存，不得出现在设置接口里
    let (_, settings) = app.call("GET", "/api/settings", Some(&admin), None).await;
    assert!(
        !settings
            .as_object()
            .unwrap()
            .keys()
            .any(|k| k.starts_with('_')),
        "内部标记不应暴露给客户端: {settings}"
    );

    // 删空集群（合法）
    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    for h in hosts.as_array().unwrap() {
        let id = h["id"].as_i64().unwrap();
        let (status, _) = app
            .call("DELETE", &format!("/api/hosts/{id}"), Some(&admin), None)
            .await;
        assert_eq!(status, StatusCode::OK);
    }

    // 模拟重启：同一个数据库、同样的引导参数再初始化一次
    let (_state2, router2) = panel::init(make_config()).await.expect("重启初始化失败");
    let app2 = TestApp { router: router2 };
    let admin2 = app2.login("admin", "admin12345").await.unwrap();
    let (_, hosts) = app2.call("GET", "/api/hosts", Some(&admin2), None).await;
    assert!(
        hosts.as_array().unwrap().is_empty(),
        "管理员删除的集群不应在重启后被引导逻辑重新创建: {hosts}"
    );
}

/// 引导地址只在首次启动写入一条记录，之后界面上的修改不会被重启覆盖。
#[tokio::test]
async fn bootstrap_host_is_only_a_first_run_seed() {
    let app = setup_with(|c| c.docker_host = Some("10.9.9.9:2375".into())).await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    let arr = hosts.as_array().unwrap();
    assert_eq!(arr.len(), 1, "首次启动应只有一条引导集群");
    assert_eq!(arr[0]["address"], "10.9.9.9:2375");
    assert_eq!(arr[0]["is_default"], 1);

    // 用户改名改地址后，记录仍然是用户的那一条
    let id = arr[0]["id"].as_i64().unwrap();
    let (status, _) = app
        .call(
            "PUT",
            &format!("/api/hosts/{id}"),
            Some(&admin),
            Some(json!({ "name": "改过名的集群", "address": "10.9.9.10:2375" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, hosts) = app.call("GET", "/api/hosts", Some(&admin), None).await;
    let arr = hosts.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["name"], "改过名的集群");
    assert_eq!(arr[0]["address"], "10.9.9.10:2375");
}

/// 集群重名应返回 409，而不是静默覆盖或 500。
#[tokio::test]
async fn duplicate_cluster_name_is_conflict() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let body = json!({ "name": "重名集群", "kind": "tcp", "address": "10.1.1.1:2375" });
    let (status, _) = app
        .call("POST", "/api/hosts", Some(&admin), Some(body.clone()))
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = app
        .call("POST", "/api/hosts", Some(&admin), Some(body))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

// ---------- compose：纯校验路径不触碰 Docker，可在无守护进程环境验证 ----------

const COMPOSE_OK: &str = r#"
name: demo
services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: secret
  web:
    image: nginx:1.25-alpine
    depends_on: [db]
    ports:
      - "8080:80"
"#;

/// compose 校验接口应返回按依赖排序的服务列表，且不产生任何副作用。
#[tokio::test]
async fn compose_validate_reports_ordered_services() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call(
            "POST",
            "/api/compose/validate",
            Some(&admin),
            Some(json!({ "yaml": COMPOSE_OK })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["project"], "demo");
    let services = body["services"].as_array().unwrap();
    assert_eq!(services.len(), 2);
    assert_eq!(services[0]["name"], "db", "依赖应排在前面: {body}");
    assert_eq!(services[1]["name"], "web");
    assert_eq!(services[1]["container_name"], "demo-web-1");
}

/// compose 里的 build 必须给出可读错误，而不是静默忽略。
#[tokio::test]
async fn compose_validate_rejects_build_with_readable_error() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call(
            "POST",
            "/api/compose/validate",
            Some(&admin),
            Some(json!({ "yaml": "services:\n  web:\n    build: .\n" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let msg = body["error"]["message"].as_str().unwrap_or_default();
    assert!(msg.contains("build"), "错误信息应提到 build: {msg}");
}

/// 循环依赖同样要给出明确错误。
#[tokio::test]
async fn compose_validate_rejects_cycle() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let yaml = "services:\n  a:\n    image: busybox\n    depends_on: [b]\n  b:\n    image: busybox\n    depends_on: [a]\n";
    let (status, body) = app
        .call(
            "POST",
            "/api/compose/validate",
            Some(&admin),
            Some(json!({ "yaml": yaml })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let msg = body["error"]["message"].as_str().unwrap_or_default();
    assert!(msg.contains("循环"), "应提示循环依赖: {msg}");
}

/// 校验接口需要登录，且 viewer 可以校验（只读，不 require_operate）。
#[tokio::test]
async fn compose_validate_requires_auth() {
    let app = setup().await;
    let (status, _) = app
        .call(
            "POST",
            "/api/compose/validate",
            None,
            Some(json!({ "yaml": COMPOSE_OK })),
        )
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

// ---------- 网络：CIDR / 网关参数校验（在任何 Docker 调用之前完成） ----------

#[tokio::test]
async fn network_create_rejects_invalid_subnet() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call(
            "POST",
            "/api/networks",
            Some(&admin),
            Some(json!({ "name": "bad-net", "subnet": "172.28.0.0/99" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("子网"));
}

#[tokio::test]
async fn network_create_rejects_gateway_outside_subnet() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call(
            "POST",
            "/api/networks",
            Some(&admin),
            Some(json!({
                "name": "bad-gw",
                "subnet": "172.28.0.0/16",
                "gateway": "10.0.0.1"
            })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("不在子网"));
}

#[tokio::test]
async fn network_create_requires_subnet_when_gateway_given() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call(
            "POST",
            "/api/networks",
            Some(&admin),
            Some(json!({ "name": "gw-only", "gateway": "172.28.0.1" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

/// 镜像详情需要 Docker 引擎；无引擎时会返回非 200 而不是 panic，
/// 这里断言「鉴权先于引擎调用」与「错误结构合法」，不依赖 mock。
#[tokio::test]
async fn image_detail_requires_auth_and_is_registered() {
    let app = setup().await;

    // 未认证：必须 401，而不是 404（证明路由已注册）
    let (status, body) = app.call("GET", "/api/images/sha256:abc", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    // 已认证但没有可用的 Docker 引擎：不能 404（路由存在），且错误体结构标准
    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call("GET", "/api/images/sha256:abc", Some(&admin), None)
        .await;
    assert_ne!(status, StatusCode::NOT_FOUND, "路由未注册: {body}");
    assert!(body.get("error").is_some(), "错误体缺少 error 字段: {body}");
    assert!(body["error"]["message"].is_string(), "{body}");
}

/// Shell 探测同样要求鉴权，且未知容器不能 404 掉整个路由。
#[tokio::test]
async fn container_shells_requires_auth_and_is_registered() {
    let app = setup().await;

    let (status, body) = app
        .call("GET", "/api/containers/whatever/shells", None, None)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");

    let admin = app.login("admin", "admin12345").await.unwrap();
    let (status, body) = app
        .call("GET", "/api/containers/whatever/shells", Some(&admin), None)
        .await;
    assert_ne!(status, StatusCode::NOT_FOUND, "路由未注册: {body}");
    assert!(body["error"]["message"].is_string(), "{body}");
}

// ---------- 网络/卷详情：路由已注册且鉴权为先 ----------

/// `GET /api/networks/{id}` 与 `GET /api/volumes/{name}` 是详情页的数据源，
/// 必须「先鉴权、再连引擎」，否则未登录用户能借 404/500 差异探测资源存在性。
#[tokio::test]
async fn network_and_volume_detail_require_auth_and_are_registered() {
    let app = setup().await;

    for path in ["/api/networks/bridge", "/api/volumes/pgdata"] {
        let (status, body) = app.call("GET", path, None, None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path} 未鉴权: {body}");
    }

    let admin = app.login("admin", "admin12345").await.unwrap();
    for path in ["/api/networks/bridge", "/api/volumes/pgdata"] {
        let (status, body) = app.call("GET", path, Some(&admin), None).await;
        // 无 Docker 引擎时是 5xx/4xx，但不能 404（那说明路由没注册）
        assert_ne!(status, StatusCode::NOT_FOUND, "{path} 路由未注册: {body}");
        assert!(
            body["error"]["message"].is_string(),
            "{path} 错误体异常: {body}"
        );
    }
}

/// 创建卷必须校验名称：空名与带非法字符名都要在连引擎之前拒绝。
#[tokio::test]
async fn volume_create_validates_name_before_engine() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, body) = app
        .call(
            "POST",
            "/api/volumes",
            Some(&admin),
            Some(json!({ "name": "  " })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("不能为空"));

    let (status, body) = app
        .call(
            "POST",
            "/api/volumes",
            Some(&admin),
            Some(json!({ "name": "bad/name" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("只能包含"));
}

// ---------- 外观设置：默认主题 / 登录公告 ----------

#[tokio::test]
async fn public_config_exposes_appearance_settings() {
    let app = setup().await;
    let (status, body) = app.call("GET", "/api/public/config", None, None).await;
    assert_eq!(status, StatusCode::OK);
    // 未设置时应显式为 null，前端据此回退到「跟随系统」
    assert!(body.get("default_theme").is_some());
    assert!(body.get("login_notice").is_some());

    let token = app.login("admin", "admin12345").await.unwrap();
    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&token),
            Some(json!({ "values": { "default_theme": "dark", "login_notice": "今晚维护" } })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (_, body) = app.call("GET", "/api/public/config", None, None).await;
    assert_eq!(body["default_theme"], "dark");
    assert_eq!(body["login_notice"], "今晚维护");
}

#[tokio::test]
async fn appearance_settings_are_validated() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.unwrap();

    let (status, body) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&token),
            Some(json!({ "values": { "default_theme": "neon" } })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"]["message"].as_str().unwrap().contains("light"));

    let long_notice = "字".repeat(201);
    let (status, _) = app
        .call(
            "PUT",
            "/api/settings",
            Some(&token),
            Some(json!({ "values": { "login_notice": long_notice } })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// 守护进程参数：只能「渲染 + 存草稿」，不能被当成「已下发」。
///
/// 关键约束有两条：
///  1. 生成的 daemon.json 结构正确（代理 / log-opts / 镜像加速落到 Docker 认的键上）；
///  2. 保存草稿后 `GET` 能读回同一份文本 —— 下发给宿主机的是面板生成的东西，
///     面板自己读回的不一致就等于给了用户一份假配置。
#[tokio::test]
async fn daemon_draft_renders_and_persists() {
    let app = setup().await;
    let admin = app.login("admin", "admin12345").await.unwrap();

    let (status, body) = app
        .call(
            "POST",
            "/api/system/daemon",
            Some(&admin),
            Some(json!({
                "http_proxy": "http://10.0.0.2:7890",
                "no_proxy": "localhost,127.0.0.1",
                "log_driver": "json-file",
                "log_max_size": "10m",
                "log_max_file": "3",
                "registry_mirrors": ["https://docker.1ms.run"],
                "data_root": "/data/docker",
                "live_restore": true,
                "save": true
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "POST render 失败: {}", body);
    let text = body["json"].as_str().expect("json 字段");
    let parsed: serde_json::Value = serde_json::from_str(text).unwrap();
    assert_eq!(parsed["proxies"]["http-proxy"], "http://10.0.0.2:7890");
    // 只填 HTTP 代理时 HTTPS 也要落上，否则 https 拉镜像不走代理
    assert_eq!(parsed["proxies"]["https-proxy"], "http://10.0.0.2:7890");
    assert_eq!(parsed["log-opts"]["max-size"], "10m");
    assert_eq!(parsed["log-opts"]["max-file"], "3");
    assert_eq!(parsed["registry-mirrors"][0], "https://docker.1ms.run");
    assert_eq!(parsed["data-root"], "/data/docker");
    assert_eq!(parsed["live-restore"], true);
    assert_eq!(body["saved"], true);

    // 草稿读回：文本必须与刚才生成的一致（用户复制的就是这一份）
    let (status, body) = app
        .call("GET", "/api/system/daemon", Some(&admin), None)
        .await;
    assert_eq!(status, StatusCode::OK, "GET daemon 失败: {}", body);
    assert_eq!(body["draft"].as_str(), Some(text));

    // 非法输入必须给出可读错误，而不是生成一份会让 docker 起不来的 JSON
    for bad in [
        json!({ "http_proxy": "10.0.0.2:7890" }),
        json!({ "log_driver": "json-file", "log_max_size": "10" }),
        json!({ "data_root": "docker" }),
        json!({ "extra": [{ "key": "foo", "value": "bar" }] }),
    ] {
        let (status, body) = app
            .call(
                "POST",
                "/api/system/daemon",
                Some(&admin),
                Some(bad.clone()),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "应拒绝：{bad}");
        assert!(
            body["error"]["message"].as_str().unwrap_or("").len() > 4,
            "错误信息应是可读的中文说明：{body}"
        );
    }
}

// ---------------- 桌面端免登录 ----------------

/// 桌面模式下任意受保护接口都应直接放行，且以管理员身份操作。
#[tokio::test]
async fn desktop_mode_allows_requests_without_token() {
    let app = setup_with(|c| c.mode = RunMode::Desktop).await;

    // 不依赖 Docker 引擎的接口：桌面模式下必须 200
    for path in ["/api/users", "/api/settings", "/api/auth/me", "/api/audit"] {
        let (status, _) = app.call("GET", path, None, None).await;
        assert_eq!(status, StatusCode::OK, "桌面模式下 {path} 应免鉴权");
    }

    // 需要 Docker 的接口：没有引擎时会是 502，但绝不能是 401 ——
    // 断言「没有被鉴权拦下」而不是「一定成功」，避免依赖 mock 引擎。
    for path in [
        "/api/containers",
        "/api/images",
        "/api/hosts",
        "/api/overview",
    ] {
        let (status, _) = app.call("GET", path, None, None).await;
        assert_ne!(
            status,
            StatusCode::UNAUTHORIZED,
            "桌面模式下 {path} 不应要求鉴权"
        );
    }
}

/// 桌面模式注入的是管理员身份，管理类写操作也应可用。
#[tokio::test]
async fn desktop_mode_has_admin_privileges() {
    let app = setup_with(|c| c.mode = RunMode::Desktop).await;

    let (status, body) = app.call("GET", "/api/auth/me", None, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["username"], "local");
    assert_eq!(body["role"], "admin");

    // 只有管理员能读用户列表
    let (status, _) = app.call("GET", "/api/users", None, None).await;
    assert_eq!(status, StatusCode::OK);
}

/// 桌面模式下不应把隐式身份当成真实用户去改密码。
#[tokio::test]
async fn desktop_mode_rejects_password_change() {
    let app = setup_with(|c| c.mode = RunMode::Desktop).await;
    let (status, body) = app
        .call(
            "POST",
            "/api/auth/password",
            None,
            Some(json!({ "old_password": "admin12345", "new_password": "newpass12345" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(body["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .contains("桌面端"));
}

/// 公开配置要暴露 desktop 标记，前端据此跳过登录页。
#[tokio::test]
async fn public_config_reports_desktop_mode() {
    let server = setup().await;
    let (_, body) = server.call("GET", "/api/public/config", None, None).await;
    assert_eq!(body["desktop"], false);

    let desktop = setup_with(|c| c.mode = RunMode::Desktop).await;
    let (_, body) = desktop.call("GET", "/api/public/config", None, None).await;
    assert_eq!(body["desktop"], true);
}

/// 服务端模式必须保持严格的鉴权语义，避免这次改动放开了 Web 端。
#[tokio::test]
async fn server_mode_still_requires_token() {
    let app = setup().await;
    let (status, _) = app.call("GET", "/api/containers", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 带上有效 token 后就不再被鉴权拦下
    let token = app.login("admin", "admin12345").await.expect("登录应成功");
    let (status, _) = app.call("GET", "/api/users", Some(&token), None).await;
    assert_eq!(status, StatusCode::OK);
}

// ---------- 技能包直连 ----------

impl TestApp {
    /// 直接拿原始响应（技能包是 Markdown / zip，不是 JSON）。
    async fn raw(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut builder = Request::builder().method(method).uri(path);
        if let Some(t) = token {
            builder = builder.header("authorization", format!("Bearer {t}"));
        }
        let res = self
            .router
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = axum::body::to_bytes(res.into_body(), 8 * 1024 * 1024)
            .await
            .unwrap()
            .to_vec();
        (status, headers, bytes)
    }
}

#[tokio::test]
async fn skills_access_requires_login() {
    let app = setup().await;
    let (status, _) = app.call("GET", "/api/skills/access", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn skills_access_issues_readonly_token() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.expect("登录应成功");
    let (status, body) = app
        .call("GET", "/api/skills/access", Some(&token), None)
        .await;
    assert_eq!(status, StatusCode::OK);

    let skill_token = body["token"].as_str().expect("token").to_string();
    assert!(!skill_token.is_empty());
    let files = body["files"].as_array().expect("files");
    assert!(files.iter().any(|f| f == "SKILL.md"));
    assert!(files
        .iter()
        .any(|f| f.as_str().unwrap_or("").starts_with("references/")));
    assert!(files
        .iter()
        .any(|f| f.as_str().unwrap_or("").starts_with("cli/")));

    // 只读令牌本身不能调管理接口
    let (status, _) = app
        .call("GET", "/api/hosts", Some(&skill_token), None)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn skills_files_are_served_without_login() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.expect("登录应成功");
    let (_, body) = app
        .call("GET", "/api/skills/access", Some(&token), None)
        .await;
    let skill_token = body["token"].as_str().unwrap().to_string();

    let (status, headers, bytes) = app
        .raw("GET", &format!("/skills/{skill_token}/SKILL.md"), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .starts_with("text/markdown"));
    let text = String::from_utf8(bytes).unwrap();
    assert!(text.contains("docker-panel"));
    assert!(text.contains("references/"));

    // 子目录文件
    let (status, _, bytes) = app
        .raw(
            "GET",
            &format!("/skills/{skill_token}/references/hosts.md"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8(bytes).unwrap().contains("hosts"));

    // 打包下载
    let (status, headers, bytes) = app
        .raw(
            "GET",
            &format!("/skills/{skill_token}/docker-panel-skill.zip"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default(),
        "application/zip"
    );
    // zip 魔数 PK\x03\x04
    assert_eq!(&bytes[..2], b"PK");

    // 目录索引与补斜杠
    let (status, _, bytes) = app
        .raw("GET", &format!("/skills/{skill_token}/"), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8(bytes).unwrap().contains("SKILL.md"));

    let (status, headers, _) = app
        .raw("GET", &format!("/skills/{skill_token}"), None)
        .await;
    assert_eq!(status, StatusCode::MOVED_PERMANENTLY);
    assert_eq!(
        headers
            .get(axum::http::header::LOCATION)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default(),
        format!("/skills/{skill_token}/")
    );
}

#[tokio::test]
async fn unknown_skill_token_is_gone() {
    let app = setup().await;
    let (status, _, bytes) = app.raw("GET", "/skills/deadbeef/SKILL.md", None).await;
    assert_eq!(status, StatusCode::GONE);
    assert!(String::from_utf8(bytes).unwrap().contains("令牌"));
}

#[tokio::test]
async fn skills_refresh_invalidates_old_token() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.expect("登录应成功");
    let (_, first) = app
        .call("GET", "/api/skills/access", Some(&token), None)
        .await;
    let old_token = first["token"].as_str().unwrap().to_string();

    let (status, second) = app
        .call("POST", "/api/skills/access/refresh", Some(&token), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let new_token = second["token"].as_str().unwrap().to_string();
    assert_ne!(old_token, new_token);

    let (status, _, _) = app
        .raw("GET", &format!("/skills/{old_token}/SKILL.md"), None)
        .await;
    assert_eq!(status, StatusCode::GONE, "刷新后旧链接必须失效");

    let (status, _, _) = app
        .raw("GET", &format!("/skills/{new_token}/SKILL.md"), None)
        .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn skills_path_traversal_is_rejected() {
    let app = setup().await;
    let token = app.login("admin", "admin12345").await.expect("登录应成功");
    let (_, body) = app
        .call("GET", "/api/skills/access", Some(&token), None)
        .await;
    let skill_token = body["token"].as_str().unwrap().to_string();
    let (status, _, _) = app
        .raw(
            "GET",
            &format!("/skills/{skill_token}/..%2F..%2FCargo.toml"),
            None,
        )
        .await;
    assert!(
        status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND,
        "可疑路径应被拒绝，实际 {status}"
    );
}
