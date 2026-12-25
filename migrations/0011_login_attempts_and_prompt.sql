-- 后台登录失败限速表；运行时 ensureVerificationSchema 也会幂等创建。
CREATE TABLE IF NOT EXISTS login_attempts (
    ip_hash TEXT NOT NULL,
    ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts_ts ON login_attempts(ts);
CREATE INDEX IF NOT EXISTS idx_login_attempts_key_ts ON login_attempts(ip_hash, ts);

-- 验证提示节流时间戳：同一用户短时间内重复发消息不再重复发验证提示。
ALTER TABLE verification_sessions ADD COLUMN last_prompt_at TEXT DEFAULT '';
