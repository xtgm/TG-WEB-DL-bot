// 安全加固回归测试：Cookie 容错、登录限速、Webhook fail-closed、验证会话复用与状态保持。
import assert from "node:assert/strict";
import { handleRequest, handleTelegramUpdate } from "../worker.js";

const TABLES = [
    "users", "inbox_messages", "ip_verifications", "verification_sessions",
    "webrtc_identity_labels", "webrtc_identity_confirmations", "telegram_updates",
    "broadcasts", "broadcast_recipients", "login_attempts", "fingerprint_profiles_v2",
    "fingerprint_labels_v2", "fingerprint_reference_profiles_v2",
    "fingerprint_reference_lookup_v2", "fingerprint_user_labels_v2",
    "spam_keywords", "settings", "event_logs", "rate_events", "message_map",
];

function makeState(overrides = {}) {
    return {
        user: {
            user_id: 12345,
            username: "mock_user",
            full_name: "Mock User",
            verified: 0,
            blocked: 0,
            inbound_muted: 0,
            verification_status: "pending",
            ...overrides,
        },
        sessions: [],
        attempts: [],
        panelSessions: [],
        updates: new Set(),
        logs: [],
    };
}

function makeDb(state) {
    return {
        prepare(sqlValue) {
            const sql = String(sqlValue);
            let bindings = [];
            const statement = {
                bind(...values) {
                    bindings = values;
                    return statement;
                },
                async first() {
                    if (sql.includes("SELECT * FROM users WHERE user_id=?")) {
                        return Number(bindings[0]) === Number(state.user.user_id) ? state.user : null;
                    }
                    if (sql.includes("SELECT value FROM settings WHERE key=?")) return null;
                    if (sql.includes("SELECT COUNT(*) FROM login_attempts WHERE ip_hash=? AND ts>=?")) {
                        return { count: state.attempts.filter((a) => a.ip_hash === bindings[0] && a.ts >= bindings[1]).length };
                    }
                    if (sql.includes("SELECT expires_at FROM panel_sessions WHERE token_hash=?")) {
                        return state.panelSessions.find((s) => s.token_hash === bindings[0]) || null;
                    }
                    if (sql.includes("SELECT * FROM verification_sessions WHERE user_id=? AND status='pending' AND expires_at>?")) {
                        const row = state.sessions
                            .filter((s) => Number(s.user_id) === Number(bindings[0]) && s.status === "pending" && s.expires_at > bindings[1])
                            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
                        return row || null;
                    }
                    throw new Error("unexpected first: " + sql);
                },
                async all() {
                    if (sql.includes("sqlite_master")) {
                        return { results: TABLES.map((name) => ({ name, type: "table" })) };
                    }
                    if (sql.includes("PRAGMA table_info")) return { results: [] };
                    if (sql.includes("SELECT keyword FROM spam_keywords")) return { results: [] };
                    throw new Error("unexpected all: " + sql);
                },
                async run() {
                    if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX") || sql.includes("ALTER TABLE")) {
                        return { meta: { changes: 0 } };
                    }
                    if (sql.includes("INSERT OR IGNORE INTO telegram_updates")) {
                        const id = Number(bindings[0]);
                        if (state.updates.has(id)) return { meta: { changes: 0 } };
                        state.updates.add(id);
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("DELETE FROM telegram_updates")) {
                        state.updates.delete(Number(bindings[0]));
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("INSERT INTO event_logs")) {
                        state.logs.push({ level: bindings[0], message: bindings[1], data: bindings[2] });
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("INSERT INTO users")) {
                        const [userId, username, fullName, languageCode, maybeStatus, maybeToken, ts] = bindings;
                        if (Number(userId) !== Number(state.user.user_id)) return { meta: { changes: 1 } };
                        state.user.username = username;
                        state.user.full_name = fullName;
                        state.user.language_code = languageCode;
                        if (sql.includes("verification_status=CASE WHEN verified=1")) {
                            state.user.verification_status = Number(state.user.verified) ? "verified" : "pending";
                            state.user.verification_token = maybeToken;
                        }
                        state.user.updated_at = ts;
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("UPDATE verification_sessions SET status='expired' WHERE user_id=? AND status='pending'")) {
                        for (const s of state.sessions) {
                            if (Number(s.user_id) === Number(bindings[0]) && s.status === "pending") s.status = "expired";
                        }
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("INSERT INTO verification_sessions")) {
                        const [token, userId, chatId, username, fullName, languageCode, status, createdAt, expiresAt, lastPromptAt] = bindings;
                        state.sessions.push({
                            token, user_id: Number(userId), chat_id: Number(chatId), username, full_name: fullName,
                            language_code: languageCode, status, created_at: createdAt, expires_at: expiresAt,
                            last_prompt_at: lastPromptAt || "",
                        });
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("UPDATE verification_sessions SET chat_id=?, username=?, full_name=?, language_code=? WHERE token=?")) {
                        const row = state.sessions.find((s) => s.token === bindings[4]);
                        if (row) {
                            row.chat_id = Number(bindings[0]);
                            row.username = bindings[1];
                            row.full_name = bindings[2];
                            row.language_code = bindings[3];
                        }
                        return { meta: { changes: row ? 1 : 0 } };
                    }
                    if (sql.includes("UPDATE verification_sessions SET last_prompt_at=? WHERE token=?")) {
                        const row = state.sessions.find((s) => s.token === bindings[1]);
                        if (row) row.last_prompt_at = bindings[0];
                        return { meta: { changes: row ? 1 : 0 } };
                    }
                    if (sql.includes("DELETE FROM login_attempts WHERE ts<?")) {
                        state.attempts = state.attempts.filter((a) => a.ts >= bindings[0]);
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("DELETE FROM panel_sessions WHERE expires_at<=?")) {
                        state.panelSessions = state.panelSessions.filter((s) => s.expires_at > bindings[0]);
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("INSERT INTO panel_sessions")) {
                        state.panelSessions.push({ token_hash: bindings[0], created_at: bindings[1], expires_at: bindings[2] });
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("DELETE FROM panel_sessions WHERE token_hash=?")) {
                        state.panelSessions = state.panelSessions.filter((s) => s.token_hash !== bindings[0]);
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("INSERT INTO login_attempts(ip_hash, ts)")) {
                        state.attempts.push({ ip_hash: bindings[0], ts: bindings[1] });
                        return { meta: { changes: 1 } };
                    }
                    if (sql.includes("DELETE FROM login_attempts WHERE ip_hash=?")) {
                        state.attempts = state.attempts.filter((a) => a.ip_hash !== bindings[0]);
                        return { meta: { changes: 1 } };
                    }
                    throw new Error("unexpected run: " + sql);
                },
            };
            return statement;
        },
    };
}

