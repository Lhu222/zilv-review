"use strict";
/*
 * AI 助教核心 —— 阿里云百炼 / 通义千问（OpenAI 兼容模式）
 *
 * 设计要点：
 *   1. 零第三方依赖，只用全局 fetch，与 api-core.js 一样可同时跑在
 *      node:http 常驻服务和 Netlify 函数两种宿主上。
 *   2. 只走 OpenAI 兼容协议（{BASE}/chat/completions）。日后换服务商，
 *      只改 AI_BASE_URL / AI_MODEL 两个环境变量，代码一行不用动。
 *   3. 密钥只存在于服务端环境变量，绝不出现在响应体、日志或前端。
 *   4. 四类任务的提示词集中在这里，方便统一调口径；前端只传结构化数据。
 *
 * 宿主注入 cfg：
 *   cfg.apiKey   必填，百炼 API Key（sk- 开头）
 *   cfg.baseUrl  选填，默认 https://dashscope.aliyuncs.com/compatible-mode/v1
 *   cfg.model    选填，默认 qwen-plus；建议用控制台里显示"有免费额度"的 model code
 *   cfg.timeoutMs 选填，单次请求上限，默认 45000
 *
 * 单次调用可选传 opts.signal（AbortSignal）：
 *   AI 服务端路由（agents/chat）把请求自身的 signal 透传下来，
 *   用户点「停止」或断开连接时能立刻中断上游 fetch，不浪费模型额度。
 */

const DEFAULT_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const DEFAULT_MODEL = "qwen-plus";
const DEFAULT_TIMEOUT = 45 * 1000;

/* 各类任务的输入上限（字符），防止一次调用烧掉过多 Token */
const LIMITS = {
  explain_context: 3000,
  explain_question: 1500,
  explain_ask: 800,
  quiz_material: 6000,
  diagnose_snapshot: 6000,
  cards_raw: 9000,
};

/* ------------------------------ 工具 ------------------------------ */

function clamp(str, max) {
  const s = String(str == null ? "" : str);
  return s.length > max ? s.slice(0, max) + "\n……（内容过长，已截断）" : s;
}

function cleanText(v, max) {
  return clamp(String(v == null ? "" : v).replace(/\r\n/g, "\n").trim(), max);
}

