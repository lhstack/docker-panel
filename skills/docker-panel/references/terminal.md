# terminal（containers exec）

在**目标容器内**执行命令或进入交互式 Shell。链路是浏览器/CLI ⇄ WebSocket ⇄ Docker exec，
语义等价于 `docker exec -it <容器> bash`，不是在面板服务器上开 PTY。

## 一次性执行

```sh
node cli/docker-panel.mjs containers exec 2f1c --command 'ls -l /app'
node cli/docker-panel.mjs containers exec 2f1c --command 'cat /etc/os-release' --timeout 10
node cli/docker-panel.mjs containers exec api --command 'env | sort'
```

| 选项 | 说明 |
| --- | --- |
| `--command` | 一次性命令。CLI 会把它写进 Shell 并在之后发 `exit` 收尾 |
| `--timeout <秒>` | 一次性执行的兜底超时，默认 30；超时会断开并返回 0 |
| `--shell <id>` | 指定用哪个 Shell（id 来自 `containers shells`），省略用探测到的默认项 |
| `--cols` / `--rows` | 终端尺寸，默认 120×32（影响 `ls` 分栏、`progress bar` 等） |

`--command` 里的内容由容器内的 Shell 解释，所以管道、重定向、`&&` 都可以用。
需要非 Shell 程序（比如 `cat` 一个二进制）时同样走这条路径，注意输出是原始字节流。

退出码约定：命令本身失败不会让 CLI 退出码非 0（Shell 的 `exit` 被吞掉了），
需要判断结果就在命令里显式带上，例如 `--command 'test -f /app/ok'` 之后看输出。

## 交互式终端

```sh
node cli/docker-panel.mjs containers exec 2f1c
node cli/docker-panel.mjs containers exec 2f1c --shell sh
```

在 TTY 里运行时自动进入交互模式（raw mode）：

- 键盘输入原样转发给容器内 Shell —— `cd`、变量、`vim`、`top` 这类全屏程序都正常；
- 终端尺寸变化不会自动重报（CLI 没有 `SIGWINCH` 处理），需要时用 `--cols/--rows` 指定；
- `Ctrl+C` 发送 `SIGINT`（`\x03`）到容器，**不会**退出 CLI；`Ctrl+D` 或输入 `exit` 结束会话；
- 非 TTY（管道 / CI）下不会进交互模式，请改用 `--command`。

## 协议细节（需要自己实现客户端时）

```
GET /api/containers/{id}/exec?token=<JWT>&host_id=<id>&shell_id=bash&cols=120&rows=32
→ 101 Switching Protocols
```

WebSocket 带不了 `Authorization` 头，面板因此接受 `?token=` 作为回退鉴权手段
（普通请求仍以 `Authorization: Bearer` 为主）。

客户端 → 服务端（JSON 文本帧）：

```json
{"type":"input","data":"ls\r"}
{"type":"resize","cols":120,"rows":30}
{"type":"ping"}
```

服务端 → 客户端：

| 帧 | 内容 |
| --- | --- |
| 二进制帧 | 终端原始输出（**不解码 UTF-8**，多字节字符可能跨帧） |
| `{"type":"ready","shell":"bash"}` | 会话就绪，一定在第一批输出之前到达 |
| `{"type":"pong"}` | 心跳应答 |
| `{"type":"error","message":"…"}` | 错误（连接会随后关闭） |
| `{"type":"exit"}` | 会话结束 |

鉴权与 Shell 解析都在 upgrade **之前**完成：非法令牌 / 容器里没有可用 Shell 时
直接返回 HTTP 错误码，而不是先给一个 101 再在帧里报错。

安全约束：

- 前端只能传 `shell_id`（如 `bash`），服务端解析成白名单内的绝对路径，
  不接受路径、参数或命令行字符串；
- 每次 exec 都写一条 `container.exec` 审计日志（含实际使用的 Shell 路径）。