const originalFetch = globalThis.fetch;

function loginRequest(ip, username, password) {
    return new Request("https://example.test/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
        body: new URLSearchParams({ username, password }).toString(),
    });
}

// 1. 畸形 Cookie 不能导致 500。
{
    const state = makeState();
    const env = { PANEL_USER: "admin", PANEL_SECRET: "test-secret", PANEL_PASSWORD: "test-pass", DB: makeDb(state) };
    const response = await handleRequest(new Request("https://example.test/", {
        headers: { Cookie: "tg_dualbot_session=%E0%A4%A" },
    }), env, {});
    assert.equal(response.status, 303, "畸形 Cookie 应被忽略并跳登录页，而不是 500");
}

// 2. 缺少 PANEL_SECRET/PANEL_PASSWORD 时后台登录 fail-closed。
{
    const state = makeState();
    const response = await handleRequest(loginRequest("203.0.113.1", "admin", "anything"), {
        PANEL_USER: "admin",
        PANEL_PASSWORD: "only-pass",
        DB: makeDb(state),
    }, {});
    assert.equal(response.status, 503);
    assert.equal(state.attempts.length, 0);
}

// 3. 同一 IP 连续失败 10 次后第 11 次被限速；换 IP 且密码正确仍可登录。
{
    const state = makeState();
    const env = { PANEL_USER: "admin", PANEL_SECRET: "test-secret", PANEL_PASSWORD: "test-pass", DB: makeDb(state) };
    for (let i = 0; i < 10; i += 1) {
        const res = await handleRequest(loginRequest("203.0.113.2", "admin", "wrong"), env, {});
        assert.equal(res.status, 401);
    }
    assert.equal(state.attempts.length, 10);
    const limited = await handleRequest(loginRequest("203.0.113.2", "admin", "test-pass"), env, {});
    assert.equal(limited.status, 429, "第 11 次应被限速，即使密码正确");
    const otherIp = await handleRequest(loginRequest("203.0.113.3", "admin", "test-pass"), env, {});
    assert.equal(otherIp.status, 303);
    assert.ok(String(otherIp.headers.get("Set-Cookie") || "").includes("tg_dualbot_session="));
    assert.equal(state.panelSessions.length, 1, "登录成功应把随机会话哈希写入 panel_sessions");
}

