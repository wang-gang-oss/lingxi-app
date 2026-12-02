'use strict';
// 文档生成引擎：主题 → 大纲 → 逐章正文 → 真实文件（md / html 幻灯片 / csv）
// 优先由本地大模型撰写；模型不可用时回退到「模板 + 知识库检索」的确定性生成。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const kb = require('./kb');
const ollama = require('./ollama');
const office = require('./office');
const cloud = require('./cloud');
const cfg = require('./config');

const OUT_DIR = path.join(cfg.dataRoot(), 'output');
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

// 生成文档的中间态（结构化章节 + 历史版本）落盘目录，便于反复修改与回退
const STATE_DIR = path.join(cfg.dataRoot(), 'gen-states');
if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });

// 用户上传的 PPT 模板（作为母版复用），仅 ppt 类型生成时生效
const TPL_DIR = path.join(cfg.dataRoot(), 'templates');
const TPL_JSON = path.join(cfg.dataRoot(), 'templates.json');
function resolveUserTemplate(template) {
  if (typeof template !== 'string' || !template.startsWith('user:')) return null;
  try {
    const id = template.slice(5);
    const list = JSON.parse(fs.readFileSync(TPL_JSON, 'utf8')).list || [];
    const meta = list.find((t) => t.id === id);
    if (!meta) return null;
    const p = path.join(TPL_DIR, id + '.pptx');
    if (!fs.existsSync(p)) return null;
    return { id, path: p, name: meta.name };
  } catch (_) { return null; }
}

function newDocId() { return crypto.randomBytes(6).toString('hex'); }
function statePath(docId) { return path.join(STATE_DIR, docId + '.json'); }
function loadState(docId) {
  try { return JSON.parse(fs.readFileSync(statePath(docId), 'utf8')); } catch (_) { return null; }
}
function saveState(s) { fs.writeFileSync(statePath(s.docId), JSON.stringify(s), 'utf8'); }
function getVersions(docId) {
  const s = loadState(docId);
  if (!s) return null;
  return { docId: s.docId, theme: s.theme, format: s.format, ext: s.ext, currentVersion: s.currentVersion, versions: s.versions || [] };
}

const TEMPLATES = {
  business: { name: '商务蓝', bg: '#FFFFFF', fg: '#1F2937', primary: '#1E3A8A', accent: '#2563EB', grad: 'linear-gradient(135deg,#1E3A8A,#2563EB)' },
  minimal: { name: '极简白', bg: '#FFFFFF', fg: '#1F2937', primary: '#111827', accent: '#6B7280', grad: 'linear-gradient(135deg,#111827,#374151)' },
  tech: { name: '科技深色', bg: '#0F172A', fg: '#E2E8F0', primary: '#0D9488', accent: '#5EEAD4', grad: 'linear-gradient(135deg,#0F172A,#134E4A)' },
  gradient: { name: '渐变紫', bg: '#FFFFFF', fg: '#1F2937', primary: '#7C3AED', accent: '#A855F7', grad: 'linear-gradient(135deg,#7C3AED,#A855F7)' },
};

const TEMPLATE_OUTLINES = {
  ppt: ['封面与概述', '背景与价值', '核心内容', '关键数据', '总结与展望'],
  excel: ['指标总览', '分类维度', '明细数据', '汇总说明'],
  word: ['项目背景与目标', '现状与问题分析', '核心方案设计', '实施路径与计划', '风险与保障措施'],
};

const SECTION_HINTS = {
  '项目背景与目标': '说明项目由来、业务价值，并给出可量化的目标',
  '现状与问题分析': '梳理当前现状、核心痛点与期望差距',
  '核心方案设计': '给出方案架构、关键模块与主要交互流程',
  '实施路径与计划': '拆分阶段里程碑、所需资源与时间表',
  '风险与保障措施': '识别主要风险并给出应对策略与兜底方案',
  '封面与概述': '用一句话概括主题与核心结论',
  '背景与价值': '说明背景动因与对业务的价值',
  '核心内容': '展开核心观点与关键论据',
  '关键数据': '列出支撑结论的关键指标与口径',
  '总结与展望': '总结要点并给出下一步行动',
  '指标总览': '定义核心指标口径、目标值与统计周期',
  '分类维度': '列出分析维度与分组方式',
  '明细数据': '给出字段定义、样例值与取值范围',
  '汇总说明': '说明汇总逻辑、计算方式与使用场景',
};

