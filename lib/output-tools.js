'use strict';
/*
 * 主 Agent 的「产出工具」注册表。
 *
 * 架构：用户需求 → 主 Agent 判断产出类型并写下游 prompt → 调用这里的工具。
 *   export_doc  —— 真实可用：复用文档生成引擎，产出可下载的 docx / pptx / xlsx
 *   image_gen   —— 可插拔：配了 HTTP 端点就调用；没配就诚实说明并把 prompt 交给用户
 *   video_gen   —— 同上
 *
 * 三条工具共用同一份结果结构，前端只认一种 artifact 卡片：
 *   { kind, tool, status, title, summary, prompt, document?, media?, hint? }
 */

const fs = require('fs');
const path = require('path');
const gen = require('./gen');
const genmem = require('./genmem');
const chatDoc = require('./chat-doc');

const MEDIA_ENV = { image: 'LINGXI_IMAGE_TOOL_URL', video: 'LINGXI_VIDEO_TOOL_URL' };
const MEDIA_LABEL = { image: '图片', video: '视频' };

/** 只把卡片需要的字段写进会话，别把五章正文塞进历史记录 */
function compactDoc(meta, theme, docType) {
  return {
    docId: meta.docId,
    file: meta.file,
    downloadUrl: meta.downloadUrl,
    format: meta.format,
    ext: meta.ext,
    mime: meta.mime,
    size: meta.size,
    sectionCount: meta.sectionCount,
    // gen.generateDocument 的 meta 不带 theme（它只用于渲染/落库），
    // 这里补回主 Agent 定的标题，卡片与「继续修改」跳转都要用
    theme: meta.theme || theme || '',
    docType: meta.docType || docType || 'word',
    engine: meta.engine,
    engineModel: meta.engineModel || '',
    native: meta.native,
    referenceCount: Array.isArray(meta.references) ? meta.references.length : 0,
    attachments: meta.attachments || null,
    outline: (meta.sections || []).map((s) => s.title),
  };
}

function progressLabel(ev) {
  if (ev.phase === 'section') return `正在撰写第 ${Number(ev.index || 0) + 1}/${ev.total || 0} 章：${ev.title || ''}`;
  if (ev.phase === 'render') return '正在排版并写入文件…';
  return String(ev.label || '正在生成文档…');
}

/**
 * 文档导出工具：主 Agent 给出的 theme / docType / prompt 在这里落地成文件。
 * 素材 = 本轮附件正文 + 当前会话最近几轮问答 + 主 Agent 的撰写要求。
 */
