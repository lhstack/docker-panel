-- 0005_build_history.sql — 镜像构建历史
--
-- 每次「在某个集群上构建某个 tag」都记一行，失败也记（含错误信息与日志尾部）。
-- 用户最需要回答的两个问题靠它：
--   1. 这个镜像最后一次构建是什么时候、在哪个集群、成功了吗？
--   2. 失败了报的什么错？
--
-- host_id 为 NULL 表示当时的「默认集群」（与 hosts 表的默认项对应），
-- 同时冗余存 host_name，避免集群被删后历史变成一堆 NULL 看不出内容。

CREATE TABLE IF NOT EXISTS build_history (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id       INTEGER,
    host_name     TEXT NOT NULL,
    tag           TEXT NOT NULL,
    dockerfile    TEXT NOT NULL,
    -- 上下文文件清单，逗号分隔
    context_files TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL,
    image_id      TEXT,
    message       TEXT,
    -- 构建日志尾部（最多几百行），失败时用于排错
    detail        TEXT,
    username      TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL,
    duration_ms   INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_build_history_created ON build_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_build_history_tag ON build_history (tag);