// 4. 未配置 TELEGRAM_SECRET_TOKEN 时 Webhook 直接拒绝，不能伪造 update。
{
    const state = makeState();
    const originalError = console.error;
    console.error = () => {};
    let response;
    try {
        response = await handleRequest(new Request("https://example.test/telegram/webhook", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ update_id: 1, message: { message_id: 1, chat: { id: 12345, type: "private" }, from: { id: 12345 }, text: "hi" } }),
        }), { BOT_TOKEN: "test-bot", DB: makeDb(state) }, {});
    } finally {
        console.error = originalError;
    }
    assert.equal(response.status, 500);
    assert.equal(state.sessions.length, 0);
}

function updateMessage(updateId, text, userId = 12345) {
    return {
        update_id: updateId,
        message: {
            message_id: updateId,
            chat: { id: userId, type: "private" },
            from: { id: userId, username: "mock_user", first_name: "Mock" },
            text,
        },
    };
}

// 5. 未验证用户连续发消息：复用同一 pending 会话，60 秒内只发一次提示；过期后复用 token 再提示；
//    显式 /verify 会新建会话并使旧 pending 过期；已验证用户的状态不被改回 pending。
{
    const state = makeState({ verified: 0, verification_status: "pending" });
    const env = {
        ADMIN_CHAT_IDS: "999",
        BOT_TOKEN: "test-bot",
        PUBLIC_BASE_URL: "https://example.test",
        DB: makeDb(state),
    };
    const calls = [];
    globalThis.fetch = async (url, init) => {
        const method = String(url).split("/").pop();
        calls.push({ method, payload: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 100 + calls.length } }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    };
    try {
        await handleTelegramUpdate(env, updateMessage(1, "你好"));
        assert.equal(state.sessions.length, 1);
        assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
        assert.equal(state.sessions[0].status, "pending");

        await handleTelegramUpdate(env, updateMessage(2, "在吗"));
        assert.equal(state.sessions.length, 1, "冷却期内不应新建会话");
        assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1, "冷却期内不应重复发验证提示");

        state.sessions[0].last_prompt_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
        await handleTelegramUpdate(env, updateMessage(3, "还在吗"));
        assert.equal(state.sessions.length, 1, "冷却结束后应复用已有 pending 会话");
        assert.equal(calls.filter((c) => c.method === "sendMessage").length, 2, "冷却结束后可再次提示");
        const reusedToken = state.sessions[0].token;

        state.sessions[0].last_prompt_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
        await handleTelegramUpdate(env, updateMessage(4, "/verify"));
        assert.equal(state.sessions.length, 2, "显式 /verify 应创建新会话");
        assert.equal(state.sessions[0].status, "expired", "旧 pending 会话应被标记过期");
        assert.notEqual(state.sessions[1].token, reusedToken);
        assert.equal(state.sessions[1].status, "pending");
        assert.equal(calls.filter((c) => c.method === "sendMessage").length, 3);

        await handleTelegramUpdate(env, updateMessage(5, "/verify"));
        assert.equal(state.sessions.length, 2, "冷却期内重复 /verify 不应再新建会话");
        assert.equal(calls.filter((c) => c.method === "sendMessage").length, 3, "冷却期内重复 /verify 不应再发提示");

        state.sessions[1].last_prompt_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
        state.user.verified = 1;
        state.user.verification_status = "verified";
        await handleTelegramUpdate(env, updateMessage(6, "/verify"));
        assert.equal(state.user.verification_status, "verified", "已验证用户生成验证链接时状态不能被改回 pending");
        assert.equal(state.sessions.length, 3);
    } finally {
        globalThis.fetch = originalFetch;
    }
}

// 6. 编辑消息事件直接忽略：不能重复转发，也不能触发刷屏闸。
{
    const state = makeState({ verified: 1, verification_status: "verified" });
    const env = { ADMIN_CHAT_IDS: "999", BOT_TOKEN: "test-bot", DB: makeDb(state) };
    let fetchCalls = 0;
    globalThis.fetch = async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
        await handleTelegramUpdate(env, {
            update_id: 99,
            edited_message: {
                message_id: 5,
                chat: { id: 12345, type: "private" },
                from: { id: 12345, username: "mock_user", first_name: "Mock" },
                text: "编辑后的内容",
            },
        });
    } finally {
        globalThis.fetch = originalFetch;
    }
    assert.equal(fetchCalls, 0, "edited_message 不应触发转发或回复");
    assert.equal(state.updates.size, 0, "edited_message 不应占用 update 处理");
}

console.log("hardening tests passed");
