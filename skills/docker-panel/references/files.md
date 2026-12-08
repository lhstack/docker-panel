# files（容器内文件系统）

浏览、读取、写入、复制移动、删除**容器内**的文件。所有路径都是容器内的绝对路径。
`<容器id>` 接受 id 或容器名。

底层：能跑 `sh` 的容器优先用极快的内置命令（`ls`/`stat`）列目录，
distroless 这类没有 shell 的镜像回退到 Docker 的 `/archive` 接口（会把子树打包）。

## files list

```sh
node cli/docker-panel.mjs files list 2f1c
node cli/docker-panel.mjs files list 2f1c --path /etc
```

```json
{
  "path": "/etc",
  "method": "exec",
  "entries": [
    { "name": "hosts", "path": "/etc/hosts", "is_dir": false, "is_symlink": false,
      "link_target": null, "size": 213, "modified": 1733400000, "mode": "rw-r--r--" },
    { "name": "nginx", "path": "/etc/nginx", "is_dir": true, "is_symlink": false,
      "link_target": null, "size": 4096, "modified": 1733400000, "mode": "rwxr-xr-x" }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `is_dir` / `is_symlink` | 类型标记；链接另有 `link_target` |
| `size` | 字节数（目录为其中条目大小之和；归档回退只能给出文件大小） |
| `modified` | Unix 秒，可能为 `null` |
| `mode` | `rw-r--r--` 这种 rwx 串（不是数字） |
| `method` | `exec`（容器内有 shell）或 `archive`（回退到归档方案，大目录会慢且占内存） |

路径不存在返回 `404`；请求的是文件而非目录返回 `400`。

## files cat

```sh
node cli/docker-panel.mjs files cat 2f1c --path /etc/nginx/nginx.conf
node cli/docker-panel.mjs files cat 2f1c --path /etc/hosts --json
```

返回 `{ path, size, mime, is_text, content }`。文本按 UTF-8 预览，二进制时
`is_text: false`、`content` 为空 —— 这时用 `files get` 下载原文件。

预览上限由面板配置决定（`DP_FS_MAX_READ_MB`，默认 32MB），超限会报错而不是把面板内存打满。
判断「文本」的规则：MIME 是 `text/*` 或常见文本类型 / 无 NUL 字节 / 可打印字符占比 > 90%。

## files get

```sh
node cli/docker-panel.mjs files get 2f1c --path /var/log/app.log
node cli/docker-panel.mjs files get 2f1c --path /var/log --out ./app-logs.tgz
node cli/docker-panel.mjs files get 2f1c --path /app/config.yml --out ./config.yml
```

| 选项 | 说明 |
| --- | --- |
| `--path` | **必填**。容器内路径 |
| `--out` | 本地保存路径；省略时用路径的 basename |

- **文件** → 原样字节；
- **目录** → `tar.gz` 打包下载（服务端流式压缩，内存 O(1)）。

下载上限 `DP_FS_MAX_DOWNLOAD_MB`（默认 4GB）只是防跑飞；这是流式传输，超限表现为连接中断
（响应头已经发出，无法再改状态码）。

## files put

```sh
node cli/docker-panel.mjs files put 2f1c --path /etc/motd --file ./motd.txt
node cli/docker-panel.mjs files put 2f1c --path /app/flag --content 'v=2'
```

新建或**覆盖**文本文件（权限 0644，不保留原文件属主/权限）。不能写根目录。
写二进制请先在宿主机放进卷，或用 `docker cp` —— 这个接口只传文本（JSON body）。

## files mkdir

```sh
node cli/docker-panel.mjs files mkdir 2f1c --path /opt/app/cache/logs
```

建目录（含中间层级）。目录已存在不算错误。

## files mv

```sh
node cli/docker-panel.mjs files mv 2f1c --from /etc/app.conf --to /etc/app.conf.bak
```

**同目录改名**。跨目录请用 `files move`（改名接口只换 basename）。

## files cp / files move

```sh
node cli/docker-panel.mjs files cp   2f1c --from /app/config.yml --to /backup/config.yml
node cli/docker-panel.mjs files move 2f1c --from /tmp/upload.bin  --to /data/upload.bin
```

| 选项 | 说明 |
| --- | --- |
| `--from` | 源路径（不能是根目录） |
| `--to` | 目标路径。**目标是已存在目录时，会把它放进去**（与文件管理器直觉一致） |

实现是「下载 → 改归档里的名字 → 上传」，所以整个子树要经过面板内存：
搬运上限由 `DP_FS_MAX_TRANSFER_MB` 控制（默认 64MB），超过会明确报错。
大文件/大目录请在容器内用 `files exec` 跑 `cp`/`mv`，比走面板快且不吃内存。

约束：源与目标不能相同；不能把目录复制/移动到它自己的子目录里（会无限递归）。

## files rm

```sh
node cli/docker-panel.mjs files rm 2f1c --path /tmp/old.log --yes
node cli/docker-panel.mjs files rm 2f1c --path /tmp/build --yes      # 目录递归删
```

- `--recursive` 默认开启（删目录需要它）；
- 不允许删根目录；
- `--yes` 必填；每次删除都写审计日志 `file.delete`。

## 什么时候该用终端而不是这套命令

| 场景 | 建议 |
| --- | --- |
| 大文件 / 大目录搬运 | `containers exec --command 'cp -a /a /b'` |
| 需要保留属主、权限、xattr | 终端里 `chown` / `chmod` / `rsync` |
| 二进制写入 | 走卷、或用终端里的 `base64 -d` |
| 只是看几行日志 | `files cat` 足够，比开终端轻 |
