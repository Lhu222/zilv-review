"use strict";
/*
 * 自律复习备考工作台 · 常驻服务（本机 / Docker / Render）
 *
 * 从 2026-12-18 起本文件是「薄壳」：只做三件事
 *   1) 把 node:http 的请求转成 Web 标准 Request，交给 server/api-core.js 处理
 *   2) 把核心返回的 Response 写回 socket，并在这里做 gzip 压缩（免费隧道必需）
 *   3) 提供页面读写适配器（在线换页 + 上一版备份 + 原子替换）
 *
 * 好处：免银行卡的 Netlify 函数（netlify/functions/zilv-api.mjs）与本机常驻服务
 * 共用同一份业务逻辑，账号、进度、乐观锁、CSRF、限流行为不会有差异。
 *
 * 环境变量：
 *   PORT          监听端口，默认 8787（托管平台注入的 PORT 会被自动使用）
 *   HOST          监听地址，默认 0.0.0.0
 *   DATA_DIR      SQLite 与页面存放目录，默认 ./data
 *   DATABASE_URL  设置后改用 Postgres（云端持久），留空则用本机 SQLite
 *   ADMIN_TOKEN   发布/导出接口的口令，不设置则这两个接口关闭
 *   MAX_USERS     允许注册的最大账号数，默认 200，设 0 表示不限
 *   AI_API_KEY    模型服务密钥（也兼容 DASHSCOPE_API_KEY），不设置则 AI 助教关闭
 *   AI_BASE_URL   模型服务地址，默认阿里云百炼的 OpenAI 兼容端点
 *   AI_MODEL      模型名，默认 qwen-plus
 *   AI_TIMEOUT_MS 单次模型请求超时，默认 45000
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const core = require("./api-core");
const { createStore } = require("./store");
const { createAi } = require("./ai-core");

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

/* AI 助教：密钥只留在服务端进程，页面与浏览器都拿不到 */
const ai = createAi({
  apiKey: process.env.AI_API_KEY || process.env.DASHSCOPE_API_KEY || "",
  baseUrl: process.env.AI_BASE_URL || "",
  model: process.env.AI_MODEL || "",
  timeoutMs: process.env.AI_TIMEOUT_MS || "",
});

const MAX_BODY_BYTES = 2.5 * 1024 * 1024;   /* 与核心保持一致 */

/* 文本响应压缩：免费隧道带宽极低，110KB 页面需压到约 1/5 才打得穿 */
const GZIP_MIN = 1024;
const COMPRESSIBLE_RE = /^(text\/|application\/(json|javascript|x-javascript))/i;

fs.mkdirSync(PUB_DIR, { recursive: true });

let store = null;   /* 在 main() 里异步初始化后才开始监听 */

/* ------------------------------------------------------------------ */
/* 页面适配器                                                          */
/* ------------------------------------------------------------------ */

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

const page = {
  writable: true,

  async read() {
    const file = publishedFile();
    if (!file) return null;
    const buf = fs.readFileSync(file);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch (e) { mtimeMs = 0; }
    const meta = store ? await store.getMeta("published_at") : null;
    if (meta && Number(meta.v)) mtimeMs = Number(meta.v);
    return { buf: buf, mtimeMs: mtimeMs };
  },

  async write(html) {
    const target = path.join(PUB_DIR, "index.html");
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
    const keep = path.join(PUB_DIR, "历史-页面-" + stamp + ".html");
    if (fs.existsSync(target)) fs.copyFileSync(target, keep);   /* 保留上一版，便于回滚 */
    fs.writeFileSync(target + ".tmp", html, "utf8");
    fs.renameSync(target + ".tmp", target);                     /* 原子替换，避免读到半份文件 */
    return { backup: path.basename(keep) };
  },

  async published() {
    const file = publishedFile();
    if (!file) return { exists: false, bytes: 0 };
    try { return { exists: true, bytes: fs.statSync(file).size }; } catch (e) { return { exists: false, bytes: 0 }; }
  },
};

/* ------------------------------------------------------------------ */
/* node:http ⇄ Web 标准 Request/Response 的转换                        */
/* ------------------------------------------------------------------ */

function readRawBody(req) {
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

function buildHeaders(req, bodyLength) {
  const h = new Headers();
  for (const key of Object.keys(req.headers)) {
    const v = req.headers[key];
    if (key === "content-length") continue;             /* 由核心重新按实际字节判定 */
    if (Array.isArray(v)) { for (const one of v) h.append(key, one); }
    else h.set(key, String(v));
  }
  /* 本机直连没有 x-forwarded-for，补一个，让核心的按来源限流照样生效 */
  if (!req.headers["x-forwarded-for"]) {
    const ip = (req.socket && req.socket.remoteAddress) || "unknown";
    h.set("x-forwarded-for", ip);
  }
  /* 本机 http 明文时 socket.encrypted 为 false；https 下补协议头，核心据此加 Secure */
  if (req.socket && req.socket.encrypted && !req.headers["x-forwarded-proto"]) {
    h.set("x-forwarded-proto", "https");
  }
  if (bodyLength) h.set("content-length", String(bodyLength));
  return h;
}

function pickBody(res) {
  /* 只有带请求体的方法才把缓冲内容交给 Request，否则 fetch 规范会报错 */
  const m = String(res.method || "").toUpperCase();
  return (m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE");
}

async function handle(req, res) {
  const raw = await readRawBody(req);
  const method = String(req.method || "GET").toUpperCase();
  const host = req.headers.host || ("127.0.0.1:" + PORT);
  const request = new Request("http://" + host + req.url, {
    method: method,
    headers: buildHeaders(req, raw.length),
    body: pickBody({ method: method }) && raw.length ? raw : undefined,
  });

  const response = await app(request);
  const buf = Buffer.from(await response.arrayBuffer());
  const ae = String(req.headers["accept-encoding"] || "");
  const type = String(response.headers.get("content-type") || "");
  const coded = response.headers.get("content-encoding");

  const headers = {};
  response.headers.forEach(function (v, k) {
    if (k.toLowerCase() === "content-length") return;
    headers[k] = v;
  });

  let out = buf;
  if (buf.length >= GZIP_MIN && /gzip/i.test(ae) && !coded && COMPRESSIBLE_RE.test(type)) {
    try {
      const gz = zlib.gzipSync(buf, { level: 9 });
      if (gz.length < buf.length) {
        out = gz;
        headers["Content-Encoding"] = "gzip";
        headers["Vary"] = "Accept-Encoding";
      }
    } catch (e) { /* 压缩异常回退原文，不影响可用性 */ }
  }
  if (COMPRESSIBLE_RE.test(type) && !headers["Vary"]) headers["Vary"] = "Accept-Encoding";
  headers["Content-Length"] = String(out.length);

  res.writeHead(response.status, headers);
  res.end(method === "HEAD" ? undefined : out);
}

let app = null;

const server = http.createServer(function (req, res) {
  if (!app) {
    res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "服务正在启动，请稍后重试" }));
  }
  handle(req, res).catch(function (e) {
    const tooBig = e && e.message === "body too large";
    const code = tooBig ? 413 : 500;
    const payload = JSON.stringify({ error: tooBig ? "请求体过大" : "服务内部错误" });
    try {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload) });
      res.end(payload);
    } catch (_) { /* 连接已断 */ }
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

  app = core.createApp({
    store: store,
    page: page,
    adminToken: ADMIN_TOKEN,
    maxUsers: MAX_USERS,
    ai: ai,
  });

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
    console.log("  AI 助教   " + (ai.ready ? "已开启（模型 " + ai.model + "）" : "未配置密钥，已关闭"));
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
