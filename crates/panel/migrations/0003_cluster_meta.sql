-- 0003_cluster_meta.sql — 集群（Docker 主机）管理增强
--
-- 集群定义以本表为准：连接信息、启停、默认与标签都持久化在 SQLite 里，
-- 页面可以随时增删改查，不依赖任何部署期环境变量。

-- 标签（逗号分隔），用于「环境/prod」「机房/北京」这类分组展示
ALTER TABLE hosts ADD COLUMN tags TEXT NOT NULL DEFAULT '';
-- 最近一次探活成功时间与耗时，便于离线排查
ALTER TABLE hosts ADD COLUMN last_seen_at INTEGER;
ALTER TABLE hosts ADD COLUMN last_latency_ms INTEGER;
-- 最近一次探活失败原因（成功时清空）
ALTER TABLE hosts ADD COLUMN last_error TEXT;
-- 最近一次探到的引擎版本，离线时界面仍可展示
ALTER TABLE hosts ADD COLUMN server_version TEXT;

CREATE INDEX IF NOT EXISTS idx_hosts_default ON hosts(is_default DESC, id ASC);
