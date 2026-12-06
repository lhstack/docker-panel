//! 容器内 Shell 探测。
//!
//! 本项目的终端是在**容器里**执行命令（Docker exec），不是宿主机 PTY，
//! 所以「在执行 Shell 的那台机器上探测」在这里等价于「在目标容器里探测」：
//! 浏览器所在系统无关，面板服务器上的 `/bin/zsh` 也无关。
//!
//! 设计上遵循三条约束：
//! 1. **前端只传 shellId**，后端解析成自己认可的绝对路径与固定参数，
//!    绝不接受前端给的可执行路径/参数/命令行。
//! 2. 探测**只查文件是否存在且可执行**，不启动候选 Shell、不读用户启动脚本。
//!    真正的可用性检查发生在 `spawn`（exec start）那一刻，失败必须如实报错。
//! 3. ID 稳定且不泄露路径；同一种 Shell 有多份安装时用可区分的名称。

use bollard::exec::{CreateExecOptions, StartExecResults};
use futures::StreamExt;

use crate::error::ApiError;

/// 候选 Shell 的固定绝对路径清单。
///
/// 顺序即默认偏好：容器里优先 bash（体验最好），其次 zsh/ash/dash/fish，
/// 最后才是 POSIX sh。BusyBox 的 `/bin/sh` 与 `/bin/ash` 常是同一个文件，
/// 但入口名决定行为，所以两条都保留、不按 realpath 去重。
pub const CANDIDATES: [(&str, &str); 9] = [
    ("bash", "/bin/bash"),
    ("bash", "/usr/bin/bash"),
    ("zsh", "/bin/zsh"),
    ("zsh", "/usr/bin/zsh"),
    ("ash", "/bin/ash"),
    ("dash", "/bin/dash"),
    ("dash", "/usr/bin/dash"),
    ("fish", "/usr/bin/fish"),
    ("sh", "/bin/sh"),
];

/// 允许的 Shell 类型（白名单）。不在白名单的探测结果直接丢弃。
pub const ALLOWED_KINDS: [&str; 6] = ["bash", "zsh", "ash", "dash", "fish", "sh"];

