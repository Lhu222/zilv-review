"use strict";
/*
 * 业务核心 —— 与运行环境解耦，只认 Web 标准的 Request / Response。
 * 同一份逻辑可以跑在两种宿主上：
 *   1) node:http 常驻服务（server/cloud.js）—— 本机 / Docker / Render
 *   2) 无服务器函数（netlify/functions/zilv-api.mjs）—— Netlify 免费档，不需要银行卡
 *
 * 这样账号、进度、乐观锁、CSRF、限流等行为在两条部署路线上完全一致，
 * 不会出现"本机能用、云端不一致"的双份实现。
 *
 * 宿主需要注入：
 *   cfg.store        数据层（store.createStore 的返回值）
 *   cfg.page         页面读写：{ read(), write(text), published(origin) }
 *   cfg.adminToken   管理口令，空字符串表示管理接口关闭
 *   cfg.maxUsers     注册上限，0 表示不限
 *   cfg.gzip         可选，是否由核心自己压缩响应（常驻服务默认关，交给宿主）
 *   cfg.ai           可选，AI 助教（ai-core.createAi 的返回值），不给则该接口回「未配置」
 */

const crypto = require("node:crypto");

const NAME_RE = /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5.\-]{1,23}$/u;
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;   /* 会话 30 天 */
const MAX_STATE_BYTES = 1.5 * 1024 * 1024;      /* 单人进度上限 1.5MB */
const MAX_BODY_BYTES = 2.5 * 1024 * 1024;       /* 请求体上限 2.5MB */
const RL_WINDOW = 10 * 60 * 1000;
const RL_LIMIT = 40;
/* AI 单独计数：调用会消耗模型额度，阈值需低于普通接口 */
const AI_WINDOW = 10 * 60 * 1000;
const AI_LIMIT = 12;
const AI_INPUT_MAX = 12 * 1024;

const WELCOME_PAGE = [
  "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
  "<title>云端服务已就绪</title><style>body{font:16px/1.8 system-ui,sans-serif;background:#0f1218;color:#e8ecf5;",
  "max-width:46rem;margin:0 auto;padding:3rem 1.5rem}h1{font-size:1.4rem}code{background:#1b2230;padding:.15rem .4rem;",
  "border-radius:.3rem;font-size:.9rem}li{margin:.4rem 0}</style></head><body>",
  "<h1>云端服务已启动，但还没有页面</h1>",
  "<p>把 <code>自律复习备考-云端版.html</code> 放到站点的 <code>public/index.html</code>，",
  "或在常驻服务器上执行一次发布，本地址就会直接显示备考工作台。</p>",
  "</body></html>",
].join("");

/* ---------------------------- 口令与会话 ---------------------------- */

function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), Buffer.from(salt, "hex"), 64).toString("hex");
}

function verifyPassword(pw, salt, expected) {
  const got = Buffer.from(hashPassword(pw, salt), "hex");
  const want = Buffer.from(expected, "hex");
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

function newToken() {
  return crypto.randomBytes(32).toString("hex");
}

/* ---------------------------- 响应工具 ---------------------------- */

function reply(status, body, headers) {
  const h = new Headers(Object.assign({
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  }, headers || {}));
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  /* 长度交给宿主计算，避免与平台自动压缩冲突 */
  return new Response(new Uint8Array(buf), { status, headers: h });
}

function replyJson(status, obj, headers) {
  const h = new Headers(headers || {});
  h.set("Content-Type", "application/json; charset=utf-8");
  return reply(status, JSON.stringify(obj), h);
}

function emptyReply(status) {
  return new Response(null, { status });
}

/* 无服务器环境里 Set-Cookie 必须逐条给，用 Headers.append 保留多条 */
function withCookie(res, cookie) {
  if (!cookie) return res;
  const h = new Headers(res.headers);
  h.append("Set-Cookie", cookie);
  return new Response(res.body, { status: res.status, headers: h });
}

async function readBody(request) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) throw new Error("body too large");
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    size += r.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      try { await reader.cancel(); } catch (e) { /* 忽略 */ }
      throw new Error("body too large");
    }
    parts.push(Buffer.from(r.value));
  }
  return Buffer.concat(parts);
}

/* ------------------------------ 工厂 ------------------------------ */