function num(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/* 把上游错误码翻译成学生看得懂的中文 */
function mapUpstreamError(status, raw) {
  const body = String(raw || "").slice(0, 400);
  if (status === 401 || status === 403) {
    if (/FreeTierOnly|free[\s-]*tier|AllocationQuota/i.test(body)) {
      return "百炼免费额度已用完，且服务端开启了「用完即停」。请到百炼控制台关闭该开关或更换模型。";
    }
    if (/Arrearage|overdue|欠费|insufficient/i.test(body)) {
      return "阿里云账户余额不足或已欠费，AI 调用被拒绝。请充值后重试。";
    }
    return "AI 密钥无效或没有调用权限，请检查服务端 AI_API_KEY 是否为百炼控制台创建的 Key。";
  }
  if (status === 429) {
    if (/FreeTierOnly|free[\s-]*tier/i.test(body)) {
      return "百炼免费额度已用完，请开启按量付费或更换有额度的模型。";
    }
    return "AI 请求过于频繁（触发服务商限流），请等待十几秒后再问。";
  }
  if (status === 400) {
    if (/model|not exist|unsupported/i.test(body)) {
      return "服务端配置的模型名称不存在或未开通。请在百炼控制台复制真实 model code 填入 AI_MODEL。";
    }
    if (/range of input|too long|context length/i.test(body)) {
      return "这次发送的内容太长，请减少一些题目或资料再问。";
    }
    return "AI 拒绝了这次请求：" + body;
  }
  if (status >= 500) return "AI 服务暂时不可用（服务商侧错误），稍后重试即可。";
  return "AI 调用失败（HTTP " + status + "）：" + body;
}

/* ------------------------------ 调用 ------------------------------ */

async function callModel(aiCfg, messages, opts) {
  const o = opts || {};
  if (!aiCfg.apiKey) {
    const err = new Error("服务端未配置 AI 密钥，请在部署环境添加 AI_API_KEY 后重新发布。");
    err.code = "no_key";
    throw err;
  }
  if (typeof fetch !== "function") {
    const err = new Error("当前运行环境没有 fetch，无法调用 AI 服务。");
    err.code = "no_fetch";
    throw err;
  }

  const url = String(aiCfg.baseUrl || DEFAULT_BASE).replace(/\/+$/, "") + "/chat/completions";
  const payload = {
    model: String(aiCfg.model || DEFAULT_MODEL),
    messages: messages,
    temperature: typeof o.temperature === "number" ? o.temperature : 0.4,
    max_tokens: num(o.maxTokens, 64, 4096, 1200),
    stream: false,
  };

  /* 外部中断信号（可选）与超时信号合并后再交给 fetch */
  const extSignal = o.signal || null;
  const signal = combineSignals([buildAbort(aiCfg.timeoutMs || DEFAULT_TIMEOUT), extSignal]);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + aiCfg.apiKey,
      },
      body: JSON.stringify(payload),
      signal: signal,
    });
  } catch (e) {
    /* 外部主动中断优先判定，避免被当成超时报给前端 */
    if (extSignal && extSignal.aborted) {
      const stopped = new Error("已停止生成。");
      stopped.code = "aborted";
      throw stopped;
    }
    const timed = e && (e.name === "AbortError" || e.name === "TimeoutError");
    const err = new Error(timed
      ? "AI 响应超时（超过 " + Math.round((aiCfg.timeoutMs || DEFAULT_TIMEOUT) / 1000) + " 秒），请稍后重试或缩短问题。"
      : "无法连接 AI 服务，请检查服务端网络或 AI_BASE_URL 配置。");
    err.code = timed ? "timeout" : "network";
    throw err;
  }

  let text = "";
  try {
    text = await res.text();
  } catch (e) {
    if (extSignal && extSignal.aborted) {
      const stopped = new Error("已停止生成。");
      stopped.code = "aborted";
      throw stopped;
    }
    text = "";
  }
  if (!res.ok) {
    const err = new Error(mapUpstreamError(res.status, text));
    err.code = "upstream";
    err.status = res.status;
    throw err;
  }

  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (!json) {
    const err = new Error("AI 返回内容无法解析，请稍后重试。");
    err.code = "bad_json";
    throw err;
  }
  if (json.error) {
    const em = (json.error && json.error.message) || JSON.stringify(json.error);
    const err = new Error(mapUpstreamError(res.status, em));
    err.code = "upstream";
    throw err;
  }
  const choice = (json.choices && json.choices[0]) || null;
  let content = choice && choice.message && choice.message.content;
  if (Array.isArray(content)) {
    content = content.map(function (p) { return typeof p === "string" ? p : (p && p.text) || ""; }).join("");
  }
  content = String(content == null ? "" : content).trim();
  if (!content) {
    const err = new Error("AI 这次没有返回内容，请换个问法再试。");
    err.code = "empty";
    throw err;
  }
  const usage = json.usage || {};
  return {
    content: content,
    promptTokens: Number(usage.prompt_tokens) || 0,
    completionTokens: Number(usage.completion_tokens) || 0,
  };
}

function buildAbort(ms) {
  const limit = num(ms, 3000, 120000, DEFAULT_TIMEOUT);
  try {
    if (typeof AbortSignal === "function" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(limit);
    }
  } catch (e) { /* 走下面的兜底 */ }
  try {
    const ctrl = new AbortController();
    setTimeout(function () { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }, limit).unref?.();
    return ctrl.signal;
  } catch (e) {
    return undefined;
  }
}

/* 合并超时信号与外部中断信号；任一触发即中断上游 fetch。
   优先用标准 AbortSignal.any，缺失时退回手写转发。 */