/// 探测脚本：只做 `-f` + `-x` 判断，逐行输出命中的绝对路径。
///
/// 用 `\n` 分隔、单引号包裹，避免容器内 shell 的解析差异；
/// 不含任何用户输入，因此不存在注入面。
const PROBE_SCRIPT: &str = "for p in \
/bin/bash /usr/bin/bash /bin/zsh /usr/bin/zsh /bin/ash /bin/dash /usr/bin/dash /usr/bin/fish /bin/sh; do \
if [ -f \"$p\" ] && [ -x \"$p\" ]; then printf '%s\\n' \"$p\"; fi; done";

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub struct ShellInfo {
    /// 稳定 ID（如 `bash`、`bash-2`），前端只回传这个
    pub id: String,
    /// UI 展示名（如「Bash」「Ash（BusyBox）」）
    pub label: String,
    /// Shell 类型，必须在 `ALLOWED_KINDS` 内
    pub kind: String,
    /// 实际启动的绝对路径，仅用于服务端内部与展示；不接受前端回传
    pub path: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ShellList {
    pub default_shell_id: Option<String>,
    pub shells: Vec<ShellInfo>,
}

impl ShellList {
    pub fn resolve(&self, id: &str) -> Option<&ShellInfo> {
        self.shells.iter().find(|s| s.id == id)
    }
}

/// 把探测到的路径列表整理成稳定的 ID + 展示名。
///
/// - 去重：同一绝对路径只出现一次
/// - 同 kind 多份安装：`bash`、`bash-2`，展示名加目录区分
/// - 丢弃不在白名单的 kind（防御：探测脚本被篡改也不会带出奇怪的东西）
pub fn build_shells(paths: &[String]) -> Vec<ShellInfo> {
    let mut out: Vec<ShellInfo> = Vec::new();
    for path in paths {
        let kind = match path.rsplit('/').next() {
            Some(name) if ALLOWED_KINDS.contains(&name) => name.to_string(),
            _ => continue,
        };
        // 必须是绝对路径且不含可疑片段
        if !path.starts_with('/') || path.contains("..") || path.contains(char::is_whitespace) {
            continue;
        }
        if out.iter().any(|s| &s.path == path) {
            continue;
        }

        let same_kind = out.iter().filter(|s| s.kind == kind).count();
        let id = if same_kind == 0 {
            kind.clone()
        } else {
            format!("{kind}-{}", same_kind + 1)
        };
        let label = label_for(&kind, path, same_kind);
        out.push(ShellInfo {
            id,
            label,
            kind,
            path: path.clone(),
        });
    }
    out
}

/// 展示名：首份用「Bash」这种通名，重复安装时附上目录/发行版线索。
fn label_for(kind: &str, path: &str, same_kind: usize) -> String {
    let base = match kind {
        "bash" => "Bash".to_string(),
        "zsh" => "Zsh".to_string(),
        "ash" => "Ash".to_string(),
        "dash" => "Dash".to_string(),
        "fish" => "Fish".to_string(),
        "sh" => "sh".to_string(),
        other => other.to_string(),
    };
    if same_kind == 0 {
        // BusyBox 的 sh 常见于精简镜像，给个便于识别的提示
        if kind == "sh" {
            return "sh（POSIX）".to_string();
        }
        return base;
    }
    let dir = path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
    format!("{base}（{dir}）")
}

/// 默认选择：用途上最顺手的优先。
///
/// 容器终端绝大多数场景是「进去看看」，bash 体验最好；
/// 没有 bash 时退回 sh（任何 Linux 镜像都有），再退到其余。
const PREFERENCE: [&str; 6] = ["bash", "zsh", "ash", "dash", "fish", "sh"];

pub fn pick_default(shells: &[ShellInfo]) -> Option<String> {
    PREFERENCE
        .iter()
        .find_map(|k| shells.iter().find(|s| s.kind == *k))
        .map(|s| s.id.clone())
}

/// 在容器内探测可用 Shell。
///
/// 用 `exec` 跑一段固定的只读脚本（不启动候选 Shell 本身）。
/// 容器可能没有 `/bin/sh`（scratch/distroless），此时 Docker 会返回错误，
/// 这里转换成可读的提示而不是 500。
pub async fn detect(docker: &bollard::Docker, container: &str) -> Result<ShellList, ApiError> {
    let exec = docker
        .create_exec(
            container,
            CreateExecOptions {
                attach_stdout: Some(true),
                attach_stderr: Some(true),
                tty: Some(false),
                cmd: Some(vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    PROBE_SCRIPT.to_string(),
                ]),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| {
            ApiError::BadRequest(format!(
                "无法在容器内探测 Shell（容器可能没有 /bin/sh）：{e}"
            ))
        })?;

    let started = docker
        .start_exec(
            &exec.id,
            Some(bollard::exec::StartExecOptions {
                detach: false,
                tty: false,
                output_capacity: Some(8 * 1024),
            }),
        )
        .await?;

    let mut output = match started {
        StartExecResults::Attached { output, .. } => output,
        StartExecResults::Detached => {
            return Err(ApiError::Internal("探测 exec 未能附加到容器".into()));
        }
    };

    let mut buf = String::new();
    // 探测是只读短脚本，给它 5 秒上限，避免卡住整个请求
    let read = async {
        while let Some(chunk) = output.next().await {
            if let Ok(log) = chunk {
                buf.push_str(&String::from_utf8_lossy(log.as_ref()));
            }
        }
    };
    if tokio::time::timeout(std::time::Duration::from_secs(5), read)
        .await
        .is_err()
    {
        return Err(ApiError::BadRequest("探测 Shell 超时".into()));
    }

    let paths: Vec<String> = buf
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| l.starts_with('/'))
        .collect();

    let shells = build_shells(&paths);
    let default_shell_id = pick_default(&shells);
    Ok(ShellList {
        default_shell_id,
        shells,
    })
}

/// 服务端解析 shellId → 绝对路径。
///
/// 绝不允许前端直接指定路径：只接受本次探测结果里的 ID。
pub fn resolve_id<'a>(list: &'a ShellList, id: &str) -> Result<&'a ShellInfo, ApiError> {
    list.resolve(id).ok_or_else(|| {
        ApiError::BadRequest(format!(
            "未知的 shellId: {id}（可选值：{}）",
            list.shells
                .iter()
                .map(|s| s.id.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ))
    })
}

