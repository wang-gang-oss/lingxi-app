'use strict';
// 对话历史持久化：data/conversations.json
// 结构：{ version, list: [{ id, title, createdAt, updatedAt, messages: [...] }] }

const fs = require('fs');
const path = require('path');

const cfg = require('./config');
const triage = require('./triage');
const DATA_DIR = cfg.dataRoot();
const FILE = path.join(DATA_DIR, 'conversations.json');
const MAX_CONV = 100;
const MAX_MSG = 200;

let cache = null;

function load() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cache = { version: 1, list: Array.isArray(j.list) ? j.list : [] };
    } else {
      cache = { version: 1, list: [] };
    }
  } catch (e) {
    console.error('[conv] 读取历史失败，重建:', e.message);
    cache = { version: 1, list: [] };
  }
  // 老数据里的消息没有 id（消息 id 是后加的），补齐一次：
  // 没有 id 就没法被「追问」「重新提问」锚定，历史消息必须也能操作。
  let patched = false;
  for (const c of cache.list) {
    if (!Array.isArray(c.messages)) continue;
    for (const m of c.messages) {
      if (!m.id) {
        m.id = newId();
        patched = true;
      }
    }
  }
  if (patched) save(true);
  return cache;
}

let flushTimer = null;
function save(immediate = false) {
  const doWrite = () => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      // 兜底防误清：磁盘上原本有会话、这次却要写成空的 → 先把旧文件留一份。
      // 修 bug 时误清过一次历史，没有备份就只能认栽。
      try {
        if (Array.isArray(cache.list) && cache.list.length === 0 && fs.existsSync(FILE)) {
          const old = JSON.parse(fs.readFileSync(FILE, 'utf8'));
          if (old && Array.isArray(old.list) && old.list.length) {
            fs.copyFileSync(FILE, FILE + '.bak');
            console.warn(`[conv] 即将清空 ${old.list.length} 个会话，已备份到 conversations.json.bak`);
          }
        }
      } catch (_) {}
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), 'utf8');
      fs.renameSync(tmp, FILE);
    } catch (e) {
      console.error('[conv] 写入历史失败:', e.message);
    }
    flushTimer = null;
  };
  if (immediate) return doWrite();
  if (flushTimer) return;
  flushTimer = setTimeout(doWrite, 300);
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function titleOf(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > 20 ? s.slice(0, 20) + '…' : s || '新对话';
}

function list() {
  const db = load();
  return db.list
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((c) => {
      const last = c.messages[c.messages.length - 1];
      return {
        id: c.id,
        title: c.title,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        projectId: c.projectId || '',
        count: c.messages.length,
        preview: last ? String(last.content || '').replace(/\s+/g, ' ').slice(0, 60) : '',
      };
    });
}

function get(id) {
  const db = load();
  return db.list.find((c) => c.id === id) || null;
}