function slug(s) {
  return (s || '文档').replace(/[\\/:*?"<>|]/g, '-').replace(/\s+/g, '_').slice(0, 40) || '文档';
}
function safeName(theme, ext) {
  const ts = new Date().toISOString().slice(0, 10);
  const hhmm = new Date().toTimeString().slice(0, 5).replace(':', '');
  return `${slug(theme)}_${ts}_${hhmm}.${ext}`;
}

// ---------- 1. 大纲 ----------
function cleanLine(s) {
  return String(s || '')
    .replace(/^[\s>*#\-–—]+/, '')
    .replace(/^\d+[.、)．]\s*/, '')
    .replace(/^第[\d一二三四五六七八九十百]+[章节点部分]\s*[：:、.]?\s*/, '')
    .replace(/[：:]\s*$/, '')
    .trim();
}

// 把「记忆」整理成可注入提示词的两段：写作偏好 / 既往文档上下文
function memBlocks(mem) {
  const pref = mem && mem.prefText ? `\n写作偏好：${mem.prefText}` : '';
  const prior = mem && mem.priorText
    ? `\n\n【既往文档（保持术语、结构与口径一致，但不要照搬重复）】\n${mem.priorText}`
    : '';
  return { pref, prior };
}

// 文档生成该用哪个引擎。优先级：云端（长文质量最好）→ 本地模型 → 模板。
// 只有两种情况不用云端：用户指定了本地模型、开了离线优先（云端没配好则自然地落到本地）。
// 「文档是否走云端」不再有独立开关——它由文档页的「撰写模型」下拉决定，「自动」即云端优先。
// ref 是前端的模型选择（'cloud:<id>' / 'local:<模型名>' / 空=自动）：
//   - 指定云端条目：只用那一条
//   - 指定本地模型：跳过云端，直接本地
function cloudEngine(ref) {
  try {
    const c = cfg.load();
    if (c.offline === true) return { ok: false, reason: 'offline' };
    if (typeof ref === 'string' && ref.startsWith('local:')) return { ok: false, reason: 'local-picked' };
    if (typeof ref === 'string' && ref.startsWith('cloud:')) {
      const id = ref.slice(6);
      if (!cloud.usable(id)) return { ok: false, reason: 'nokey' };
      return { ok: true, model: cloud.resolve(id).model, profileId: id };
    }
    if (!cloud.usable()) return { ok: false, reason: 'nokey' };
    return { ok: true, model: cloud.resolve().model, profileId: '' };
  } catch (_) {
    return { ok: false, reason: 'error' };
  }
}
// 本地模型名：只有用户明确指定时才有值，否则交给 ollama 自动挑选
function localModelOf(ref) {
  return typeof ref === 'string' && ref.startsWith('local:') ? ref.slice(6) : null;
}

// 云端单章 token 预算：比本地宽松得多（本地 CPU 推理慢，只能压到 120~160）
function cloudTokensFor(docType) {
  if (docType === 'ppt') return 420;
  if (docType === 'excel') return 320;
  return 900;
}

// 把模型返回的标题清单清洗成去重、长度合理的数组
function titleLines(text, max = 8) {
  const lines = String(text || '')
    .split(/\n+/)
    .map(cleanLine)
    .filter((s) => s.length >= 2 && s.length <= 24);
  const uniq = [];
  for (const l of lines) if (!uniq.includes(l)) uniq.push(l);
  return uniq.slice(0, max);
}

// 最近一次大纲实际由谁产出（前端据实提示，不要一律写「模板」或「本地模型」）
let lastOutline = { engine: 'template', model: null, at: 0 };
function lastOutlineInfo() { return { ...lastOutline }; }

async function buildOutline({ theme, docType = 'word', useAI = true, mem = null, modelRef = '', attachCtx = '' }) {
  if (useAI) {
    const n = docType === 'ppt' ? 5 : docType === 'excel' ? 4 : 5;
    const kind = docType === 'ppt' ? '演示文稿' : docType === 'excel' ? '数据表格' : '正式报告';
    const { pref, prior } = memBlocks(mem);
    // 大纲阶段只看资料开头：这里的目标是「按资料定章节」，不是通读全文
    const attachHint = attachCtx ? `\n\n${attachCtx.slice(0, 2600)}\n请让章节覆盖上面资料里的核心主题、对象与数据，不要按通用模板泛泛分章。` : '';
    const userContent = `为主题《${theme}》设计${kind}的结构，输出 ${n} 个章节标题。\n要求：每行一个标题；不要编号、不要标点结尾、不要任何解释；每个标题 4-12 个汉字。` + prior + attachHint;

    // ① 云端：2~4 秒出一个更贴合主题的结构
    const ce = cloudEngine(modelRef);
    if (ce.ok) {
      try {
        const { content } = await cloud.chatOnce({
          profileId: ce.profileId,
          messages: [
            { role: 'system', content: '你是一名资深的中文文档结构设计师。只输出结果，不解释。' + pref + (attachCtx ? ' 有附件资料时，章节必须贴合资料内容。' : '') },
            { role: 'user', content: userContent },
          ],
          temperature: 0.45,
          maxTokens: 260,
          timeout: 30000,
        });
        const uniq = titleLines(content, n);
        if (uniq.length >= 3) {
          lastOutline = { engine: 'cloud-llm', model: ce.model, at: Date.now() };
          return uniq;
        }
      } catch (e) {
        console.error('[gen] 云端大纲失败，改用本地:', e.message);
      }
    }

    // ② 本地模型
    const st = await ollama.status();
    if (st.up) {
      try {
        const { content } = await ollama.chat({
          model: localModelOf(modelRef) || undefined,
          messages: [
            { role: 'system', content: '你是一名资深的中文文档结构设计师。只输出结果，不解释。' + pref + (attachCtx ? ' 有附件资料时，章节必须贴合资料内容。' : '') },
            { role: 'user', content: userContent },
          ],
          options: { num_predict: 160, temperature: 0.5, num_ctx: attachCtx ? 8192 : 4096 },
        });
        const uniq = titleLines(content, n);
        if (uniq.length >= 3) {
          lastOutline = { engine: 'local-llm', model: null, at: Date.now() };
          return uniq;
        }
      } catch (e) {
        console.error('[gen] AI 大纲失败，回退模板:', e.message);
      }
    }
  }
  lastOutline = { engine: 'template', model: null, at: Date.now() };
  return (TEMPLATE_OUTLINES[docType] || TEMPLATE_OUTLINES.word).slice();
}

// ---------- 2. 检索辅助 ----------
// 知识库范围（与智能问答一致的三种语义）：
//   off  → 不检索
//   all  → 整个知识库（kbIds=null）
//   pick → 指定若干文档（kbIds 为 id 数组）
function resolveScope({ kbMode, kbIds, kbId }) {
  if (kbMode === 'off') return { use: false, kbIds: [] };
  if (kbMode === 'all') return { use: true, kbIds: null };
  if (kbMode === 'pick') {
    let ids = (Array.isArray(kbIds) ? kbIds : []).filter(Boolean);
    if (!ids.length && kbId) ids = [kbId];
    return { use: ids.length > 0, kbIds: ids };
  }
  // 兼容旧入参（单个 kbId / 裸 kbIds 数组）
  if (kbId) return { use: true, kbIds: [kbId] };
  if (Array.isArray(kbIds) && kbIds.filter(Boolean).length) {
    return { use: true, kbIds: kbIds.filter(Boolean) };
  }
  return { use: false, kbIds: [] };
}

async function retrieveFor(query, scope) {
  if (!scope || !scope.use) return [];
  try {
    return await kb.retrieve(query, { kbIds: scope.kbIds, topK: 3 });
  } catch (_) {
    return [];
  }
}

// ---------- 3. 逐章正文 ----------
function maxTokensFor(docType) {
  // 本地 CPU 推理速度有限，控制单章长度以兼顾质量与等待时间
  if (docType === 'ppt') return 120;
  if (docType === 'excel') return 90;
  return 160;
}

async function writeSectionAI({ theme, docType, title, scope, mem = null, localUp = false, cloudOk = false, cloudProfileId = '', modelRef = '', attachCtx = '' }) {
  const hits = await retrieveFor(`${theme} ${title}`, scope);
  const ctx = hits.length
    ? '【可参考资料，优先采用其中的事实与数据】\n' +
      hits.map((h, i) => `资料${i + 1}（《${h.docName}》${h.loc ? ' · ' + h.loc : ''}）：${h.text.slice(0, 900)}`).join('\n')
    : '';
  // 用户上传的附件是「本次要写的东西」本身，优先级高于知识库检索结果
  const attachPart = attachCtx
    ? `\n\n${attachCtx}\n\n上面是用户本次上传的资料，本章正文必须优先引用其中与「${title}」相关的事实、数据、名称；资料没提到的再按主题补充，不要与之冲突。`
    : '';
  const { pref, prior } = memBlocks(mem);

  let instruction;
  if (docType === 'ppt') {
    instruction = `为演示文稿《${theme}》撰写章节「${title}」的要点。\n要求：只输出 3 到 4 条要点，每条独立一行，以「- 」开头，每条不超过 28 个字；不要输出标题本身、不要任何解释。`;
  } else if (docType === 'excel') {
    instruction = `为数据表《${theme}》设计「${title}」这一行的内容。\n严格按「模块||核心指标||指标说明」的格式输出一行，三段之间用半角 || 分隔；模块 2-6 字，指标 4-12 字，说明 15-40 字；不要输出表头、不要编号、不要换行、不要任何解释。`;
  } else {
    instruction = `为文档《${theme}》撰写章节「${title}」的正文。\n要求：只输出正文，不要重复章节标题，不要任何解释或前后缀；2 到 3 段，可用「- 」列表；总长度 260 字以内。`;
  }

  const userContent = (ctx ? `${instruction}\n\n${ctx}` : instruction) + attachPart + prior;
  const sysContent = '你是「灵犀智能助手」的文档撰写引擎，输出简洁、专业、可直接使用的正文。' +
    (attachCtx ? '用户上传的附件资料是本轮写作依据，不得编造与之冲突的数据或事实。' : '') + pref;

  // 云端优先：长文连贯性与用词明显好于本地 4B
  if (cloudOk) {
    try {
      const { content } = await cloud.chatOnce({
        profileId: cloudProfileId || undefined,
        messages: [
          { role: 'system', content: sysContent },
          { role: 'user', content: userContent },
        ],
        temperature: 0.6,
        maxTokens: cloudTokensFor(docType),
        timeout: 60000,
      });
      const body = dedupeTitle(String(content || '').trim(), title);
      if (body) return { body: trimCutTail(body), hits, engine: 'cloud' };
    } catch (e) {
      console.error(`[gen] 章节「${title}」云端撰写失败，改用本地:`, e.message);
    }
  }

  if (!localUp) throw new Error('无可用模型');
  const { content } = await ollama.chat({
    model: localModelOf(modelRef) || undefined,
    messages: [
      { role: 'system', content: sysContent },
      { role: 'user', content: userContent },
    ],
    options: { num_predict: maxTokensFor(docType), temperature: 0.65, num_ctx: attachCtx ? 8192 : 4096 },
  });
  const raw = String(content || '').trim();
  const body = dedupeTitle(raw, title) || raw;
  if (!body) throw new Error('模型未返回内容');
  return { body: trimCutTail(body), hits, engine: 'local' };
}

// 模型有时会在正文开头重复章节标题（可能带 ** / # 等标记），渲染时会与标题重复，这里剥掉
function dedupeTitle(body, title) {
  const esc = String(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(body || '').replace(new RegExp(`^[\\s#>*\\-]*${esc}[\\s*#：:。]*\\n+`), '').trim();
}

// num_predict 到顶时最后一句会被切断（例如「二线城市：每人每晚 45」），
// 这里丢掉尾部没有句末标点的残句，避免半句话出现在成品文档里。
function trimCutTail(s) {
  const lines = String(s || '').split('\n');
  if (lines.length < 2) return lines.join('\n').trim();
  const done = (t) => /[。！？；!?…」』”"）)】]$/.test(t.trim());
  for (let guard = 0; guard < 4; guard++) {
    let last = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) { last = i; break; }
    }
    if (last < 0 || done(lines[last])) break;
    if (lines.filter((x) => x.trim()).length <= 1) break;
    lines.splice(last, 1);
  }
  return lines.join('\n').trim();
}

// 本地确定性撰写（模型不可用时）
// 把检索到的资料切成句，按章节标题做稳定偏移取 3 句，避免各章正文完全雷同
function sentencesOf(hits) {
  const out = [];
  const seen = new Set();
  for (const h of hits) {
    for (const raw of String(h.text || '').split(/[。\n]/)) {
      let s = raw.trim();
      if (!s || s.startsWith('#')) continue;          // 跳过 Markdown 标题行
      if (/^[-*•·]\s*/.test(s)) s = s.replace(/^[-*•·]\s*/, '');
      s = s.replace(/^\d+[.、)]\s*/, '').trim();
      if (s.length < 8 || s.length > 90) continue;     // 太短没信息量，太长破坏排版
      if (seen.has(s)) continue;
      seen.add(s);
      out.push({ text: s.replace(/[。；，,;]$/, '') + '。', src: h.docName });
    }
  }
  return out;
}

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 100000;
  return h;
}

// 模板兜底也要能用上附件：把资料文本切成句子，与知识库命中一起进句子池。
// 没有模型时（离线/模板模式）这是附件唯一能影响正文的路径，不能省。
function attachSentences(ctx) {
  if (!ctx) return [];
  const out = [];
  const seen = new Set();
  for (const block of String(ctx).split(/\n(?=\[资料\d+\])/)) {
    const m = /^\[资料\d+\][^\n]*《([^》]+)》[^\n]*\n([\s\S]*)$/.exec(block.trim());
    if (!m) continue;
    const src = `附件《${m[1]}》`;
    const body = m[2].replace(/^—+$/gm, '').replace(/^以上资料.*$/gm, '').trim();
    for (const raw of body.split(/[。；！？\n]/)) {
      let s = raw.replace(/\s+/g, ' ').trim();
      if (!s || s.startsWith('#')) continue;
      if (/^[-*•·]\s*/.test(s)) s = s.replace(/^[-*•·]\s*/, '');
      if (s.length < 8 || s.length > 90 || seen.has(s)) continue;
      seen.add(s);
      out.push({ text: s.replace(/[。；，,;]$/, '') + '。', src });
    }
  }
  return out.slice(0, 80);
}

async function writeSectionLocal({ theme, docType, title, scope, mem = null, attachCtx = '' }) {
  const hits = await retrieveFor(`${theme} ${title}`, scope);
  // 附件句子排在前面：按标题做稳定偏移时更容易被各章轮流取到
  const pool = attachSentences(attachCtx).concat(sentencesOf(hits));
  const pts = [];
  if (pool.length) {
    const start = hashStr(title + theme) % pool.length;
    for (let k = 0; k < Math.min(3, pool.length); k++) pts.push(pool[(start + k) % pool.length]);
  }
  if (docType === 'excel') {
    const line = pts.length ? pts.map((p) => p.text).join(' ') : SECTION_HINTS[title] || `围绕「${theme}」推进${title}`;
    return { body: line, hits };
  }
  if (pts.length) {
    const head = attachCtx
      ? `依据用户上传的附件${hits.length ? '及知识库资料' : '资料'}，${title}可归纳如下：`
      : `基于已导入知识库的相关资料，${title}可归纳如下：`;
    const body = pts.map((p, i) => `${i + 1}. ${p.text}（来源：${p.src}）`).join('\n');
    return {
      body: `${head}\n${body}\n\n结合「${theme}」的整体目标，建议在以上基础上进一步细化执行口径，确保与业务实际对齐。`,
      hits,
    };
  }
  const hint = SECTION_HINTS[title] || `围绕「${theme}」梳理该部分的思路与要点`;
  return {
    body: [
      `围绕「${theme}」，${title}是本轮工作的重点之一。本部分建议：${hint}。`,
      '- 明确范围与边界，锁定关键干系人与交付物；',
      '- 拆解核心任务，按优先级排布资源与时间表；',
      '- 建立可量化的评估指标，便于过程追踪与复盘。',
      '',
      attachCtx
        ? '（说明：以上为结合上传附件整理的通用框架；模型不可用时仅做摘句归纳，接入模型后可获得更完整的撰写。）'
        : '（说明：当前未启用知识库，以上为基于主题的通用框架，导入资料后可获得更贴合的内容。）',
    ].join('\n'),
    hits,
  };
}

// ---------- 4. 渲染 ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];

function renderWord(theme, sections, tpl, refs) {
  const parts = [`# ${theme}`, '', `> 模板：${tpl.name} · 由灵犀智能助手本地生成`, ''];
  sections.forEach((sec, i) => {
    parts.push(`## ${CN_NUM[i] || i + 1}、${sec.title}`);
    parts.push('');
    parts.push(sec.body);
    parts.push('');
  });
  if (refs && refs.length) {
    parts.push('## 参考来源', '');
    refs.forEach((r, i) => {
      parts.push(`${i + 1}. 《${r.doc}》${r.loc ? ' · ' + r.loc : ''}`);
      if (r.snippet) parts.push(`   > ${r.snippet}`);
    });
    parts.push('');
  }
  return parts.join('\n');
}

function toBullets(body, max = 4) {
  const lines = body.split(/\n/).map((s) => s.trim()).filter(Boolean);
  const dash = lines.filter((l) => /^[-*•·]\s*/.test(l)).map((l) => l.replace(/^[-*•·]\s*/, ''));
  if (dash.length) return dash.slice(0, max);
  const sents = body.split(/[。！？\n]/).map((s) => s.trim()).filter((s) => s.length > 4);
  return sents.slice(0, max);
}

function renderPpt(theme, sections, tpl, refs) {
  const slides = [];
  slides.push(`
    <section class="slide cover" style="background:${tpl.grad}">
      <div class="cover-inner">
        <div class="kicker">灵犀智能助手 · 自动生成</div>
        <h1>${escapeHtml(theme)}</h1>
        <div class="sub">${sections.length} 个章节 · 模板：${escapeHtml(tpl.name)}</div>
      </div>
    </section>`);
  sections.forEach((sec, i) => {
    const bullets = toBullets(sec.body, 4)
      .map((b) => `<li>${escapeHtml(b)}</li>`)
      .join('');
    slides.push(`
    <section class="slide">
      <div class="slide-num">${i + 1} / ${sections.length}</div>
      <h2 style="color:${tpl.primary}">${escapeHtml(sec.title)}</h2>
      <ul class="bullets">${bullets}</ul>
    </section>`);
  });
  if (refs && refs.length) {
    const items = refs
      .map((r, i) => `<li>《${escapeHtml(r.doc)}》${r.loc ? ' · ' + escapeHtml(r.loc) : ''}</li>`)
      .join('');
    slides.push(`
    <section class="slide">
      <div class="slide-num">附录</div>
      <h2 style="color:${tpl.primary}">参考来源</h2>
      <ul class="bullets">${items}</ul>
    </section>`);
  }
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(theme)}</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{font-family:"Noto Sans SC","Microsoft YaHei",sans-serif;background:#000}
  .slide{width:960px;height:540px;padding:64px 72px;display:flex;flex-direction:column;justify-content:center;background:${tpl.bg};color:${tpl.fg};position:relative}
  .slide.cover{color:#fff}
  .kicker{font-size:14px;letter-spacing:2px;opacity:.85;margin-bottom:18px}
  h1{font-size:46px;line-height:1.25;font-weight:800}
  .sub{margin-top:18px;font-size:16px;opacity:.85}
  h2{font-size:34px;font-weight:800;margin-bottom:28px}
  .bullets{list-style:none;display:flex;flex-direction:column;gap:18px}
  .bullets li{font-size:21px;line-height:1.5;padding-left:22px;position:relative}
  .bullets li:before{content:"";position:absolute;left:0;top:12px;width:10px;height:10px;border-radius:50%;background:${tpl.accent}}
  .slide-num{position:absolute;top:24px;right:32px;font-size:13px;opacity:.5}
</style></head>
<body>${slides.join('\n')}
<script>let i=0;const s=document.querySelectorAll('.slide');function show(n){s.forEach((e,k)=>e.style.display=k===n?'flex':'none');}show(0);addEventListener('keydown',e=>{if(e.key==='ArrowRight'||e.key===' '){i=Math.min(i+1,s.length-1);show(i);}if(e.key==='ArrowLeft'){i=Math.max(i-1,0);show(i);}});</script>
</body></html>`;
}

function renderExcel(theme, sections, refs) {
  const rows = [['序号', '章节', '要点']];
  sections.forEach((sec, i) => {
    const one = sec.body.split(/[。\n]/).map((s) => s.trim()).filter(Boolean)[0] || sec.body.slice(0, 40);
    rows.push([String(i + 1), sec.title, one.replace(/[",]/g, ' ').slice(0, 80)]);
  });
  if (refs && refs.length) {
    refs.forEach((r, i) => {
      rows.push([`R${i + 1}`, '参考来源', `${r.doc}${r.loc ? ' · ' + r.loc : ''}`]);
    });
  }
  return rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
}

// ---------- 5. 主入口 ----------
// 汇总各章实际检索到的资料 → 去重后的「参考来源」附录
function collectRefs(sections, limit = 8) {
  const seen = new Map();
  for (const sec of sections) {
    for (const h of sec.hits || []) {
      const key = `${h.docName}||${h.loc || ''}`;
      if (seen.has(key)) continue;
      // 摘录只留正文，去掉 Markdown 记号，避免附录里出现 ### 之类的杂质
      const clean = String(h.text || '')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\s+/g, ' ')
        .trim();
      const snippet = clean.slice(0, 72) + (clean.length > 72 ? '…' : '');
      seen.set(key, {
        docId: h.docId || null,
        doc: h.docName,
        loc: h.loc || null,
        page: h.page || null,
        snippet,
      });
    }
  }
  return [...seen.values()].slice(0, limit);
}

// 附件是本轮用户明确指定的依据，参考来源里排在知识库命中之前
function mergeRefs(attachRefs, kbRefs, limit = 12) {
  const out = [];
  const seen = new Set();
  for (const r of [...(attachRefs || []), ...(kbRefs || [])]) {
    if (!r || out.length >= limit) continue;
    const key = `${r.doc || ''}||${r.loc || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

// 章节配图：把该章命中的知识库片段里「原文自带的图」挑出来配到章节末尾。
// PDF/PPTX 按页最准（命中页==图片页），DOCX/XLSX 用整篇兜底。
// 每章最多 1 张、整篇最多 5 张 —— 配图是佐证，不是图册，塞多了反而稀释正文。
function attachSectionImages(sections, perSection = 1, total = 5) {
  let used = 0;
  const seen = new Set();
  return sections.map((sec) => {
    if (used >= total) return sec;
    const images = [];
    for (const h of sec.hits || []) {
      const raw = (h.images && h.images.length ? h.images : h.docImages) || [];
      for (const im of raw) {
        if (images.length >= perSection || used >= total) break;
        if (!im || !im.file) continue;
        const p = kb.imagePath(h.docId, im.file);
        if (!p || seen.has(p) || !fs.existsSync(p)) continue;
        seen.add(p);
        used++;
        images.push({ path: p, caption: `《${h.docName}》${im.page != null ? ` 第 ${im.page} 页` : ''}` });
      }
      if (images.length >= perSection) break;
    }
    return images.length ? { ...sec, images } : sec;
  });
}

async function collectSections({ theme, docType, outline, scope, useAI, onProgress, mem = null, modelRef = '', attachCtx = '' }) {
  // 大纲项可能是字符串（仅标题）或 {title, body} 对象，统一归一化为 {title, body}
  const raw = Array.isArray(outline) && outline.length ? outline : await buildOutline({ theme, docType, useAI, mem, modelRef, attachCtx });
  const items = raw.map((it) => {
    if (typeof it === 'string') return { title: it.trim(), body: '' };
    const t = it && typeof it === 'object' ? (it.title || it.name || '') : String(it || '');
    const b = it && typeof it === 'object' ? (it.body || '') : '';
    return { title: String(t).trim(), body: String(b) };
  });
  const ce = useAI ? cloudEngine(modelRef) : { ok: false };
  // 云端可用时没必要再去问本地 ollama 状态（少一次进程调用，也避免本地没装就白等）
  const st = useAI && !ce.ok ? await ollama.status() : { up: false };
  const sections = [];
  for (let i = 0; i < items.length; i++) {
    const { title, body } = items[i];
    onProgress?.({ phase: 'section', index: i, total: items.length, title, engine: ce.ok ? 'cloud' : st.up ? 'local' : 'template' });
    let out;
    // 用户已提供正文（锁定大纲里带了 body）：直接采用，避免无谓重写/AI 再创作
    if (body) {
      out = { body, hits: [], engine: 'template' };
    } else if (ce.ok || st.up) {
      try {
        out = await writeSectionAI({
          theme, docType, title, scope, mem,
          localUp: st.up,
          cloudOk: ce.ok,
          cloudProfileId: ce.profileId || '',
          modelRef, attachCtx,
        });
      } catch (e) {
        console.error(`[gen] 章节「${title}」AI 撰写失败，回退本地:`, e.message);
        out = await writeSectionLocal({ theme, docType, title, scope, mem, attachCtx });
      }
    } else {
      out = await writeSectionLocal({ theme, docType, title, scope, mem, attachCtx });
    }
    sections.push({ title, body: out.body, hits: out.hits || [], engine: out.engine || 'template' });
    onProgress?.({ phase: 'section-done', index: i, total: items.length, title, preview: out.body.slice(0, 80) });
  }
  return sections;
}

// 把结构化章节渲染为最终文件（原生 Office 优先，否则回退 md/html/csv）。
// 生成与修改共用此函数，文件名一律以 docId 为前缀，保证多次修改覆盖同一草稿。
async function renderToFile({ sections, refs, theme, docType, template, docId }) {
  const tpl = TEMPLATES[template] || TEMPLATES.business;
  // 用户上传的 PPT 模板（仅 ppt 类型生效）：复用其母版与版式
  let templatePath = '';
  let tplLabel = tpl.name;
  if (docType === 'ppt' && typeof template === 'string' && template.startsWith('user:')) {
    const ut = resolveUserTemplate(template);
    if (ut) { templatePath = ut.path; tplLabel = ut.name; }
  }
  const names = { docx: 'Word 文档（.docx 原生格式）', xlsx: 'Excel 表格（.xlsx 原生格式）', pptx: 'PowerPoint 演示文稿（.pptx 原生格式）' };
  const mimes = {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };

  let file = null, ext = null, mime = null, formatLabel = null, native = false, fallbackReason = null;

  // ① 优先产出原生 Office 文件
  const off = await office.ready();
  if (off.ok) {
    const kind = docType === 'excel' ? 'xlsx' : docType === 'ppt' ? 'pptx' : 'docx';
    file = `${docId}.${kind}`;
    try {
      await office.build({
        kind,
        title: theme,
        subtitle: `${sections.length} 个章节　·　模板：${tplLabel}`,
        sections: kind === 'docx' ? attachSectionImages(sections) : sections,
        references: refs,
        theme: { primary: tpl.primary, accent: tpl.accent, bg: tpl.bg, fg: tpl.fg },
        out: path.join(OUT_DIR, file),
        templatePath,
      });
      ext = kind; mime = mimes[kind]; formatLabel = names[kind]; native = true;
    } catch (e) {
      console.error('[gen] 原生 Office 生成失败，回退:', e.message);
      fallbackReason = e.message; file = null;
    }
  } else {
    fallbackReason = off.error;
  }

  // ② 回退：Markdown / CSV / HTML 幻灯片
  if (!native) {
    let content;
    if (docType === 'excel') {
      content = renderExcel(theme, sections, refs);
      ext = 'csv'; mime = 'text/csv; charset=utf-8'; formatLabel = 'CSV（可用 Excel 打开）';
    } else if (docType === 'ppt') {
      content = renderPpt(theme, sections, tpl, refs);
      ext = 'html'; mime = 'text/html; charset=utf-8'; formatLabel = 'HTML 幻灯片（浏览器打开，←/→ 翻页）';
    } else {
      content = renderWord(theme, sections, tpl, refs);
      ext = 'md'; mime = 'text/markdown; charset=utf-8'; formatLabel = 'Markdown 文档';
    }
    file = `${docId}.${ext}`;
    fs.writeFileSync(path.join(OUT_DIR, file), content, 'utf8');
  }

  const stats = fs.statSync(path.join(OUT_DIR, file));
  return { file, ext, mime, formatLabel, native, fallbackReason, size: stats.size };
}

async function generateDocument({ theme, docType = 'word', outline, kbMode, kbIds, kbId, template, useAI = true, onProgress, mem = null, modelRef = '', attachCtx = '', attachRefs = [], attachIds = [], attachMeta = null }) {
  const tpl = TEMPLATES[template] || TEMPLATES.business;
  const scope = resolveScope({ kbMode, kbIds, kbId });
  const secs = await collectSections({ theme, docType, outline, scope, useAI, onProgress, mem, modelRef, attachCtx });
  const refs = mergeRefs(attachRefs, collectRefs(secs));
  // 诚实标注：按章节实际用的引擎统计（云端失败会逐章回退本地，不能整篇谎报一种引擎）
  const counts = { cloud: 0, local: 0, template: 0 };
  for (const s of secs) counts[s.engine || 'template'] = (counts[s.engine || 'template'] || 0) + 1;
  const engine = counts.cloud >= counts.local && counts.cloud > 0
    ? 'cloud-llm'
    : counts.local > 0
      ? 'local-llm'
      : 'template';
  const engineModel = engine === 'cloud-llm'
    ? cloud.resolve(cloudEngine(modelRef).profileId || undefined).model
    // 文档生成本地默认用较大的 gemma3:4b（长文质量更稳）；小模型仅在用户显式选择或
    // 本机未装 gemma3:4b 时由 pickChatModel 回退命中，避免把「写长文」也拖成 1.5B 导致质量明显下降。
    : engine === 'local-llm' ? await ollama.pickChatModel(localModelOf(modelRef) || 'gemma3:4b') : null;
  const docId = newDocId();

  onProgress?.({ phase: 'render', label: `正在排版文件` });
  const r = await renderToFile({ sections: secs, refs, theme, docType, template, docId });

  const meta = {
    docId,
    file: r.file,
    downloadUrl: '/api/gen/download/' + encodeURIComponent(r.file),
    format: r.formatLabel,
    ext: r.ext,
    mime: r.mime,
    native: r.native,
    fallbackReason: r.fallbackReason,
    size: r.size,
    sectionCount: secs.length,
    usedKb: scope.use && refs.length > 0,
    kbScope: scope.use ? (scope.kbIds === null ? 'all' : `pick:${scope.kbIds.length}`) : 'off',
    references: refs,
    engine,
    engineModel,
    engineCounts: counts,
    memoryUsed: !!(mem && (mem.prefText || mem.priorText)),
    // 本轮附件情况：前端据此提示「已参考 N 个附件 / 图片未读取」
    attachments: attachMeta || null,
    sections: secs,
  };

  // 落盘中间态：初稿作为 v1，供后续修改与回退
  saveState({
    docId, file: r.file, ext: r.ext, mime: r.mime, formatLabel: r.formatLabel, native: r.native, fallbackReason: r.fallbackReason,
    theme, docType, template, kbMode, kbIds, kbId,
    // 修改/回退时仍要带上本轮的附件依据，避免二次修订把附件事实丢掉
    attachIds, attachRefs,
    sections: secs.map((s) => ({ title: s.title, body: s.body, hits: s.hits })),
    references: refs,
    versions: [{ v: 1, ts: Date.now(), instruction: null, label: '初稿', sectionCount: secs.length, size: r.size, sections: secs.map((s) => ({ title: s.title, body: s.body })) }],
    currentVersion: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  return meta;
}

// ---------- 自然语言修改：基于上一次结果迭代修订 ----------
// 让模型读取现有章节 + 修改意见，输出修订后的完整章节 JSON 数组。
async function reviseSectionsAI({ theme, docType, sections, instruction, mem, modelRef = '', attachCtx = '' }) {
  const { pref } = memBlocks(mem);
  const cur = sections.map((s, i) => `## 第${i + 1}章 ${s.title}\n${s.body}`).join('\n\n');
  let fmtHint;
  if (docType === 'ppt') fmtHint = '每章正文为 3-4 条以「- 」开头的要点，每条不超过 28 字';
  else if (docType === 'excel') fmtHint = '每章为一行「模块||核心指标||指标说明」，三段用半角 || 分隔';
  else fmtHint = '每章为正文段落，2-3 段，可用「- 」列表';

  const sys = '你是文档修订引擎。根据修改意见修订整篇文档，保持专业、连贯、术语一致。' +
    (attachCtx ? '用户上传的附件资料是本次写作依据，修订时不得编造与之冲突的数据或事实。' : '') +
    (pref ? '\n' + pref : '');
  const user =
    `文档主题：《${theme}》\n格式要求：${fmtHint}\n\n` +
    `【当前文档全文】\n${cur}\n\n` +
    (attachCtx ? `【用户上传附件资料（修订时仍须以它为准）】\n${attachCtx.slice(0, 4000)}\n\n` : '') +
    `【修改意见】\n${instruction}\n\n` +
    `请按修改意见修订并输出修订后的完整章节，严格只返回 JSON 数组：\n` +
    `[{"title":"章节标题","body":"章节正文"}, ...]\n不要任何解释、不要代码围栏。`;

  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];

  // 修订要一次性重写全文，最吃长文能力 —— 云端优先，失败再回本地
  const ce = cloudEngine(modelRef);
  if (ce.ok) {
    try {
      const { content } = await cloud.chatOnce({
        profileId: ce.profileId || undefined,
        messages,
        temperature: 0.55,
        maxTokens: 4096,
        timeout: 120000,
      });
      return parseSectionsJson(content);
    } catch (e) {
      console.error('[gen] 云端修订失败，改用本地:', e.message);
    }
  }
  const { content } = await ollama.chat({
    model: localModelOf(modelRef) || undefined,
    messages,
    options: { num_predict: 4096, num_ctx: 8192, temperature: 0.6 },
  });
  return parseSectionsJson(content);
}

function parseSectionsJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start < 0 || end < 0 || end < start) throw new Error('模型未返回可解析的章节 JSON');
  let arr;
  try { arr = JSON.parse(s.slice(start, end + 1)); } catch (_) { throw new Error('修订结果不是合法 JSON'); }
  if (!Array.isArray(arr) || !arr.length) throw new Error('修订结果为空');
  // 模型常给标题自加「第N章/1. 」编号前缀，渲染层会再编号，这里剥掉避免重复
  return arr.map((x, i) => ({ title: cleanLine(x.title) || `章节${i + 1}`, body: String(x.body || '').trim(), hits: [] }));
}

async function modifyDocument({ docId, instruction, useAI = true, mem = null, onProgress, modelRef = '', attachCtx = '', attachRefs = [] }) {
  const st = loadState(docId);
  if (!st) throw new Error('未找到该文档，可能已被清理');
  const ce = cloudEngine(modelRef);
  const modelUp = ce.ok || (await ollama.status()).up;
  // 调用方没显式传时，沿用初稿保存的附件来源（参考来源不能因一次修改而消失）
  const refsExtra = attachRefs.length ? attachRefs : (st.attachRefs || []);

  let newSections;
  if (useAI && modelUp) {
    onProgress?.({ phase: 'modifying', label: '正在按修改意见修订文档…' });
    newSections = await reviseSectionsAI({ theme: st.theme, docType: st.docType, sections: st.sections, instruction, mem, modelRef, attachCtx });
  } else {
    // 无可用模型（云端与本地都不可用）时的确定性回退：追加一节记录修改意见，保证「反复修改」仍可用
    onProgress?.({ phase: 'modifying', label: '（无可用模型）已追加修改说明' });
    newSections = st.sections.concat([{ title: '修改记录', body: `用户修改意见：${instruction}`, hits: [] }]);
  }

  const refs = mergeRefs(refsExtra, collectRefs(newSections));
  const v = (st.versions || []).length + 1;
  // 把「修改前」的快照存入历史，便于回退到任意一版
  const history = (st.versions || []).map((x) => ({ ...x }));
  history.push({
    v, ts: Date.now(), instruction,
    label: `v${v}`,
    sectionCount: newSections.length,
    size: st.size,
    sections: st.sections.map((s) => ({ title: s.title, body: s.body })),
  });

  onProgress?.({ phase: 'render', label: '正在重新排版文件' });
  const r = await renderToFile({ sections: newSections, refs, theme: st.theme, docType: st.docType, template: st.template, docId });

  const updated = {
    ...st, file: r.file, ext: r.ext, mime: r.mime, formatLabel: r.formatLabel, native: r.native, fallbackReason: r.fallbackReason,
    size: r.size, sections: newSections.map((s) => ({ title: s.title, body: s.body, hits: s.hits })),
    references: refs, versions: history, currentVersion: v, updatedAt: Date.now(),
  };
  saveState(updated);

  return {
    docId, file: r.file, downloadUrl: '/api/gen/download/' + encodeURIComponent(r.file),
    format: r.formatLabel, ext: r.ext, mime: r.mime, native: r.native, fallbackReason: r.fallbackReason,
    size: r.size, sectionCount: newSections.length, references: refs, sections: newSections,
    versions: history, currentVersion: v, theme: st.theme, docType: st.docType,
  };
}

// 回退到某个历史版本：用快照章节重新渲染同一草稿文件
async function revertDocument({ docId, v }) {
  const st = loadState(docId);
  if (!st) throw new Error('未找到该文档');
  const target = (st.versions || []).find((x) => x.v === v);
  if (!target) throw new Error('未找到该版本');
  const secs = target.sections.map((s) => ({ title: s.title, body: s.body, hits: [] }));
  const refs = mergeRefs(st.attachRefs || [], collectRefs(secs));
  const r = await renderToFile({ sections: secs, refs, theme: st.theme, docType: st.docType, template: st.template, docId });
  const updated = {
    ...st, file: r.file, ext: r.ext, mime: r.mime, formatLabel: r.formatLabel, native: r.native, fallbackReason: r.fallbackReason,
    size: r.size, sections: secs.map((s) => ({ title: s.title, body: s.body, hits: [] })),
    references: refs, currentVersion: v, updatedAt: Date.now(),
  };
  saveState(updated);
  return {
    docId, file: r.file, downloadUrl: '/api/gen/download/' + encodeURIComponent(r.file),
    format: r.formatLabel, ext: r.ext, mime: r.mime, native: r.native, fallbackReason: r.fallbackReason,
    size: r.size, sectionCount: secs.length, references: refs, sections: secs,
    versions: st.versions, currentVersion: v, theme: st.theme, docType: st.docType,
  };
}

module.exports = {
  TEMPLATES,
  buildOutline,
  lastOutlineInfo,
  cloudEngine,
  localModelOf,
  attachSectionImages,
  attachSentences,
  mergeRefs,
  writeSectionAI,
  generateDocument,
  modifyDocument,
  revertDocument,
  loadState,
  getVersions,
  OUT_DIR,
};
