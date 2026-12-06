//! 容器文件系统：浏览、读取、下载（打包）、上传、新建、改名、复制/移动、删除。
//!
//! # 为什么走 Docker 的 `/containers/{id}/archive`
//!
//! 面板操作的是**容器内**的文件。Docker 的 `GET /archive?path=` 返回该路径的 tar 流，
//! `PUT /archive?path=` 把 tar 解包到指定目录 —— 有了读写两个方向就能实现文件管理器，
//! 且不要求容器里有 `ls`/`find`/`tar`（distroless 镜像同样可用）。
//! 只有「删除」没有对应 API，才退化为在容器内 `exec rm`（见 `remove_path`）。
//!
//! # 路径安全
//!
//! 所有路径先经 `normalize_path` 归一化：必须是绝对路径、不允许 `..`。
//! 容器本身是隔离边界，这里不做 root 限制，只避免把脏路径透给 Docker 得到费解的错误。

use std::io::{Cursor, Read};
use std::path::{Component, Path, PathBuf};

use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bollard::container::{DownloadFromContainerOptions, UploadToContainerOptions};
use bollard::exec::CreateExecOptions;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};
use crate::routes::audit::record;
use crate::state::AppState;

// 文件大小上限有三档，全部可配置（见 config.rs）：
//   DP_FS_MAX_READ_MB     预览/读取，默认 32 MB —— 内容要整体进内存并转成 JSON
//   DP_FS_MAX_TRANSFER_MB 复制/移动/改名，默认 64 MB —— 要读出来重新打包再上传
//   DP_FS_MAX_DOWNLOAD_MB 下载，默认 4096 MB —— 流式转发，只是防跑飞的安全阀

#[derive(Debug, Clone, Serialize)]
pub struct FileEntry {
    /// 文件名（不含父目录）
    pub name: String,
    /// 绝对路径
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    /// 符号链接指向的目标（仅 is_symlink 时有值）
    pub link_target: Option<String>,
    /// 目录为其中条目大小之和（Docker 归档只给文件大小）
    pub size: u64,
    /// Unix 秒
    pub modified: Option<i64>,
    /// 例如 "rw-r--r--"
    pub mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListQuery {
    pub host_id: Option<i64>,
    pub path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileQuery {
    pub host_id: Option<i64>,
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct WriteFileReq {
    pub host_id: Option<i64>,
    pub path: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
pub struct MkdirReq {
    pub host_id: Option<i64>,
    pub path: String,
}

#[derive(Debug, Deserialize)]
pub struct RenameReq {
    pub host_id: Option<i64>,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Deserialize)]
pub struct DeleteReq {
    pub host_id: Option<i64>,
    pub path: String,
    #[serde(default = "default_true")]
    pub recursive: bool,
}

#[derive(Debug, Deserialize)]
pub struct CopyMoveReq {
    pub host_id: Option<i64>,
    pub from: String,
    pub to: String,
    /// true = 复制，false = 移动
    #[serde(default)]
    pub copy: bool,
}

fn default_true() -> bool {
    true
}

// ---------- 路径工具 ----------

/// 归一化成干净的绝对路径；拒绝相对路径与 `..`。
pub fn normalize_path(input: &str) -> Result<String, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("路径不能为空".into());
    }
    if !raw.starts_with('/') {
        return Err(format!("必须是绝对路径（以 / 开头）: {raw}"));
    }
    let mut out = PathBuf::from("/");
    for comp in Path::new(raw).components() {
        match comp {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(seg) => out.push(seg),
            Component::ParentDir => return Err(format!("路径不允许包含 .. : {raw}")),
            Component::Prefix(_) => return Err(format!("非法路径: {raw}")),
        }
    }
    Ok(out.to_string_lossy().to_string())
}

fn parent_dir(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/".to_string(),
        Some(i) => trimmed[..i].to_string(),
    }
}

fn file_name(path: &str) -> String {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("file")
        .to_string()
}

fn join(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{name}", dir.trim_end_matches('/'))
    }
}

/// 权限位 → `rwxr-xr-x`
fn mode_string(mode: u32) -> String {
    const BITS: [(u32, char); 9] = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    BITS.iter()
        .map(|(b, c)| if mode & b != 0 { *c } else { '-' })
        .collect()
}

// ---------- 归档解析 ----------

/// 取出条目路径的各级组件（忽略根与父级标记）。
fn path_segments(p: &Path) -> Vec<String> {
    p.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_string()),
            _ => None,
        })
        .collect()
}

/// 解析目录归档，只保留**第一层**条目。
///
/// Docker 返回的条目形态不统一：目录可能是 `sub/`，文件可能是 `sub/a.txt`
/// （相对路径），也可能是 `/abs/sub/a.txt`（绝对路径）。统一按「第一层相对名」聚合。
fn parse_listing(data: &[u8], dir: &str) -> ApiResult<Vec<FileEntry>> {
    let mut archive = tar::Archive::new(Cursor::new(data));
    let entries = archive
        .entries()
        .map_err(|e| ApiError::Docker(format!("解析目录归档失败: {e}")))?;

    let mut out: Vec<FileEntry> = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let header = entry.header().clone();
        let Ok(p) = entry.path() else { continue };
        let segs = path_segments(&p);
        if segs.is_empty() {
            continue;
        }

        let is_dir = header.entry_type().is_dir();
        let is_symlink = header.entry_type().is_symlink();

        // Docker 的 /archive 语义：条目以**请求路径的 basename** 开头。
        //   GET /archive?path=/app       →  app/, app/index.html
        //   GET /archive?path=/app/t2    →  t2/, t2/a.txt
        // 所以剥前缀必须先剥「目录自身的 basename」这一段，再剥完整的绝对路径前缀
        // （有些实现给的是绝对路径）。剥完为空的就是「目录自身」条目，跳过。
        //
        // 曾经只用 dir 的完整路径前缀（app/t2）去比，导致 t2/a.txt 匹配不上，
        // 于是把 t2 当成子项，列表里多出 /app/t2/t2。
        let self_name = file_name(dir);
        let dir_segs: Vec<String> = path_segments(Path::new(dir));
        let strip = if dir == "/" {
            0
        } else if segs.first() == Some(&self_name) {
            1
        } else if segs.starts_with(&dir_segs) {
            dir_segs.len()
        } else {
            0
        };
        let rel: &[String] = &segs[strip..];
        if rel.is_empty() {
            // 目录自身条目（形如 app/），不是子项
            continue;
        }
        let Some(first) = rel.first() else { continue };

        let size = header.size().unwrap_or(0);
        let mtime = header.mtime().ok().map(|m| m as i64);
        let mode = header.mode().ok().map(mode_string);

        if rel.len() == 1 {
            if let Some(existing) = out.iter_mut().find(|e| &e.name == first) {
                // 同名条目重复（目录条目 + 内容条目）时合并
                existing.size = existing.size.saturating_add(size);
                existing.is_dir |= is_dir;
                existing.is_symlink |= is_symlink;
                if existing.modified.is_none() {
                    existing.modified = mtime;
                }
                if existing.mode.is_none() {
                    existing.mode = mode;
                }
                continue;
            }
            let link_target = if is_symlink {
                entry
                    .link_name()
                    .ok()
                    .flatten()
                    .map(|t| t.to_string_lossy().to_string())
            } else {
                None
            };
            out.push(FileEntry {
                name: first.clone(),
                path: join(dir, first),
                is_dir,
                is_symlink,
                link_target,
                size,
                modified: mtime,
                mode,
            });
        } else if let Some(parent) = out.iter_mut().find(|e| &e.name == first) {
            // 更深层的条目说明 first 是个目录（即便归档里没单独给目录条目）
            parent.is_dir = true;
            // 已登记的子目录里的文件：累加进目录大小
            parent.size = parent.size.saturating_add(size);
        } else {
            // 先遇到子文件、后遇到目录条目时的补偿：补一个目录占位
            out.push(FileEntry {
                name: first.clone(),
                path: join(dir, first),
                is_dir: true,
                is_symlink: false,
                link_target: None,
                size,
                modified: mtime,
                mode,
            });
        }
    }

    // 目录在前，再按名字不区分大小写排序
    out.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
    Ok(out)
}