function create(title, projectId) {
  const db = load();
  const now = Date.now();
  const c = {
    id: newId(),
    title: titleOf(title || '新对话'),
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  // 项目分组：老会话没有这个字段，读出来是 undefined，前端按「未分组」处理即可
  if (projectId) c.projectId = String(projectId);
  db.list.unshift(c);
  // 超出上限时丢弃最旧的会话
  if (db.list.length > MAX_CONV) db.list = db.list.slice(0, MAX_CONV);
  save();
  return c;
}

function latest() {
  const items = list();
  return items.length ? get(items[0].id) : null;
}

function append(id, msg) {
  const db = load();
  let c = get(id);
  if (!c) c = create(msg && msg.role === 'user' ? msg.content : '新对话');
  const item = {
    // 每条消息带稳定 id：前端靠它锚定「追问」引用的具体回答、
    // 以及「重新提问」要重跑哪一条，重新生成时才能精确覆盖而不是追加
    id: msg.id || newId(),
    role: msg.role,
    content: String(msg.content || ''),
    at: Date.now(),
  };
  if (msg.reasoning) item.reasoning = String(msg.reasoning);
  if (msg.model) item.model = msg.model;
  if (msg.tokPerSec) item.tokPerSec = msg.tokPerSec;
  // 本轮耗时（总/思考/生成/工具）与 token 用量，历史还原时展示在回答下方
  if (msg.stats) item.stats = msg.stats;
  // 这条回答是复用历史答案来的：记下来源会话 / 消息 / 时间，刷新后仍能显示
  if (msg.reuse) item.reuse = msg.reuse;
  // 内容安全拦截标记（前置预检 / 输出审核），刷新后仍能显示拦截提示条
  if (msg.safety) item.safety = msg.safety;
  // 主 Agent 产出轮的产物卡片（文档下载 / 图片视频 / 提示词），刷新后仍可下载
  if (msg.artifact) item.artifact = msg.artifact;
  if (msg.sources && msg.sources.length) item.sources = msg.sources;
  // 联网检索元信息（引擎 / 条数 / 实际检索词）：历史还原时也要能看到「当时搜的是什么」
  if (msg.web && msg.web.used) item.web = msg.web;
  // 澄清反问那一轮：存下原始问法与候选主题，用户下一句「就问 KPL 那个」才能自动收敛
  if (msg.clarify && Array.isArray(msg.clarify.candidates) && msg.clarify.candidates.length) {
    item.clarify = { query: String(msg.clarify.query || ''), candidates: msg.clarify.candidates };
  }
  // 用户点了「停止」：保留已生成的部分，并标记未完成，历史里能看出来
  if (msg.stopped) item.stopped = true;
  // 用户点过「重新查询 / 重新生成」：这条答案不再作为复用候选
  if (msg.reuseBlocked) item.reuseBlocked = true;
  // 「追问」锚点：这条用户消息是在追问哪一条回答（记录消息 id）
  if (msg.followUpOf) item.followUpOf = String(msg.followUpOf);
  // 随问题一起发送的附件（只存元信息，正文不落历史）
  if (Array.isArray(msg.attachments) && msg.attachments.length) item.attachments = msg.attachments;
  if (msg.error) item.error = true;
  c.messages.push(item);
  if (c.messages.length > MAX_MSG) c.messages = c.messages.slice(-MAX_MSG);
  c.updatedAt = Date.now();
  // 首条用户消息决定标题
  if (msg.role === 'user' && c.messages.filter((m) => m.role === 'user').length === 1) {
    c.title = titleOf(msg.content);
  }
  save();
  return c;
}

// 追加一条消息并返回它（含新生成的 id）
function appendWithId(id, msg) {
  const c = append(id, msg);
  if (!c) return null;
  const last = c.messages[c.messages.length - 1];
  return last || null;
}
// 找到某条消息所在的位置：{ conv, index, msg }
// 前端拿着消息 id 来做「重新提问」「追问」的精确定位
function locate(msgId) {
  const db = load();
  if (!msgId) return null;
  for (const c of db.list) {
    const index = c.messages.findIndex((m) => m.id === msgId);
    if (index >= 0) return { conv: c, index, msg: c.messages[index] };
  }
  return null;
}

// 覆盖某条消息的正文（重新提问时用新回答替换旧回答，保留原 id 以便引用不断链）
function replaceContent(convId, msgId, patch) {
  const db = load();
  const c = db.list.find((x) => x.id === convId);
  if (!c) return null;
  const item = c.messages.find((m) => m.id === msgId);
  if (!item) return null;
  if (patch.content !== undefined) item.content = String(patch.content);
  // 重新提问会覆盖整条回答：旧产物卡片必须一并清掉，
  // 否则刷新后仍会显示上一版文件的下载入口（指向已被替换的旧版本）。
  if (patch.content !== undefined && !('artifact' in patch)) delete item.artifact;
  if (patch.reasoning !== undefined) item.reasoning = patch.reasoning ? String(patch.reasoning) : null;
  if (patch.model !== undefined) item.model = patch.model;
  if (patch.tokPerSec !== undefined) item.tokPerSec = patch.tokPerSec;
  if (patch.stats !== undefined) item.stats = patch.stats;
  if (patch.reuse !== undefined) item.reuse = patch.reuse;
  if (patch.safety !== undefined) item.safety = patch.safety;
  if (patch.artifact !== undefined) item.artifact = patch.artifact;
  if (patch.sources !== undefined) item.sources = patch.sources;
  if (patch.web !== undefined) item.web = patch.web;
  if (patch.stopped !== undefined) item.stopped = !!patch.stopped;
  if (patch.reuseBlocked !== undefined) item.reuseBlocked = !!patch.reuseBlocked;
  // 澄清标记要能显式清空：重跑后若不再是澄清轮，旧标记必须去掉，
  // 否则后端会把它当成「上一轮反问」而错误地收敛。
  if ('clarify' in patch) item.clarify = patch.clarify || null;
  item.at = Date.now();
  c.updatedAt = Date.now();
  save();
  return item;
}

// 裁掉某条消息之后的所有消息（重新提问时，后面那些基于旧回答的轮次不再成立）
function truncateAfter(convId, msgId) {
  const db = load();
  const c = db.list.find((x) => x.id === convId);
  if (!c) return null;
  const index = c.messages.findIndex((m) => m.id === msgId);
  if (index < 0) return null;
  c.messages = c.messages.slice(0, index + 1);
  c.updatedAt = Date.now();
  save();
  return c;
}

/**
 * 把一条或多条历史答案标记为「不再复用」：
 * 用户点过「重新查询 / 重新生成 / 踩」的答案不可信，之后不再回放。
 * 按消息 id 全库定位（复用来源可能在跨会话的旧会话里）。
 */
function blockReuse(ids) {
  const db = load();
  const want = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String));
  if (!want.size) return 0;
  let n = 0;
  for (const c of db.list) {
    for (const m of c.messages || []) {
      if (m.role === 'assistant' && want.has(String(m.id)) && !m.reuseBlocked) {
        m.reuseBlocked = true;
        n += 1;
      }
    }
  }
  if (n) save();
  return n;
}

