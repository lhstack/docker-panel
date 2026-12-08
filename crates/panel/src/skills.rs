//! 技能包（`skills/docker-panel/`）的只读直连服务。
//!
//! 面板里内置一份「技能包」：`SKILL.md`（简介 + 命令索引）、`references/`（子命令详解）
//! 与 `cli/`（Node 单文件 CLI）。它本身是给人/Agent 读的文档 + 可执行脚本，
//! 既要在页面里能看到，也要能被终端 `curl`、被别的 Agent 直接拉取。
//!
//! # 为什么单独发一个只读令牌
//!
//! 直连的调用方（curl、脚本、其他 Agent）没有登录态；把账号密码或 JWT 塞进 URL
//! 都是坏主意（会进 shell 历史、日志、截图）。这里发一个**只能读技能文件**的
//! 独立令牌：拿到它也不能调 `/api/*` 的任何管理接口。
//!
//! # 令牌生命周期
//!
//! 首次访问 `/api/skills/access` 时自动生成；刷新（POST `/api/skills/access/refresh`）
//! 会立刻换新并删掉旧记录 —— 分享出去的旧链接当场失效，不需要人工清理。
//! 数据库里只保留一条有效记录，避免「历史上发过多少个令牌」这种审计黑洞。

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::Json;
use rand::RngCore;
use rust_embed::RustEmbed;
use serde::Serialize;

use crate::auth::AuthUser;
use crate::db::now;
use crate::error::ApiResult;
use crate::state::AppState;

#[derive(RustEmbed)]
#[folder = "../../skills/docker-panel"]
#[allow_missing = true]
struct SkillAssets;

/// 令牌默认有效期（30 天）。只读、可随时刷新，长一点更省事。
const DEFAULT_TTL_HOURS: i64 = 24 * 30;

