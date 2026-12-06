//! WebSocket 容器终端：桥接浏览器 xterm.js 与 Docker exec 的 TTY 流。
//!
//! # 为什么是 exec 而不是 PTY
//!
//! 面板的终端要进的是**目标容器**，不是面板进程所在的主机。所以这里用
//! Docker 的 `exec` 在容器内启动交互式 Shell —— 语义上等价于 `docker exec -it`。
//! 「一次连接 = 一个持续运行的 Shell 进程」，因此 `cd`、变量、前台程序、
//! Ctrl+C、全屏 TUI 都按终端语义工作，和宿主机 PTY 方案一致。
//!
//! # 客户端消息（JSON 文本帧）
//! - `{"type":"input","data":"ls\r"}` 键盘输入
//! - `{"type":"resize","cols":120,"rows":30}` 终端尺寸变化
//! - `{"type":"ping"}` 心跳
//!
//! # 服务端下发
//! - 二进制帧：终端原始输出（不做 UTF-8 解码，多字节字符可能跨帧）
//! - `{"type":"ready","shell":"bash"}` 会话就绪（**必须在第一批输出前到达**）
//! - `{"type":"pong"}` / `{"type":"error","message":"..."}` / `{"type":"exit"}`
//!
//! # 鉴权
//! WebSocket 无法携带 Authorization 头，使用 `?token=<JWT>`。
//!
//! # Shell 选择
//! 前端只传 `shell_id`（如 `bash`），由服务端在容器内探测后解析成绝对路径。
//! 不接受前端传路径或命令字符串 —— 见 `crate::shells`。

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::Response;
use bollard::exec::{CreateExecOptions, ResizeExecOptions, StartExecOptions, StartExecResults};
use futures::{SinkExt, StreamExt};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

use crate::auth::AuthUser;
use crate::error::ApiError;
use crate::routes::audit::record;
use crate::shells::{self, ShellList};
use crate::state::AppState;

#[derive(Debug, serde::Deserialize)]
pub struct ExecQuery {
    pub token: Option<String>,
    pub host_id: Option<i64>,
    /// 探测接口返回的稳定 ID（如 `bash`），**不是路径**。
    /// 兼容旧前端：若传的是白名单路径，仍按路径解析。
    pub shell: Option<String>,
    /// 与 `shell` 同义，新前端使用这个字段名。
    pub shell_id: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
}

#[derive(Debug, serde::Deserialize)]
pub struct HostOnlyQuery {
    pub host_id: Option<i64>,
}

/// GET /api/containers/{id}/shells —— 在容器内探测可用 Shell。
///
/// 「探测要在执行 Shell 的那台机器上做」：这里是目标容器，
/// 与浏览器所在系统、面板服务器上的 Shell 都无关。
///
/// 鉴权用标准 `AuthUser`（Authorization 头，也兼容 `?token=`），
/// 前端会用普通 fetch 调用，可带上请求头。
pub async fn list_shells(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<HostOnlyQuery>,
) -> Result<axum::Json<ShellList>, ApiError> {
    user.require_operate()?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let list = shells::detect(&docker, &id).await?;
    Ok(axum::Json(list))
}

/// GET /api/containers/{id}/exec?token=...&host_id=1&shell_id=bash
pub async fn exec_terminal(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<ExecQuery>,
) -> Result<Response, ApiError> {
    let user = AuthUser::from_query(&state, q.token.as_deref()).await?;
    user.require_operate()?;

    // 白名单与 Shell 解析必须发生在 upgrade 之前：否则客户端先拿到 101，
    // 只能在 WebSocket 帧里看到错误，排障体验差且语义不清。
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let list = shells::detect(&docker, &id).await?;
    let requested = q
        .shell_id
        .clone()
        .or_else(|| q.shell.clone())
        .unwrap_or_default();

    let chosen = if requested.trim().is_empty() {
        // 未指定时用探测出的默认项；一个都没有说明容器里没有可用 Shell
        match &list.default_shell_id {
            Some(id) => shells::resolve_id(&list, id)?,
            None => {
                return Err(ApiError::BadRequest(
                    "容器内未找到可用的 Shell（没有 sh/bash/ash/dash/zsh/fish）".into(),
                ))
            }
        }
    } else {
        shells::resolve_requested(&list, &requested)?
    };

    let shell = chosen.clone();
    let shell_path = chosen.path.clone();
    Ok(
        ws.on_upgrade(move |socket| {
            handle_exec(socket, state, id, user, q, shell_path, shell.kind)
        }),
    )
}

pub async fn handle_exec(
    socket: WebSocket,
    state: AppState,
    container_id: String,
    user: AuthUser,
    q: ExecQuery,
    shell_path: String,
    shell_kind: String,
) {
    if let Err(e) = run(
        socket,
        state,
        &container_id,
        &user,
        q,
        shell_path,
        shell_kind,
    )
    .await
    {
        tracing::warn!(error = %e, container = %container_id, "终端会话异常结束");
    }
}