function rename(id, title) {
  const c = get(id);
  if (!c) return null;
  c.title = titleOf(title);
  c.updatedAt = Date.now();
  save();
  return c;
}

// 把会话移入/移出项目。projectId 传空字符串表示移回「未分组」。
function setProject(id, projectId) {
  const c = get(id);
  if (!c) return null;
  if (projectId) c.projectId = String(projectId);
  else delete c.projectId;
  c.updatedAt = Date.now();
  save();
  return c;
}

function remove(id) {
  const db = load();
  const i = db.list.findIndex((c) => c.id === id);
  if (i < 0) return false;
  db.list.splice(i, 1);
  save(true);
  return true;
}

function clear() {
  const db = load();
  db.list = [];
  save(true);
  return true;
}

function stats() {
  const db = load();
  return {
    conversations: db.list.length,
    messages: db.list.reduce((n, c) => n + c.messages.length, 0),
  };
}

// ---------- 导出为 Markdown ----------
// 目标是「人拿去就能读/能贴」：保留角色、时间、模型、参考来源与附件，
// 不导出思考过程（多数场景无用且篇幅翻倍），中断/失败轮次明确标注，避免被当成完整回答。
function fmtTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

// 标题里出现 / 冒号等字符时，直接当文件名在 Windows 上会失败
function toFileName(c) {
  const t = String((c && c.title) || '对话')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  const d = new Date(Number(c && c.updatedAt) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${t || '对话'}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.md`;
}

function toMarkdown(c) {
  if (!c) return '';
  const msgs = Array.isArray(c.messages) ? c.messages : [];
  const out = [];
  out.push(`# ${c.title || '对话'}`);
  out.push('');
  out.push(`> 导出时间：${fmtTime(Date.now())}　·　共 ${msgs.length} 条消息`);
  out.push(`> 创建时间：${fmtTime(c.createdAt)}　·　最后更新：${fmtTime(c.updatedAt)}`);
  out.push('> 由灵犀智能助手导出（本地运行，对话内容未上传云端）');
  out.push('');
  out.push('---');

  msgs.forEach((m) => {
    const isUser = m.role === 'user';
    out.push('');
    out.push(isUser ? '## 用户' : '## 助手');
    const meta = [fmtTime(m.at)];
    if (m.model) meta.push(m.model);
    if (m.tokPerSec) meta.push(`${m.tokPerSec} tok/s`);
    out.push('');
    out.push(`*${meta.join('　·　')}*`);
    out.push('');
    const body = String(m.content || '').trim();
    out.push(body || '（无内容）');

    if (Array.isArray(m.attachments) && m.attachments.length) {
      out.push('');
      out.push('**附件**');
      m.attachments.forEach((a) => {
        const nm = (a && (a.name || a.filename)) || '附件';
        const sz = fmtSize(a && (a.size || a.bytes));
        out.push(`- ${nm}${sz ? `（${sz}）` : ''}`);
      });
    }

    if (m.web && m.web.used) {
      const bits = [m.web.engine || '联网检索'];
      if (m.web.count != null) bits.push(`${m.web.count} 条结果`);
      if (m.web.query) bits.push(`检索词「${m.web.query}」`);
      out.push('');
      out.push(`**联网检索**：${bits.join('　·　')}`);
    }

    if (Array.isArray(m.sources) && m.sources.length) {
      out.push('');
      out.push('**参考来源**');
      m.sources.forEach((s, i) => {
        const where = [s.docName || '知识库文档'];
        if (s.loc) where.push(s.loc);
        else if (s.page) where.push(`第 ${s.page} 页`);
        const snippet = String(s.snippet || s.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        out.push(`${i + 1}. 《${where.join(' · ')}》${snippet ? ` —— ${snippet}` : ''}`);
      });
    }

    if (m.stopped) {
      out.push('');
      out.push('> ⏹ 该回答被手动中断，以上为已生成部分。');
    }
    if (m.error) {
      out.push('');
      out.push('> ⚠️ 本轮生成失败，以上内容可能不完整。');
    }
  });

  out.push('');
  return out.join('\n');
}

/* ===========================================================================
 * 历史答案复用（按时效分级）
 * ---------------------------------------------------------------------------
 * 用户诉求：「时效性特别强的问题可以重新查询；不是特别强的，可以从同一个对话
 * 的上下文找答案，跨会话也可以找。」
 *
 * 判据分两层，别混：
 *   · 强时效（triage.isVolatile）——天气 / 股价 / 今天 / 最新 / 第几名 …
 *     答案随时在变，一律重新检索，绝不复用。这一层由调用方在入口处把关。
 *   · 其余问题（哪怕需要联网查资料，如「周杰伦生日」「西湖面积」）——答案
 *     相对稳定，重复提问时复用历史答案，既稳定措辞又省一次模型调用。
 *
 * 查找顺序：当前会话（持久化数据 + 前端传来的上下文）→ 其它会话（按更新时间倒序）。
 * 只复用「好答案」：被停止、报错、拒答式、空内容、明显是错误提示的一律排除。
 * 近似匹配用中文 bigram Dice 相似度，且数字不一致时直接判 0，避免把
 * 「2025 年冠军」和「2026 年冠军」当成同一个问题。
 * ======================================================================== */

// 与 agent-chat.js 的 isRefusalAnswer 同一套措辞：拒答式答案不能被复用
const REFUSE_RE =
  /(我(无法|不能|没法|没有|不具备|暂无|并未).{0,20}(工具|查询|获取|检索|找到|访问|搜索|知识库|数据|信息|结果|能力|权限))|((没有|缺乏|不具备|暂无|并未).{0,18}(工具|数据|知识库|相关信息|实时数据|实时信息|能力|权限))|((?:我|助手|目前|暂时|系统)(无法|不能|没法)(查询|获取|检索|搜索|回答|找到|提供|得知|获得))|((?:抱歉|对不起).{0,12}(我|暂时|目前)(无法|不能|没有|不具备))|((没有足够|缺乏|暂无|并未).{0,14}(信息|数据|资料|内容|结果|依据))|(以上|综上).{0,10}(我(无法|不能|没有|不具备))/;

// 答案明显不是「答案」的开头
const BAD_ANSWER_RE =
  /^(（本轮已停止|（已停止生成|（无内容）|回答过程中出错|请求失败|（请求失败|当前模型不支持工具|抱歉，我无法|对不起，我无法|我无法获取|本轮回答包含疑似|本轮回答触发了内容安全策略|这个问题涉及可能造成伤害|这个问题涉及获取他人的隐私)/;

// 依赖上文才能理解的追问：跨会话复用会答错，近似匹配时一律排除
const CONTEXT_DEP_RE =
  /^(它|它们|这个|那个|这些|那些|上面|上述|刚才|继续|再说|然后呢|还有呢|那它|那这个|这么说|为什么会)/;

/*
 * 不适合复用的问题：不是「查事实」，复用反而违背预期。
 *   · 寒暄 / 问助手自身 —— 本来就该秒答，标一句「复用历史回答」很突兀；
 *   · 创作 / 改写 / 翻译 —— 用户重复提交恰恰是想再看一版，冻结旧答案会让他拿不到新结果。
 * 复用聚焦在「答案基本不随时间变化的事实型问题」上，这也正是用户要解决的
 * 「同一个问题每次回答都不一样」的场景。
 */
const CHITCHAT_RE =
  /^(你好|您好|哈喽|嗨|hi|hello|hey|在吗|早上好|中午好|下午好|晚上好|晚安|谢谢|多谢|感谢|辛苦了|再见|拜拜|bye|好的|收到|嗯|ok|okay)/i;
const SELF_QUESTION_RE =
  /(介绍(一下)?你自己|说说你自己|自我介绍|你是谁|你叫什么|你能做什么|你会什么|怎么用你|有什么功能|有什么能力)/;
const CREATIVE_RE =
  /(写一首|写一段|写一篇|帮我写|创作|编一个|起个名字|取个名|润色|改写|翻译|续写|生成一段|换一种说法)/;
// 主 Agent 产出轮：文档 / 图片 / 视频请求一律重新产出，不参与答案复用
const OUTPUT_RE =
  /(?:生成|导出|写|做|制作|整理|输出|起草|画)[^。！？!?]{0,12}(?:文档|报告|方案|总结|汇报|材料|表格|数据表|PPT|Word|Excel|演示文稿|幻灯片|图片|插画|海报|视频|短片)/i;

/** 问题归一化：全角转半角 → 只留字母数字 → 去客套前缀与语气尾缀 */
function normalizeQuestion(q) {
  let s = String(q || '').toLowerCase();
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  s = s.replace(/[^\p{L}\p{N}]+/gu, '');
  s = s.replace(/^(请问|请|帮我|帮忙|麻烦|劳驾|想问下|问一下|我想问|告诉我|你知道)+/g, '');
  s = s.replace(/(啊|呀|呢|吗|嘛|吧|哦|呗|啦|哈|thanks)+$/g, '');
  return s;
}

/** 这个问题适不适合走「找历史答案」这条路 */
function isReusableQuestion(q) {
  const s = String(q || '').trim();
  const n = normalizeQuestion(s);
  if (n.length < 6) return false;                 // 太短：寒暄、碎片、指代
  if (triage.isVolatile(s)) return false;         // 强时效：必须重新查
  if (triage.computeArithmetic(s)) return false;  // 算术：直接算更准
  if (CONTEXT_DEP_RE.test(s)) return false;       // 依赖上文的追问
  // 产出类请求每次都要生成新文件/新提示词，绝不能回放上一轮的答案文本
  if (OUTPUT_RE.test(s)) return false;
  if (CHITCHAT_RE.test(s) || SELF_QUESTION_RE.test(s) || CREATIVE_RE.test(s)) return false;
  return true;
}

/** 中文 bigram Dice 相似度；数字不同直接判 0（年份 / 数量变了就不是同一问） */
function questionSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 6 || b.length < 6) return 0;
  const na = (a.match(/\d+/g) || []).join('|');
  const nb = (b.match(/\d+/g) || []).join('|');
  if (na !== nb) return 0;
  const grams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i += 1) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const A = grams(a);
  const B = grams(b);
  let totalA = 0;
  let totalB = 0;
  let inter = 0;
  for (const n of A.values()) totalA += n;
  for (const n of B.values()) totalB += n;
  for (const [g, n] of A) if (B.has(g)) inter += Math.min(n, B.get(g));
  return totalA + totalB ? (2 * inter) / (totalA + totalB) : 0;
}

