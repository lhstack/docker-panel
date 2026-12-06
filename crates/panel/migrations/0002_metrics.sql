-- 0002_metrics.sql — 资源采样与设置项

CREATE TABLE IF NOT EXISTS metrics (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id    INTEGER NOT NULL,
    scope      TEXT NOT NULL DEFAULT 'host',   -- host | container
    target     TEXT NOT NULL DEFAULT '',       -- 容器名或空
    cpu        REAL NOT NULL DEFAULT 0,
    mem        REAL NOT NULL DEFAULT 0,
    mem_limit  REAL NOT NULL DEFAULT 0,
    rx         REAL NOT NULL DEFAULT 0,
    tx         REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_metrics_lookup ON metrics(host_id, scope, target, created_at DESC);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
    ('site_name', 'Docker Panel', strftime('%s','now')),
    ('metrics_enabled', '1', strftime('%s','now')),
    ('metrics_interval_s', '30', strftime('%s','now')),
    ('metrics_retention_h', '72', strftime('%s','now')),
    ('alert_enabled', '1', strftime('%s','now'));