async function runExportDoc(args, ctx) {
  const theme = String(args.theme || '当前对话整理').slice(0, 120);
  const docType = ['word', 'ppt', 'excel'].includes(args.docType) ? args.docType : 'word';
  const prompt = String(args.prompt || '').slice(0, 1200);
  const send = ctx.send || (() => {});
  const t0 = Date.now();

  send({ type: 'thought', text: '· 主 Agent 判断：需要产出文件 → 调用「文档导出」工具' });
  send({
    type: 'tool', phase: 'call', server: '', tool: 'export_doc', title: '文档导出',
    arguments: { theme, docType, prompt: prompt.slice(0, 120) },
  });

  // ① 附件（文档抽正文 / 图片读图摘要），整轮只解析一次
  let at = { text: '', refs: [], ids: [], meta: null };
  if (Array.isArray(ctx.attachIds) && ctx.attachIds.length && typeof ctx.resolveAttach === 'function') {
    send({ type: 'artifact-progress', label: '正在读取本轮附件…' });
    at = await ctx.resolveAttach(ctx.attachIds, ctx.modelRef, send);
  }
  // ② 当前对话素材 + 主 Agent 写的下游 prompt
  const chat = chatDoc.buildChatMaterial(ctx.messages || []);
  const brief = prompt ? `【主 Agent 的撰写要求】\n${prompt}` : '';
  const attachCtx = chatDoc.composeContext({
    attachText: at.text,
    chatText: [brief, chat.text].filter(Boolean).join('\n'),
  });

  send({ type: 'artifact-progress', label: '正在规划章节并逐章撰写…' });
  const mem = genmem.getContext({ theme, docType });
  const meta = await gen.generateDocument({
    theme,
    docType,
    useAI: ctx.useAI !== false,
    mem,
    modelRef: ctx.modelRef || '',
    kbMode: ctx.kbMode || 'off',
    kbIds: ctx.kbIds || [],
    kbId: ctx.kbId || null,
    template: ctx.template || 'business',
    attachCtx,
    attachRefs: at.refs,
    attachIds: at.ids,
    attachMeta: at.meta,
    onProgress: (ev) => send({ type: 'artifact-progress', label: progressLabel(ev), phase: ev.phase, index: ev.index, total: ev.total }),
  });
  if (typeof ctx.recordMemory === 'function') ctx.recordMemory({ theme, docType, template: ctx.template || 'business', useAI: ctx.useAI !== false }, meta);

  const document = compactDoc(meta, theme, docType);
  const summary = chatDoc.describeResult({
    meta,
    intent: { theme, docType, label: chatDoc.TYPE_LABEL[docType] },
    attachCount: (at.meta && at.meta.count) || 0,
    chatTurns: chat.turns,
  });
  send({
    type: 'tool', phase: 'result', server: '', tool: 'export_doc', ok: true,
    preview: `已生成 ${meta.format} · ${meta.sectionCount} 章节 · ${(meta.size / 1024).toFixed(1)} KB`,
  });
  return {
    kind: 'document', tool: 'export_doc', status: 'ok',
    title: theme, summary, prompt, document, media: null,
    hint: at.meta && at.meta.note ? at.meta.note : '',
    ms: Date.now() - t0,
    meta,
  };
}

function mediaEndpoint(kind) {
  return String(process.env[MEDIA_ENV[kind]] || '').trim();
}

async function callMediaEndpoint(url, payload, timeout = 90000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!r.ok) throw new Error(`工具返回 HTTP ${r.status}`);
    const ct = String(r.headers.get('content-type') || '');
    if (ct.includes('application/json')) return { json: await r.json() };
    const buf = Buffer.from(await r.arrayBuffer());
    return { buffer: buf, contentType: ct };
  } finally {
    clearTimeout(timer);
  }
}

function mediaFileName(kind, ext) {
  const safe = String(ext || (kind === 'image' ? 'png' : 'mp4')).replace(/[^a-z0-9]/gi, '').slice(0, 6) || 'bin';
  return `lingxi-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${safe}`;
}

/**
 * 文生图 / 视频生成工具。
 * 没配端点时绝不假装生成：返回 status='unavailable' + 主 Agent 写好的 prompt，
 * 前端把 prompt 做成可复制的卡片，用户拿去任意生成工具里都能用。
 */
