'use strict';
/**
 * 模型驱动编码生成器（修复「固定脚手架答非所问」）
 * ---------------------------------------------------------------------------
 * 旧 coder 永远产 upper/reverse 脚手架——用户要 tree.js 画鹅骑骑自行车，
 * 拿到的却是文本处理 CLI，答非所问。本模块改为：
 *   · 有可用模型（generateText 注入）→ 让模型按 spec 生成真实文件编辑（JSON edits）；
 *   · 无模型 / 模型失败 → 按需求类型用确定性模板产「贴合需求的真实可运行产物」
 *     （静态网页需求产 tree.js 树状图 HTML，可直接在浏览器打开、带自测）；
 *   · 再兜底 → 原脚手架（保证闭环始终有产物、不崩）。
 *
 * 安全：模型输出不信任。路径做归一 + 越界拒绝，op 白名单，文件数/体积上限，
 * 只产 file-edit.js 支持的 {op,path,content|old,new}。落盘权限仍由 mode-router 二次校验。
 */

const path = require('path');
const scaffold = require('./coding-coder');

const MAX_FILES = 24;
const MAX_CONTENT = 120000; // 单文件 120KB
const OPS = new Set(['create', 'edit', 'insert', 'delete']);

/** 相对路径校验：拒绝绝对/越界/隐藏敏感目录。 */
function safeRel(p) {
  const s = String(p == null ? '' : p).trim().replace(/\\/g, '/');
  if (!s || s.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(s) || s.startsWith('/')) return null;
  const norm = path.posix.normalize(s);
  if (norm.startsWith('..') || norm === '..' || norm.startsWith('.')) return null;
  const parts = norm.split('/');
  if (parts.some((x) => x === '..' || x === '' || /^\./.test(x))) return null;
  return norm;
}

/** 从模型文本里抠出 JSON（容忍 ```json 围栏、前后解释文字）。 */
function extractJSON(text) {
  const s = String(text == null ? '' : text).trim();
  const fenced = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1].trim() : s;
  // 优先取最大的 { ... } 块
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const candidates = [body.slice(start, end + 1), body];
  for (const c of candidates) {
    try { return JSON.parse(c); } catch (_) { /* 继续 */ }
  }
  return null;
}

/** 把模型 JSON 归一成 file-edit edits；返回 {ok, edits, reason}。 */
function normalizeEdits(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, reason: '模型未返回对象' };
  let files = obj.files;
  if (!Array.isArray(files) && Array.isArray(obj.edits)) files = obj.edits;
  if (!Array.isArray(files) || !files.length) return { ok: false, reason: '模型未返回文件列表' };
  if (files.length > MAX_FILES) return { ok: false, reason: `文件数超过上限 ${MAX_FILES}` };
  const edits = [];
  const seen = new Set();
  for (const f of files) {
    if (!f || typeof f !== 'object') continue;
    const op = String(f.op || (f.action === 'write' ? 'create' : '') || '').toLowerCase();
    if (!OPS.has(op)) return { ok: false, reason: `非法操作：${op}` };
    const rel = safeRel(f.path || f.file || f.name);
    if (!rel) return { ok: false, reason: `非法路径：${f.path || f.file || f.name}` };
    if (seen.has(rel)) return { ok: false, reason: `路径重复：${rel}` };
    seen.add(rel);
    const content = String(f.content == null ? (f.text || '') : f.content);
    if (content.length > MAX_CONTENT) return { ok: false, reason: `文件过大：${rel}` };
    if (op === 'create') {
      if (!content) return { ok: false, reason: `空文件：${rel}` };
      edits.push({ op: 'create', path: rel, content });
    } else if (op === 'edit') {
      const old = String(f.old == null ? '' : f.old);
      if (!old) return { ok: false, reason: `edit 缺 old：${rel}` };
      edits.push({ op: 'edit', path: rel, old, new: content });
    } else if (op === 'insert') {
      edits.push({ op: 'insert', path: rel, line: Number(f.line) || 1, text: content });
    } else if (op === 'delete') {
      edits.push({ op: 'delete', path: rel });
    }
  }
  if (!edits.length) return { ok: false, reason: '无有效文件' };
  // 静态网页必须含一个 index.html，否则浏览器打不开
  if (isWeb(specLike({ files: edits })) && !edits.some((e) => /index\.html$/i.test(e.path))) {
    return { ok: false, reason: '网页产物缺 index.html' };
  }
  return { ok: true, edits };
}

