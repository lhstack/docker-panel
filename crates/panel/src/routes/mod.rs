//! 路由聚合与中间件装配。

pub mod alerts;
pub mod audit;
pub mod auth;
pub mod build;
pub mod compose;
pub mod containers;
pub mod daemon;
pub mod files;
pub mod hosts;
pub mod images;
pub mod metrics;
pub mod networks;
pub mod overview;
pub mod settings;
pub mod system;
pub mod users;
pub mod volumes;
pub mod ws;

use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderValue, Method};
use axum::routing::{delete, get, post, put};
use axum::Router;
use tower_http::compression::CompressionLayer;
use tower_http::cors::CorsLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;

use crate::skills;
use crate::state::AppState;

pub fn api_router() -> Router<AppState> {
    let public = Router::new()
        .route("/auth/login", post(auth::login))
        .route("/health", get(system::health))
        // 登录页需要的公开信息（站点名称、版本）
        .route("/public/config", get(settings::public_config));

    let protected = Router::new()
        // 认证
        .route("/auth/logout", post(auth::logout))
        .route("/auth/me", get(auth::me))
        .route("/auth/password", post(auth::change_password))
        // 概览
        .route("/overview", get(overview::overview))
        .route("/overview/trend", get(overview::trend))
        // 主机
        .route("/hosts", get(hosts::list).post(hosts::create))
        .route("/hosts/{id}", put(hosts::update).delete(hosts::remove))
        .route("/hosts/{id}/test", post(hosts::test))
        // 容器
        .route(
            "/containers",
            get(containers::list).post(containers::create),
        )
        .route(
            "/containers/{id}",
            get(containers::inspect).delete(containers::remove),
        )
        .route("/containers/{id}/action", post(containers::action))
        .route("/containers/{id}/rebuild", post(containers::rebuild))
        .route("/containers/{id}/logs", get(containers::logs))
        .route("/containers/{id}/stats", get(containers::stats))
        .route("/containers/{id}/processes", get(containers::processes))
        .route("/containers/{id}/exec", get(ws::exec_terminal))
        .route("/containers/{id}/shells", get(ws::list_shells))
        // 容器内文件系统
        .route(
            "/containers/{id}/files",
            get(files::list).put(files::write_file),
        )
        .route("/containers/{id}/files/content", get(files::content))
        .route("/containers/{id}/files/download", get(files::download))
        .route("/containers/{id}/files/mkdir", post(files::mkdir))
        .route("/containers/{id}/files/rename", post(files::rename))
        .route("/containers/{id}/files/delete", post(files::delete))
        .route("/containers/{id}/files/copy-move", post(files::copy_move))
        // 镜像
        .route("/images", get(images::list))
        .route("/images/{id}", get(images::detail).delete(images::remove))
        // 必须注册在 `/images/{id}` 之前：axum 里静态段优先于动态段，
        // 但同层级的显式路由更直观，也能避免被误当成镜像 ID。
        .route("/images/dockerfile", get(images::dockerfile))
        .route("/images/pull", post(images::pull))
        .route("/images/pulls", get(images::pull_status))
        .route("/images/prune", post(images::prune))
        // 网络
        .route("/networks", get(networks::list).post(networks::create))
        .route(
            "/networks/{id}",
            get(networks::detail).delete(networks::remove),
        )
        .route("/networks/prune", post(networks::prune))
        // 存储卷
        .route("/volumes", get(volumes::list).post(volumes::create))
        .route(
            "/volumes/{name}",
            get(volumes::detail).delete(volumes::remove),
        )
        .route("/volumes/prune", post(volumes::prune))
        // Compose 编排
        .route("/compose/projects", get(compose::projects))
        .route(
            "/compose/projects/{project}/file",
            get(compose::project_file),
        )
        .route("/compose/validate", post(compose::validate))
        .route("/compose/up", post(compose::up))
        .route("/compose/down", post(compose::down))
        .route("/build/contexts/{id}", get(build::context_info))
        .route("/build/dockerfile", post(build::context_from_dockerfile))
        .route("/build/stream", get(build::build_stream))
        .route("/build/history", get(build::history))
        // 系统
        .route("/system/info", get(system::info))
        .route("/system/df", get(system::df))
        .route("/system/version", get(system::version))
        // 守护进程参数（daemon.json 草稿渲染，不直接改远端文件）
        .route("/system/daemon", get(daemon::get).post(daemon::render))
        // 指标与告警
        .route("/metrics", get(metrics::history).post(metrics::snapshot))
        .route(
            "/alerts/rules",
            get(alerts::list_rules).post(alerts::create_rule),
        )
        .route(
            "/alerts/rules/{id}",
            put(alerts::update_rule).delete(alerts::remove_rule),
        )
        .route("/alerts/events", get(alerts::list_events))
        .route(
            "/alerts/channels",
            get(alerts::list_channels).post(alerts::create_channel),
        )
        .route("/alerts/channels/{id}", delete(alerts::remove_channel))
        // 审计
        .route("/audit", get(audit::list))
        // 用户
        .route("/users", get(users::list).post(users::create))
        .route("/users/{id}", put(users::update).delete(users::remove))
        // 设置
        .route("/settings", get(settings::list).put(settings::update))
        // 技能包直连（只读）
        .route("/skills/access", get(skills::access))
        .route("/skills/access/refresh", post(skills::refresh));

    // 常规接口：请求体上限 2MB
    let regular = Router::new()
        .nest("/api", public.merge(protected))
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(RequestBodyLimitLayer::new(2 * 1024 * 1024));

    // 构建上下文上传：单独放宽到 64MB。
    // 必须与 regular 并列而不是再套一层，否则外层 2MB 的限制会先拦住请求。
    let build_upload = Router::new()
        .route("/api/build/context", post(build::upload_context))
        .layer(DefaultBodyLimit::max(build::MAX_CONTEXT_BYTES))
        // multipart 有边界/字段头开销，留 1MB 余量
        .layer(RequestBodyLimitLayer::new(
            build::MAX_CONTEXT_BYTES + 1024 * 1024,
        ));

    Router::new()
        .merge(regular)
        .merge(build_upload)
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
}

pub fn cors_layer(allow_all: bool) -> CorsLayer {
    let base = CorsLayer::new()
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            HeaderValue::from_static("x-request-id")
                .to_str()
                .unwrap()
                .parse()
                .unwrap(),
        ])
        .max_age(std::time::Duration::from_secs(3600));

    if allow_all {
        base.allow_origin(tower_http::cors::Any)
    } else {
        base
    }
}
