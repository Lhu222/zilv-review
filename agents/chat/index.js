/*
 * EdgeOne Makers Agent 路由 —— AI 助教（/chat）
 *
 * 平台约定：LLM 调用必须放在 agents/ 下，不放 cloud-functions/、
 * app/api/、functions/、edge-functions/，因此原来的 /api/ai/config 与 /api/ai/chat
 * 由本路由承接，页面直接请求 /chat：
 *   GET  /chat   → 探测 AI 是否可用（等价旧 /api/ai/config）
 *   POST /chat   → 发起一次任务调用（等价旧 /api/ai/chat）
 *
 * 要点：
 *   1. 业务逻辑全部复用 server/ai-core.js（createAi），提示词、错误中文映射、输入截断不重写。
 *   2. task 只允许 explain / quiz / diagnose / cards；来源校验沿用原接口的 X-Requested-With: zilv。
 *   3. 请求的 context.request.signal 交给 ai-core 透传到上游 fetch：
 *      用户点「停止」或断开连接即刻中断，不浪费模型额度。
 *   4. 限流保持与 api-core 一致的语义（按 IP + 会话双维度，10 分钟 12 次），
 *      用进程内 Map 实现，不引入任何新依赖。
 *   5. 页面调用时带 makers-conversation-id 请求头，本路由把它的 AbortController
 *      登记到全局运行表，供 agents/stop 中断。
 */

/* import 声明必须位于模块顶层；createRequire 供下面动态加载 CommonJS 核心使用 */
import { createRequire } from "node:module";

const AI_LIMIT = 12;
const AI_WINDOW = 10 * 60 * 1000;
const AI_INPUT_MAX = 12 * 1024;
const TASKS = ["explain", "quiz", "diagnose", "cards"];
const STOP_FLAG_TTL_MS = 60 * 1000;

/* 运行表挂在 globalThis 上：同一个隔离进程里 chat 与 stop 两个路由共用，
   即使平台把 agents 分别打包成独立模块也能互通（跨实例时为尽力而为语义）。 */
function runtime() {
  if (!globalThis.__ZILV_AGENT_RUNTIME__) {
    globalThis.__ZILV_AGENT_RUNTIME__ = {
      running: new Map(),   /* conversationId -> { ctrl, task, at } */
      buckets: new Map(),   /* 限流桶 key -> 时间戳数组 */
      stopFlags: new Map(), /* conversationId -> 停止时间戳（防 stop 与 chat 抢跑） */
    };
  }
  const rt = globalThis.__ZILV_AGENT_RUNTIME__;
  if (!rt.stopFlags) rt.stopFlags = new Map();
  if (!rt.buckets) rt.buckets = new Map();
  if (!rt.running) rt.running = new Map();
  return rt;
}

/* 载入 CommonJS 的 AI 核心：云函数/Agent 打包成 ESM 后 require 不存在，
   先把 createRequire 挂到全局再动态 import，顺序不能调换。 */
