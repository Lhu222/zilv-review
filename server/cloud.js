"use strict";
/*
 * 自律复习备考工作台 · 云端服务
 * 本机零依赖运行（node 内置 http / crypto / node:sqlite）。
 * 云端部署时设置 DATABASE_URL，存储自动切到 Postgres（见 store.js）。
 *
 * 功能：
 *   - 静态托管已发布的单文件页面（GET /）
 *   - 账号注册 / 登录 / 退出（scrypt 加盐哈希 + HttpOnly 会话 Cookie）
 *   - 每人一份复习进度，带乐观锁 rev，防止多设备互相覆盖
 *   - 发布接口（需 ADMIN_TOKEN），用于把更新后的页面推到服务器
 *   - 全库导出接口（需 ADMIN_TOKEN），用于备份与迁移
 *
 * 环境变量：
 *   PORT          监听端口，默认 8787（托管平台注入的 PORT 会被自动使用）
 *   HOST          监听地址，默认 0.0.0.0
 *   DATA_DIR      SQLite 与页面存放目录，默认 ./data
 *   DATABASE_URL  设置后改用 Postgres（Render+Neon 云端持久），留空则用本机 SQLite
 *   ADMIN_TOKEN   发布/导出接口的口令，不设置则这两个接口关闭
 *   MAX_USERS     允许注册的最大账号数，默认 200，设 0 表示不限
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { createStore } = require("./store");

/* ------------------------------------------------------------------ */
/* 配置                                                                */
/* ------------------------------------------------------------------ */

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");
const PUB_DIR = path.join(DATA_DIR, "public");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const MAX_USERS = process.env.MAX_USERS === undefined ? 200 : Number(process.env.MAX_USERS);

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;   /* 会话 30 天 */

/* 文本响应压缩：免费隧道带宽极低，110KB 页面需压到约 1/5 才打得穿 */
const GZIP_MIN = 1024;
const COMPRESSIBLE_RE = /^(text\/|application\/(json|javascript|x-javascript))/i;
const MAX_STATE_BYTES = 1.5 * 1024 * 1024;      /* 单人进度上限 1.5MB */
const MAX_BODY_BYTES = 2.5 * 1024 * 1024;       /* 请求体上限 2.5MB */
const NAME_RE = /^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5.\-]{1,23}$/u;

fs.mkdirSync(PUB_DIR, { recursive: true });

let store = null;   /* 在 main() 里异步初始化后才开始监听 */

/* ------------------------------------------------------------------ */
/* 口令与会话                                                          */
/* ------------------------------------------------------------------ */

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

async function createSession(uid) {
  const token = newToken();
  const now = Date.now();
  await store.putSession(token, uid, now, now + SESSION_TTL_MS);
  return token;
}

function cookieSession(req) {
  const raw = req.headers.cookie;
  if (!raw) return "";
  const parts = String(raw).split(";");
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].trim();
    if (kv.indexOf("zilv_sid=") === 0) return kv.slice("zilv_sid=".length);
  }
  return "";
}

async function currentUser(req) {
  const token = cookieSession(req);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await store.getSession(token);
  if (!row) return null;
  if (Number(row.expires_at) < Date.now()) { await store.delSession(token); return null; }
  const user = await store.userById(Number(row.uid));
  if (!user) return null;
  return { id: Number(user.id), name: String(user.name), token: token };
}

function secureFlag(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return (proto === "https" || req.socket && req.socket.encrypted) ? "; Secure" : "";
}

function sessionCookie(req, token, maxAgeSec) {
  return "zilv_sid=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" +
    Math.max(0, maxAgeSec) + secureFlag(req);
}

/* ------------------------------------------------------------------ */
/* 限流（内存滑动窗口）                                                */
/* ------------------------------------------------------------------ */

const buckets = new Map();
const RL_WINDOW = 10 * 60 * 1000;
const RL_LIMIT = 40;

function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || "unknown";
}