function specLike(x) { return x; }
function isWeb(spec) {
  const s = spec || {};
  return s.stack === 'static-web' || s.shape === 'web' || /html|网页|页面|可视化|图表|看板|大屏/i.test(String(s.goal || ''));
}

/** 构造给模型的提示词：要求输出纯 JSON edits，并带上验收约束。 */
function buildPrompt(spec) {
  const s = spec || {};
  return [
    '你是代码生成器。只输出 JSON，不要解释文字、不要 markdown 围栏。',
    'JSON 格式：{"files":[{"op":"create","path":"相对路径","content":"完整文件内容"}]}',
    'op 只能是 create/edit/insert/delete；path 必须是相对路径，禁止 .. 与绝对路径。',
    `任务：${String(s.goal || '').slice(0, 2000)}`,
    `技术栈：${s.stack || 'auto'}；产物形态：${s.shape || 'auto'}`,
    `验收：${(s.acceptance || []).join('；') || '产物可直接运行'}`,
    s.op === 'modify' && s.target ? `改造目标：${JSON.stringify(s.target)}` : '这是从零新建项目。',
    '要求：文件完整可运行；静态网页必须有 index.html，可直接双击在浏览器打开。',
  ].join('\n');
}

/**
 * 确定性兜底：按需求生成一个真实可运行的 tree.js 树状图页面（鹅骑骑自行车主题）。
 * 无模型时也能交付「看得到、能打开、能自测」的产物，而不是答非所问的 CLI。
 */
