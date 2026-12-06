//! 静态资源：编译期内嵌前端产物，运行时可选磁盘目录覆盖（便于开发热更新）。

use axum::body::Body;
use axum::http::{header, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../../web/dist"]
#[allow_missing = true]
struct Assets;

/// 优先使用磁盘目录（DP_STATIC_DIR），否则回退到内嵌资源。
pub async fn serve(static_dir: Option<std::path::PathBuf>, uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };

    // 防止路径穿越
    if path.contains("..") {
        return StatusCode::BAD_REQUEST.into_response();
    }

    // 1) 磁盘目录
    if let Some(dir) = static_dir {
        let file = dir.join(path);
        if file.is_file() {
            return file_response(&file, path).await;
        }
        // SPA 回退
        let index = dir.join("index.html");
        if index.is_file() {
            return file_response(&index, "index.html").await;
        }
    }

    // 2) 内嵌资源
    if let Some(content) = Assets::get(path) {
        return build_response(path, content.data.into_owned());
    }
    if let Some(index) = Assets::get("index.html") {
        return build_response("index.html", index.data.into_owned());
    }

    // 3) 未构建前端时的提示页
    (
        StatusCode::NOT_FOUND,
        "前端资源未构建，请先执行 npm --prefix web run build",
    )
        .into_response()
}

async fn file_response(file: &std::path::Path, name: &str) -> Response {
    match tokio::fs::read(file).await {
        Ok(data) => build_response(name, data),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

fn build_response(name: &str, data: Vec<u8>) -> Response {
    let mime = mime_guess::from_path(name).first_or_octet_stream();
    let cache = if name.starts_with("assets/") {
        // 带 hash 的构建产物可长期缓存
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime.as_ref())
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from(data))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_index_exists() {
        // 前端产物应被内嵌进二进制；若此断言失败，检查 web/dist 是否已构建
        assert!(
            Assets::get("index.html").is_some(),
            "内嵌资源中缺少 index.html，请先执行 npm --prefix web run build"
        );
    }
}
