'use strict';
/*
 * 产出路由器：用户需求 → 主 Agent 大模型（判断类型 + 拆解 + 写下游 prompt）→ 工具。
 *
 * 分流位置在 /api/chat 的最前面（内容安全预检之后、原问答链路之前）：
 *   · 纯文字：返回 null，原有的 Agent / 旧链路照常回答，不额外花一次模型调用；
 *   · 文档 / 图 / 视频：整轮接管，调用 lib/output-tools.js 里的产出工具。
 *
 * 为了避免「每问一句话都先跑一次模型」拖慢正常问答，只有命中候选词或用户
 * 显式点了产出按钮时才启动规划；模型不可用 / 超时 / 输出不合法时，
 * 退回 lib/chat-doc.js 的本地规则兜底，保证离线也能产出文档。
 */

const cloud = require('./cloud');
const ollama = require('./ollama');
const cfg = require('./config');
const chatDoc = require('./chat-doc');
const tools = require('./output-tools');

// 动作 + 产物名词才算「可能要产出文件」；「这份报告讲了什么」不该触发规划
const CANDIDATE_RE =
  /(?:生成|导出|写|做|制作|整理|输出|起草|拟|编|转成|做成|形成|画|出图|拍|剪)[^。！？!?]{0,14}(?:文档|报告|方案|总结|汇报|材料|表格|数据表|PPT|Word|Excel|演示文稿|幻灯片|图片|插画|海报|配图|视频|短片|动画)/i;
const MEDIA_RE = /(文生图|生成(?:一)?张?图|画一(?:张|幅|个)|画个|生成(?:一)?(?:段|个)?视频|做(?:一)?段?(?:视频|短片)|短视频|动画生成)/i;

function mediaKind(text) {
  if (/(视频|短片|动画|video)/i.test(text)) return 'video';
  return 'image';
}

function withTimeout(p, ms, tag) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${tag}超时`)), ms);
    Promise.resolve(p).then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/** 是否值得为这一轮启动主 Agent 规划（廉价预筛，不调模型） */
function shouldPlan(text, body) {
  const b = body || {};
  if (b.docMode || b.outputHint) return true;
  if (b.regenerateId || b.followUpOf || b.pick != null || b.clarifyMode) return false;
  const q = String(text || '').slice(0, 300);
  if (!q) return false;
  return CANDIDATE_RE.test(q) || MEDIA_RE.test(q) || chatDoc.detectIntent(q).want;
}

function parsePlan(raw) {
  const s = String(raw || '')
    .replace(/```(?:json)?/gi, '')
    .trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let j;
  try { j = JSON.parse(s.slice(a, b + 1)); } catch (_) { return null; }
  const type = String(j.type || j.output || '').toLowerCase();
  if (!['text', 'doc', 'document', 'image', 'video'].includes(type)) return null;
  const t = type === 'document' ? 'doc' : type;
  return {
    type: t,
    reason: String(j.reason || '').slice(0, 80),
    theme: String(j.theme || '').slice(0, 120),
    docType: chatDoc.normType(j.docType) || '',
    prompt: String(j.prompt || j.brief || '').slice(0, 1600),
  };
}

function buildPlanMessages(query, messages, forced) {
  const toolList = tools.list()
    .map((t) => `- ${t.name}（${t.title}，产出 ${t.output}）：${t.description}`)
    .join('\n');
  const history = chatDoc.buildChatMaterial(messages, { maxTurns: 3, maxChars: 1200 }).text;
  const sys =
    '你是「产出路由器」，负责判断用户这一轮到底要什么产物，并为下游工具写好提示词。\n' +
    '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。字段：\n' +
    '{"type":"text|doc|image|video","reason":"不超过20字的判断依据","docType":"word|ppt|excel","theme":"文档标题","prompt":"给下游工具的完整中文提示词，写清主题、受众、结构、要点与素材来源"}\n' +
    '判据：只有明确要求生成/导出文件、图片、视频时才选非 text；普通问答、解释、查询、闲聊一律 text。\n' +
    (forced ? `本轮用户已显式指定产物类型为 ${forced.type}，type 必须填 ${forced.type}，其余字段照常输出。\n` : '') +
    '可选工具：\n' + toolList;
  const usr =
    (history ? `最近对话：\n${history}\n\n` : '') +
    `用户这一轮：${query}\n\n只输出 JSON：`;
  return [
    { role: 'system', content: sys },
    { role: 'user', content: usr },
  ];
}

/** 模型不可用 / 超时 / 输出不合法时的确定性兜底 */
function fallbackPlan(query, body, why) {
  const b = body || {};
  const forcedType = b.docMode ? 'doc' : (b.outputHint === 'image' || b.outputHint === 'video' ? b.outputHint : '');
  const d = chatDoc.detectIntent(query, { docMode: b.docMode });
  let type = forcedType || (d.want ? 'doc' : (MEDIA_RE.test(query) ? mediaKind(query) : 'text'));
  const docType = chatDoc.normType(b.docMode) || d.docType || 'word';
  const theme = d.theme || chatDoc.extractTheme(query, docType) || '当前对话整理';
  return makePlan({
    type,
    reason: '本地规则兜底',
    theme,
    docType,
    prompt: '',
  }, query, {
    channel: 'rule', model: '', ms: 0, note: why || '未调用规划模型',
  });
}