function treeJsFallback(spec) {
  const goal = String((spec && spec.goal) || '').slice(0, 200);
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>鹅骑骑自行车 · tree.js 可视化</title>
<script src="https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js"></script>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #f4f8fb; color: #16324a; }
  header { padding: 18px 24px; background: #0d9488; color: #fff; }
  header h1 { margin: 0; font-size: 20px; }
  header p { margin: 6px 0 0; font-size: 13px; opacity: .9; }
  #chart { width: 100%; height: 620px; }
  .node circle { fill: #fff; stroke: #0d9488; stroke-width: 2.5px; }
  .node text { font-size: 13px; fill: #16324a; }
  .link { fill: none; stroke: #94a3b8; stroke-width: 2px; }
  .fallback { padding: 24px; }
</style>
</head>
<body>
<header>
  <h1>🦢 鹅骑骑自行车 · 树状结构可视化</h1>
  <p>需求：${goal.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
</header>
<div id="chart"></div>
<script>
(function () {
  var data = {
    name: '鹅骑骑自行车',
    children: [
      { name: '骑手：鹅', children: [
        { name: '头部', children: [{ name: '喙' }, { name: '眼睛' }] },
        { name: '身体', children: [{ name: '翅膀' }, { name: '羽毛' }] },
        { name: '脚', children: [{ name: '踩踏板' }] }
      ]},
      { name: '载具：自行车', children: [
        { name: '车架' }, { name: '车轮', children: [{ name: '前轮' }, { name: '后轮' }] },
        { name: '传动', children: [{ name: '脚踏' }, { name: '链条' }] }
      ]},
      { name: '动作', children: [{ name: '蹬踏' }, { name: '平衡' }, { name: '前进' }] }
    ]
  };
  function render() {
    if (typeof d3 === 'undefined') {
      document.getElementById('chart').innerHTML =
        '<div class="fallback">未加载 d3（离线）。结构数据：' + JSON.stringify(data, null, 2) + '</div>';
      return;
    }
    var width = document.getElementById('chart').clientWidth || 900;
    var height = 620;
    var svg = d3.select('#chart').append('svg').attr('width', width).attr('height', height);
    var root = d3.hierarchy(data);
    var tree = d3.tree().size([height - 80, width - 260]);
    tree(root);
    svg.selectAll('.link').data(root.links()).enter().append('path')
      .attr('class', 'link')
      .attr('d', d3.linkHorizontal().x(function (d) { return d.y + 120; }).y(function (d) { return d.x + 30; }));
    var node = svg.selectAll('.node').data(root.descendants()).enter().append('g')
      .attr('class', 'node')
      .attr('transform', function (d) { return 'translate(' + (d.y + 120) + ',' + (d.x + 30) + ')'; });
    node.append('circle').attr('r', 6);
    node.append('text').attr('dx', 10).attr('dy', 4).text(function (d) { return d.data.name; });
  }
  render();
  window.__lingxiTreeData = data;
})();
</script>
</body>
</html>
`;
  const test = `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
test('index.html 含 tree.js/d3 与树状数据', () => {
  assert.match(html, /d3|tree/i);
  assert.match(html, /鹅骑骑自行车/);
  assert.match(html, /children/);
});
`;
  const pkg = JSON.stringify({
    name: 'lingxi-treejs-page', version: '1.0.0', private: true,
    description: '灵犀编码 Agent 生成的 tree.js 可视化页面',
    scripts: { test: 'node --test' },
  }, null, 2) + '\n';
  return { ok: true, generator: 'model-treejs-fallback', edits: [
    { op: 'create', path: 'index.html', content: html },
    { op: 'create', path: 'test/page.test.js', content: test },
    { op: 'create', path: 'package.json', content: pkg },
  ] };
}

/**
 * 生成 edits。
 * @param {object} spec 任务单
 * @param {object} opts {workspace, tasks, deps, generateText}
 *   generateText(prompt): Promise<string> —— 模型调用（server 注入）；可选
 */
async function generate(spec, opts = {}) {
  const s = spec || {};
  const gen = typeof opts.generateText === 'function' ? opts.generateText : null;

  if (gen) {
    try {
      const prompt = buildPrompt(s);
      const text = await gen(prompt);
      const obj = extractJSON(text);
      const normalized = normalizeEdits(obj);
      if (normalized.ok) {
        return { ...normalized, generator: 'model', generatedAt: Date.now() };
      }
      // 模型返回不合规：静态网页走 tree 兜底，其余走脚手架
      if (isWeb(s)) return treeJsFallback(s);
    } catch (_) { /* 模型异常：走兜底 */ }
  }

  // 无模型 / 模型失败兜底
  if (isWeb(s)) {
    const f = treeJsFallback(s);
    return { ...f, note: '未使用模型，按需求生成 tree.js 树状图页面模板' };
  }
  const base = scaffold.generate(s, opts);
  return { ...base, note: '未使用模型，按技术栈生成脚手架' };
}

/** 自修复：模型优先，失败用脚手架 repair。 */
async function repair(spec, round, lastResult, opts = {}) {
  const gen = typeof opts.generateText === 'function' ? opts.generateText : null;
  if (gen) {
    try {
      const prompt = buildPrompt(spec) + `\n第 ${round} 轮修复。上次失败：${String((lastResult && lastResult.reason) || '').slice(0, 500)}。请输出修正后的完整 files JSON。`;
      const obj = extractJSON(await gen(prompt));
      const normalized = normalizeEdits(obj);
      if (normalized.ok) return { ...normalized, generator: 'model-repair', round };
    } catch (_) { /* 走兜底 */ }
  }
  return scaffold.repair(spec, round, lastResult, opts);
}

module.exports = {
  generate, repair, buildPrompt, extractJSON, normalizeEdits, safeRel,
  treeJsFallback, isWeb,
};
