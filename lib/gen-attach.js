'use strict';
/*
 * 文档生成附件：把用户上传的「文档 / 图片」转成可注入大纲与逐章提示词的资料。
 *
 * 为什么单独一层：
 *   问答页的附件是一次性随问题注入模型；文档生成是「先大纲、再逐章 N 次调用」，
 *   不能每章都重读一遍附件，更不能每章都把原图塞给模型（慢、贵、还容易超限）。
 *   所以这里在生成开始前统一解析一次：
 *     - 文档类：直接读 attach.textOf()（复用知识库解析器抽出的正文）
 *     - 图片类：只调用一次多模态模型做「读图摘要」，结果缓存到附件目录，
 *               之后各章复用这段纯文本；模型不支持视觉时如实标注未读取，不假装看过。
 *   产出 attachCtx（提示词资料文本）+ attachRefs（文末参考来源）。
 */

const fs = require('fs');
const path = require('path');
const attach = require('./attach');
const cloud = require('./cloud');
const ollama = require('./ollama');

const MAX_FILES = 8;
const PER_DOC = 4000;      // 单个附件最多注入的字数
// 逐章撰写会把整份资料塞进每一次模型调用（5 章 = 5 次），预算必须保守：
// 云端约 4K token 可接受，本地在 gen.js 里同步把 num_ctx 提到 8192。
const TOTAL_BUDGET = 6000;
const MAX_IMAGES = 4;       // 一次读图最多带几张（其余提示用户）
const DESC_TIMEOUT = 60000;

const HEAD = '【用户上传的附件资料：撰写时必须优先依据其中的事实、数据、名称与术语；不得编造与资料冲突的内容】';

function safeId(id) {
  return String(id || '').replace(/[^\w-]/g, '');
}

function descFile(id) {
  return path.join(attach.DIR, safeId(id), 'desc.txt');
}