function createApp(cfg) {
  const store = cfg.store;
  const page = cfg.page;
  const ADMIN_TOKEN = String(cfg.adminToken || "");
  const MAX_USERS = cfg.maxUsers === undefined ? 200 : Number(cfg.maxUsers);
  const AI = cfg.ai || null;
  const startedAt = Date.now();

  const buckets = new Map();
  const aiBuckets = new Map();

  function clientIp(request) {
    return String(
      request.headers.get("x-nf-client-connection-ip") ||
      String(request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
      "unknown"
    );
  }

  function rateLimited(request) {
    const ip = clientIp(request);
    const now = Date.now();
    let arr = buckets.get(ip);
    if (!arr) { arr = []; buckets.set(ip, arr); }
    while (arr.length && now - arr[0] > RL_WINDOW) arr.shift();
    if (arr.length >= RL_LIMIT) return true;
    arr.push(now);
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) { if (!v.length || now - v[v.length - 1] > RL_WINDOW) buckets.delete(k); }
    }
    return false;
  }

  /* AI 调用按 IP + 账号双维度限流：额度是共享的，要防止单人刷爆 */
  function aiRateLimited(request, me) {
    const now = Date.now();
    const keys = ["ip:" + clientIp(request)];
    if (me) keys.push("uid:" + me.id);
    let hit = false;
    for (const k of keys) {
      let arr = aiBuckets.get(k);
      if (!arr) { arr = []; aiBuckets.set(k, arr); }
      while (arr.length && now - arr[0] > AI_WINDOW) arr.shift();
      if (arr.length >= AI_LIMIT) hit = true;
    }
    if (hit) return true;
    for (const k of keys) aiBuckets.get(k).push(now);
    if (aiBuckets.size > 5000) {
      for (const [k, v] of aiBuckets) { if (!v.length || now - v[v.length - 1] > AI_WINDOW) aiBuckets.delete(k); }
    }
    return false;
  }

  function cookieSession(request) {
    const raw = request.headers.get("cookie");
    if (!raw) return "";
    const parts = String(raw).split(";");
    for (let i = 0; i < parts.length; i++) {
      const kv = parts[i].trim();
      if (kv.indexOf("zilv_sid=") === 0) return kv.slice("zilv_sid=".length);
    }
    return "";
  }

  async function currentUser(request) {
    const token = cookieSession(request);
    if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
    const row = await store.getSession(token);
    if (!row) return null;
    if (Number(row.expires_at) < Date.now()) { await store.delSession(token); return null; }
    const user = await store.userById(Number(row.uid));
    if (!user) return null;
    return { id: Number(user.id), name: String(user.name), token: token };
  }

  function secureFlag(request) {
    const proto = String(request.headers.get("x-forwarded-proto") || "").split(",")[0].trim();
    return proto === "https" ? "; Secure" : "";
  }

  function sessionCookie(request, token, maxAgeSec) {
    return "zilv_sid=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" +
      Math.max(0, maxAgeSec) + secureFlag(request);
  }

  function isFetchClient(request) {
    return String(request.headers.get("x-requested-with") || "") === "zilv";
  }

  function adminOk(request) {
    if (!ADMIN_TOKEN) return false;
    const got = String(request.headers.get("x-admin-token") || "");
    const a = Buffer.from(got), b = Buffer.from(ADMIN_TOKEN);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async function createSession(uid) {
    const token = newToken();
    const now = Date.now();
    await store.putSession(token, uid, now, now + SESSION_TTL_MS);
    return token;
  }

  /* 无服务器环境没有常驻定时器，顺手在登录/注册时清理过期会话 */
  function maybeGc() {
    if (Math.random() < 0.05) {
      Promise.resolve(store.gcSessions(Date.now())).catch(function () { /* 忽略 */ });
    }
  }

  function originOf(request) {
    const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || "";
    const proto = String(request.headers.get("x-forwarded-proto") || "https").split(",")[0].trim();
    return host ? (proto + "://" + host) : "";
  }

  /* ------------------------------ 各接口 ------------------------------ */

  async function apiRegister(request) {
    if (rateLimited(request)) return replyJson(429, { error: "尝试过于频繁，请 10 分钟后再试" });
    const body = JSON.parse((await readBody(request)).toString("utf8") || "{}");
    const name = String(body.name || "").trim();
    const pw = String(body.password || "");
    if (!NAME_RE.test(name)) return replyJson(400, { error: "用户名需为 2-24 个汉字/字母/数字/_ . -，且不能以符号开头" });
    if (pw.length < 6 || pw.length > 128) return replyJson(400, { error: "口令至少 6 位，最长 128 位" });
    if (MAX_USERS > 0) {
      const n = await store.countUsers();
      if (n >= MAX_USERS) return replyJson(403, { error: "账号数已达上限，请联系部署者放开 MAX_USERS 或删除旧账号" });
    }
    if (await store.userByName(name)) return replyJson(409, { error: "该用户名已被注册" });

    const salt = crypto.randomBytes(16).toString("hex");
    const hash = hashPassword(pw, salt);
    const now = Date.now();
    let uid;
    try {
      uid = await store.insertUser(name, salt, hash, now);
    } catch (e) {
      return replyJson(409, { error: "注册失败，用户名可能刚被别人占用" });
    }
    maybeGc();
    const token = await createSession(uid);
    return withCookie(
      replyJson(200, { ok: true, name: name, rev: 0, state: null }),
      sessionCookie(request, token, SESSION_TTL_MS / 1000)
    );
  }

  async function apiLogin(request) {
    if (rateLimited(request)) return replyJson(429, { error: "尝试过于频繁，请 10 分钟后再试" });
    const body = JSON.parse((await readBody(request)).toString("utf8") || "{}");
    const name = String(body.name || "").trim();
    const pw = String(body.password || "");
    const user = await store.userByName(name);
    /* 统一失败文案，避免暴露用户名是否存在 */
    if (!user || !verifyPassword(pw, String(user.salt), String(user.hash))) {
      return replyJson(401, { error: "用户名或口令不正确" });
    }
    maybeGc();
    await store.touchLogin(Date.now(), Number(user.id));
    const token = await createSession(Number(user.id));
    return withCookie(
      replyJson(200, { ok: true, name: name }),
      sessionCookie(request, token, SESSION_TTL_MS / 1000)
    );
  }

  async function apiLogout(request, me) {
    if (me) await store.delSession(me.token);
    return withCookie(
      replyJson(200, { ok: true }),
      "zilv_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" + secureFlag(request)
    );
  }

  async function apiMe(me) {
    const row = await store.getState(me.id);
    return replyJson(200, {
      ok: true,
      name: me.name,
      rev: row ? Number(row.rev) : 0,
      updatedAt: row ? Number(row.updated_at) : 0,
      bytes: row ? Buffer.byteLength(String(row.payload), "utf8") : 0,
    });
  }

  async function apiGetState(me) {
    const row = await store.getState(me.id);
    if (!row) return replyJson(200, { ok: true, rev: 0, updatedAt: 0, state: null });
    let parsed = null;
    try { parsed = JSON.parse(String(row.payload)); } catch (e) { parsed = null; }
    return replyJson(200, { ok: true, rev: Number(row.rev), updatedAt: Number(row.updated_at), state: parsed });
  }

  async function apiPutState(request, me) {
    if (!isFetchClient(request)) return replyJson(403, { error: "非法请求来源" });
    const buf = await readBody(request);
    if (buf.length > MAX_STATE_BYTES) return replyJson(413, { error: "进度数据过大（上限 1.5MB），请清理题库重复内容" });

    let incoming;
    try { incoming = JSON.parse(buf.toString("utf8")); } catch (e) { return replyJson(400, { error: "进度数据不是合法 JSON" }); }
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return replyJson(400, { error: "进度数据必须是对象" });
    if (typeof incoming.done !== "object" || incoming.done === null) return replyJson(400, { error: "进度数据缺少 done 字段，拒绝写入以免清空账号" });

    const baseRev = Number(request.headers.get("x-base-rev"));
    const now = Date.now();
    const payload = JSON.stringify(incoming);
    const row = await store.getState(me.id);

    if (!row) {
      await store.putState(me.id, 1, now, payload);
      return replyJson(200, { ok: true, rev: 1, updatedAt: now });
    }
    const cur = Number(row.rev);
    if (Number.isFinite(baseRev) && baseRev !== cur) {
      let serverState = null;
      try { serverState = JSON.parse(String(row.payload)); } catch (e) { serverState = null; }
      return replyJson(409, { error: "conflict", rev: cur, updatedAt: Number(row.updated_at), state: serverState });
    }
    await store.bumpState(now, payload, me.id, cur);
    return replyJson(200, { ok: true, rev: cur + 1, updatedAt: now });
  }

  async function apiPublish(request) {
    if (!ADMIN_TOKEN) return replyJson(403, { error: "服务端未设置 ADMIN_TOKEN，发布接口已关闭" });
    if (!adminOk(request)) return replyJson(401, { error: "ADMIN_TOKEN 不正确" });
    const html = (await readBody(request)).toString("utf8");
    if (html.length < 2000) return replyJson(400, { error: "页面内容过短，疑似上传失败" });
    if (html.indexOf("</html>") < 0) return replyJson(400, { error: "页面缺少 </html>，疑似内容被截断" });
    let out;
    try {
      out = await page.write(html);
    } catch (e) {
      return replyJson(405, { error: String(e && e.message || "当前环境不支持在线替换页面") });
    }
    await store.setMeta("published_at", String(Date.now()));
    return replyJson(200, Object.assign({ ok: true, bytes: Buffer.byteLength(html, "utf8") }, out || {}));
  }

  async function apiExport(request) {
    if (!ADMIN_TOKEN) return replyJson(403, { error: "服务端未设置 ADMIN_TOKEN，导出接口已关闭" });
    if (!adminOk(request)) return replyJson(401, { error: "ADMIN_TOKEN 不正确" });
    const rows = await store.allStates();
    const dump = { exportedAt: new Date().toISOString(), users: await store.countUsers(), accounts: [], progress: [] };
    for (let i = 0; i < rows.length; i++) {
      dump.accounts.push({ name: rows[i].name, rev: Number(rows[i].rev), updatedAt: Number(rows[i].updated_at) });
      let parsed = null;
      try { parsed = JSON.parse(String(rows[i].payload)); } catch (e) { parsed = null; }
      dump.progress.push({ name: rows[i].name, state: parsed });
    }
    return replyJson(200, dump);
  }

  /* ------------------------------ AI 助教 ------------------------------ */

  async function apiAiConfig(me) {
    if (!AI || !AI.ready) {
      return replyJson(200, { ok: true, ready: false, hint: "服务端未配置 AI 密钥，AI 助教暂不可用" });
    }
    const d = AI.describe();
    return replyJson(200, {
      ok: true,
      ready: true,
      model: d.model,
      limitPerWindow: AI_LIMIT,
      windowSec: Math.round(AI_WINDOW / 1000),
      user: me.name,
    });
  }

  async function apiAiChat(request, me) {
    if (!isFetchClient(request)) return replyJson(403, { error: "非法请求来源" });
    if (!AI || !AI.ready) {
      return replyJson(503, { error: "服务端未配置 AI 密钥，AI 助教暂不可用。请在部署环境添加 AI_API_KEY 后重新发布。" });
    }

    const buf = await readBody(request);
    if (buf.length > AI_INPUT_MAX) return replyJson(413, { error: "发送内容过大，请精简后再问（上限 12KB）" });

    let body;
    try { body = JSON.parse(buf.toString("utf8") || "{}"); } catch (e) { return replyJson(400, { error: "请求内容不是合法 JSON" }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return replyJson(400, { error: "请求内容必须是对象" });

    const task = String(body.task || "");
    if (["explain", "quiz", "diagnose", "cards"].indexOf(task) < 0) {
      return replyJson(400, { error: "task 只能是 explain / quiz / diagnose / cards" });
    }

    /* 限流放在参数校验之后：格式不对的请求不会打到模型，不该占用额度 */
    if (aiRateLimited(request, me)) {
      return replyJson(429, { error: "AI 提问太频繁，请 " + Math.round(AI_WINDOW / 60000) + " 分钟后再试（每 " + Math.round(AI_WINDOW / 60000) + " 分钟限 " + AI_LIMIT + " 次）" });
    }

    let out;
    try {
      out = await AI.run(task, body.input || {});
    } catch (e) {
      const code = String((e && e.code) || "");
      const msg = String((e && e.message) || "AI 调用失败");
      /* 内部错误细节只写日志，不回吐给前端 */
      if (code === "bad_task") return replyJson(400, { error: msg });
      if (code === "timeout") return replyJson(504, { error: msg });
      if (code === "upstream" && (e.status === 429 || e.status === 403)) return replyJson(429, { error: msg });
      console.error("[ai]", code || "error", msg);
      return replyJson(502, { error: msg });
    }

    return replyJson(200, {
      ok: true,
      task: task,
      content: out.content,
      usage: { prompt: out.promptTokens, completion: out.completionTokens },
    });
  }

  async function apiHealth(request) {
    let pub = { exists: false, bytes: 0 };
    try {
      const r = await page.published(originOf(request));
      if (r) pub = r;
    } catch (e) { /* 探测失败不影响健康检查本身 */ }
    return replyJson(200, {
      ok: true,
      backend: store.kind,
      users: await store.countUsers(),
      published: pub.exists,
      publishedBytes: pub.bytes,
      publishApi: !!ADMIN_TOKEN && !!page.writable,
      aiReady: !!(AI && AI.ready),
      aiModel: (AI && AI.ready) ? AI.model : "",
      maxUsers: MAX_USERS,
      node: process.version,
      uptimeSec: Math.round(Date.now() - startedAt) / 1000,
    });
  }

  /* ------------------------------ 路由 ------------------------------ */

  async function handle(request) {
    const u = new URL(request.url, "http://localhost");
    const p = u.pathname;
    const method = request.method;

    if (method === "OPTIONS") return emptyReply(204);
    if (p === "/favicon.ico") return emptyReply(204);

    /* 页面：必须早于登录校验，否则未登录者打不开页面就无法登录 */
    if ((p === "/" || p === "/index.html") && (method === "GET" || method === "HEAD")) {
      const doc = await page.read();
      if (!doc || !doc.buf) return reply(200, WELCOME_PAGE, { "Content-Type": "text/html; charset=utf-8" });
      return reply(200, doc.buf, {
        "Content-Type": "text/html; charset=utf-8",
        "Last-Modified": new Date(Number(doc.mtimeMs || Date.now())).toUTCString(),
      });
    }

    if (p === "/api/health" && method === "GET") return await apiHealth(request);

    if (p === "/api/admin/publish" && method === "POST") return await apiPublish(request);
    if (p === "/api/admin/export" && method === "GET") return await apiExport(request);

    if (p === "/api/register" && method === "POST") return await apiRegister(request);
    if (p === "/api/login" && method === "POST") return await apiLogin(request);
    if (p === "/api/logout" && method === "POST") {
      const me0 = await currentUser(request);
      if (!me0) return replyJson(200, { ok: true });
      return await apiLogout(request, me0);
    }

    const me = await currentUser(request);
    if (p === "/api/me" && method === "GET") {
      if (!me) return replyJson(401, { error: "未登录" });
      return await apiMe(me);
    }
    /* 可用性探测放在登录判定之前：页面需要据此决定是否显示 AI 面板 */
    if (p === "/api/ai/config" && method === "GET") return await apiAiConfig(me || { name: "" });
    if (!me) return replyJson(401, { error: "请先登录" });
    if (p === "/api/state" && method === "GET") return await apiGetState(me);
    if (p === "/api/state" && method === "PUT") return await apiPutState(request, me);
    if (p === "/api/ai/chat" && method === "POST") return await apiAiChat(request, me);

    return reply(404, "not found");
  }

  return function (request) {
    return handle(request).catch(function (e) {
      const tooBig = e && e.message === "body too large";
      const badJson = e instanceof SyntaxError;
      if (tooBig) return replyJson(413, { error: "请求体过大" });
      if (badJson) return replyJson(400, { error: "请求体不是合法 JSON" });
      console.error("[error]", e && e.stack || e);
      return replyJson(500, { error: "服务内部错误" });
    });
  };
}

module.exports = {
  createApp,
  hashPassword: hashPassword,
  verifyPassword: verifyPassword,
  NAME_RE: NAME_RE,
  SESSION_TTL_MS: SESSION_TTL_MS,
  WELCOME_PAGE: WELCOME_PAGE,
};