function rateLimited(req) {
  const ip = clientIp(req);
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

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function send(res, code, body, headers) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const h = Object.assign({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": buf.length,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  }, headers || {});

  const type = String(h["Content-Type"] || "");
  const req = res.req;
  const ae = req && req.headers ? String(req.headers["accept-encoding"] || "") : "";
  const canGzip = buf.length >= GZIP_MIN && /gzip/i.test(ae) && COMPRESSIBLE_RE.test(type) && h["Content-Encoding"] === undefined;
  if (canGzip) {
    try {
      const gz = zlib.gzipSync(buf, { level: 9 });
      if (gz.length < buf.length) {
        h["Content-Encoding"] = "gzip";
        h["Content-Length"] = gz.length;
        h["Vary"] = "Accept-Encoding";
        res.writeHead(code, h);
        res.end(gz);
        return;
      }
    } catch (e) { /* 压缩异常就回退原文，不影响可用性 */ }
  }
  if (COMPRESSIBLE_RE.test(type)) h["Vary"] = "Accept-Encoding";
  res.writeHead(code, h);
  res.end(buf);
}

function json(res, code, obj, headers) {
  send(res, code, JSON.stringify(obj), Object.assign({ "Content-Type": "application/json; charset=utf-8" }, headers || {}));
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0;
    const chunks = [];
    req.on("data", function (c) {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", function () { resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });
}

function parseJsonBody(req) {
  return readBody(req).then(function (buf) {
    if (!buf.length) return {};
    return JSON.parse(buf.toString("utf8"));
  });
}

/* 只认我们自己页面发出的写请求，配合 SameSite=Lax 双保险挡 CSRF */
function isFetchClient(req) {
  return String(req.headers["x-requested-with"] || "") === "zilv";
}

function adminOk(req) {
  if (!ADMIN_TOKEN) return false;
  const got = String(req.headers["x-admin-token"] || "");
  const a = Buffer.from(got), b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function publishedFile() {
  const p = path.join(PUB_DIR, "index.html");
  if (fs.existsSync(p)) return p;
  /* 没执行过发布时，直接用随目录一起部署的云端版页面，开箱即用 */
  const fallback = [
    path.join(ROOT, "..", "自律复习备考-云端版.html"),
    path.join(ROOT, "自律复习备考-云端版.html"),
  ];
  for (let i = 0; i < fallback.length; i++) {
    try { if (fs.existsSync(fallback[i])) return fs.realpathSync(fallback[i]); } catch (e) { /* 忽略 */ }
  }
  return "";
}

/* ------------------------------------------------------------------ */
/* 业务接口                                                            */
/* ------------------------------------------------------------------ */

async function apiRegister(req, res) {
  if (rateLimited(req)) return json(res, 429, { error: "尝试过于频繁，请 10 分钟后再试" });
  const body = await parseJsonBody(req);
  const name = String(body.name || "").trim();
  const pw = String(body.password || "");
  if (!NAME_RE.test(name)) return json(res, 400, { error: "用户名需为 2-24 个汉字/字母/数字/_ . -，且不能以符号开头" });
  if (pw.length < 6 || pw.length > 128) return json(res, 400, { error: "口令至少 6 位，最长 128 位" });
  if (MAX_USERS > 0) {
    const n = await store.countUsers();
    if (n >= MAX_USERS) return json(res, 403, { error: "账号数已达上限，请联系部署者放开 MAX_USERS 或删除旧账号" });
  }
  if (await store.userByName(name)) return json(res, 409, { error: "该用户名已被注册" });

  const salt = crypto.randomBytes(16).toString("hex");
  const hash = hashPassword(pw, salt);
  const now = Date.now();
  let uid;
  try {
    uid = await store.insertUser(name, salt, hash, now);
  } catch (e) {
    return json(res, 409, { error: "注册失败，用户名可能刚被别人占用" });
  }
  const token = await createSession(uid);
  json(res, 200, { ok: true, name: name, rev: 0, state: null }, { "Set-Cookie": sessionCookie(req, token, SESSION_TTL_MS / 1000) });
}

async function apiLogin(req, res) {
  if (rateLimited(req)) return json(res, 429, { error: "尝试过于频繁，请 10 分钟后再试" });
  const body = await parseJsonBody(req);
  const name = String(body.name || "").trim();
  const pw = String(body.password || "");
  const user = await store.userByName(name);
  /* 统一失败文案，避免暴露用户名是否存在 */
  if (!user || !verifyPassword(pw, String(user.salt), String(user.hash))) {
    return json(res, 401, { error: "用户名或口令不正确" });
  }
  await store.touchLogin(Date.now(), Number(user.id));
  const token = await createSession(Number(user.id));
  json(res, 200, { ok: true, name: name }, { "Set-Cookie": sessionCookie(req, token, SESSION_TTL_MS / 1000) });
}

async function apiLogout(req, res, me) {
  if (me) await store.delSession(me.token);
  json(res, 200, { ok: true }, { "Set-Cookie": "zilv_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" + secureFlag(req) });
}

async function apiMe(req, res, me) {
  if (!me) return json(res, 401, { error: "未登录" });
  const row = await store.getState(me.id);
  json(res, 200, {
    ok: true,
    name: me.name,
    rev: row ? Number(row.rev) : 0,
    updatedAt: row ? Number(row.updated_at) : 0,
    bytes: row ? Buffer.byteLength(String(row.payload), "utf8") : 0,
  });
}

async function apiGetState(req, res, me) {
  const row = await store.getState(me.id);
  if (!row) return json(res, 200, { ok: true, rev: 0, updatedAt: 0, state: null });
  let parsed = null;
  try { parsed = JSON.parse(String(row.payload)); } catch (e) { parsed = null; }
  json(res, 200, { ok: true, rev: Number(row.rev), updatedAt: Number(row.updated_at), state: parsed });
}

async function apiPutState(req, res, me) {
  if (!isFetchClient(req)) return json(res, 403, { error: "非法请求来源" });
  const buf = await readBody(req);
  if (buf.length > MAX_STATE_BYTES) return json(res, 413, { error: "进度数据过大（上限 1.5MB），请清理题库重复内容" });

  let incoming;
  try { incoming = JSON.parse(buf.toString("utf8")); } catch (e) { return json(res, 400, { error: "进度数据不是合法 JSON" }); }
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return json(res, 400, { error: "进度数据必须是对象" });
  if (typeof incoming.done !== "object" || incoming.done === null) return json(res, 400, { error: "进度数据缺少 done 字段，拒绝写入以免清空账号" });

  const baseRev = Number(req.headers["x-base-rev"]);
  const now = Date.now();
  const payload = JSON.stringify(incoming);
  const row = await store.getState(me.id);

  if (!row) {
    await store.putState(me.id, 1, now, payload);
    return json(res, 200, { ok: true, rev: 1, updatedAt: now });
  }
  const cur = Number(row.rev);
  if (Number.isFinite(baseRev) && baseRev !== cur) {
    let serverState = null;
    try { serverState = JSON.parse(String(row.payload)); } catch (e) { serverState = null; }
    return json(res, 409, { error: "conflict", rev: cur, updatedAt: Number(row.updated_at), state: serverState });
  }
  await store.bumpState(now, payload, me.id, cur);
  json(res, 200, { ok: true, rev: cur + 1, updatedAt: now });
}

async function apiPublish(req, res) {
  if (!ADMIN_TOKEN) return json(res, 403, { error: "服务端未设置 ADMIN_TOKEN，发布接口已关闭" });
  if (!adminOk(req)) return json(res, 401, { error: "ADMIN_TOKEN 不正确" });
  const buf = await readBody(req);
  const html = buf.toString("utf8");
  if (html.length < 2000) return json(res, 400, { error: "页面内容过短，疑似上传失败" });
  if (html.indexOf("</html>") < 0) return json(res, 400, { error: "页面缺少 </html>，疑似内容被截断" });

  const target = path.join(PUB_DIR, "index.html");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const keep = path.join(PUB_DIR, "历史-页面-" + stamp + ".html");
  try {
    if (fs.existsSync(target)) fs.copyFileSync(target, keep);   /* 保留上一版，便于回滚 */
    fs.writeFileSync(target + ".tmp", html, "utf8");
    fs.renameSync(target + ".tmp", target);                     /* 原子替换，避免读到半份文件 */
    await store.setMeta("published_at", String(Date.now()));
    json(res, 200, { ok: true, bytes: Buffer.byteLength(html, "utf8"), backup: path.basename(keep) });
  } catch (e) {
    json(res, 500, { error: "写入失败：" + e.message });
  }
}

async function apiExport(req, res) {
  if (!ADMIN_TOKEN) return json(res, 403, { error: "服务端未设置 ADMIN_TOKEN，导出接口已关闭" });
  if (!adminOk(req)) return json(res, 401, { error: "ADMIN_TOKEN 不正确" });
  const rows = await store.allStates();
  const dump = { exportedAt: new Date().toISOString(), users: await store.countUsers(), accounts: [], progress: [] };
  for (let i = 0; i < rows.length; i++) {
    dump.accounts.push({ name: rows[i].name, rev: Number(rows[i].rev), updatedAt: Number(rows[i].updated_at) });
    let parsed = null;
    try { parsed = JSON.parse(String(rows[i].payload)); } catch (e) { parsed = null; }
    dump.progress.push({ name: rows[i].name, state: parsed });
  }
  json(res, 200, dump);
}

async function apiHealth(req, res) {
  const pub = publishedFile();
  json(res, 200, {
    ok: true,
    backend: store ? store.kind : "starting",
    users: await store.countUsers(),
    published: !!pub,
    publishedBytes: pub ? fs.statSync(pub).size : 0,
    publishApi: !!ADMIN_TOKEN,
    maxUsers: MAX_USERS,
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
  });
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

async function handle(req, res) {
  let u;
  try { u = new URL(req.url, "http://localhost"); } catch (e) { return send(res, 400, "bad request"); }
  const p = u.pathname;
  const me = await currentUser(req);

  if (req.method === "OPTIONS") return send(res, 204, "");
  if (p === "/favicon.ico") return send(res, 204, "");

  /* --- 页面与静态文件：必须早于登录校验，否则未登录者打不开页面就无法登录 --- */
  if ((p === "/" || p === "/index.html") && (req.method === "GET" || req.method === "HEAD")) {
    const file = publishedFile();
    if (!file) {
      return send(res, 200, WELCOME_PAGE, { "Content-Type": "text/html; charset=utf-8" });
    }
    const meta = await store.getMeta("published_at");
    return send(res, 200, fs.readFileSync(file), {
      "Content-Type": "text/html; charset=utf-8",
      "Last-Modified": new Date(Number(meta ? meta.v : fs.statSync(file).mtimeMs)).toUTCString(),
    });
  }

  /* --- 公开只读 --- */
  if (p === "/api/health" && req.method === "GET") return apiHealth(req, res);

  /* --- 管理接口 --- */
  if (p === "/api/admin/publish" && req.method === "POST") return await apiPublish(req, res);
  if (p === "/api/admin/export" && req.method === "GET") return await apiExport(req, res);

  /* --- 认证 --- */
  if (p === "/api/register" && req.method === "POST") return await apiRegister(req, res);
  if (p === "/api/login" && req.method === "POST") return await apiLogin(req, res);
  if (p === "/api/logout" && req.method === "POST") { if (!me) return json(res, 200, { ok: true }); return await apiLogout(req, res, me); }
  if (p === "/api/me" && req.method === "GET") { if (!me) return json(res, 401, { error: "未登录" }); return await apiMe(req, res, me); }

  /* --- 需要登录的数据接口 --- */
  if (!me) return json(res, 401, { error: "请先登录" });
  if (p === "/api/state" && req.method === "GET") return await apiGetState(req, res, me);
  if (p === "/api/state" && req.method === "PUT") return await apiPutState(req, res, me);

  return send(res, 404, "not found");
}

const WELCOME_PAGE = [
  "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
  "<title>云端服务已就绪</title><style>body{font:16px/1.8 system-ui,sans-serif;background:#0f1218;color:#e8ecf5;",
  "max-width:46rem;margin:0 auto;padding:3rem 1.5rem}h1{font-size:1.4rem}code{background:#1b2230;padding:.15rem .4rem;",
  "border-radius:.3rem;font-size:.9rem}li{margin:.4rem 0}</style></head><body>",
  "<h1>云端服务已启动，但还没有页面</h1>",
  "<p>在服务器上执行一次发布，把页面推上来即可访问：</p>",
  "<ul><li><code>set ADMIN_TOKEN=你的口令</code></li><li><code>node cloud.js</code></li>",
  "<li>另开终端：<code>node tools/push.js http://127.0.0.1:8787 你的口令</code></li></ul>",
  "<p>发布成功后，本地址就会直接显示备考工作台。</p>",
  "</body></html>",
].join("");

const server = http.createServer(function (req, res) {
  handle(req, res).catch(function (e) {
    const msg = e && e.message === "body too large" ? "请求体过大" : "服务内部错误";
    const code = e && e.message === "body too large" ? 413 : 500;
    try { json(res, code, { error: msg }); } catch (_) { /* 连接已断 */ }
    if (code === 500) console.error("[error]", e && e.stack || e);
  });
});

async function main() {
  try {
    store = await createStore({ dataDir: DATA_DIR });
  } catch (e) {
    console.error("[启动失败] 数据层初始化出错：" + (e && e.message || e));
    if (process.env.DATABASE_URL) {
      console.error("  已检测到 DATABASE_URL，正在尝试连接 Postgres。请检查连接串、网络与 sslmode 参数。");
    }
    process.exit(1);
  }

  /* 每小时清理过期会话 */
  setInterval(function () {
    store.gcSessions(Date.now()).catch(function () { /* 忽略 */ });
  }, 3600 * 1000).unref();

  server.listen(PORT, HOST, function () {
    console.log("自律复习备考云端服务已启动（存储：" + store.kind + "）");
    console.log("  地址      http://" + (HOST === "0.0.0.0" ? "127.0.0.1" : HOST) + ":" + PORT);
    console.log("  数据目录  " + DATA_DIR);
    console.log("  发布接口  " + (ADMIN_TOKEN ? "已开启" : "已关闭（未设置 ADMIN_TOKEN）"));
    console.log("  账号上限  " + (MAX_USERS > 0 ? MAX_USERS : "不限"));
  });
}

["SIGINT", "SIGTERM"].forEach(function (sig) {
  process.on(sig, function () {
    console.log("\n正在关闭服务…");
    const done = function () { process.exit(0); };
    if (store && store.close) { store.close().catch(function () {}); }
    server.close(done);
    setTimeout(done, 2000).unref();
  });
});

main();
