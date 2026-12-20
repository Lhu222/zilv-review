/*
 * EdgeOne Makers Agent 路由 —— 停止生成（/stop）
 *
 * 页面发起 AI 请求时会同时带 makers-conversation-id 请求头；点「停止」时
 * 本路由收到的请求也同时带同一个 id（请求头 + body 里的 conversation_id）。
 * 服务端据此找到 agents/chat 登记的 AbortController 并中断，上游 fetch 立刻断开。
 *
 * 实现要点：
 *   1. 运行表挂在 globalThis.__ZILV_AGENT_RUNTIME__ 上，与 agents/chat 共用同一份，
 *      不需要额外依赖，也不需要跨路由 import。
 *   2. 若 stop 比 chat 先到（极短窗口），落一个带时间戳的停止标记，
 *      chat 开始时看到标记就直接返回「已停止」，不会白跑一次模型。
 *   3. 若环境提供了 context.store（Agent 运行时的会话存储），顺带把停止记录写进去，
 *      便于跨实例排障；拿不到 store 时完全降级为纯内存，不影响主流程。
 */

const FLAG_TTL_MS = 60 * 1000;

function runtime() {
  if (!globalThis.__ZILV_AGENT_RUNTIME__) {
    globalThis.__ZILV_AGENT_RUNTIME__ = {
      running: new Map(),
      buckets: new Map(),
      stopFlags: new Map(),
    };
  }
  const rt = globalThis.__ZILV_AGENT_RUNTIME__;
  if (!rt.stopFlags) rt.stopFlags = new Map();
  if (!rt.running) rt.running = new Map();
  if (!rt.buckets) rt.buckets = new Map();
  return rt;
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
   这里统一成可读 header 的最小适配。 */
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

/* 取请求体：兼容已解析对象 / 字符串 / ReadableStream 三种形态。
   停止请求体只有几十字节，超过 16KB 视为异常直接截断。 */
async function readJsonBody(request) {
  let raw = request && request.body;

  if (raw && typeof raw === "object" && typeof raw.getReader !== "function" &&
      typeof raw.pipeThrough !== "function" && typeof raw.arrayBuffer !== "function") {
    if (Array.isArray(raw)) {
      const err = new Error("请求内容必须是对象");
      err.code = "bad_json";
      throw err;
    }
    return raw;
  }

  let text = "";
  if (typeof raw === "string") {
    text = raw.slice(0, 16384);
  } else if (raw && typeof raw.getReader === "function") {
    const reader = raw.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      size += r.value.byteLength;
      if (size > 16384) {
        try { await reader.cancel(); } catch (e) { /* 忽略 */ }
        break;
      }
      chunks.push(r.value);
    }
    const all = new Uint8Array(size);
    let off = 0;
    for (const c of chunks) { all.set(c, off); off += c.byteLength; }
    text = new TextDecoder("utf-8").decode(all);
  } else if (raw && typeof raw.arrayBuffer === "function") {
    const buf = await raw.arrayBuffer();
    text = new TextDecoder("utf-8").decode(new Uint8Array(buf).slice(0, 16384));
  }

  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    const err = new Error("请求内容不是合法 JSON");
    err.code = "bad_json";
    throw err;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const err = new Error("请求内容必须是对象");
    err.code = "bad_json";
    throw err;
  }
  return parsed;
}

function gcFlags(rt, now) {
  for (const [k, at] of rt.stopFlags) {
    if (now - at > FLAG_TTL_MS) rt.stopFlags.delete(k);
  }
}

async function handleStop(request, context) {
  const rt = runtime();
  const now = Date.now();
  gcFlags(rt, now);

  let body = {};
  try {
    body = await readJsonBody(request);
  } catch (e) {
    return jsonResponse(400, { error: (e && e.message) || "请求内容不是合法 JSON" });
  }

  /* 会话 id 以 body.conversation_id 为准，缺失时回落到 makers-conversation-id 请求头 */
  const fromBody = String(body.conversation_id || body.conversationId || "").trim();
  const fromHeader = String(header(request, "makers-conversation-id") || "").trim();
  const convId = (fromBody || fromHeader).slice(0, 80);

  if (!convId) {
    return jsonResponse(400, { error: "缺少 conversation_id，无法定位要停止的会话" });
  }

  const hit = rt.running.get(convId);
  let aborted = false;
  if (hit && hit.ctrl) {
    try {
      hit.ctrl.abort();
      aborted = true;
    } catch (e) {
      aborted = false;
    }
    rt.running.delete(convId);
  }

  /* 没抓到在跑的请求也落标记：防止 stop 与 chat 抢跑的极短窗口里白烧额度 */
  rt.stopFlags.set(convId, now);

  /* 有 context.store 时顺手留痕；没有就完全走内存，不影响结果 */
  let stored = false;
  try {
    const store = context && context.store;
    if (store && typeof store.set === "function") {
      await store.set("stopped:" + convId, { at: now, aborted: aborted });
      stored = true;
    }
  } catch (e) {
    stored = false;
  }

  return jsonResponse(200, {
    ok: true,
    conversation_id: convId,
    aborted: aborted,
    stored: stored,
    message: aborted ? "已停止该会话的进行中请求" : "该会话当前没有进行中的请求，已记录停止标记",
  });
}

/* EdgeOne Makers Agent 契约：onRequest(context) => Response */
export async function onRequest(context) {
  const ctx = context || {};
  const request = ctx.request;
  if (!request) return jsonResponse(400, { error: "请求对象缺失" });

  const method = String(request.method || "").toUpperCase() ||
    (request.body ? "POST" : "GET");
  if (method === "OPTIONS") return new Response(null, { status: 204 });
  if (method !== "POST") return jsonResponse(405, { error: "停止接口只接受 POST" });

  try {
    return await handleStop(request, ctx);
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.error("[agent/stop]", msg);
    return jsonResponse(500, { error: "停止请求处理失败", detail: msg.slice(0, 200) });
  }
}

export { handleStop, runtime };
