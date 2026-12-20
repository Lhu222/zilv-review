/*
 * Netlify Functions 入口 —— 免银行卡上线路线的后端。
 *
 * 与常驻服务（server/cloud.js）共用同一份业务核心 server/api-core.js，
 * 账号、进度、乐观锁、CSRF、限流行为完全一致，不存在两份实现。
 *
 * 运行环境说明：
 *   - Netlify 免费档注册与部署都不需要信用卡，超额只会暂停服务不会扣费。
 *   - 页面本身由 Netlify 静态托管（dist/index.html），函数只处理 /api/*。
 *   - 函数容器随时会被冻结回收，所以数据必须放在外部 Postgres（Neon 免费库），
 *     通过环境变量 DATABASE_URL 注入；缺串时会退回临时目录 SQLite 并如实上报后端类型。
 */

/*
 * 平台构建适配（重要，别删）：
 * 构建时函数会被打包成单个 ESM 文件，而业务核心（server/api-core.js、server/store.js）
 * 是 CommonJS，内部用 require 加载内置模块和数据库驱动。打包成 ESM 后 require 不复存在，
 * 会在运行时报 "Dynamic require of ..." 导致接口全挂。
 * 因此这里先把 require 挂到全局，再动态加载业务核心 —— 顺序不能调换。
 */
import { createRequire } from "node:module";
globalThis.require = createRequire(import.meta.url);
const core = (await import("../../server/api-core.js")).default;
const storeMod = (await import("../../server/store.js")).default;
const aiMod = await import("../../server/ai-core.js");
const createAi = aiMod.createAi || (aiMod.default && aiMod.default.createAi);

/* 页面在线状态探测：函数容器里没有静态目录的文件，
   所以回访站点根地址确认真实发布结果，并缓存 5 分钟，避免每次健康检查都抓一遍。 */
function makePage(fetchImpl) {
  const cache = { at: 0, exists: false, bytes: 0 };
  return {
    /* 函数环境不能在线换页，页面随仓库一起部署 */
    writable: false,
    async read() {
      return null;
    },
    async write() {
      throw new Error("当前为免运维托管环境，页面随部署更新，不支持在线替换");
    },
    async published(origin) {
      if (!origin) return { exists: false, bytes: 0 };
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

/* 冷启动：同一容器内的后续调用复用已建立的数据库连接池 */
let booting = null;

function boot() {
  if (!booting) {
    booting = storeMod
      .createStore({ dataDir: process.env.LAMBDA_TMP_DIR || "/tmp" })
      .then(function (store) {
        const ai = createAi ? createAi({
          apiKey: process.env.AI_API_KEY || process.env.DASHSCOPE_API_KEY || "",
          baseUrl: process.env.AI_BASE_URL || "",
          model: process.env.AI_MODEL || "",
          timeoutMs: process.env.AI_TIMEOUT_MS || "",
        }) : null;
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
      })
      .catch(function (e) {
        booting = null;
        throw e;
      });
  }
  return booting;
}

/* Netlify v2 函数契约：默认导出 async (request, context) => Response */
export const config = {
  path: ["/api/*"],
};

export default async function handler(request) {
  let app;
  try {
    app = await boot();
  } catch (e) {
    const msg = String((e && e.message) || e);
    const hint = /DATABASE_URL|connection|ECONN|timeout|getaddrinfo/i.test(msg)
      ? "数据库连不上，请检查 Netlify 环境变量 DATABASE_URL 是否已填、外部库是否处于休眠"
      : "服务初始化失败";
    return new Response(
      JSON.stringify({ error: hint, detail: msg.slice(0, 200) }),
      {
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }
    );
  }
  return app(request);
}

export { makePage, boot };