async fn run(
    socket: WebSocket,
    state: AppState,
    container_id: &str,
    user: &AuthUser,
    q: ExecQuery,
    shell_path: String,
    shell_kind: String,
) -> Result<(), ApiError> {
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    let exec = docker
        .create_exec(
            container_id,
            CreateExecOptions {
                attach_stdin: Some(true),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                tty: Some(true),
                // 直接传 program + argv，不拼 `shell -c '...'`。
                // `-i` 让 Shell 进入交互模式（读 .bashrc/.zshrc），
                // 但不使用 `-l` 登录模式，避免意外执行用户的 profile。
                cmd: Some(vec![shell_path.clone(), "-i".to_string()]),
                ..Default::default()
            },
        )
        .await?;

    let started = docker
        .start_exec(
            &exec.id,
            Some(StartExecOptions {
                detach: false,
                tty: true,
                output_capacity: Some(16 * 1024),
            }),
        )
        .await?;

    let _ = docker
        .resize_exec(
            &exec.id,
            ResizeExecOptions {
                height: q.rows.unwrap_or(24).max(1),
                width: q.cols.unwrap_or(80).max(1),
            },
        )
        .await;

    record(
        &state,
        Some(user.id),
        Some(user.username.clone()),
        "container.exec",
        Some(container_id.to_string()),
        Some(format!("shell={shell_path}")),
        "ok",
    )
    .await;

    let (mut output, mut input) = match started {
        StartExecResults::Attached { output, input } => (output, input),
        StartExecResults::Detached => {
            return Err(ApiError::Internal("exec 未能附加到容器".into()));
        }
    };

    let (mut ws_tx, mut ws_rx) = socket.split();

    // 统一出口：所有下发消息经 mpsc 汇聚到单个写任务，避免多任务争用 ws_tx
    let (out_tx, mut out_rx) = mpsc::channel::<Message>(256);

    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_tx.send(msg).await.is_err() {
                break;
            }
        }
        let _ = ws_tx.close().await;
    });

    // `ready` 必须在第一批输出前到达：前端据此把状态从 connecting 切到 connected。
    // 因为 output 流还没开始被消费，这里先发能保证顺序。
    let _ = out_tx
        .send(Message::Text(
            serde_json::json!({
                "type": "ready",
                "exec_id": exec.id,
                "shell": shell_kind,
                "shell_path": shell_path,
            })
            .to_string()
            .into(),
        ))
        .await;

    // Docker → 浏览器
    let up_tx = out_tx.clone();
    let upstream = tokio::spawn(async move {
        while let Some(chunk) = output.next().await {
            match chunk {
                Ok(log) => {
                    let bytes = log.as_ref().to_vec();
                    if up_tx.send(Message::Binary(bytes.into())).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let payload = serde_json::json!({"type":"error","message":e.to_string()});
                    let _ = up_tx.send(Message::Text(payload.to_string().into())).await;
                    break;
                }
            }
        }
    });

    // 浏览器 → Docker
    let exec_id = exec.id.clone();
    let ping_tx = out_tx.clone();
    let downstream = tokio::spawn(async move {
        while let Some(Ok(msg)) = ws_rx.next().await {
            match msg {
                Message::Text(text) => {
                    let parsed: serde_json::Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(_) => {
                            // 兼容直接发送的裸键盘输入
                            if input.write_all(text.as_bytes()).await.is_err() {
                                break;
                            }
                            let _ = input.flush().await;
                            continue;
                        }
                    };
                    match parsed.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                        "input" => {
                            let data = parsed
                                .get("data")
                                .and_then(|d| d.as_str())
                                .unwrap_or_default();
                            if input.write_all(data.as_bytes()).await.is_err() {
                                break;
                            }
                            let _ = input.flush().await;
                        }
                        "resize" => {
                            let cols = parsed
                                .get("cols")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(80)
                                .clamp(1, 500) as u16;
                            let rows = parsed
                                .get("rows")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(24)
                                .clamp(1, 300) as u16;
                            let _ = docker
                                .resize_exec(
                                    &exec_id,
                                    ResizeExecOptions {
                                        height: rows,
                                        width: cols,
                                    },
                                )
                                .await;
                        }
                        "ping" => {
                            let _ = ping_tx
                                .send(Message::Text(
                                    serde_json::json!({"type":"pong"}).to_string().into(),
                                ))
                                .await;
                        }
                        _ => {}
                    }
                }
                Message::Binary(bytes) => {
                    if input.write_all(&bytes).await.is_err() {
                        break;
                    }
                    let _ = input.flush().await;
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        drop(input);
    });

    // 任一方向结束即收敛会话
    tokio::select! {
        _ = upstream => {}
        _ = downstream => {}
    }

    let _ = out_tx
        .send(Message::Text("{\"type\":\"exit\"}".to_string().into()))
        .await;
    drop(out_tx);
    let _ = writer.await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// shellId 解析由 `crate::shells` 负责，这里只确认 query 结构能同时接受
    /// 新旧两种字段名，避免老前端（`shell=/bin/sh`）在升级后直接 400。
    #[test]
    fn query_accepts_both_field_names() {
        let q: ExecQuery = serde_json::from_value(serde_json::json!({
            "shell_id": "bash",
            "cols": 100,
            "rows": 30
        }))
        .unwrap();
        assert_eq!(q.shell_id.as_deref(), Some("bash"));
        assert_eq!(q.cols, Some(100));

        let q: ExecQuery =
            serde_json::from_value(serde_json::json!({ "shell": "/bin/sh" })).unwrap();
        assert_eq!(q.shell.as_deref(), Some("/bin/sh"));
        assert_eq!(q.shell_id, None);
    }
}