fn token_ttl_hours() -> i64 {
    std::env::var("DP_SKILLS_TOKEN_TTL_HOURS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|h| *h > 0)
        .unwrap_or(DEFAULT_TTL_HOURS)
}

/// 技能包对外暴露的文件清单。
///
/// `cli_smoke.mjs` 这些测试脚本属于仓库自用的回归手段（跑它需要源码目录），
/// 不应该跟着技能包分发给使用方 —— SKILL.md 里承诺的就是
/// 「SKILL.md + references/ + cli/」三部分，多出东西只会让索引变浑。
pub fn files() -> Vec<String> {
    let mut names: Vec<String> = SkillAssets::iter()
        .map(|c| c.to_string())
        .filter(|p| !p.ends_with('/'))
        .filter(|p| !p.starts_with("test/"))
        .collect();
    names.sort();
    names
}

fn read(path: &str) -> Option<Vec<u8>> {
    if path.starts_with("test/") {
        return None;
    }
    SkillAssets::get(path).map(|f| f.data.into_owned())
}

/// 直连路由（无登录态，靠 URL 里的只读令牌鉴权）。
pub fn router() -> axum::Router<AppState> {
    axum::Router::new()
        .route("/skills/{token}", get(index_no_slash))
        .route("/skills/{token}/", get(index))
        .route("/skills/{token}/{*path}", get(file))
}

/// `/skills/{token}` → 补斜杠，否则相对链接会指到 `/skills/` 根。
async fn index_no_slash(Path(token): Path<String>) -> Response {
    (
        StatusCode::MOVED_PERMANENTLY,
        [(header::LOCATION, format!("/skills/{token}/"))],
    )
        .into_response()
}

// ---------- 令牌 ----------

fn new_token() -> String {
    let mut buf = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// 取当前有效令牌；没有（或已过期）就新建一条。
async fn ensure_token(state: &AppState) -> ApiResult<(String, i64)> {
    let ts = now();
    let existing: Option<(String, i64)> = sqlx::query_as(
        "SELECT token, expires_at FROM skills_tokens WHERE expires_at > ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ts)
    .fetch_optional(&state.db)
    .await?;

    if let Some((token, expires_at)) = existing {
        return Ok((token, expires_at));
    }

    // 过期记录顺手清掉：令牌本身没有审计价值，留着只是噪音
    sqlx::query("DELETE FROM skills_tokens WHERE expires_at <= ?")
        .bind(ts)
        .execute(&state.db)
        .await?;

    let token = new_token();
    let expires_at = ts + token_ttl_hours() * 3600;
    sqlx::query(
        "INSERT INTO skills_tokens (token, label, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(&token)
    .bind("panel-ui")
    .bind(ts)
    .bind(expires_at)
    .execute(&state.db)
    .await?;
    Ok((token, expires_at))
}

/// 校验令牌，同时记录最后使用时间（列表页据此显示「链接是否还在用」）。
async fn check_token(state: &AppState, token: &str) -> bool {
    let ts = now();
    let hit: Option<i64> =
        sqlx::query_scalar("SELECT expires_at FROM skills_tokens WHERE token = ?")
            .bind(token)
            .fetch_optional(&state.db)
            .await
            .ok()
            .flatten();
    match hit {
        Some(exp) if exp > ts => {
            let _ = sqlx::query("UPDATE skills_tokens SET last_used_at = ? WHERE token = ?")
                .bind(ts)
                .bind(token)
                .execute(&state.db)
                .await;
            true
        }
        _ => false,
    }
}

// ---------- 对外链接 ----------

#[derive(Serialize)]
pub struct AccessInfo {
    /// 直连根地址（含令牌），客户端据此渲染「打开技能包」
    pub base_url: String,
    /// 单文件读取前缀，用法 `${files_url}<相对路径>`（如 `SKILL.md`）
    pub files_url: String,
    pub token: String,
    pub expires_at: i64,
    /// 打包下载地址（一次性拿到全部文件，方便复制到别的工程里）
    pub zip_url: String,
    pub files: Vec<String>,
    pub ttl_hours: i64,
    pub desktop: bool,
}

/// 从请求头推断外部可访问的根地址。
///
/// 桌面端只监听回环，Web 端可能挂在反代后面，所以不能用 `config.listen` 直接拼：
/// 反代场景下那是内网地址，发给用户会打不开。优先用 Host 头，缺失时退回监听地址。
fn base_url(headers: &HeaderMap, state: &AppState) -> String {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.config.listen.to_string());
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(',').next().unwrap_or(s).trim().to_string())
        .filter(|s| s == "http" || s == "https")
        .unwrap_or_else(|| "http".into());
    format!("{scheme}://{host}")
}

async fn access_info(state: &AppState, headers: &HeaderMap) -> ApiResult<AccessInfo> {
    let (token, expires_at) = ensure_token(state).await?;
    let root = base_url(headers, state);
    let files = files();
    Ok(AccessInfo {
        base_url: format!("{root}/skills/{token}/"),
        files_url: format!("{root}/skills/{token}/"),
        token: token.clone(),
        expires_at,
        zip_url: format!("{root}/skills/{token}/docker-panel-skill.zip"),
        files,
        ttl_hours: token_ttl_hours(),
        desktop: state.config.is_desktop(),
    })
}

/// GET /api/skills/access —— 当前直连地址 + 令牌（首次访问自动生成）。
///
/// 任何登录用户都能读到：技能包里只有文档与 CLI 脚本，不含任何凭据；
/// 而「想让别的 Agent 用上它」恰恰是普通用户也会做的事。
pub async fn access(
    State(state): State<AppState>,
    _user: AuthUser,
    headers: HeaderMap,
) -> ApiResult<Json<AccessInfo>> {
    Ok(Json(access_info(&state, &headers).await?))
}

/// POST /api/skills/access/refresh —— 换新令牌（旧链接立即失效）
pub async fn refresh(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
) -> ApiResult<Json<AccessInfo>> {
    user.require_admin()?;
    sqlx::query("DELETE FROM skills_tokens")
        .execute(&state.db)
        .await?;
    crate::routes::audit::record(
        &state,
        Some(user.id),
        Some(user.username),
        "skills.token.refresh",
        None,
        None,
        "ok",
    )
    .await;
    Ok(Json(access_info(&state, &headers).await?))
}

// ---------- 直连读取 ----------

/// GET /skills/{token}/ —— 目录索引（HTML，人点开就能看）
pub async fn index(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Html<String>, Response> {
    if !check_token(&state, &token).await {
        return Err(gone());
    }
    let mut items = String::new();
    for f in files() {
        let href = format!("/skills/{token}/{}", urlencode(&f));
        let size = read(&f).map(|b| b.len()).unwrap_or(0);
        items.push_str(&format!(
            "<li><a href=\"{href}\">{name}</a><span class=\"meta\">{size}</span></li>",
            href = href,
            name = html_escape(&f),
            size = human(size),
        ));
    }
    let html = format!(
        r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Docker Panel · Skills</title>
<style>
:root{{color-scheme:light dark}}
body{{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;max-width:820px;margin:32px auto;padding:0 16px}}
h1{{font-size:20px;margin:0 0 4px}}
p.hint{{opacity:.7;margin:0 0 20px;font-size:13px}}
ul{{list-style:none;padding:0}}
li{{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid rgba(128,128,128,.22)}}
a{{text-decoration:none}}
a:hover{{text-decoration:underline}}
.meta{{opacity:.55;font-size:12px;font-variant-numeric:tabular-nums}}
code{{background:rgba(128,128,128,.18);padding:1px 5px;border-radius:4px;font-size:12.5px}}
.box{{border:1px solid rgba(128,128,128,.28);border-radius:8px;padding:12px 14px;margin:18px 0;font-size:13px}}
</style></head><body>
<h1>Docker Panel · Skills</h1>
<p class="hint">只读目录：包含 SKILL.md、references/（子命令详解）与 cli/（Node 单文件 CLI）。链接内含访问令牌，请勿公开分享。</p>
<div class="box">
  打包下载：<a href="/skills/{token}/docker-panel-skill.zip">docker-panel-skill.zip</a><br>
  CLI 直连测试：<code>curl -fsSL /skills/{token}/cli/docker-panel.mjs -o docker-panel.mjs</code>
</div>
<ul>{items}</ul>
</body></html>"#,
        token = token,
        items = items,
    );
    Ok(Html(html))
}

/// GET /skills/{token}/{*path} —— 原始文件（文本按 UTF-8，便于 curl / Agent 直读）
pub async fn file(
    State(state): State<AppState>,
    Path((token, path)): Path<(String, String)>,
) -> Result<Response, Response> {
    if !check_token(&state, &token).await {
        return Err(gone());
    }
    if path == "docker-panel-skill.zip" {
        return Ok(zip_response());
    }
    let path = path.trim_start_matches('/');
    if path.is_empty() || path.contains("..") {
        return Err((StatusCode::BAD_REQUEST, "非法路径").into_response());
    }
    let Some(data) = read(path) else {
        return Err((StatusCode::NOT_FOUND, format!("技能包里没有 {path}")).into_response());
    };
    let mime = match path.rsplit('.').next() {
        Some("md") => "text/markdown; charset=utf-8",
        Some("mjs" | "js") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("sh") => "text/x-shellscript; charset=utf-8",
        _ => "application/octet-stream",
    };
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(data))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
}

fn zip_response() -> Response {
    use std::io::Write;
    let mut buf = Vec::new();
    {
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(&mut buf));
        let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for name in files() {
            if zip.start_file(name.clone(), opts).is_err() {
                continue;
            }
            if let Some(data) = read(&name) {
                let _ = zip.write_all(&data);
            }
        }
        let _ = zip.finish();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/zip")
        .header(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"docker-panel-skill.zip\"",
        )
        .body(Body::from(buf))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn gone() -> Response {
    (
        StatusCode::GONE,
        "技能链接已失效或令牌已刷新，请在面板「设置 → Skills」里重新复制",
    )
        .into_response()
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn human(n: usize) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{:.1} MB", n as f64 / (1024.0 * 1024.0))
    }
}

/// 技能包是否被打进二进制（构建期断言，避免忘了放文件导致 404 一片）。
pub fn is_embedded() -> bool {
    SkillAssets::get("SKILL.md").is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skill_bundle_embedded() {
        assert!(
            is_embedded(),
            "skills/docker-panel/SKILL.md 未被打进二进制，检查目录是否存在"
        );
        let list = files();
        assert!(list.iter().any(|f| f == "SKILL.md"));
        assert!(list.iter().any(|f| f.starts_with("references/")));
        assert!(list.iter().any(|f| f.starts_with("cli/")));
        // 测试脚本是仓库自用，不得随技能包分发
        assert!(
            !list.iter().any(|f| f.starts_with("test/")),
            "test/ 不应出现在对外文件清单里: {list:?}"
        );
        assert!(read("test/cli_smoke.mjs").is_none());
    }

    #[test]
    fn token_is_hex_and_unique() {
        let a = new_token();
        let b = new_token();
        assert_eq!(a.len(), 48);
        assert_ne!(a, b);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn urlencode_keeps_slash() {
        assert_eq!(urlencode("references/a b.md"), "references/a%20b.md");
    }
}