/// 从 tar 流里取第一个非目录条目的内容（Docker 对单文件返回的归档只有它）。
fn first_file_from_tar(data: &[u8]) -> ApiResult<(String, Vec<u8>)> {
    let mut archive = tar::Archive::new(Cursor::new(data));
    let entries = archive
        .entries()
        .map_err(|e| ApiError::Docker(format!("解析归档失败: {e}")))?;
    for entry in entries {
        let Ok(mut entry) = entry else { continue };
        if entry.header().entry_type().is_dir() {
            continue;
        }
        let name = entry
            .path()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| ApiError::Docker(format!("读取文件内容失败: {e}")))?;
        return Ok((name, buf));
    }
    Err(ApiError::NotFound("归档里没有文件".into()))
}

/// 把一段内容打成只含一个条目的 tar（`PUT /archive` 的入参）。
fn tar_one(name: &str, data: &[u8], mode: u32) -> ApiResult<Vec<u8>> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header
        .set_path(name)
        .map_err(|e| ApiError::Docker(format!("构造归档路径失败: {e}")))?;
    header.set_size(data.len() as u64);
    header.set_mode(mode);
    header.set_cksum();
    builder
        .append(&header, data)
        .map_err(|e| ApiError::Docker(format!("构造归档失败: {e}")))?;
    builder
        .into_inner()
        .map_err(|e| ApiError::Docker(format!("构造归档失败: {e}")))
}

/// 打一个只含空目录的 tar。
fn tar_dir(name: &str) -> ApiResult<Vec<u8>> {
    let mut builder = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Directory);
    header
        .set_path(format!("{name}/"))
        .map_err(|e| ApiError::Docker(format!("构造归档路径失败: {e}")))?;
    header.set_size(0);
    header.set_mode(0o755);
    header.set_cksum();
    builder
        .append(&header, std::io::empty())
        .map_err(|e| ApiError::Docker(format!("构造归档失败: {e}")))?;
    builder
        .into_inner()
        .map_err(|e| ApiError::Docker(format!("构造归档失败: {e}")))
}

/// 把归档里所有条目的**顶层名字**替换成 `new_name`，其余层级结构保持不变。
fn repack_with_new_name(raw: &[u8], new_name: &str) -> Result<Vec<u8>, String> {
    let mut inp = tar::Archive::new(Cursor::new(raw));
    let mut builder = tar::Builder::new(Vec::new());
    let entries = inp.entries().map_err(|e| format!("解析源归档失败: {e}"))?;
    for entry in entries {
        let Ok(mut entry) = entry else { continue };
        let mut header = entry.header().clone();
        let Ok(p) = entry.path() else { continue };
        let segs = path_segments(&p);
        if segs.is_empty() {
            continue;
        }
        let entry_type = header.entry_type();
        let mut renamed = new_name.to_string();
        for seg in segs.iter().skip(1) {
            renamed.push('/');
            renamed.push_str(seg);
        }
        let suffix = if entry_type.is_dir() { "/" } else { "" };
        header
            .set_path(format!("{renamed}{suffix}"))
            .map_err(|e| format!("构造归档路径失败: {e}"))?;

        let mut data = Vec::new();
        if !entry_type.is_dir() {
            entry
                .read_to_end(&mut data)
                .map_err(|e| format!("读取归档内容失败: {e}"))?;
            header.set_size(data.len() as u64);
        }
        header.set_cksum();
        builder
            .append(&header, data.as_slice())
            .map_err(|e| format!("重建归档失败: {e}"))?;
    }
    builder
        .into_inner()
        .map_err(|e| format!("重建归档失败: {e}"))
}

// ---------- Docker 交互 ----------