/// 解析前端传入的 Shell 引用。
///
/// 新前端只传 `shellId`（如 `bash`）。为兼容旧前端（传 `/bin/sh` 这种路径），
/// 这里允许「路径」形式，但必须与服务端**探测结果里的某条完全相等**才接受——
/// 等价于把用户输入当 ID 查表，而不是当可执行路径用。
/// 因此 `/bin/sh;rm -rf /`、`/usr/bin/env` 这类依然被拒绝。
pub fn resolve_requested<'a>(
    list: &'a ShellList,
    requested: &str,
) -> Result<&'a ShellInfo, ApiError> {
    let requested = requested.trim();
    if requested.starts_with('/') {
        return list
            .shells
            .iter()
            .find(|s| s.path == requested)
            .ok_or_else(|| {
                ApiError::BadRequest(format!(
                    "容器内没有可用的 Shell: {requested}（已探测到：{}）",
                    list.shells
                        .iter()
                        .map(|s| s.path.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                ))
            });
    }
    resolve_id(list, requested)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn builds_stable_ids_in_probe_order() {
        let shells = build_shells(&p(&["/bin/bash", "/bin/sh"]));
        assert_eq!(shells.len(), 2);
        assert_eq!(shells[0].id, "bash");
        assert_eq!(shells[0].kind, "bash");
        assert_eq!(shells[0].label, "Bash");
        assert_eq!(shells[1].id, "sh");
        assert_eq!(shells[1].label, "sh（POSIX）");
    }

    #[test]
    fn duplicate_kinds_get_distinguishable_ids_and_labels() {
        let shells = build_shells(&p(&["/bin/bash", "/usr/bin/bash"]));
        assert_eq!(shells.len(), 2);
        assert_eq!(shells[0].id, "bash");
        assert_eq!(shells[1].id, "bash-2");
        assert!(shells[1].label.contains("/usr/bin"));
        assert_ne!(shells[0].label, shells[1].label);
    }

    #[test]
    fn busybox_sh_and_ash_are_both_kept() {
        // 同一个二进制文件，但入口名不同、行为不同，不能按 realpath 去重
        let shells = build_shells(&p(&["/bin/ash", "/bin/sh"]));
        assert_eq!(shells.len(), 2);
        assert_eq!(shells[0].kind, "ash");
        assert_eq!(shells[1].kind, "sh");
    }

    #[test]
    fn duplicates_of_same_path_are_deduped() {
        let shells = build_shells(&p(&["/bin/sh", "/bin/sh"]));
        assert_eq!(shells.len(), 1);
    }

    #[test]
    fn unknown_kinds_and_relative_paths_are_dropped() {
        let shells = build_shells(&p(&[
            "/bin/cat",           // 不在白名单
            "bin/sh",             // 非绝对路径
            "/bin/../etc/passwd", // 路径穿越
            "/opt/my shell",      // 含空格
            "/bin/sh",
        ]));
        assert_eq!(shells.len(), 1);
        assert_eq!(shells[0].path, "/bin/sh");
    }

    #[test]
    fn empty_probe_yields_empty_list_and_no_default() {
        let shells = build_shells(&[]);
        assert!(shells.is_empty());
        assert_eq!(pick_default(&shells), None);
    }

    #[test]
    fn default_prefers_bash_then_falls_back_in_order() {
        let with_bash = build_shells(&p(&["/bin/sh", "/bin/bash"]));
        assert_eq!(pick_default(&with_bash).as_deref(), Some("bash"));

        let only_sh = build_shells(&p(&["/bin/sh"]));
        assert_eq!(pick_default(&only_sh).as_deref(), Some("sh"));

        let ash_and_sh = build_shells(&p(&["/bin/sh", "/bin/ash"]));
        assert_eq!(pick_default(&ash_and_sh).as_deref(), Some("ash"));

        let fish_only = build_shells(&p(&["/usr/bin/fish"]));
        assert_eq!(pick_default(&fish_only).as_deref(), Some("fish"));
    }

    #[test]
    fn resolve_id_rejects_unknown_and_paths() {
        let shells = build_shells(&p(&["/bin/bash"]));
        let list = ShellList {
            default_shell_id: pick_default(&shells),
            shells,
        };
        assert_eq!(resolve_id(&list, "bash").unwrap().path, "/bin/bash");
        // 未知 ID 与白名单外路径必须被拒绝
        assert!(resolve_id(&list, "/bin/bash").is_err());
        assert!(resolve_id(&list, "/bin/cat").is_err());
        assert!(resolve_id(&list, "").is_err());
    }

    #[test]
    fn resolve_requested_accepts_legacy_path_only_when_probed() {
        let shells = build_shells(&p(&["/bin/bash", "/bin/sh"]));
        let list = ShellList {
            default_shell_id: pick_default(&shells),
            shells,
        };
        // 旧前端的路径写法：仅当它与探测结果一致时接受
        assert_eq!(resolve_requested(&list, "/bin/sh").unwrap().path, "/bin/sh");
        // 新前端的 ID 写法
        assert_eq!(resolve_requested(&list, "bash").unwrap().path, "/bin/bash");

        // 关键安全断言：这些都不能通过
        for bad in [
            "/bin/cat",
            "/usr/bin/env",
            "/bin/sh -c whoami",
            "/bin/sh;rm -rf /",
            "../../bin/sh",
            "/tmp/evil",
            "",
        ] {
            assert!(resolve_requested(&list, bad).is_err(), "应拒绝: {bad}");
        }
    }
}