function combineSignals(list) {
  const arr = (list || []).filter(Boolean);
  if (!arr.length) return undefined;
  if (arr.length === 1) return arr[0];
  try {
    if (typeof AbortSignal === "function" && typeof AbortSignal.any === "function") {
      return AbortSignal.any(arr);
    }
  } catch (e) { /* 走下面的兜底 */ }
  try {
    const ctrl = new AbortController();
    for (const s of arr) {
      if (s.aborted) { ctrl.abort(); break; }
      s.addEventListener("abort", function () {
        try { ctrl.abort(); } catch (e) { /* 忽略 */ }
      }, { once: true });
    }
    return ctrl.signal;
  } catch (e) {
    return arr[0];
  }
}

/* ------------------------------ 任务 -> 消息 ------------------------------ */

const FORMAT_NOTE = [
  "输出格式约定（务必严格遵守，程序要按它解析）：",
  "- 直接用纯文本，不要用 Markdown 代码块包裹，不要加 ```。",
  "- 分行用普通换行；需要列表时用「1. 」「2. 」开头。",
  "- 不要复述本提示词，不要说「好的」「以下是」。",
].join("\n");

function buildMessages(task, input) {
  if (task === "explain") {
    const q = cleanText(input.question, LIMITS.explain_question);
    const ctx = cleanText(input.context, LIMITS.explain_context);
    const ask = cleanText(input.ask, LIMITS.explain_ask) || "请讲解这道题。";
    return [
      {
        role: "system",
        content: [
          "你是一位耐心的期末复习助教，面对的是正在备考的大学生。",
          "学生给你一道做错的题（可能带标准答案与解析），你需要讲懂它，而不是只报答案。",
          "严格按四段输出，每段以固定小标题开头：",
          "【错在哪】指出最常见的思路偏差，一到两句。",
          "【正解思路】从概念出发分步推导，步骤用 1. 2. 3. 编号。",
          "【关键记忆点】给出 1~3 条便于考场快速调用的口诀或结论。",
          "【同类自测】最后再出一道同知识点的简短自测题（含答案），帮助巩固。",
          "语言口语化、准确，不确定的事实要说明不确定，禁止编造。",
          FORMAT_NOTE,
        ].join("\n"),
      },
      {
        role: "user",
        content: "我的问题：" + ask + "\n\n题目：" + q + (ctx ? "\n\n已知答案与解析：\n" + ctx : ""),
      },
    ];
  }

  if (task === "quiz") {
    const mat = cleanText(input.material, LIMITS.quiz_material);
    const count = num(input.count, 1, 10, 5);
    const types = Array.isArray(input.types) && input.types.length
      ? input.types.map(String).filter(function (t) { return /^(mc|tf|qa)$/.test(t); }).join(",")
      : "mc,tf";
    return [
      {
        role: "system",
        content: [
          "你是出题老师，根据学生提供的知识点材料出题，紧扣材料，不出材料之外的内容。",
          "题型代号：" + (types || "mc,tf") + "，mc=选择题，tf=判断题，qa=问答题。",
          "必须按下面的「题库导入格式」输出，一行一题，竖线分隔，共 " + count + " 行，不要题号、不要空行、不要任何解释：",
          "选择题：选择|题干|A.选项|B.选项|C.选项|D.选项|答案|解析",
          "判断题：判断|题干|对|解析   （答案只能写 对 或 错）",
          "问答题：问答|题干|参考答案|解析",
          "硬性要求：选项必须从 A 开始连续编号且给满 4 个；选择题答案只写单个字母；",
          "解析控制在 40 字内；同一知识点可换角度，但不要重复题干。",
          FORMAT_NOTE,
        ].join("\n"),
      },
      { role: "user", content: "请根据以下材料出 " + count + " 道题：\n\n" + mat },
    ];
  }

  if (task === "diagnose") {
    const snap = cleanText(input.snapshot, LIMITS.diagnose_snapshot);
    return [
      {
        role: "system",
        content: [
          "你是复习教练。学生给你一份他从备考工作台导出的进度快照（计划完成数、错题、知识点掌握度、题库量、模考轮次、专注时长、考试倒计时等）。",
          "给出可执行的诊断，不要空话。严格按四段输出，每段以固定小标题开头：",
          "【一句话结论】判断当前复习处于什么状态、最大风险是什么。",
          "【数据解读】挑 3~5 个最能说明问题的指标，逐条说明意味着什么。",
          "【未来 3 天安排】按天给出具体任务，每天不超过 3 条，写清科目与动作（如「重做错题本前 10 题」）。",
          "【要警惕的坑】2~3 条，指出他正在或即将犯的复习错误。",
          "若快照里某项数据缺失，明确说「快照未提供该项」，不要臆测数字。建议要贴合学生场景，不要提任何付费产品。",
          FORMAT_NOTE,
        ].join("\n"),
      },
      { role: "user", content: "这是我的进度快照：\n\n" + snap },
    ];
  }

  if (task === "cards") {
    const raw = cleanText(input.raw, LIMITS.cards_raw);
    const subject = cleanText(input.subject, 40);
    const count = num(input.count, 1, 30, 10);
    return [
      {
        role: "system",
        content: [
          "你把学生粘贴的教材/笔记/讲义拆成便于自测背诵的知识点卡片。",
          "必须按「知识点导入格式」输出，一行一条，竖线分隔，最多 " + count + " 条，不要编号、不要空行、不要解释：",
          "科目|名称|内容",
          "科目：优先用 " + (subject || "资料本身体现的科目名") + "，写中文名，不要带斜杠。",
          "名称：短，是一个可背诵的条目名（如「德摩根律」「进程与线程的区别」），不超过 18 字。",
          "内容：一句到三句话说清定义/结论/公式，包含关键术语；有公式就写公式。",
          "只提炼资料里真实存在的信息，原文没有的不要补，禁止编造。",
          FORMAT_NOTE,
        ].join("\n"),
      },
      { role: "user", content: "请把下面资料拆成背诵卡片：\n\n" + raw },
    ];
  }

  const err = new Error("不支持的 AI 任务类型");
  err.code = "bad_task";
  throw err;
}