/// 在容器内跑一条命令，返回 `(exit_code, stdout, stderr)`。
///
/// 文件系统操作依赖它：Docker 的 archive API 没有「只列一层」的能力，
/// 列 `/` 会把整棵子树打包（`/usr` 这类目录能挂 30 秒以上并撞上体积上限），
/// 所以列目录必须用容器内的 `ls`，复杂度才是 O(条目数) 而不是 O(整棵树)。
///
/// stdout 与 stderr 必须分开：分层解析 stdout 是 TSV，把 stderr 混进来
/// 会让 `ls: cannot access ...` 变成一条假的目录项。
async fn exec_capture(
    docker: &bollard::Docker,
    id: &str,
    cmd: Vec<String>,
) -> ApiResult<(i64, String, String)> {
    let exec = docker
        .create_exec(
            id,
            CreateExecOptions {
                cmd: Some(cmd),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| ApiError::Docker(format!("容器内命令启动失败: {e}")))?;
    let started = docker
        .start_exec(&exec.id, None)
        .await
        .map_err(|e| ApiError::Docker(format!("容器内命令执行失败: {e}")))?;

    let mut out = String::new();
    let mut err = String::new();
    if let bollard::exec::StartExecResults::Attached { output, .. } = started {
        let mut pinned = output;
        while let Some(Ok(chunk)) = pinned.next().await {
            match chunk {
                bollard::container::LogOutput::StdErr { message } => {
                    err.push_str(&String::from_utf8_lossy(&message))
                }
                other => out.push_str(&String::from_utf8_lossy(other.as_ref())),
            }
        }
    }
    let code = docker
        .inspect_exec(&exec.id)
        .await
        .ok()
        .and_then(|i| i.exit_code)
        .unwrap_or(0);
    Ok((code, out, err))
}

/// 用容器内的命令列出**一层**目录。
///
/// 输出格式（每行一个条目，字段用 `\t` 分隔）：
/// `<name>\t<type>\t<size>\t<mode>\t<mtime>\t<link_target>`
/// type 为 `d`（目录）/`l`（符号链接）/`ld`（指向目录的符号链接）/
/// `f`（普通文件）/`o`（设备、socket、fifo）。
///
/// # 为什么不用 `ls -l` 的文本格式
///
/// 各发行版的字段宽度、时间格式、busybox 与 coreutils 的差异都把解析弄得很脆。
/// 这里只拼 POSIX shell 内建 + `tr`/`cut`/`stat`/`readlink`，输出稳定的 TSV。
///
/// # 每个字段都必须 `tr -d '\r\n'`
///
/// 曾经的坑：BusyBox 的 `wc -c < <目录>` 会先输出一个空行再 exit 1，
/// 于是 `sz` 变成了 `"\n0"`，printf 一拼就把一行拆成两行，
/// 列表里凭空多出名为 `0` 的条目、后面的 mode/mtime 全部错位。
/// 所以所有取值都过一遍 `tr`，且目录不跑 `wc`。
async fn list_dir_via_exec(
    docker: &bollard::Docker,
    id: &str,
    dir: &str,
) -> ApiResult<Vec<FileEntry>> {
    let script = r#"
cd "$1" 2>/dev/null || exit 42
for f in * .[!.]* ..?*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  if [ -L "$f" ]; then
    if [ -d "$f" ]; then t=ld; else t=l; fi
  elif [ -d "$f" ]; then t=d
  elif [ -f "$f" ]; then t=f
  else t=o; fi
  sz=0
  if [ "$t" = f ] || [ "$t" = l ]; then
    sz=$(wc -c < "$f" 2>/dev/null | tr -d ' \r\n')
    [ -n "$sz" ] || sz=0
  fi
  mode=$(ls -ld -- "$f" 2>/dev/null | cut -c1-10 | tr -d '\r\n')
  mt=$(date -r "$f" +%s 2>/dev/null | tr -d '\r\n')
  [ -n "$mt" ] || mt=$(stat -c %Y "$f" 2>/dev/null | tr -d '\r\n')
  ln=''
  case "$t" in l|ld) ln=$(readlink -- "$f" 2>/dev/null | tr -d '\r\n') ;; esac
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$f" "$t" "$sz" "$mode" "$mt" "$ln"
done
"#;

    let (code, out, err) = exec_capture(
        docker,
        id,
        vec![
            "sh".to_string(),
            "-c".to_string(),
            script.to_string(),
            "dp-ls".to_string(),
            dir.to_string(),
        ],
    )
    .await?;

    if code != 0 {
        let detail = err.trim();
        return Err(ApiError::BadRequest(if detail.is_empty() {
            format!("无法列出目录 {dir}（exit={code}）")
        } else {
            format!("无法列出目录 {dir}：{detail}")
        }));
    }

    Ok(parse_exec_listing(&out, dir))
}

/// 解析上面那段脚本输出的 TSV。
///
/// 抽成纯函数是为了能单测字段错位这类问题 —— 它们在真实集群上很难复现
/// （依赖镜像里 `wc`/`ls` 的实现细节），但一旦错位，用户看到的是
/// 「列表里多出莫名条目 + 权限/时间整列消失」。
fn parse_exec_listing(out: &str, dir: &str) -> Vec<FileEntry> {
    let mut entries = Vec::new();
    for line in out.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\t').collect();
        // 少于 4 个字段说明这行被截断/错位了，宁可丢掉也不要把半截数据当真
        if parts.len() < 4 {
            continue;
        }
        let name = parts[0];
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let kind = parts[1];
        let size: u64 = parts[2].trim().parse().unwrap_or(0);
        let mode = parts[3].trim();
        let mtime = parts.get(4).and_then(|v| v.trim().parse::<i64>().ok());
        let link = parts.get(5).map(|v| v.trim()).unwrap_or("");

        // `ld` = 指向目录的链接：既能进去浏览，也要标出是链接
        let is_symlink = matches!(kind, "l" | "ld");
        entries.push(FileEntry {
            path: join(dir, name),
            name: name.to_string(),
            is_dir: kind == "d" || kind == "ld",
            is_symlink,
            link_target: if link.is_empty() {
                None
            } else {
                Some(link.to_string())
            },
            // 目录本身的大小没有意义（`du` 才是用户想要的），统一给 0 让前端显示 "-"
            size: if kind == "d" { 0 } else { size },
            modified: mtime,
            mode: if mode.is_empty() {
                None
            } else {
                Some(mode.to_string())
            },
        });
    }

    // 目录优先、名称升序，与常见文件管理器的默认顺序一致
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    entries
}

/// 下载某路径的原始归档字节（带总量保护）。
async fn download_raw(
    docker: &bollard::Docker,
    id: &str,
    path: &str,
    limit: usize,
) -> ApiResult<Vec<u8>> {
    let mut stream = docker.download_from_container(
        id,
        Some(DownloadFromContainerOptions {
            path: path.to_string(),
        }),
    );
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| ApiError::Docker(format!("读取失败: {e}")))?;
        buf.extend_from_slice(&chunk);
        if buf.len() > limit {
            return Err(ApiError::BadRequest(format!(
                "体积超过 {} MB，无法在页面内读取（{path}）；请用下载按钮，\
                 或调大服务端 DP_FS_MAX_READ_MB",
                limit / 1024 / 1024
            )));
        }
    }
    Ok(buf)
}

async fn upload_tar(docker: &bollard::Docker, id: &str, dir: &str, tar: Vec<u8>) -> ApiResult<()> {
    docker
        .upload_to_container(
            id,
            Some(UploadToContainerOptions {
                path: dir.to_string(),
                no_overwrite_dir_non_dir: "true".to_string(),
            }),
            tar.into(),
        )
        .await
        .map_err(|e| ApiError::Docker(format!("写入失败: {e}")))?;
    Ok(())
}