let aiModPromise = null;
async function loadAiCore() {
  if (!aiModPromise) {
    aiModPromise = (async function () {
      globalThis.require = globalThis.require || createRequire(import.meta.url);
      const m = await import("../../server/ai-core.js");
      const mod = m && m.default && m.default.createAi ? m.default : m;
      return mod.createAi;
    })();
  }
  return aiModPromise;
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/* 平台注入的 request 可能是标准 Request，也可能是已解析好的普通对象，
   这里统一成可读 header 的最小适配，避免两种形态下取不到值。 */
function header(request, name) {
  try {
    const h = request && request.headers;
    if (!h) return "";
    if (typeof h.get === "function") {
      const v = h.get(name);
      if (v !== undefined && v !== null) return String(v);
    }
    const lower = String(name).toLowerCase();
    if (typeof h === "object") {
      for (const k of Object.keys(h)) {
        if (String(k).toLowerCase() === lower) return String(h[k] == null ? "" : h[k]);
      }
    }
  } catch (e) { /* 忽略 */ }
  return "";
}

function readEnv(env, key) {
  try {
    const v = env && env[key];
    return v === undefined || v === null ? "" : String(v);
  } catch (e) {
    return "";
  }
}

function buildAi(env) {
  return {
    /* 读取顺序：自有变量优先，平台 AI 网关注入的 AI_GATEWAY_* 兜底 */
    apiKey:
      readEnv(env, "AI_API_KEY") ||
      readEnv(env, "DASHSCOPE_API_KEY") ||
      readEnv(env, "AI_GATEWAY_API_KEY"),
    /* 网关地址优先级高于 ai-core 默认的百炼端点：有 AI_BASE_URL/AI_GATEWAY_BASE_URL 就走它 */
    baseUrl: readEnv(env, "AI_BASE_URL") || readEnv(env, "AI_GATEWAY_BASE_URL"),
    /* 留空时沿用 ai-core 的默认模型，这里不臆造模型名 */
    model: readEnv(env, "AI_MODEL"),
    timeoutMs: readEnv(env, "AI_TIMEOUT_MS"),
  };
}

/* 与 api-core 的 clientIp 保持一致的取值顺序 */
function clientIp(request) {
  return String(
    header(request, "x-nf-client-connection-ip") ||
      String(header(request, "x-forwarded-for") || "").split(",")[0].trim() ||
      header(request, "eo-connecting-ip") ||
      "unknown"
  );
}

/* 会话标识：优先取 makers-conversation-id，其次取登录 cookie 做维度，
   都取不到就只按 IP 计数 */
function rateKeys(request) {
  const keys = ["ip:" + clientIp(request)];
  const conv = String(header(request, "makers-conversation-id") || "").trim();
  if (conv) keys.push("conv:" + conv.slice(0, 80));
  const cookie = String(header(request, "cookie") || "");
  const m = /zilv_sid=([0-9a-f]{64})/.exec(cookie);
  if (m) keys.push("sid:" + m[1].slice(0, 16));
  return keys;
}

function rateLimited(request) {
  const rt = runtime();
  const now = Date.now();
  const keys = rateKeys(request);
  let hit = false;
  for (const k of keys) {
    let arr = rt.buckets.get(k);
    if (!arr) { arr = []; rt.buckets.set(k, arr); }
    while (arr.length && now - arr[0] > AI_WINDOW) arr.shift();
    if (arr.length >= AI_LIMIT) hit = true;
  }
  if (hit) return true;
  for (const k of keys) rt.buckets.get(k).push(now);
  /* 桶太多时顺手清掉过期的，避免常驻进程内存缓慢增长 */
  if (rt.buckets.size > 5000) {
    for (const [k, v] of rt.buckets) {
      if (!v.length || now - v[v.length - 1] > AI_WINDOW) rt.buckets.delete(k);
    }
  }
  return false;
}

function rateMessage() {
  const mins = Math.round(AI_WINDOW / 60000);
  return "AI 提问太频繁，请 " + mins + " 分钟后再试（每 " + mins + " 分钟限 " + AI_LIMIT + " 次）";
}

/* 取请求体：兼容三种形态 —— 已解析的对象 / 字符串 / ReadableStream。
   音量上限与原接口一致（12KB），超限报 413。 */
async function readJsonBody(request) {
  const tooLarge = function () {
    const err = new Error("发送内容过大，请精简后再问（上限 12KB）");
    err.code = "too_large";
    return err;
  };
  const bad = function () {
    const err = new Error("请求内容不是合法 JSON");
    err.code = "bad_json";
    return err;
  };

  let raw = request && request.body;

  /* 形态一：平台已经把 body 解析成对象（EdgeOne Agent 的常见形态） */
  if (raw && typeof raw === "object" && typeof raw.getReader !== "function" &&
      typeof raw.pipeThrough !== "function" && typeof raw.arrayBuffer !== "function") {
    if (Array.isArray(raw)) throw bad();
    return raw;
  }

  let text = "";
  if (typeof raw === "string") {
    /* 形态二：body 直接是字符串 */
    if (raw.length > AI_INPUT_MAX) throw tooLarge();
    text = raw;
  } else if (raw && typeof raw.getReader === "function") {
    /* 形态三：标准 ReadableStream，边读边计数，超限立即取消 */
    const reader = raw.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.byteLength;
      if (size > AI_INPUT_MAX) {
        try { await reader.cancel(); } catch (e) { /* 忽略 */ }
        throw tooLarge();
      }
      chunks.push(r.value);
    }
    const all = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) { all.set(c, off); off += c.byteLength; }
    text = new TextDecoder("utf-8").decode(all);
  } else if (raw && typeof raw.arrayBuffer === "function") {
    const buf = await raw.arrayBuffer();
    if (buf.byteLength > AI_INPUT_MAX) throw tooLarge();
    text = new TextDecoder("utf-8").decode(new Uint8Array(buf));
  }

  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw bad();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw bad();
  return parsed;
}

async function handleConfig(env) {
  const createAi = await loadAiCore();
  const ai = createAi(buildAi(env));
  if (!ai.ready) {
    return jsonResponse(200, {
      ok: true,
      ready: false,
      hint: "服务端未配置 AI 密钥，AI 助教暂不可用",
    });
  }
  const d = ai.describe();
  return jsonResponse(200, {
    ok: true,
    ready: true,
    model: d.model,
    limitPerWindow: AI_LIMIT,
    windowSec: Math.round(AI_WINDOW / 1000),
    user: "",
  });
}