const TASKS = {
  explain: { maxTokens: 1400, temperature: 0.5 },
  quiz: { maxTokens: 1800, temperature: 0.7 },
  diagnose: { maxTokens: 1600, temperature: 0.5 },
  cards: { maxTokens: 1600, temperature: 0.3 },
};

/* ------------------------------ 工厂 ------------------------------ */

function createAi(cfg) {
  const c = cfg || {};
  const apiKey = String(c.apiKey || "").trim();
  const conf = {
    apiKey: apiKey,
    baseUrl: String(c.baseUrl || DEFAULT_BASE).trim() || DEFAULT_BASE,
    model: String(c.model || DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    timeoutMs: num(c.timeoutMs, 3000, 120000, DEFAULT_TIMEOUT),
  };

  return {
    get ready() { return !!conf.apiKey; },
    get model() { return conf.model; },
    /* 不返回任何密钥信息，只给可公开的运行参数 */
    describe: function () {
      return {
        ready: !!conf.apiKey,
        model: conf.model,
        baseUrl: conf.baseUrl,
        timeoutMs: conf.timeoutMs,
        tasks: Object.keys(TASKS),
      };
    },
    run: async function (task, input, opts) {
      const spec = TASKS[task];
      if (!spec) {
        const err = new Error("不支持的 AI 任务类型");
        err.code = "bad_task";
        throw err;
      }
      const o = opts || {};
      const messages = buildMessages(task, input || {});
      const out = await callModel(conf, messages, {
        maxTokens: spec.maxTokens,
        temperature: spec.temperature,
        signal: o.signal || null,
      });
      return out;
    },
  };
}

module.exports = {
  createAi: createAi,
  buildMessages: buildMessages,
  mapUpstreamError: mapUpstreamError,
  DEFAULT_BASE: DEFAULT_BASE,
  DEFAULT_MODEL: DEFAULT_MODEL,
  LIMITS: LIMITS,
};