/// 删除路径。Docker 没有删除文件的 API，用容器内 `rm`（-rf 支持目录）。
///
/// 极简镜像（distroless）没有 `rm`，此时会得到明确的错误信息而不是静默失败。
async fn remove_path(
    docker: &bollard::Docker,
    id: &str,
    path: &str,
    recursive: bool,
) -> ApiResult<()> {
    let flag = if recursive { "-rf" } else { "-f" };
    let exec = docker
        .create_exec(
            id,
            CreateExecOptions {
                cmd: Some(vec![
                    "rm".to_string(),
                    flag.to_string(),
                    "--".to_string(),
                    path.to_string(),
                ]),
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| ApiError::Docker(format!("删除失败（容器内可能没有 rm）: {e}")))?;
    let started = docker
        .start_exec(&exec.id, None)
        .await
        .map_err(|e| ApiError::Docker(format!("删除失败（容器内可能没有 rm）: {e}")))?;

    // 必须读完输出，否则 exec 不会真正结束
    if let bollard::exec::StartExecResults::Attached { output, .. } = started {
        let mut out = String::new();
        let mut pinned = output;
        while let Some(Ok(chunk)) = pinned.next().await {
            out.push_str(&chunk.to_string());
        }
        if let Ok(info) = docker.inspect_exec(&exec.id).await {
            if info.exit_code.unwrap_or(0) != 0 {
                return Err(ApiError::BadRequest(format!("删除失败: {}", out.trim())));
            }
        }
    }
    Ok(())
}

/// 判断路径是否目录（只看归档第一个条目的类型）。
///
/// 路径不存在时返回 `false` 而不是报错：移动/复制要判断的**目标**往往还不存在，
/// 那种情况按「目标是一个具体的新路径」处理，而不是让整个请求 404。
async fn is_dir(docker: &bollard::Docker, id: &str, path: &str) -> ApiResult<bool> {
    let mut stream = docker.download_from_container(
        id,
        Some(DownloadFromContainerOptions {
            path: path.to_string(),
        }),
    );
    let mut buf: Vec<u8> = Vec::new();
    // 一个 tar 头就是 512 字节，拿两帧足够
    while buf.len() < 1024 {
        match stream.next().await {
            Some(Ok(chunk)) => buf.extend_from_slice(&chunk),
            Some(Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404,
                ..
            })) => return Ok(false),
            Some(Err(e)) => return Err(ApiError::Docker(format!("探测路径失败: {e}"))),
            None => break,
        }
    }
    let mut archive = tar::Archive::new(Cursor::new(buf));
    if let Ok(mut entries) = archive.entries() {
        // 第一个条目就是请求路径自身：目录条目 → 目录，内容条目 → 文件
        if let Some(Ok(entry)) = entries.next() {
            return Ok(entry.header().entry_type().is_dir());
        }
    }
    Ok(false)
}

// ---------- 接口 ----------

/// GET /api/containers/{id}/files?path=/ —— 列目录
///
/// 优先用容器内的 `ls`（O(条目数)，毫秒级）；只有容器里没有 `sh`/`stat`
/// 这类极简镜像（distroless）才回退到 Docker archive。
pub async fn list(
    State(state): State<AppState>,
    _user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let dir = normalize_path(q.path.as_deref().unwrap_or("/")).map_err(ApiError::BadRequest)?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    // 先探类型：路径不存在时给出 404，而不是让 archive 的 404 变成 502
    match path_kind_via_exec(&docker, &id, &dir).await {
        Some(PathKind::Missing) => {
            return Err(ApiError::NotFound(format!("路径 {dir}")));
        }
        Some(PathKind::File) => {
            return Err(ApiError::BadRequest(format!("{dir} 是文件，不是目录")));
        }
        _ => {}
    }

    match list_dir_via_exec(&docker, &id, &dir).await {
        Ok(entries) => Ok(Json(json!({
            "path": dir,
            "entries": entries,
            "method": "exec",
        }))),
        Err(exec_err) => {
            // distroless / 没有 shell 的镜像：退到 archive。
            // 但 archive 会把整棵子树打包，超限时给出明确引导。
            match download_raw(&docker, &id, &dir, state.config.fs_max_read_bytes).await {
                Ok(raw) => {
                    let entries = parse_listing(&raw, &dir)?;
                    Ok(Json(json!({
                        "path": dir,
                        "entries": entries,
                        "method": "archive",
                    })))
                }
                Err(ApiError::BadRequest(msg)) => Err(ApiError::BadRequest(format!(
                    "{msg}（容器内无法执行 ls，已回退到归档方案：{exec_err}；\
                     该方案要递归打包整棵子树，目录过大时请直接下载）"
                ))),
                Err(e) => Err(e),
            }
        }
    }
}

/// GET /api/containers/{id}/files/content?path=/a.txt —— 文本预览
pub async fn content(
    State(state): State<AppState>,
    _user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileQuery>,
) -> ApiResult<Json<Value>> {
    let path = normalize_path(&q.path).map_err(ApiError::BadRequest)?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;
    let raw = download_raw(&docker, &id, &path, state.config.fs_max_read_bytes).await?;
    let (_, bytes) = first_file_from_tar(&raw)
        .map_err(|_| ApiError::BadRequest("这是一个目录，请下载为压缩包或进入目录浏览".into()))?;

    let mime = mime_guess::from_path(&path).first_or_octet_stream();
    let is_text = is_textual(&mime, &bytes);
    let content = if is_text {
        String::from_utf8_lossy(&bytes).to_string()
    } else {
        String::new()
    };
    Ok(Json(json!({
        "path": path,
        "size": bytes.len(),
        "mime": mime.essence_str(),
        "is_text": is_text,
        "content": content,
    })))
}

