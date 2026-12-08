//! Docker Panel 服务端库：供二进制入口与桌面端（Tauri）复用。

pub mod alerts;
pub mod assets;
pub mod auth;
pub mod client_ip;
pub mod config;
pub mod db;
pub mod docker;
pub mod error;
pub mod middleware;
pub mod pulls;
pub mod ratelimit;
pub mod routes;
pub mod shells;
pub mod skills;
pub mod state;
pub mod tasks;

use axum::middleware as axum_mw;
use axum::Router;
use tower_http::trace::TraceLayer;

pub use config::{Config, RunMode};
pub use error::{ApiError, ApiResult};
pub use state::AppState;

/// 构建完整应用（API + 静态资源），便于测试与多入口复用。
pub fn build_router(state: AppState) -> Router {
    let static_dir = state.config.static_dir.clone();
    let allow_all = !state.config.is_desktop();

    Router::new()
        .merge(routes::api_router())
        // 技能包直连：`/skills/{token}/...` 用独立只读令牌鉴权，不走登录态。
        // 必须挂在 API 路由之外，且不能落在 `/api` 前缀下（那是登录鉴权域）。
        .merge(skills::router())
        .fallback(move |uri: axum::http::Uri| {
            let dir = static_dir.clone();
            async move {
                // 未匹配的 /api 路径不能回退到 SPA：前端 fetch 会把 index.html
                // 当成 JSON 解析，得到一个莫名的「invalid_json」错误。
                // 这里直接给标准 JSON 404。
                if uri.path().starts_with("/api/") || uri.path() == "/api" {
                    return crate::error::not_found_response(format!("接口不存在: {}", uri.path()));
                }
                assets::serve(dir, uri).await
            }
        })
        .layer(routes::cors_layer(allow_all))
        .layer(TraceLayer::new_for_http())
        // 必须配置在 state 之前、且依赖 into_make_service_with_connect_info 提供的对端地址
        .layer(axum_mw::from_fn_with_state(
            state.clone(),
            middleware::capture_client_ip,
        ))
        .with_state(state)
}

/// 初始化日志、数据库、种子数据并构建应用。
pub async fn init(config: Config) -> anyhow::Result<(AppState, Router)> {
    config.ensure_dirs()?;

    let pool = db::connect(&config.database_url).await?;
    db::migrate(&pool).await?;
    db::seed(
        &pool,
        config.admin_password.as_deref(),
        config.docker_host.as_deref(),
        config.auto_discover,
    )
    .await?;

    let state = AppState::new(pool, config)?;
    let router = build_router(state.clone());
    Ok((state, router))
}

/// 启动 HTTP 服务并拉起后台任务。
pub async fn serve(config: Config) -> anyhow::Result<()> {
    let (state, router) = init(config).await?;
    let listen = state.config.listen;

    tasks::spawn(state.clone());

    let listener = tokio::net::TcpListener::bind(listen).await?;
    tracing::info!(%listen, mode = ?state.config.mode, "Docker Panel 已启动");
    if state.config.is_desktop() {
        tracing::info!("桌面模式：仅监听本机回环地址");
    }

    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    tracing::info!("服务已停止");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("收到退出信号，正在优雅关闭…");
}
