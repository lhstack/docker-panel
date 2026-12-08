-- 0007_skills.sql — skills 直连访问令牌
--
-- 面板内置了一份「技能包」（SKILL.md + references + CLI），既要能在页面上看到，
-- 也要能被 curl / 终端 / 别的 Agent 直连拉取。这类调用方没有登录态，
-- 所以单独发一个**只读**的访问令牌：能读技能文件，不能调任何管理接口。
--
-- 只保留一条有效记录：刷新即换新令牌并删除旧的，避免旧链接长期可读。
CREATE TABLE IF NOT EXISTS skills_tokens (
    token        TEXT PRIMARY KEY,
    label        TEXT,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_skills_tokens_expires ON skills_tokens(expires_at);
