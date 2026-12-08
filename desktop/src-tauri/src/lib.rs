//! 桌面端入口：在本地回环端口启动内嵌面板服务，再用 WebView 加载。
//!
//! 设计要点：
//! - 与 Web 端共用同一套 Rust 后端与前端产物，避免逻辑分叉
//! - 仅监听 127.0.0.1，随机端口，外部无法访问
//! - 数据目录遵循各平台约定（Linux: ~/.local/share/docker-panel）

use std::net::TcpListener as StdTcpListener;

use panel::Config;

/// 用系统默认浏览器 / 打开器打开一个地址。
///
/// 这里直接调系统命令而不是用 tauri-plugin-shell 的 `Shell::open`：
/// 后者自 2.1.0 起已标为 deprecated（官方改推 tauri-plugin-opener），
/// 而这一件事用三行命令就能做完，没必要为此多拉一个插件与对应的能力声明。
fn open_external(target: &str) {
    #[cfg(target_os = "macos")]
    let program = ("open", vec![target]);
    #[cfg(target_os = "windows")]
    let program = ("rundll32", vec!["url.dll,FileProtocolHandler", target]);
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = ("xdg-open", vec![target]);

    if let Err(e) = std::process::Command::new(program.0)
        .args(&program.1)
        .spawn()
    {
        tracing::warn!(error = %e, url = %target, "无法用系统浏览器打开链接");
    }
}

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
            // 桌面窗口加载的是 http://127.0.0.1:<随机端口>，属于「远程源」：
            // Tauri v2 默认不给它 IPC 权限（capability 需要显式声明 remote.urls），
            // 所以前端就算 invoke('plugin:shell|open') 也会被静默拒绝。
            // 导航拦截放在 Rust 侧就没有这个问题 —— 它本身就是壳的一部分。
            //
            // 需要拦截的只有技能包直连（/skills/...）：
            // - 单文件是 text/markdown，直接加载会把 SPA 整个顶掉，历史栈还回不去；
            // - zip 是 attachment，WKWebView 不支持 <a download>，点了毫无反应。
            // 两种都交给系统浏览器处理（那边是原生下载与渲染）。
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::External(url.clone()))
                .title("Docker Panel")
                .inner_size(1280.0, 860.0)
                .min_inner_size(960.0, 640.0)
                .on_navigation(|target| {
                    if target.path().starts_with("/skills/") {
                        open_external(target.as_str());
                        // 拦下导航：链接已经在系统浏览器里打开了，WebView 不要跟着跳
                        return false;
                    }
                    true
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}