/** 复用候选是不是一条干净、完整的回答 */
function isBadAnswer(m) {
  if (!m || m.role !== 'assistant') return true;
  if (m.stopped || m.error) return true;
  // 被安全层替换过的只是提示文本，不是答案：不能被当成「可复用的历史答案」回放
  if (m.safety) return true;
  // 用户点过「重新查询 / 重新生成」的答案：他明确表示这条不可信，永不再回放
  if (m.reuseBlocked) return true;
  const c = String(m.content || '').trim();
  if (c.length < 6) return true;
  if (BAD_ANSWER_RE.test(c)) return true;
  if (REFUSE_RE.test(c)) return true;
  return false;
}

/** 候选排序：精确 > 近似 > 同会话 > 跨会话 > 原始答案 > 越新越好 */
function betterReuse(x, y) {
  if (!y) return true;
  if (x.score !== y.score) return x.score > y.score;
  if (x.scope !== y.scope) return x.scope === 'same';
  if (x.reused !== y.reused) return !x.reused;
  return (x.at || 0) > (y.at || 0);
}

/**
 * 在当前会话 / 全部历史会话里找一条可复用的答案。
 *
 * @param {object} o
 * @param {string} o.query        本轮问题
 * @param {string} [o.convId]     当前会话 id
 * @param {Array}  [o.messages]   前端传来的上下文（新建会话 / 尚未落库时兜底）
 * @param {boolean}[o.across]     是否允许跨会话（默认 true）
 * @param {number} [o.maxAgeDays] 答案有效期天数，0 = 不限
 * @param {number} [o.minSimilarity] 近似匹配阈值，默认 0.88
 * @param {string[]}[o.skipIds]  排除的消息 id（本轮刚写入的那条）
 * @returns {object|null} 命中时返回答案与来源信息
 */