/// 判断能否当文本预览。
fn is_textual(mime: &mime_guess::Mime, bytes: &[u8]) -> bool {
    if mime.type_() == "text" {
        return true;
    }
    if matches!(
        mime.essence_str(),
        "application/json"
            | "application/xml"
            | "application/javascript"
            | "application/x-yaml"
            | "application/toml"
    ) {
        return true;
    }
    if bytes.is_empty() {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    // 含 NUL 字节基本可以断定是二进制
    if sample.contains(&0u8) {
        return false;
    }
    if std::str::from_utf8(sample).is_ok() {
        return true;
    }
    // 允许少量坏字节（真实日志里常见），可打印字符占比高也算文本
    let printable = sample
        .iter()
        .filter(|b| **b >= 0x20 || **b == b'\n' || **b == b'\r' || **b == b'\t')
        .count();
    printable * 100 / sample.len() > 90
}

/// GET /api/containers/{id}/files/download?path=/a.txt|/dir
///
/// 文件 → 原始字节；目录 → tar.gz 打包下载。
///
/// # 为什么这里必须流式
///
/// Docker 的 archive 接口对目录会把**整棵子树**打包。把整个 tar 读进 `Vec`
/// 再 gzip、再作为单个 body 返回，内存峰值是子树大小的好几倍；
/// 真实集群上 `/usr` 这种目录直接 GB 级，面板会被打爆。
/// 所以这里把 Docker 的字节流当管道用，内存只有缓冲大小：
///
/// * 目录：`tar 流 → GzipEncoder → body`，边下边压。
/// * 文件：跳过 tar 头，只转发第一个条目的内容（长度已知，不用缓冲）。
///
/// 流式之后响应头一旦发出就无法再改状态码，「体积超限」的表现为传输中断，
/// 上限可配置（`DP_FS_MAX_DOWNLOAD_MB`），默认 4 GB 只是防跑飞。
pub async fn download(
    State(state): State<AppState>,
    _user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Query(q): Query<FileQuery>,
) -> Result<Response, ApiError> {
    let path = normalize_path(&q.path).map_err(ApiError::BadRequest)?;
    let (_host, docker) = crate::docker::connect(&state, q.host_id).await?;

    // 先用 exec 判断类型（只跑一条 test）；极简镜像没有 shell 时回退到读归档头
    let dir = match path_kind_via_exec(&docker, &id, &path).await {
        Some(PathKind::Dir) => true,
        Some(PathKind::Missing) => {
            return Err(ApiError::NotFound(format!("路径 {path}")));
        }
        Some(_) => false,
        None => is_dir(&docker, &id, &path).await?,
    };

    let limit = state.config.fs_max_download_bytes;
    let raw = docker.download_from_container(
        &id,
        Some(DownloadFromContainerOptions { path: path.clone() }),
    );
    let reader = tokio_util::io::StreamReader::new(limited_stream(raw, limit, path.clone()));

    if dir {
        // 根目录没有 basename，别让用户下到一个叫 file.tar.gz 的包
        let name = if path == "/" {
            format!("{}-root", id.chars().take(12).collect::<String>())
        } else {
            file_name(&path)
        };
        // tar 是纯二进制：套 GzipEncoder 后仍是 AsyncRead，直接当 body 流出去
        let buffered = tokio::io::BufReader::with_capacity(64 * 1024, reader);
        let encoder = async_compression::tokio::bufread::GzipEncoder::new(buffered);
        let body = tokio_util::io::ReaderStream::with_capacity(encoder, 64 * 1024);
        return Ok(build_download_stream(
            body,
            &format!("{name}.tar.gz"),
            "application/gzip",
            None,
        ));
    }

    // 单文件：Docker 给的 tar 只有一条条目，剥掉头只转发内容。
    // 用 take(size) 而不是整块缓冲，10 GB 的日志也不会占 10 GB 内存。
    let mut buffered = tokio::io::BufReader::with_capacity(64 * 1024, reader);
    let (inner_name, size) = read_first_tar_entry(&mut buffered).await?;
    let filename = if inner_name.is_empty() {
        file_name(&path)
    } else {
        file_name(&inner_name)
    };
    let mime = mime_guess::from_path(&filename).first_or_octet_stream();
    let body = tokio_util::io::ReaderStream::with_capacity(
        tokio::io::AsyncReadExt::take(buffered, size),
        64 * 1024,
    );
    Ok(build_download_stream(
        body,
        &filename,
        mime.essence_str(),
        Some(size),
    ))
}

/// 给 Docker 字节流加总量上限，并把 bollard 的错误转成 `io::Error`
/// （`StreamReader` 只接受 `io::Error`）。
///
/// 中断时写进 `io::Error` 的那句话就是用户最终看到的信息，所以要说清是哪条路径、
/// 上限是多少、怎么调。
fn limited_stream<S>(stream: S, limit: usize, path: String) -> LimitedStream<S>
where
    S: futures::Stream<Item = Result<bytes::Bytes, bollard::errors::Error>>,
{
    LimitedStream {
        inner: stream,
        total: 0,
        limit,
        path,
        failed: false,
    }
}

/// `limited_stream` 的载体。
///
/// 自己实现 `Stream` 而不是用 `unfold`：`unfold` 生成的类型不保证 `Unpin`，
/// 而下游 `StreamReader`/`BufReader` 都要求 `Unpin`；手动实现既满足约束也少一层装箱。
struct LimitedStream<S> {
    inner: S,
    total: usize,
    limit: usize,
    path: String,
    failed: bool,
}

impl<S> futures::Stream for LimitedStream<S>
where
    S: futures::Stream<Item = Result<bytes::Bytes, bollard::errors::Error>> + Unpin,
{
    type Item = Result<bytes::Bytes, std::io::Error>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        use std::task::Poll;
        if self.failed {
            return Poll::Ready(None);
        }
        let this = &mut *self;
        match std::pin::Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Ready(Some(Ok(chunk))) => {
                this.total += chunk.len();
                if this.total > this.limit {
                    this.failed = true;
                    return Poll::Ready(Some(Err(std::io::Error::other(format!(
                        "下载超过上限 {} MB（{}），已中断；可调整服务端 DP_FS_MAX_DOWNLOAD_MB",
                        this.limit / 1024 / 1024,
                        this.path
                    )))));
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(e))) => {
                this.failed = true;
                Poll::Ready(Some(Err(std::io::Error::other(format!(
                    "读取归档失败: {e}"
                )))))
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

/// 读到达第一个「真」文件头，返回 `(归档内的路径, 内容长度)`。
///
/// Docker 的归档里会先出现若干扩展条目（PAX/GNU longname）和目录条目，
/// 它们的数据块必须整块跳过，否则会把元数据当成文件内容吐给用户。
/// 这里只读头（512 字节一块），不碰文件内容本身。
async fn read_first_tar_entry<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> ApiResult<(String, u64)> {
    use tokio::io::AsyncReadExt;
    let mut header = [0u8; 512];
    // 最多跳 64 层扩展头，防止畸形归档让循环停不下来
    for _ in 0..64 {
        reader
            .read_exact(&mut header)
            .await
            .map_err(|e| ApiError::Docker(format!("读取归档头失败: {e}")))?;
        if header.iter().all(|b| *b == 0) {
            return Err(ApiError::BadRequest("归档里没有文件内容".into()));
        }
        let parsed = tar::Header::from_byte_slice(&header);
        let size = parsed.size().unwrap_or(0);
        let kind = parsed.entry_type();
        let skip = kind.is_pax_global_extensions()
            || kind.is_pax_local_extensions()
            || kind.is_gnu_longname()
            || kind.is_gnu_longlink()
            || kind.is_dir();
        if skip {
            // 跳过数据区（含 512 对齐填充）
            let padded = size.div_ceil(512) * 512;
            let mut remaining = padded;
            let mut scratch = vec![0u8; 8 * 1024];
            while remaining > 0 {
                let want = remaining.min(scratch.len() as u64) as usize;
                let n = reader
                    .read(&mut scratch[..want])
                    .await
                    .map_err(|e| ApiError::Docker(format!("跳过归档扩展块失败: {e}")))?;
                if n == 0 {
                    return Err(ApiError::BadRequest("归档提前结束".into()));
                }
                remaining -= n as u64;
            }
            continue;
        }
        let name = parsed
            .path()
            .ok()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        return Ok((name, size));
    }
    Err(ApiError::BadRequest(
        "归档条目扩展头过多，无法定位文件".into(),
    ))
}

/// 路径在容器内的类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PathKind {
    Dir,
    File,
    /// 链接指向的东西也算（`test -e` 语义）：悬空链接会落到这里
    Other,
    Missing,
}

/// 用容器内的一条 `sh -c` 判断路径类型。
///
/// `None` = 容器里跑不了命令（distroless 之类），由调用方回退到读归档头。
/// 这比「读归档头」便宜得多：Docker 是流式打包的，第一个字节之前
/// 它已经开始遍历整棵子树了。
async fn path_kind_via_exec(docker: &bollard::Docker, id: &str, path: &str) -> Option<PathKind> {
    let probe = r#"
if [ -d "$1" ]; then echo d
elif [ -f "$1" ]; then echo f
elif [ -e "$1" ] || [ -L "$1" ]; then echo o
else echo x; fi
"#;
    let (code, out, _err) = exec_capture(
        docker,
        id,
        vec![
            "sh".to_string(),
            "-c".to_string(),
            probe.to_string(),
            "dp-type".to_string(),
            path.to_string(),
        ],
    )
    .await
    .ok()?;
    if code != 0 {
        return None;
    }
    Some(match out.trim() {
        "d" => PathKind::Dir,
        "f" => PathKind::File,
        "o" => PathKind::Other,
        "x" => PathKind::Missing,
        _ => return None,
    })
}

/// 组装下载响应（流式）。
///
/// `size` 已知时给出 `Content-Length`（文件下载，浏览器能显示进度条）；
/// 目录打包是边压边发，长度未知就不给，靠 chunked 传输。
fn build_download_stream(
    body: impl futures::Stream<Item = Result<bytes::Bytes, std::io::Error>> + Send + 'static,
    filename: &str,
    mime: &str,
    size: Option<u64>,
) -> Response {
    // 中文文件名必须走 RFC 5987 的 filename*，否则浏览器存成乱码
    let ascii: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let disposition = format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{}",
        percent_encode(filename)
    );
    let mut res = Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_str(mime)
                .unwrap_or(HeaderValue::from_static("application/octet-stream")),
        )
        .header(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition).unwrap_or(HeaderValue::from_static("attachment")),
        )
        .header(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
    // 已知长度就显式给出：浏览器才能显示下载进度，也能识别是否被截断
    if let Some(size) = size {
        res = res.header(header::CONTENT_LENGTH, size.to_string());
    }
    res.body(Body::from_stream(body))
        .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "构建响应失败").into_response())
}

fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// PUT /api/containers/{id}/files —— 新建/覆盖文本文件
pub async fn write_file(
    State(state): State<AppState>,
    user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<WriteFileReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let path = normalize_path(&req.path).map_err(ApiError::BadRequest)?;
    if path == "/" {
        return Err(ApiError::BadRequest("不能写入根目录".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;
    let tar = tar_one(&file_name(&path), req.content.as_bytes(), 0o644)?;
    upload_tar(&docker, &id, &parent_dir(&path), tar).await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "file.write",
        Some(path.clone()),
        Some(format!("{} 字节", req.content.len())),
        "ok",
    )
    .await;
    Ok(Json(json!({ "ok": true, "path": path })))
}

/// POST /api/containers/{id}/files/mkdir
pub async fn mkdir(
    State(state): State<AppState>,
    user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<MkdirReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let path = normalize_path(&req.path).map_err(ApiError::BadRequest)?;
    if path == "/" {
        return Err(ApiError::BadRequest("根目录已存在".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;
    let tar = tar_dir(&file_name(&path))?;
    upload_tar(&docker, &id, &parent_dir(&path), tar).await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "file.mkdir",
        Some(path.clone()),
        None,
        "ok",
    )
    .await;
    Ok(Json(json!({ "ok": true, "path": path })))
}

/// POST /api/containers/{id}/files/rename —— 同目录改名（跨目录请用 copy-move）
pub async fn rename(
    State(state): State<AppState>,
    user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<RenameReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let from = normalize_path(&req.from).map_err(ApiError::BadRequest)?;
    let to = normalize_path(&req.to).map_err(ApiError::BadRequest)?;
    if from == to {
        return Ok(Json(json!({ "ok": true, "path": to })));
    }
    if from == "/" || to == "/" {
        return Err(ApiError::BadRequest("不能对根目录改名".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;

    // 改名 = 读出归档 → 换顶层名字 → 写进目标父目录 → 删源
    let raw = download_raw(&docker, &id, &from, state.config.fs_max_transfer_bytes).await?;
    let tar = repack_with_new_name(&raw, &file_name(&to)).map_err(ApiError::Docker)?;
    upload_tar(&docker, &id, &parent_dir(&to), tar).await?;
    remove_path(&docker, &id, &from, true).await?;

    record(
        &state,
        Some(user.id),
        Some(user.username),
        "file.rename",
        Some(from.clone()),
        Some(format!("→ {to}")),
        "ok",
    )
    .await;
    Ok(Json(json!({ "ok": true, "path": to })))
}

/// POST /api/containers/{id}/files/delete
pub async fn delete(
    State(state): State<AppState>,
    user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<DeleteReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let path = normalize_path(&req.path).map_err(ApiError::BadRequest)?;
    if path == "/" {
        return Err(ApiError::BadRequest("不允许删除根目录".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;
    remove_path(&docker, &id, &path, req.recursive).await?;
    record(
        &state,
        Some(user.id),
        Some(user.username),
        "file.delete",
        Some(path.clone()),
        None,
        "ok",
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// POST /api/containers/{id}/files/copy-move
pub async fn copy_move(
    State(state): State<AppState>,
    user: AuthUser,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<CopyMoveReq>,
) -> ApiResult<Json<Value>> {
    user.require_operate()?;
    let from = normalize_path(&req.from).map_err(ApiError::BadRequest)?;
    let to = normalize_path(&req.to).map_err(ApiError::BadRequest)?;
    if from == "/" {
        return Err(ApiError::BadRequest("不能复制/移动根目录".into()));
    }
    if from == to {
        return Err(ApiError::BadRequest("源与目标相同".into()));
    }
    let (_host, docker) = crate::docker::connect(&state, req.host_id).await?;

    // 目标是已存在的目录时「放进该目录」，与文件管理器直觉一致
    let target = if to == "/" || is_dir(&docker, &id, &to).await? {
        join(&to, &file_name(&from))
    } else {
        to.clone()
    };
    // 防止把目录复制进它自己的子目录（会造成无限递归）
    if target == from || target.starts_with(&format!("{from}/")) {
        return Err(ApiError::BadRequest(
            "不能把目录复制/移动到它自己内部".into(),
        ));
    }

    let raw = download_raw(&docker, &id, &from, state.config.fs_max_transfer_bytes).await?;
    let tar = repack_with_new_name(&raw, &file_name(&target)).map_err(ApiError::Docker)?;
    upload_tar(&docker, &id, &parent_dir(&target), tar).await?;

    if !req.copy {
        remove_path(&docker, &id, &from, true).await?;
    }
    record(
        &state,
        Some(user.id),
        Some(user.username),
        if req.copy { "file.copy" } else { "file.move" },
        Some(from.clone()),
        Some(format!("→ {target}")),
        "ok",
    )
    .await;
    Ok(Json(json!({ "ok": true, "path": target })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rejects_relative_and_parent() {
        assert!(normalize_path("etc/passwd").is_err());
        assert!(normalize_path("/etc/../etc").is_err());
        assert!(normalize_path("  ").is_err());
    }

    #[test]
    fn normalize_collapses_slashes_and_dots() {
        assert_eq!(normalize_path("/a//b/./c").unwrap(), "/a/b/c");
        assert_eq!(normalize_path("/").unwrap(), "/");
        assert_eq!(normalize_path("/a/b/").unwrap(), "/a/b");
    }

    #[test]
    fn path_helpers() {
        assert_eq!(parent_dir("/a/b/c.txt"), "/a/b");
        assert_eq!(parent_dir("/a"), "/");
        assert_eq!(parent_dir("/"), "/");
        assert_eq!(file_name("/a/b/c.txt"), "c.txt");
        assert_eq!(file_name("/a/b/"), "b");
        assert_eq!(join("/", "x"), "/x");
        assert_eq!(join("/a", "x"), "/a/x");
    }

    #[test]
    fn mode_string_formats_permissions() {
        assert_eq!(mode_string(0o644), "rw-r--r--");
        assert_eq!(mode_string(0o755), "rwxr-xr-x");
    }

    #[test]
    fn textual_detection() {
        assert!(is_textual(
            &mime_guess::from_path("a.txt").first().unwrap(),
            b"hello"
        ));
        assert!(is_textual(
            &mime_guess::from_path("a.json").first().unwrap(),
            b"{\"a\":1}"
        ));
        assert!(!is_textual(
            &mime_guess::from_path("a.bin").first().unwrap(),
            &[0u8, 1, 2, 3]
        ));
        // 没有扩展名（mime_guess 返回 None，线上代码用 octet-stream 兜底），
        // 靠内容判定仍应识别为文本
        let unknown = mime_guess::from_path("Dockerfile").first_or_octet_stream();
        assert!(is_textual(&unknown, b"FROM alpine\n"));
    }

    #[test]
    fn tar_single_file_roundtrip() {
        let tar = tar_one("hello.txt", b"hi", 0o644).unwrap();
        let (name, data) = first_file_from_tar(&tar).unwrap();
        assert_eq!(name, "hello.txt");
        assert_eq!(data, b"hi");
    }

    #[test]
    fn tar_dir_entry_is_directory() {
        let tar = tar_dir("logs").unwrap();
        let mut archive = tar::Archive::new(Cursor::new(tar));
        let entry = archive.entries().unwrap().next().unwrap().unwrap();
        assert!(entry.header().entry_type().is_dir());
    }

    #[test]
    fn repack_renames_top_level_only() {
        let mut builder = tar::Builder::new(Vec::new());
        for (n, c) in [("old/a.txt", &b"aa"[..]), ("old/b/c.txt", &b"ccc"[..])] {
            let mut h = tar::Header::new_gnu();
            h.set_path(n).unwrap();
            h.set_size(c.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            builder.append(&h, c).unwrap();
        }
        let raw = builder.into_inner().unwrap();
        let out = repack_with_new_name(&raw, "new").unwrap();

        let mut archive = tar::Archive::new(Cursor::new(out));
        let names: Vec<String> = archive
            .entries()
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path().unwrap().to_string_lossy().to_string())
            .collect();
        assert!(names.contains(&"new/a.txt".to_string()), "{names:?}");
        assert!(names.contains(&"new/b/c.txt".to_string()), "{names:?}");
    }

    #[test]
    fn listing_aggregates_dir_size_and_sorts_dirs_first() {
        let mut builder = tar::Builder::new(Vec::new());
        // 目录条目
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(tar::EntryType::Directory);
        h.set_path("sub/").unwrap();
        h.set_size(0);
        h.set_mode(0o755);
        h.set_cksum();
        builder.append(&h, std::io::empty()).unwrap();
        // 目录里的两个文件（大小应累加到 sub 上）
        for (n, c) in [("sub/a.txt", &b"aa"[..]), ("sub/b.txt", &b"bbb"[..])] {
            let mut h = tar::Header::new_gnu();
            h.set_path(n).unwrap();
            h.set_size(c.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            builder.append(&h, c).unwrap();
        }
        // 顶层文件
        let mut h = tar::Header::new_gnu();
        h.set_path("z.txt").unwrap();
        h.set_size(1);
        h.set_mode(0o644);
        h.set_cksum();
        builder.append(&h, &b"z"[..]).unwrap();

        let data = builder.into_inner().unwrap();
        let entries = parse_listing(&data, "/app").unwrap();

        assert_eq!(entries.len(), 2, "{entries:?}");
        // 目录排在前面
        assert!(entries[0].is_dir);
        assert_eq!(entries[0].name, "sub");
        assert_eq!(entries[0].path, "/app/sub");
        assert_eq!(entries[0].size, 5, "目录大小应为子项之和");
        assert_eq!(entries[1].name, "z.txt");
        assert_eq!(entries[1].path, "/app/z.txt");
        assert!(!entries[1].is_dir);
    }

    #[test]
    fn listing_handles_absolute_archive_paths() {
        let mut builder = tar::Builder::new(Vec::new());
        let mut h = tar::Header::new_gnu();
        h.set_path("app/x.txt").unwrap();
        h.set_size(3);
        h.set_mode(0o644);
        h.set_cksum();
        builder.append(&h, &b"abc"[..]).unwrap();
        let data = builder.into_inner().unwrap();

        // 归档里带 `app/` 前缀，目标目录也是 /app，应正确剥离
        let entries = parse_listing(&data, "/app").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "x.txt");
        assert_eq!(entries[0].path, "/app/x.txt");
    }

    #[test]
    fn listing_ignores_self_directory_entry() {
        // 真实 Docker 的归档以「目录自身」条目开头：app/
        // 它不能被当成 app 目录里的一个子项（否则界面会多出一个同名子目录）
        let mut builder = tar::Builder::new(Vec::new());
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(tar::EntryType::Directory);
        h.set_path("app/").unwrap();
        h.set_size(0);
        h.set_mode(0o755);
        h.set_cksum();
        builder.append(&h, std::io::empty()).unwrap();
        for (n, c) in [("app/a.txt", &b"aa"[..]), ("app/sub/b.txt", &b"bbb"[..])] {
            let mut h = tar::Header::new_gnu();
            h.set_path(n).unwrap();
            h.set_size(c.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            builder.append(&h, c).unwrap();
        }
        let data = builder.into_inner().unwrap();
        let entries = parse_listing(&data, "/app").unwrap();
        assert!(
            !entries.iter().any(|e| e.name == "app"),
            "不应把目录自身当子项: {entries:?}"
        );
        assert!(entries.iter().any(|e| e.name == "a.txt" && !e.is_dir));
        assert!(entries.iter().any(|e| e.name == "sub" && e.is_dir));
    }

    /// 嵌套目录的归档条目同样以「目录自身 basename」开头：t2/, t2/a.txt。
    /// 曾经只按完整路径前缀（app/t2）匹配，导致列表里多出 /app/t2/t2。
    #[test]
    fn listing_handles_nested_dir_archive_paths() {
        let mut builder = tar::Builder::new(Vec::new());
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(tar::EntryType::Directory);
        h.set_path("t2/").unwrap();
        h.set_size(0);
        h.set_mode(0o755);
        h.set_cksum();
        builder.append(&h, std::io::empty()).unwrap();
        for (n, c) in [("t2/a.txt", &b"aa"[..]), ("t2/sub/b.txt", &b"bbb"[..])] {
            let mut h = tar::Header::new_gnu();
            h.set_path(n).unwrap();
            h.set_size(c.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            builder.append(&h, c).unwrap();
        }
        let data = builder.into_inner().unwrap();

        let entries = parse_listing(&data, "/app/t2").unwrap();
        assert_eq!(entries.len(), 2, "{entries:?}");
        assert_eq!(entries[0].name, "sub");
        assert_eq!(entries[0].path, "/app/t2/sub");
        assert_eq!(entries[1].name, "a.txt");
        assert_eq!(entries[1].path, "/app/t2/a.txt");
        assert!(
            !entries.iter().any(|e| e.name == "t2"),
            "不应出现同名嵌套目录: {entries:?}"
        );
    }

    /// 真实集群上踩过的坑：BusyBox 的 `wc -c < <目录>` 输出空行 + exit 1，
    /// 未清洗时 `sz` 变成 "\n0"，printf 把一行拆成两行 → 多出名为 `0` 的条目、
    /// 后面 mode/mtime 全部错位。这里锁定「字段齐全才收」的行为。
    #[test]
    fn exec_listing_parses_tsv_fields() {
        let out = "bin\td\t0\tdrwxr-xr-x\t1700000000\t\n\
                   docker-entrypoint.sh\tf\t1620\t-rwxr-xr-x\t1700000001\t\n\
                   link\tl\t0\tlrwxrwxrwx\t1700000002\t/usr/bin/x\n";
        let entries = parse_exec_listing(out, "/usr");
        assert_eq!(entries.len(), 3, "{entries:?}");

        let dir = entries.iter().find(|e| e.name == "bin").unwrap();
        assert!(dir.is_dir);
        assert_eq!(dir.mode.as_deref(), Some("drwxr-xr-x"));
        assert_eq!(dir.size, 0, "目录大小统一给 0");

        let file = entries
            .iter()
            .find(|e| e.name == "docker-entrypoint.sh")
            .unwrap();
        assert!(!file.is_dir && !file.is_symlink);
        assert_eq!(file.size, 1620);
        assert_eq!(file.path, "/usr/docker-entrypoint.sh");
        assert_eq!(file.modified, Some(1700000001));

        let link = entries.iter().find(|e| e.name == "link").unwrap();
        assert!(link.is_symlink);
        assert_eq!(link.link_target.as_deref(), Some("/usr/bin/x"));
    }

    /// 指向目录的符号链接（`ld`）：既要能进入浏览，也要标成链接。
    #[test]
    fn exec_listing_marks_dir_symlink() {
        let out = "lib\tld\t0\tdrwxr-xr-x\t1700000000\t../lib\n\
                   f.txt\tf\t9\t-rw-r--r--\t1700000001\t\n";
        let entries = parse_exec_listing(out, "/opt");
        let link = entries.iter().find(|e| e.name == "lib").unwrap();
        assert!(link.is_dir, "指向目录的链接应当可以进入");
        assert!(link.is_symlink, "同时要标出是链接");
        assert_eq!(link.link_target.as_deref(), Some("../lib"));
        // 目录（含目录链接）大小统一 0，避免前端把链接大小显示成 0 字节误导用户
        assert_eq!(link.size, 0);
    }

    /// 被截断的行（字段不足）必须丢掉，不能当条目塞进列表。
    #[test]
    fn exec_listing_drops_malformed_lines() {
        let out = "0\n\na.txt\tf\t3\t-rw-r--r--\t1700000000\t\n";
        let entries = parse_exec_listing(out, "/app");
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert_eq!(entries[0].name, "a.txt");
        assert_eq!(entries[0].size, 3);
    }

    /// 目录优先，其余按名称升序。
    #[test]
    fn exec_listing_sorts_dirs_first() {
        let out = "b.txt\tf\t1\t-rw-r--r--\t1\t\n\
                   zdir\td\t0\tdrwxr-xr-x\t1\t\n\
                   a.txt\tf\t1\t-rw-r--r--\t1\t\n";
        let entries = parse_exec_listing(out, "/x");
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["zdir", "a.txt", "b.txt"]);
    }

    #[test]
    fn download_filename_encoding_is_rfc5987() {
        assert_eq!(percent_encode("a b.txt"), "a%20b.txt");
        assert_eq!(percent_encode("日志.txt"), "%E6%97%A5%E5%BF%97.txt");
    }
}