function cleanText(s, limit) {
  return String(s || '')
    .replace(/\u0000/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, limit);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}超时`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * 纯函数：把若干资料片段拼成提示词上下文 + 参考来源。
 * 便于单测，不触碰文件系统与模型。
 * @param {Array<{name,ext,kind,text,chars,note}>} parts
 */
function buildContext(parts, budget = TOTAL_BUDGET) {
  let left = budget;
  const blocks = [];
  const refs = [];
  for (const p of parts || []) {
    if (left <= 0) break;
    const take = Math.min(PER_DOC, left);
    const body = cleanText(p.text, take);
    if (!body) continue;
    left -= body.length;
    const n = blocks.length + 1;
    const kindTag = p.kind === 'image' ? '用户上传图片（模型读图摘要）' : '用户上传附件';
    const extTag = p.ext ? `（${String(p.ext).toUpperCase()}${p.chars ? ` · ${p.chars} 字` : ''}）` : '';
    const more = (p.chars || 0) > body.length ? '（正文较长，此处为节选）' : '';
    blocks.push(`[资料${n}] 来源 ${kindTag}《${p.name}》${extTag}${more}${p.note ? ` · ${p.note}` : ''}\n${body}`);
    refs.push({
      docId: null,
      doc: p.name,
      loc: p.kind === 'image' ? '上传图片 · 读图摘要' : '上传附件',
      page: null,
      snippet: cleanText(body, 72).replace(/\s+/g, ' ') + (body.length > 72 ? '…' : ''),
    });
  }
  return {
    text: blocks.length ? `${HEAD}\n${blocks.join('\n\n')}\n${'—'.repeat(12)}\n以上资料仅作为写作依据，正文仍需围绕主题组织，不要罗列或复述资料原文。` : '',
    refs,
    parts: blocks.length,
  };
}

// ---------- 读图摘要 ----------
const DESC_PROMPT =
  '请依次读取下面的图片，为每张图输出一段「图片资料说明」。\n' +
  '要求：准确抄录图中可见的标题、文字、表格数据、数字、单位与结论；有图表时说明趋势；' +
  '看不到或辨认不清的内容不要猜测。\n' +
  '严格按「[图片1]」「[图片2]」…分段输出，不要输出其它解释。';

function cachedDesc(id) {
  try {
    const s = fs.readFileSync(descFile(id), 'utf8').trim();
    return s || '';
  } catch (_) {
    return '';
  }
}

function cacheDesc(id, text) {
  try {
    fs.mkdirSync(path.dirname(descFile(id)), { recursive: true });
    fs.writeFileSync(descFile(id), String(text || '').slice(0, 20000), 'utf8');
  } catch (_) {}
}

// 逐张描述：一次调用带多图时，弱模型常会漏图或串图，所以一张一张来（结果有缓存，第二次不耗模型）。
async function describeOne(m, engine) {
  const cached = cachedDesc(m.id);
  if (cached) return cached;
  const b64 = attach.imageBase64(m.id);
  if (!b64) return '';
  const sys = '你是图片资料整理助手，只输出图片中确实存在的内容，不做推测与发挥。';
  let text = '';
  if (engine.kind === 'cloud') {
    const { content } = await cloud.chatOnce({
      profileId: engine.profileId || undefined,
      messages: [
        { role: 'system', content: sys },
        {
          role: 'user',
          content: [
            { type: 'text', text: `${DESC_PROMPT}\n这里是第 1 张图片，请输出「[图片1]」一段。` },
            { type: 'image_url', image_url: { url: `data:${m.mime || attach.guessMime(m.ext)};base64,${b64}` } },
          ],
        },
      ],
      temperature: 0.2,
      maxTokens: 800,
      timeout: DESC_TIMEOUT,
    });
    text = String(content || '').trim();
  } else {
    const { content } = await ollama.chat({
      model: engine.model,
      messages: [{ role: 'user', content: `${sys}\n${DESC_PROMPT}\n这里是第 1 张图片，请输出「[图片1]」一段。`, images: [b64] }],
      options: { num_predict: 700, temperature: 0.2 },
    });
    text = String(content || '').trim();
  }
  if (!text) return '';
  cacheDesc(m.id, text);
  return text;
}

// 选一个「能看图」的引擎：与问答页一致的优先级，但本地必须真的支持 vision。
async function pickVisionEngine(modelRef) {
  const ref = String(modelRef || '');
  const localPicked = ref.startsWith('local:');
  if (!localPicked) {
    const profileId = ref.startsWith('cloud:') ? ref.slice(6) : '';
    try {
      if (cloud.usable(profileId)) return { kind: 'cloud', profileId };
    } catch (_) {}
  }
  try {
    const st = await ollama.status();
    if (st.up) {
      const model = localPicked ? ref.slice(6) : await ollama.pickChatModel();
      if (model && (await ollama.hasVision(model))) return { kind: 'local', model };
    }
  } catch (_) {}
  return null;
}

async function describeImages(imgs, modelRef, onProgress) {
  if (!imgs.length) return { ok: [], failed: 0, reason: '' };
  const list = imgs.slice(0, MAX_IMAGES);
  const engine = await pickVisionEngine(modelRef);
  if (!engine) {
    return { ok: [], failed: imgs.length, reason: '当前没有支持读图的模型，图片内容未参与生成' };
  }
  const out = [];
  let failed = 0;
  for (let i = 0; i < list.length; i++) {
    onProgress?.({ phase: 'attach-image', index: i + 1, total: list.length, name: list[i].name, cached: !!cachedDesc(list[i].id) });
    try {
      const text = await withTimeout(describeOne(list[i], engine), DESC_TIMEOUT + 5000, '读图');
      if (text) out.push({ ...list[i], desc: text });
      else failed++;
    } catch (e) {
      console.error('[gen-attach] 读图失败:', list[i].name, e.message);
      failed++;
    }
  }
  if (imgs.length > list.length) failed += imgs.length - list.length;
  return {
    ok: out,
    failed,
    reason: failed ? `有 ${failed} 张图片未能读取（模型不支持或读图失败）` : '',
  };
}

/**
 * 主入口：把 attachIds 解析成 generation 需要的全部上下文。
 * @param {string[]} ids
 * @param {{modelRef?:string,onProgress?:Function}} opts
 */
async function resolve(ids, { modelRef = '', onProgress } = {}) {
  const list = Array.isArray(ids) ? [...new Set(ids.filter(Boolean))].slice(0, MAX_FILES) : [];
  const docs = [];
  const images = [];
  const missing = [];
  for (const id of list) {
    const m = attach.get(id);
    if (!m) { missing.push(id); continue; }
    (m.kind === 'image' ? images : docs).push(m);
  }

  const parts = [];
  const emptyDocs = [];
  for (const m of docs) {
    const full = attach.textOf(m.id);
    if (!full || !full.trim()) { emptyDocs.push(m.name); continue; }
    parts.push({
      name: m.name, ext: m.ext, kind: 'doc', text: full,
      chars: full.length, note: '',
    });
  }

  let vision = null;
  let note = '';
  if (images.length) {
    const r = await describeImages(images, modelRef, onProgress);
    vision = r.ok.length > 0;
    for (const m of r.ok) {
      parts.push({
        name: m.name, ext: m.ext, kind: 'image', text: m.desc,
        chars: m.desc.length, note: '模型读图摘要',
      });
    }
    note = r.reason;
    if (!vision && !note) note = '图片内容未被读取';
  }
  if (emptyDocs.length) {
    const e = `${emptyDocs.length} 个附件未提取到文本（可能是扫描件或纯图片 PDF）`;
    note = note ? `${note}；${e}` : e;
  }
  if (missing.length) {
    const e = `${missing.length} 个附件已过期，请重新上传`;
    note = note ? `${note}；${e}` : e;
  }

  const built = buildContext(parts);
  return {
    text: built.text,
    refs: built.refs,
    count: docs.length + images.length,
    docs: docs.map((m) => ({ name: m.name, ext: m.ext, chars: m.chars || 0 })),
    images: images.map((m) => ({ name: m.name, url: `/api/chat/attach/${m.id}/raw` })),
    vision,
    note,
    usedParts: built.parts,
    attachIds: list,
  };
}

module.exports = {
  resolve, buildContext, describeImages, cleanText,
  MAX_FILES, MAX_IMAGES, PER_DOC, TOTAL_BUDGET, HEAD,
};
