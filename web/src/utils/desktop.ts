/**
 * 桌面壳（Tauri）环境探测。
 *
 * 桌面端窗口是 WKWebView（macOS）/ WebView2（Windows），不是浏览器，两个差异会直接
 * 表现成「点了没反应」或「窗口变白」：
 *
 * 1. **WKWebView 不支持 `<a download>`** —— anchor.click() 什么都不发生，
 *    所以「下载技能包 / 下载文件」这类按钮在 macOS 桌面端是静默失效的；
 * 2. **导航到附件地址会把 SPA 顶掉** —— 服务端返回 `Content-Disposition: attachment`
 *    时 WebView 不知道该往哪存，停在空白页、历史栈也回不去。
 *
 * 解决办法放在 Rust 侧：桌面壳注册了导航拦截（见 `desktop/src-tauri/src/lib.rs`），
 * 凡是走 `/skills/` 的导航一律转交系统浏览器打开/下载，那里是原生行为。
 * 前端因此**不需要**任何 IPC 调用 —— 这也避开了「窗口加载的是 127.0.0.1 远程源、
 * capability 权限默认不覆盖它」这个坑（那种情况下 invoke 会被静默拒绝）。
 *
 * 前端只需要知道「现在是桌面壳吗」，用来把 `<a download>` 换成普通导航。
 */

type TauriInternals = { invoke?: unknown };

/** 当前是否运行在 Tauri 桌面壳里（Web / H5 端始终为 false）。 */
export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__);
}