async function handleChat(request, env) {
  /* 与原 /api/ai/chat 一致的来源校验：页面必带 X-Requested-With: zilv，
     缺这个头的跨站脚本提交一律拒绝，避免被外部页面蹭额度 */
  if (String(header(request, "x-requested-with") || "") !== "zilv") {
    return jsonResponse(403, { error: "非法请求来源" });
  }

  const createAi = await loadAiCore();
  const ai = createAi(buildAi(env));
  if (!ai.ready) {
    return jsonResponse(503, {
      error: "服务端未配置 AI 密钥，AI 助教暂不可用。请在部署环境添加 AI_API_KEY（或平台网关变量 AI_GATEWAY_API_KEY）后重新发布。",
    });
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (e) {
    const code = e && e.code;
    if (code === "too_large") return jsonResponse(413, { error: e.message });
    if (code === "bad_json") return jsonResponse(400, { error: e.message });
    return jsonResponse(400, { error: "请求体读取失败" });
  }

  const task = String(body.task || "");
  if (TASKS.indexOf(task) < 0) {
    return jsonResponse(400, { error: "task 只能是 explain / quiz / diagnose / cards" });
  }

  /* 限流放在参数校验之后：格式不对的请求不会打到模型，不该占用额度 */
  if (rateLimited(request)) {
    return jsonResponse(429, { error: rateMessage() });
  }

  /* 中断控制：登记到运行表，stop 路由（或连接断开）都能立刻掐掉上游请求 */
  const convId = String(header(request, "makers-conversation-id") || "").trim().slice(0, 80);
  const rt = runtime();

  /* stop 比 chat 先到的情况：标记还在有效期内就直接回「已停止」，不再白跑一次模型 */
  if (convId) {
    const flagAt = rt.stopFlags.get(convId);
    if (flagAt && Date.now() - flagAt <= STOP_FLAG_TTL_MS) {
      rt.stopFlags.delete(convId);
      return jsonResponse(499, { error: "已停止生成。", stopped: true });
    }
  }

  const ctrl = new AbortController();
  const onAbort = function () {
    try { ctrl.abort(); } catch (e) { /* 忽略 */ }
  };
  /* 请求自身被中断（用户关页面 / 平台取消）时同步中断上游 */
  const reqSignal = request && request.signal;
  if (reqSignal) {
    if (reqSignal.aborted) onAbort();
    else if (typeof reqSignal.addEventListener === "function") {
      reqSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  if (convId) rt.running.set(convId, { ctrl: ctrl, task: task, at: Date.now() });

  let out;
  try {
    out = await ai.run(task, body.input || {}, { signal: ctrl.signal });
  } catch (e) {
    const code = String((e && e.code) || "");
    const msg = String((e && e.message) || "AI 调用失败");
    if (code === "bad_task") return jsonResponse(400, { error: msg });
    if (code === "aborted") {
      /* 用户主动停止：原接口没有这个分支，返回 499 让前端展示「已停止」而不报错 */
      return jsonResponse(499, { error: "已停止生成。", stopped: true });
    }
    if (code === "timeout") return jsonResponse(504, { error: msg });
    if (code === "upstream" && (e.status === 429 || e.status === 403)) {
      return jsonResponse(429, { error: msg });
    }
    /* 内部错误细节只写日志，不回吐给前端 */
    console.error("[ai]", code || "error", msg);
    return jsonResponse(502, { error: msg });
  } finally {
    if (convId) {
      const cur = rt.running.get(convId);
      if (cur && cur.ctrl === ctrl) rt.running.delete(convId);
    }
    if (reqSignal && typeof reqSignal.removeEventListener === "function") {
      try { reqSignal.removeEventListener("abort", onAbort); } catch (e) { /* 忽略 */ }
    }
  }

  const content = String((out && out.content) || "");
  return jsonResponse(200, {
    ok: true,
    task: task,
    content: content,
    usage: {
      prompt: (out && out.promptTokens) || 0,
      completion: (out && out.completionTokens) || 0,
    },
    conversation_id: convId || undefined,
  });
}

/* EdgeOne Makers Agent 契约：onRequest(context) => Response */
export async function onRequest(context) {
  const ctx = context || {};
  const request = ctx.request;
  const env = ctx.env || {};
  if (!request) return jsonResponse(400, { error: "请求对象缺失" });

  const method = String(request.method || "").toUpperCase() ||
    (request.body ? "POST" : "GET");
  if (method === "OPTIONS") return new Response(null, { status: 204 });

  try {
    if (method === "GET" || method === "HEAD") return await handleConfig(env);
    if (method === "POST") return await handleChat(request, env);
    return jsonResponse(405, { error: "不支持的请求方法，请用 GET 探测或 POST 提问" });
  } catch (e) {
    /* createRequire 之类环境缺失时给可读中文提示，而不是裸 500 */
    const msg = String((e && e.message) || e);
    console.error("[agent/chat]", msg);
    return jsonResponse(500, { error: "AI 助教服务内部错误", detail: msg.slice(0, 200) });
  }
}

export { handleConfig, handleChat, runtime };
