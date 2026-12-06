-- 0004_compose_projects.sql — 保存 compose 项目的原始文件内容
--
-- 面板是用 Docker Engine API「手工」编排的，不调用 docker compose CLI，
-- 因此原始 YAML 只有面板自己知道。存下来才能回答用户最常问的一句话：
-- 「这个容器当初的 compose 文件到底写了什么？」
--
-- 与项目名 + 集群绑定：同一个项目名可以在不同集群里各存一份。

CREATE TABLE IF NOT EXISTS compose_projects (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id    INTEGER,
    project    TEXT NOT NULL,
    yaml       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (host_id, project)
);
