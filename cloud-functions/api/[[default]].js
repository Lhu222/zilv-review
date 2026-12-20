/*
 * EdgeOne Makers 云函数入口 —— 承接原有 /api/* 后端。
 *
 * 与常驻服务（server/cloud.js）、Netlify 函数（netlify/functions/zilv-api.mjs）
 * 共用同一份业务核心 server/api-core.js：账号、进度、乐观锁、CSRF、限流行为完全一致，
 * 不存在第二份实现，部署到哪条路线行为都一样。
 *
 * 运行环境说明：
 *   - 数据存在外部 Postgres（Neon / Supabase / 自建均可），通过环境变量 DATABASE_URL 注入，
 *     复用 server/store.js；云函数容器随时会被冻结回收，不能依赖本地 SQLite 文件。
 *   - AI 助教不在这里：LLM 调用统一放在 agents/chat 路由（平台约定），
 *     本入口里保留 ai 配置只为兼容原有 /api/ai/* 直连调用，前端已改走 agents 路由。
 */

/*
 * 平台构建适配（重要，别删）：
 * 构建时函数会被打包成单个 ESM 文件，而业务核心（server/api-core.js、server/store.js）
 * 是 CommonJS，内部用 require 加载内置模块和数据库驱动。打包成 ESM 后 require 不复存在，
 * 会在运行时报 "Dynamic require of ..." 导致接口全挂。
 * 因此这里先把 require 挂到全局，再动态加载业务核心 —— 顺序不能调换。
 */
import { createRequire } from "node:module";

/* 惰性加载业务核心（重要，别改回顶层 await）：
   平台的打包目标（node14）不支持顶层 await，入口模块顶层一旦出现 await 直接构建失败；
   同时顶层也不能有副作用式加载。因此改为首次调用时加载一次并缓存 Promise。
   createRequire 的挂载必须发生在动态 import 之前，否则打包成 ESM 后仍是 "Dynamic require of ..."。 */
let corePromise = null;

function loadCore() {
  if (!corePromise) {
    corePromise = (async function () {
      globalThis.require = createRequire(import.meta.url);
      const coreMod = await import("../../server/api-core.js");
      const storeModule = await import("../../server/store.js");
      const aiModule = await import("../../server/ai-core.js");
      const apiCore = coreMod.default || coreMod;
      const storeMod = storeModule.default || storeModule;
      const createAi =
        aiModule.createAi || (aiModule.default && aiModule.default.createAi);
      return { core: apiCore, storeMod: storeMod, createAi: createAi };
    })().catch(function (e) {
      /* 加载失败不缓存，下一次请求可以重试 */
      corePromise = null;
      throw e;
    });
  }
  return corePromise;
}

/* 需要从 context.env 同步到 process.env 的键：
   server/store.js 直接读 process.env.DATABASE_URL，云函数环境只保证 context.env 有值，
   所以入口处先同步再初始化，避免 store 走错分支。 */
const ENV_KEYS = [
  "DATABASE_URL",
  "ADMIN_TOKEN",
  "MAX_USERS",
  "AI_API_KEY",
  "DASHSCOPE_API_KEY",
  /* 平台 AI 网关注入的变量名（优先于旧变量做兜底），与 agents/chat 读取顺序保持一致 */
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_BASE_URL",
  "AI_MODEL",
  "AI_BASE_URL",
  "AI_TIMEOUT_MS",
  "PG_POOL_MAX",
  "PG_CONNECT_TIMEOUT_MS",
];

/* 云端数据层缺失：云函数运行时没有 node:sqlite 内置模块，
   所以 DATABASE_URL 为空时绝不能落回 SQLite 分支，直接给出可识别的初始化错误。 */
function noDatabaseError() {
  const err = new Error("云端数据层未配置：请在部署环境添加环境变量 DATABASE_URL（Postgres 连接串）后重新部署");
  err.code = "no_database";
  return err;
}

function syncEnv(env) {
  if (!env) return;
  for (const k of ENV_KEYS) {
    let v;
    try {
      v = env[k];
    } catch (e) {
      v = undefined;
    }
    if (v !== undefined && v !== null && String(v) !== "") {
      process.env[k] = String(v);
    }
  }
}

/* 页面在线状态探测：云函数里没有静态目录的文件，只能回访站点根地址确认真实发布结果，
   并缓存 5 分钟，避免每次健康检查都抓一遍。实现与 Netlify 适配保持一致。 */
