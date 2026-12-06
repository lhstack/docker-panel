//! 数据库连接、迁移与初始数据。

use sqlx::sqlite::SqlitePoolOptions;
use sqlx::SqlitePool;

pub mod models;

pub use models::*;

pub async fn connect(database_url: &str) -> anyhow::Result<SqlitePool> {
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                // WAL 提升并发读写能力；busy_timeout 避免瞬时锁冲突
                sqlx::query("PRAGMA journal_mode=WAL")
                    .execute(&mut *conn)
                    .await
                    .ok();
                sqlx::query("PRAGMA synchronous=NORMAL")
                    .execute(&mut *conn)
                    .await
                    .ok();
                sqlx::query("PRAGMA busy_timeout=5000")
                    .execute(&mut *conn)
                    .await
                    .ok();
                sqlx::query("PRAGMA foreign_keys=ON")
                    .execute(&mut *conn)
                    .await
                    .ok();
                Ok(())
            })
        })
        .connect(database_url)
        .await?;
    Ok(pool)
}

pub async fn migrate(pool: &SqlitePool) -> anyhow::Result<()> {
    sqlx::migrate!("./migrations").run(pool).await?;
    Ok(())
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

/// 首次启动时创建管理员账号，并在**首次启动**时写入一个**引导用**的集群候选。
///
/// 注意：集群是数据库里的一等公民（`hosts` 表 + `/api/hosts`），这里只负责在
/// **完全空库**时给出一个可用的初始项，避免新部署打开就是空白；之后
/// 增删改查全部来自界面，本函数不会在任何情况下覆盖或补全已有集群。
/// 用一个持久化的 `cluster_seeded` 标记保证引导只发生一次：即使管理员把集群
/// 全部删掉（合法状态），重启也不会被环境变量重新塞回来。
pub async fn seed(
    pool: &SqlitePool,
    admin_password: Option<&str>,
    bootstrap_host: Option<&str>,
    auto_discover: bool,
) -> anyhow::Result<()> {
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
        .fetch_one(pool)
        .await?;

    if count == 0 {
        // 首次启动：生成随机密码并打印到日志，避免弱口令写入代码库
        let password = admin_password
            .map(|s| s.to_string())
            .unwrap_or_else(|| random_password(16));
        let hash = crate::auth::hash_password(&password)?;
        sqlx::query(
            "INSERT INTO users (username, password_hash, display_name, role, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'admin', ?4, ?4)",
        )
        .bind("admin")
        .bind(hash)
        .bind("管理员")
        .bind(now())
        .execute(pool)
        .await?;

        if admin_password.is_none() {
            tracing::warn!("══════════════════════════════════════════════");
            tracing::warn!(" 已创建初始管理员账号");
            tracing::warn!("   用户名: admin");
            tracing::warn!("   密码  : {password}");
            tracing::warn!(" 请登录后立即修改密码（DP_ADMIN_PASSWORD 可自定义）");
            tracing::warn!("══════════════════════════════════════════════");
        }
    }

    let hosts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM hosts")
        .fetch_one(pool)
        .await?;

    // 「已引导过」标记：只在空库首次启动时写一次，之后永不撤销。
    // 否则用户把集群删到 0 台后重启，bootstrap 会插回来 —— 那就等于用环境变量
    // 覆盖了用户在界面上做的操作，正是本项目明确要避免的行为。
    let seeded: Option<String> =
        sqlx::query_scalar("SELECT value FROM settings WHERE key = '_cluster_seeded'")
            .fetch_optional(pool)
            .await?;
    if seeded.as_deref() != Some("1") {
        if hosts == 0 && auto_discover {
            // 引导候选：显式给出的地址优先（容错处理容器内挂载的 socket 路径或远端 TCP），
            // 未给出时默认探测本机 socket。它只是「初始一条记录」，不是集群列表的定义来源。
            let (kind, address, remark) =
                match bootstrap_host.map(|s| s.trim()).filter(|s| !s.is_empty()) {
                    Some(raw) => {
                        let normalized = raw
                            .trim_start_matches("tcp://")
                            .trim_start_matches("http://")
                            .trim_start_matches("unix://");
                        // 形如 host:port 视为 TCP，否则当作 unix socket 路径
                        if normalized.contains(':') && !normalized.starts_with('/') {
                            (
                                "tcp",
                                normalized.to_string(),
                                "首次启动引导项（可在集群管理中修改）",
                            )
                        } else {
                            (
                                "unix",
                                normalized.to_string(),
                                "首次启动引导项（可在集群管理中修改）",
                            )
                        }
                    }
                    None => (
                        "unix",
                        "/var/run/docker.sock".to_string(),
                        "首次启动引导项（本机 Docker）",
                    ),
                };
            let ts = now();
            sqlx::query(
                "INSERT INTO hosts (name, kind, address, enabled, is_default, remark, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 1, 1, ?4, ?5, ?5)",
            )
            .bind("本机 Docker")
            .bind(kind)
            .bind(&address)
            .bind(remark)
            .bind(ts)
            .execute(pool)
            .await?;
        }
        // 无论这次是否真的插入了集群，都记为「已引导」，保证只做一次。
        sqlx::query(
            "INSERT INTO settings (key, value, updated_at) VALUES ('_cluster_seeded', '1', ?1)
             ON CONFLICT(key) DO NOTHING",
        )
        .bind(now())
        .execute(pool)
        .await?;
    }

    Ok(())
}

pub fn random_password(len: usize) -> String {
    use rand::Rng;
    const CHARSET: &[u8] = b"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| CHARSET[rng.gen_range(0..CHARSET.len())] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个只跑迁移、不落种子数据的临时库
    async fn temp_pool(tag: &str) -> (SqlitePool, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dp-db-{tag}-{}", random_password(8)));
        std::fs::create_dir_all(&dir).unwrap();
        let pool = connect(&format!("sqlite://{}/t.db?mode=rwc", dir.display()))
            .await
            .unwrap();
        migrate(&pool).await.unwrap();
        (pool, dir)
    }

    /// 已部署过旧版本的用户：`hosts` 表没有 tags / last_seen_at 等列，
    /// 迁移必须能在保留原有集群数据的前提下补上这些列。
    #[tokio::test]
    async fn migration_upgrades_existing_hosts_table() {
        let (pool, dir) = temp_pool("upgrade").await;
        // 回退到 0003 之前的状态：删列 + 删除迁移记录
        for col in [
            "tags",
            "last_seen_at",
            "last_latency_ms",
            "last_error",
            "server_version",
        ] {
            sqlx::query(&format!("ALTER TABLE hosts DROP COLUMN {col}"))
                .execute(&pool)
                .await
                .expect("应支持 DROP COLUMN");
        }
        sqlx::query("DELETE FROM _sqlx_migrations WHERE version = 3")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO hosts (name, kind, address, enabled, is_default, created_at, updated_at)
             VALUES ('老集群', 'tcp', '10.2.2.2:2375', 1, 1, 1, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();

        migrate(&pool).await.unwrap();

        let (name, tags, seen): (String, String, Option<i64>) =
            sqlx::query_as("SELECT name, tags, last_seen_at FROM hosts")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(name, "老集群", "原有集群不能因迁移丢失");
        assert_eq!(tags, "", "新列应有默认值");
        assert!(seen.is_none());
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn seed_uses_bootstrap_host_as_tcp() {
        let (pool, dir) = temp_pool("tcp").await;
        seed(&pool, Some("pw12345678"), Some("127.0.0.1:2375"), true)
            .await
            .unwrap();
        let (kind, address): (String, String) =
            sqlx::query_as("SELECT kind, address FROM hosts WHERE is_default = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(kind, "tcp");
        assert_eq!(address, "127.0.0.1:2375");
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn seed_defaults_to_local_socket() {
        let (pool, dir) = temp_pool("unix").await;
        seed(&pool, Some("pw12345678"), None, true).await.unwrap();
        let (kind, address): (String, String) =
            sqlx::query_as("SELECT kind, address FROM hosts WHERE is_default = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(kind, "unix");
        assert_eq!(address, "/var/run/docker.sock");
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn auto_discover_can_be_disabled() {
        // 关闭引导发现时不应凭空造出一条集群记录：
        // 集群列表必须完全由用户通过集群管理页维护
        let (pool, dir) = temp_pool("nodiscover").await;
        seed(&pool, Some("pw12345678"), Some("127.0.0.1:2375"), false)
            .await
            .unwrap();
        let hosts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM hosts")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(hosts, 0, "关闭引导发现后不应预置任何集群");
        // 管理员账号仍需创建，否则无法登录面板
        let users: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(users, 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn seed_never_touches_existing_clusters() {
        // 已有集群时，引导参数不应修改/追加任何记录
        let (pool, dir) = temp_pool("keep").await;
        sqlx::query(
            "INSERT INTO hosts (name, kind, address, enabled, is_default, created_at, updated_at)
             VALUES ('已有', 'tcp', '10.1.1.1:2375', 1, 0, 1, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        seed(&pool, Some("pw12345678"), Some("127.0.0.1:2375"), true)
            .await
            .unwrap();
        let rows: Vec<(String, String, i64)> =
            sqlx::query_as("SELECT name, address, is_default FROM hosts")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(rows.len(), 1, "不应追加第二条集群");
        assert_eq!(
            rows[0],
            ("已有".to_string(), "10.1.1.1:2375".to_string(), 0)
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn deleting_all_clusters_survives_restart() {
        // 集群可以删到 0 台（合法状态）。重启时 bootstrap 不得把它们插回来，
        // 否则等于环境变量覆盖了管理员在界面上的操作。
        let (pool, dir) = temp_pool("deleted").await;
        seed(&pool, Some("pw12345678"), Some("127.0.0.1:2375"), true)
            .await
            .unwrap();
        sqlx::query("DELETE FROM hosts")
            .execute(&pool)
            .await
            .unwrap();

        // 模拟重启：同样的库、同样的引导参数，再跑一次 seed
        seed(&pool, Some("pw12345678"), Some("127.0.0.1:2375"), true)
            .await
            .unwrap();
        let hosts: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM hosts")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(hosts, 0, "管理员删空的集群不应被引导逻辑重新创建");
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn seed_accepts_tcp_url_with_scheme_and_unix_path() {
        let (pool, dir) = temp_pool("scheme").await;
        seed(&pool, Some("pw12345678"), Some("tcp://10.0.0.5:2376"), true)
            .await
            .unwrap();
        let address: String = sqlx::query_scalar("SELECT address FROM hosts WHERE is_default = 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(address, "10.0.0.5:2376", "应剥掉 tcp:// 前缀");
        std::fs::remove_dir_all(dir).ok();

        let (pool2, dir2) = temp_pool("sock").await;
        seed(&pool2, Some("pw12345678"), Some("/run/docker.sock"), true)
            .await
            .unwrap();
        let (kind, address): (String, String) =
            sqlx::query_as("SELECT kind, address FROM hosts WHERE is_default = 1")
                .fetch_one(&pool2)
                .await
                .unwrap();
        assert_eq!(kind, "unix", "带斜杠的路径应按 unix socket 处理");
        assert_eq!(address, "/run/docker.sock");
        std::fs::remove_dir_all(dir2).ok();
    }
}