/**
 * 模型判断与确定性规则的对齐。
 * 本地小模型常把「帮我写份报告」判成 text、或把明显的文件请求判成 image；
 * 用户没显式选类型时，规则强命中文档意图就以规则为准，模型只负责写 prompt / 主题。
 * 反过来，模糊请求（「整理一下」）仍完全交给模型判断。
 */
function reconcile(parsed, query, forced) {
  const p = { ...parsed };
  if (forced) { p.type = forced.type; return p; }
  if (chatDoc.detectIntent(String(query || '')).want && p.type !== 'doc') {
    p.type = 'doc';
    p.reason = (p.reason ? p.reason + '；' : '') + '规则校验：明确的文档产出请求';
  }
  return p;
}

function makePlan(parsed, query, planner) {
  const type = parsed.type;
  if (type === 'text') return null;         // 纯文字：交回原问答链路
  const tool = tools.forOutput(type);
  if (!tool) return null;
  const docType = parsed.docType || chatDoc.inferDocType(query);
  const theme = parsed.theme || chatDoc.extractTheme(query, docType) || '当前对话整理';
  const prompt = parsed.prompt ||
    `围绕《${theme}》撰写一份结构完整、要点清晰的${chatDoc.TYPE_LABEL[docType] || '文档'}；优先采用本轮附件与最近对话中的事实、数据和名称，不要编造与之冲突的内容。`;
  return {
    type,
    tool: tool.name,
    toolTitle: tool.title,
    reason: parsed.reason || '',
    docType,
    theme,
    prompt,
    args: { theme, docType, prompt, type },
    planner,
  };
}

/**
 * 主 Agent 规划：一次短的非流式模型调用，产出结构化产出决策。
 * @returns {Promise<object|null>} null = 纯文字，不接管
 */
async function plan({ query, messages = [], modelRef = '', body = {}, timeoutMs = 10000 }) {
  /*
   * 部署级开关：LINGXI_OUTPUT_PLAN=rule 时跳过规划模型，直接规则直判。
   * 面向「本地只装了 1.5B 小模型 / 完全离线 / 要求零额外延迟」的环境，
   * 也用于自动化回归；默认不设置，始终由主 Agent 大模型判断并写 prompt。
   */
  if (String(process.env.LINGXI_OUTPUT_PLAN || '').toLowerCase() === 'rule') {
    return fallbackPlan(query, body, '已设置 LINGXI_OUTPUT_PLAN=rule');
  }
  const forced = body.docMode
    ? { type: 'doc' }
    : (body.outputHint === 'image' || body.outputHint === 'video' ? { type: body.outputHint } : null);
  const eff = cfg.effective();
  const ref = String(cfg.normModelRef(modelRef) || eff.chatModel || '');
  const t0 = Date.now();
  let raw = '';
  let channel = '';
  let model = '';

  try {
    const msgs = buildPlanMessages(query, messages, forced);
    if (ref.startsWith('cloud:')) {
      const profileId = ref.slice(6);
      if (!cloud.usable(profileId)) throw new Error('云端模型不可用');
      channel = 'cloud-llm';
      model = cloud.resolve(profileId).model || '';
      const r = await withTimeout(
        cloud.chatOnce({ profileId, messages: msgs, temperature: 0.1, maxTokens: 260, timeout: timeoutMs }),
        timeoutMs + 1000, '云端规划'
      );
      raw = r && r.content || '';
    } else {
      const st = await ollama.status();
      if (!st.up) throw new Error('本地模型未启动');
      channel = 'local-llm';
      const preferred = ref.startsWith('local:') ? ref.slice(6) : ref || undefined;
      model = await ollama.pickChatModel(preferred);
      if (!model) throw new Error('本机无可用模型');
      const r = await withTimeout(
        ollama.chat({
          model,
          messages: msgs,
          think: false,
          options: { num_predict: 200, temperature: 0.1, num_ctx: 2048 },
        }),
        timeoutMs, '本地规划'
      );
      raw = (r && (r.content || (r.message && r.message.content))) || '';
    }
  } catch (e) {
    console.warn('[output-router] 主 Agent 规划失败，改用规则兜底:', e.message);
    return fallbackPlan(query, body, e.message);
  }

  let parsed = parsePlan(raw);
  const ms = Date.now() - t0;
  if (!parsed) {
    console.warn('[output-router] 规划输出不是合法 JSON，改用规则兜底:', String(raw).slice(0, 120));
    return fallbackPlan(query, body, '规划输出无法解析');
  }
  // 显式指定以用户为准；明确的文档请求不允许被弱模型判成纯文字
  parsed = reconcile(parsed, query, forced);
  return makePlan(parsed, query, { channel, model, ms, raw: String(raw).slice(0, 400) });
}

module.exports = {
  shouldPlan, plan, fallbackPlan, makePlan, parsePlan, reconcile, mediaKind,
  CANDIDATE_RE, MEDIA_RE,
};