function makePage(fetchImpl) {
  const cache = { at: 0, exists: false, bytes: 0 };
  return {
    /* 云函数环境不能在线换页，页面随仓库一起部署 */
    writable: false,
    async read() {
      return null;
    },
    async write() {
      throw new Error("当前为免运维托管环境，页面随部署更新，不支持在线替换");
    },
    async published(origin) {
      if (!origin || typeof fetchImpl !== "function") return { exists: false, bytes: 0 };
      if (Date.now() - cache.at < 300000) {
        return { exists: cache.exists, bytes: cache.bytes };
      }
      let exists = false;
      let bytes = 0;
      try {
        const head = await fetchImpl(origin + "/index.html", { method: "HEAD" });
        if (head && head.status === 200) {
          exists = true;
          bytes = Number(head.headers.get("content-length") || 0);
        }
        /* HEAD 拿不到长度时改用 GET 实测体积 */
        if (exists && !bytes) {
          const got = await fetchImpl(origin + "/index.html");
          if (got && got.status === 200) {
            bytes = (await got.arrayBuffer()).byteLength;
          }
        }
      } catch (e) {
        exists = false;
        bytes = 0;
      }
      cache.at = Date.now();
      cache.exists = exists;
      cache.bytes = bytes;
      return { exists: exists, bytes: bytes };
    },
  };
}

/* 冷启动：同一容器内的后续调用复用已建立的数据库连接池。
   以环境变量指纹作为缓存键，环境变了（例如换了数据库）会重新初始化。 */
const boots = new Map();

function envSignature() {
  return ENV_KEYS.map(function (k) { return k + "=" + (process.env[k] || ""); }).join("|");
}

function boot() {
  /* 数据层前置校验（重要，别删）：云函数运行时只有外部 Postgres，
     没有 node:sqlite，DATABASE_URL 为空时直接报 no_database，
     避免进入 server/store.js 的 SQLite 分支后抛出 "No such built-in module: node:sqlite"。 */
  if (!String(process.env.DATABASE_URL || "").trim()) {
    throw noDatabaseError();
  }
  const sig = envSignature();
  if (!boots.has(sig)) {
    const p = loadCore()
      .then(function (mods) {
        const core = mods.core;
        const storeMod = mods.storeMod;
        const createAi = mods.createAi;
        return storeMod
          .createStore({ dataDir: process.env.TMPDIR || "/tmp" })
          .then(function (store) {
            const ai = createAi
              ? createAi({
                  /* 读取顺序与 agents/chat 一致：旧变量优先，平台网关变量兜底 */
                  apiKey:
                    process.env.AI_API_KEY ||
                    process.env.DASHSCOPE_API_KEY ||
                    process.env.AI_GATEWAY_API_KEY ||
                    "",
                  baseUrl: process.env.AI_BASE_URL || process.env.AI_GATEWAY_BASE_URL || "",
                  model: process.env.AI_MODEL || "",
                  timeoutMs: process.env.AI_TIMEOUT_MS || "",
                })
              : null;
            return core.createApp({
              store: store,
              page: makePage(typeof fetch === "function" ? fetch : null),
              adminToken: process.env.ADMIN_TOKEN || "",
              maxUsers:
                process.env.MAX_USERS === undefined
                  ? 200
                  : Number(process.env.MAX_USERS),
              ai: ai,
            });
          });
      })
      .catch(function (e) {
        boots.delete(sig);
        throw e;
      });
    boots.set(sig, p);
  }
  return boots.get(sig);
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/* EdgeOne Makers 云函数契约：onRequest(context) => Response */
export async function onRequest(context) {
  const ctx = context || {};
  const request = ctx.request;
  if (!request) return jsonResponse(400, { error: "请求对象缺失" });

  /* 先把云函数环境变量同步到 process.env，再初始化数据层 */
  syncEnv(ctx.env);

  let app;
  try {
    app = await boot();
  } catch (e) {
    const msg = String((e && e.message) || e);
    /* 数据层未配置：单独给可识别的提示，方便前端展示与排查，区别于通用 503 */
    if (e && e.code === "no_database") {
      return jsonResponse(503, { error: msg, code: "no_database" });
    }
    const hint = /DATABASE_URL|connection|ECONN|timeout|getaddrinfo|password|SSL|pg/i.test(msg)
      ? "数据库连不上，请检查云函数环境变量 DATABASE_URL 是否已填、外部库是否处于休眠"
      : "服务初始化失败";
    return jsonResponse(503, { error: hint, detail: msg.slice(0, 200) });
  }

  /* 业务核心只认 Web 标准 Request / Response，直接交给它分发即可 */
  return app(request);
}

/* 兼容按方法分发的写法：平台若按 HTTP 方法匹配，也都能落到同一个处理器 */
export const onRequestGet = onRequest;
export const onRequestPost = onRequest;
export const onRequestPut = onRequest;
export const onRequestPatch = onRequest;
export const onRequestDelete = onRequest;
export const onRequestHead = onRequest;
export const onRequestOptions = onRequest;

export { makePage, boot, syncEnv };