async function runMedia(kind, args, ctx) {
  const prompt = String(args.prompt || args.theme || '').slice(0, 1600);
  const send = ctx.send || (() => {});
  const tool = kind === 'image' ? 'image_gen' : 'video_gen';
  send({ type: 'thought', text: `· 主 Agent 判断：需要产出${MEDIA_LABEL[kind]} → 调用「${kind === 'image' ? '文生图' : '视频生成'}」工具` });
  send({ type: 'tool', phase: 'call', server: '', tool, title: kind === 'image' ? '文生图' : '视频生成', arguments: { prompt: prompt.slice(0, 120) } });

  const url = mediaEndpoint(kind);
  if (!url) {
    const hint = `本机尚未接入${MEDIA_LABEL[kind]}生成能力（未配置 ${MEDIA_ENV[kind]}）。主 Agent 已写好可直接使用的提示词，复制到任意生成工具即可；配置端点后本工具会自动调用。`;
    send({ type: 'tool', phase: 'result', server: '', tool, ok: false, preview: '工具未接入，已交付提示词' });
    return {
      kind, tool, status: 'unavailable',
      title: `${MEDIA_LABEL[kind]}生成提示词`,
      summary: `主 Agent 已按你的需求生成${MEDIA_LABEL[kind]}提示词，但当前环境没有接入${MEDIA_LABEL[kind]}生成工具，因此没有产出文件。`,
      prompt, document: null, media: null, hint,
    };
  }

  try {
    send({ type: 'artifact-progress', label: `正在调用${MEDIA_LABEL[kind]}生成工具…` });
    const r = await callMediaEndpoint(url, { type: kind, prompt, size: args.size || '', duration: args.duration || '' });
    let media = null;
    if (r.json) {
      const j = r.json || {};
      if (j.url) media = { url: j.url, downloadUrl: j.url, ext: '', mime: '' };
      else if (j.base64) {
        const ext = String(j.ext || (kind === 'image' ? 'png' : 'mp4'));
        const name = mediaFileName(kind, ext);
        fs.writeFileSync(path.join(gen.OUT_DIR, name), Buffer.from(j.base64, 'base64'));
        media = { url: '', downloadUrl: `/api/gen/download/${encodeURIComponent(name)}`, ext, mime: j.mime || '' };
      }
    } else if (r.buffer) {
      const ext = (r.contentType.includes('png') ? 'png' : r.contentType.includes('jpeg') ? 'jpg' : r.contentType.includes('mp4') ? 'mp4' : (kind === 'image' ? 'png' : 'mp4'));
      const name = mediaFileName(kind, ext);
      fs.writeFileSync(path.join(gen.OUT_DIR, name), r.buffer);
      media = { url: '', downloadUrl: `/api/gen/download/${encodeURIComponent(name)}`, ext, mime: r.contentType };
    }
    if (!media) throw new Error('工具未返回可下载的图片/视频地址');
    send({ type: 'tool', phase: 'result', server: '', tool, ok: true, preview: `${MEDIA_LABEL[kind]}已生成` });
    return {
      kind, tool, status: 'ok',
      title: `${MEDIA_LABEL[kind]}已生成`,
      summary: `主 Agent 调用${MEDIA_LABEL[kind]}生成工具产出了文件，可打开或下载。`,
      prompt, document: null, media, hint: '',
    };
  } catch (e) {
    send({ type: 'tool', phase: 'result', server: '', tool, ok: false, preview: e.message });
    return {
      kind, tool, status: 'error',
      title: `${MEDIA_LABEL[kind]}生成失败`,
      summary: `${MEDIA_LABEL[kind]}生成工具调用失败：${e.message}。主 Agent 写好的提示词保留在下方。`,
      prompt, document: null, media: null, hint: e.message,
    };
  }
}

const TOOLS = [
  {
    name: 'export_doc', title: '文档导出', output: 'doc',
    description: '把内容写成可下载的文件（Word 文档 / PPT 演示文稿 / Excel 表格），适合报告、方案、总结、纪要、数据表。',
    available: () => true,
    run: runExportDoc,
  },
  {
    name: 'image_gen', title: '文生图', output: 'image',
    description: '根据文字提示词生成图片、插画、海报、配图。只有用户明确要「画 / 生成图片 / 出图」时才用。',
    available: (ctx) => !!mediaEndpoint('image'),
    run: (args, ctx) => runMedia('image', args, ctx),
  },
  {
    name: 'video_gen', title: '视频生成', output: 'video',
    description: '根据文字提示词生成短视频/动画。只有用户明确要「生成视频 / 做段短片」时才用。',
    available: (ctx) => !!mediaEndpoint('video'),
    run: (args, ctx) => runMedia('video', args, ctx),
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
const BY_OUTPUT = new Map(TOOLS.map((t) => [t.output, t]));

function list() {
  return TOOLS.map((t) => ({ name: t.name, title: t.title, output: t.output, description: t.description }));
}
function get(name) { return BY_NAME.get(name) || null; }
function forOutput(type) { return BY_OUTPUT.get(type) || null; }

async function dispatch(plan, ctx) {
  const tool = get(plan.tool) || forOutput(plan.type);
  if (!tool) throw new Error(`没有可用的产出工具：${plan.tool || plan.type}`);
  return tool.run(plan.args || {}, ctx);
}

module.exports = {
  TOOLS, list, get, forOutput, dispatch, compactDoc,
  mediaEndpoint, MEDIA_ENV,
};
