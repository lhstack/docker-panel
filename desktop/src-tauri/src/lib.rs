//! 桌面端入口：在本地回环端口启动内嵌面板服务，再用 WebView 加载。
//!
//! 设计要点：
//! - 与 Web 端共用同一套 Rust 后端与前端产物，避免逻辑分叉
//! - 仅监听 127.0.0.1，随机端口，外部无法访问
//! - 数据目录遵循各平台约定（Linux: ~/.local/share/docker-panel）

use std::net::TcpListener as StdTcpListener;

use panel::Config;
use tauri::Manager;

/// 挑选一个空闲的本机端口并启动后端服务
async fn spawn_backend() -> anyhow::Result<u16> {
    // 先绑定 0 端口拿到系统分配的端口，再交给 tokio 监听
    let std_listener = StdTcpListener::bind("127.0.0.1:0")?;
    let port = std_listener.local_addr()?.port();
    std_listener.set_nonblocking(true)?;
    let listener = tokio::net::TcpListener::from_std(std_listener)?;

    std::env::set_var("DP_MODE", "desktop");
    std::env::set_var("DP_LISTEN", format!("127.0.0.1:{port}"));

    let config = Config::from_env()?;
    let (state, router) = panel::init(config).await?;
    panel::tasks::spawn(state);

    tauri::async_runtime::spawn(async move {
        if let Err(e) = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        {
            tracing::error!(error = %e, "内嵌服务异常退出");
        }
    });

    Ok(port)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_target(false)
        .init();

    let port = tauri::async_runtime::block_on(spawn_backend()).expect("后端启动失败");
    let url = tauri::Url::parse(&format!("http://127.0.0.1:{port}")).expect("URL 解析失败");
    tracing::info!(%url, "桌面端已启动");

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url.clone()))
                .title("Docker Panel")
                .inner_size(1280.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .build()?;
            let _ = handle;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}

#[allow(dead_code)]
fn unused_manager(_: &tauri::AppHandle) {
    // 保留 Manager 引用，便于后续扩展托盘、单实例等能力
}
