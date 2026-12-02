'use strict';
/**
 * 代码地图与按需读取（批次 2 · 建地基）
 * ---------------------------------------------------------------------------
 * 给本地小模型（4B 窗口有限）用的「代码理解」层。核心是上下文预算：
 *   · map()   生成一棵轻量索引（文件树 + 符号 + 依赖 + 入口），写到 workspace/.lingxi-index.json；
 *   · read()  按需读单个文件（可带行范围），拒绝工作区外路径；
 *   · search()/symbolsOf() 关键词与符号定位，返回 file:line。
 * 默认只把「索引 + 任务相关 ≤6 个文件」喂模型，其余按需拉取——禁止整库塞入。
 *
 * 索引按文件哈希缓存：未变文件跳过解析，重复建图很快。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INDEX_NAME = '.lingxi-index.json';
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'release', '.venv', '__pycache__', 'snapshots', 'tests-report']);
const SKIP_FILES = new Set([INDEX_NAME]);
const MAX_INDEX_BYTES = 2 * 1024 * 1024; // 单文件超过 2MB 不读正文，只记路径

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function isInside(child, parent) {
  if (!child || !parent) return false;
  const lower = process.platform === 'win32' ? (x) => String(x).toLowerCase() : (x) => String(x);
  const c = path.resolve(lower(child));
  const p = path.resolve(lower(parent));
  return c === p || c.startsWith(p + path.sep);
}

/** 递归收集工作区下的可索引文件（相对路径，正斜杠）。 */
function walk(root, dir = '', out = []) {
  const abs = path.join(root, dir);
  let entries;
  try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      walk(root, dir ? `${dir}/${e.name}` : e.name, out);
    } else if (e.isFile()) {
      if (SKIP_FILES.has(e.name) || e.name.startsWith('.')) continue;
      out.push(dir ? `${dir}/${e.name}` : e.name);
    }
  }
  return out;
}

// 各语言的函数/类定义识别（够用的启发式，不追求完整 AST）。
const SYMBOL_PATTERNS = [
  { re: /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/, kind: 'function' },
  { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/, kind: 'function' },
  { re: /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/, kind: 'type' },
  { re: /^\s*def\s+([A-Za-z_][\w]*)\s*\(/, kind: 'function' },
  { re: /^\s*class\s+([A-Za-z_][\w]*)/, kind: 'class' },
];

function extractSymbols(rel, content) {
  const syms = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of SYMBOL_PATTERNS) {
      const m = p.re.exec(lines[i]);
      if (m) { syms.push({ file: rel, name: m[1], kind: p.kind, line: i + 1 }); break; }
    }
  }
  return syms;
}

function extractDeps(rel, content) {
  if (rel.endsWith('package.json')) {
    try {
      const j = JSON.parse(content);
      return [...Object.keys(j.dependencies || {}), ...Object.keys(j.devDependencies || {})];
    } catch (_) {}
  }
  if (rel.endsWith('requirements.txt') || rel.endsWith('pyproject.toml')) {
    const deps = [];
    for (const line of content.split('\n')) {
      const m = /^\s*([A-Za-z][\w.-]*)\s*[>=~!]/.exec(line);
      if (m) deps.push(m[1]);
    }
    return deps;
  }
  return [];
}

/** 生成/刷新代码地图。按 (路径, mtime, size) 哈希跳过未变文件。 */
function map(root) {
  const abs = path.resolve(root);
  const files = walk(abs);
  const indexFile = path.join(abs, INDEX_NAME);
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch (_) {}
  const prevByFile = {};
  if (prev && Array.isArray(prev.files)) for (const f of prev.files) prevByFile[f.path] = f;

  const filesMeta = [];
  let symbols = [];
  let deps = new Set();
  const entrySet = new Set();

  for (const rel of files) {
    const full = path.join(abs, rel);
    let stat, content = '';
    try {
      stat = fs.statSync(full);
      const sig = sha(`${rel}|${stat.mtimeMs}|${stat.size}`);
      if (prevByFile[rel] && prevByFile[rel].sig === sig) {
        filesMeta.push(prevByFile[rel]);
        symbols = symbols.concat(prevByFile[rel].symbols || []);
        (prevByFile[rel].deps || []).forEach((d) => deps.add(d));
        continue;
      }
      if (stat.size <= MAX_INDEX_BYTES) content = fs.readFileSync(full, 'utf8');
    } catch (_) { continue; }
    const syms = content ? extractSymbols(rel, content) : [];
    const fileDeps = content ? extractDeps(rel, content) : [];
    fileDeps.forEach((d) => deps.add(d));
    // 入口启发式
    if (/^(index|main|app|server)\.(js|ts|py)$/.test(rel) || rel.endsWith('/index.js') || rel.endsWith('/main.py')) entrySet.add(rel);
    filesMeta.push({ path: rel, size: stat.size, mtime: stat.mtimeMs, sig: sha(`${rel}|${stat.mtimeMs}|${stat.size}`), symbols: syms, deps: fileDeps });
    symbols = symbols.concat(syms);
  }

  const index = {
    root: abs,
    generatedAt: Date.now(),
    hash: sha(filesMeta.map((f) => `${f.path}:${f.sig}`).join('|')),
    tree: files,
    files: filesMeta,
    symbols,
    deps: [...deps].sort(),
    entry: [...entrySet].sort(),
  };
  fs.mkdirSync(abs, { recursive: true });
  fs.writeFileSync(indexFile, JSON.stringify(index), 'utf8');
  return index;
}

/** 读取已生成的索引（不重建）。 */
function getMap(root) {
  try { return JSON.parse(fs.readFileSync(path.join(path.resolve(root), INDEX_NAME), 'utf8')); } catch (_) { return null; }
}

/** 按需读单文件，range 形如 {start:1,end:40}（1 基，含端点）。拒绝工作区外路径。 */
function read(root, relPath, range) {
  const abs = path.resolve(root);
  const full = path.resolve(abs, relPath);
  if (!isInside(full, abs)) return { ok: false, reason: '路径越界' };
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch (e) { return { ok: false, reason: e.message }; }
  if (range && (Number.isInteger(range.start) || Number.isInteger(range.end))) {
    const lines = content.split('\n');
    const s = Math.max(1, Number(range.start) || 1);
    const e = Math.min(lines.length, Number(range.end) || lines.length);
    return { ok: true, path: relPath, content: lines.slice(s - 1, e).join('\n'), start: s, end: e, totalLines: lines.length };
  }
  return { ok: true, path: relPath, content, totalLines: content.split('\n').length };
}

/** 关键词/正则检索，返回 file:line 命中（最多 limit 条）。 */
function search(root, pattern, limit = 80) {
  const abs = path.resolve(root);
  let re;
  try { re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i'); } catch (_) { return []; }
  const files = walk(abs);
  const hits = [];
  for (const rel of files) {
    const full = path.join(abs, rel);
    let content;
    try {
      const st = fs.statSync(full);
      if (st.size > MAX_INDEX_BYTES) continue;
      content = fs.readFileSync(full, 'utf8');
    } catch (_) { continue; }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 200) });
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}

/** 按符号名定位（先查索引，未命中再全库搜）。 */
function symbolsOf(root, name) {
  const idx = getMap(root);
  const fromIndex = idx && idx.symbols ? idx.symbols.filter((s) => s.name === name) : [];
  if (fromIndex.length) return fromIndex;
  return search(root, `\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 40)
    .map((h) => ({ file: h.file, name, line: h.line, kind: 'reference' }));
}

module.exports = { map, getMap, read, search, symbolsOf, isInside, INDEX_NAME };