function findReusableAnswer(o = {}) {
  const {
    query, convId = '', messages = [], across = true,
    maxAgeDays = 0, minSimilarity = 0.88, skipIds = [],
  } = o;
  const qn = normalizeQuestion(query);
  if (qn.length < 6) return null;
  const skip = new Set((skipIds || []).filter(Boolean));
  const maxAgeMs = Number(maxAgeDays) > 0 ? Number(maxAgeDays) * 86400000 : 0;
  const now = Date.now();

  const buckets = [];
  const cur = convId ? get(convId) : null;
  if (cur) {
    buckets.push({ id: convId, title: cur.title || '当前对话', msgs: cur.messages || [], scope: 'same', at: cur.updatedAt || 0 });
  }
  // 前端上下文：新会话还没落库、或历史被裁剪时，仍能命中同一屏里的旧问答
  if (Array.isArray(messages) && messages.length) {
    buckets.push({ id: convId || '', title: '当前对话', msgs: messages, scope: 'same', at: now });
  }
  if (across) {
    for (const c of list()) {
      if (convId && c.id === convId) continue;
      const full = get(c.id);
      if (!full) continue;
      buckets.push({ id: c.id, title: c.title || '历史对话', msgs: full.messages || [], scope: 'cross', at: c.updatedAt || 0 });
    }
  }

  let best = null;
  for (const b of buckets) {
    const msgs = b.msgs || [];
    for (let i = 0; i < msgs.length; i += 1) {
      const u = msgs[i];
      if (!u || u.role !== 'user') continue;
      // 回答可能不紧跟在问题后面（中间夹过系统帧），往后找第一个 assistant
      let j = i + 1;
      while (j < msgs.length && msgs[j].role !== 'assistant') j += 1;
      if (j >= msgs.length) continue;
      const a = msgs[j];
      if (skip.has(u.id) || skip.has(a.id)) continue;
      const un = normalizeQuestion(u.content);
      if (un.length < 6) continue;
      // 长度差过大就不用算相似度了：既省掉全库扫描的开销，也避免短问法误命中长问法
      if (Math.abs(un.length - qn.length) > Math.max(4, qn.length * 0.4)) continue;
      // 历史那一问本身就是强时效问题：哪怕当前问法没触发词，也不拿它复用
      if (triage.isVolatile(String(u.content || ''))) continue;
      const score = questionSimilarity(qn, un);
      // 跨会话语境可能完全不同：只认完全一致的问题；同会话才允许换措辞的近似匹配
      const threshold = b.scope === 'cross' ? 1 : minSimilarity;
      if (score < threshold) continue;
      // 近似匹配更保守：任一问题依赖上文就不算「同一个问题」
      if (score < 1 && (CONTEXT_DEP_RE.test(String(query || '')) || CONTEXT_DEP_RE.test(String(u.content || '')))) continue;
      if (isBadAnswer(a)) continue;
      const at = Number(a.at) || 0;
      if (maxAgeMs && at && now - at > maxAgeMs) continue;
      const item = {
        score,
        scope: b.scope,
        convId: b.id,
        convTitle: b.title,
        question: String(u.content || ''),
        userMsgId: u.id || '',
        answerId: a.id || '',
        at,
        content: String(a.content || '').trim(),
        reasoning: a.reasoning || '',
        model: a.model || '',
        sources: Array.isArray(a.sources) ? a.sources : [],
        web: a.web || null,
        reused: !!a.reuse,
      };
      if (betterReuse(item, best)) best = item;
    }
  }
  return best;
}

module.exports = {
  list, get, create, latest, append, appendWithId, rename, setProject, remove, clear, stats, titleOf,
  locate, replaceContent, truncateAfter, blockReuse, toMarkdown, toFileName,
  normalizeQuestion, isReusableQuestion, questionSimilarity, findReusableAnswer,
};
