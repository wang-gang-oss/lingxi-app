'use strict';
/**
 * 编码项目文件「只读查看 / 内置预览」（0.7.2）
 * ---------------------------------------------------------------------------
 * 只给右侧项目抽屉用，不提供任何写接口。所有入口都做三道硬闸：
 *   1. 项目 id 必须能在编码项目索引里查到（codingWorkspace.tree）；
 *   2. 相对路径逐段规范化，拒绝 ".."、绝对路径、NUL，隐藏文件/元数据一律拒；
 *   3. 解析成绝对路径后用 codebase.isInside 锚定到该项目 workspace 内。
 *
 * 预览资源另有一层扩展名白名单，且响应由 server.js 注入 CSP；前端 iframe
 * 使用 sandbox="allow-scripts"（不给 allow-same-origin），生成页跑在隔离源里。
 *
 * 依赖可注入（workspaceFn/fs/path），单测用临时目录，不碰真实数据根。
 */

const fs = require('fs');
const path = require('path');
const codingWorkspace = require('./coding-workspace');
const codebase = require('./codebase');

const MAX_TEXT_BYTES = 1024 * 1024; // 超过 1MB 只给下载，不把大文件读进前端

// 预览只放静态网页资产；脚本可执行但受 iframe sandbox + CSP 约束
const PREVIEW_EXTS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.wasm', '.txt', '.map',
]);

// 这些目录/文件属于 Agent 内部状态或依赖，不暴露给查看器
const BLOCKED_DIRS = new Set(['node_modules', '.git', 'snapshots', 'tests-report', 'dist', 'build', 'release', '.lingxi-snapshots']);
const BLOCKED_FILES = new Set(['agent-state.json', 'baseline.json', 'project.json', 'coding-projects.json']);

const LANG_BY_EXT = {
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'typescript', '.tsx': 'typescript', '.py': 'python', '.json': 'json',
  '.html': 'html', '.htm': 'html', '.css': 'css', '.scss': 'css', '.less': 'css',
  '.md': 'markdown', '.sh': 'shell', '.bat': 'batch', '.ps1': 'powershell',
  '.yml': 'yaml', '.yaml': 'yaml', '.xml': 'xml', '.svg': 'xml', '.sql': 'sql',
  '.go': 'go', '.rs': 'rust', '.java': 'java', '.c': 'c', '.cpp': 'cpp', '.h': 'c',
};

function ctx(opts) {
  return {
    fs, path,
    workspaceFn: (id) => codingWorkspace.tree(id),
    ...(opts || {}),
  };
}

/** 相对路径规范化：拒绝空/绝对/..；统一正斜杠；不做二次 decode（Express 已解码）。 */
function normalizeRel(rel) {
  let s = String(rel == null ? '' : rel).trim().replace(/\0/g, '');
  if (!s) return '';
  s = s.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s) || s.startsWith('//')) return null;
  const parts = [];
  for (const p of s.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') return null;
    parts.push(p);
  }
  return parts.join('/');
}

function isBlocked(rel) {
  const parts = String(rel).split('/');
  const dirs = parts.slice(0, -1);
  if (dirs.some((d) => d.startsWith('.') || BLOCKED_DIRS.has(d))) return true;
  const base = parts[parts.length - 1];
  if (!base || base.startsWith('.')) return true;
  return BLOCKED_FILES.has(base.toLowerCase());
}

function languageOf(rel) {
  return LANG_BY_EXT[path.extname(String(rel)).toLowerCase()] || 'text';
}

/**
 * 读取项目内单个文件（只读）。
 * @returns {ok, projectId, path, abs, size, language, binary, content?, totalLines?}
 */
function inspect(projectId, relPath, opts = {}) {
  const c = ctx(opts);
  const info = c.workspaceFn(projectId);
  if (!info || !info.root) return { ok: false, code: 404, reason: '编码项目不存在' };
  const rel = normalizeRel(relPath);
  if (rel === null) return { ok: false, code: 403, reason: '路径越界' };
  if (!rel) return { ok: false, code: 400, reason: '缺少文件路径' };
  if (isBlocked(rel)) return { ok: false, code: 403, reason: '该文件或目录不允许查看' };

  const root = c.path.resolve(info.root);
  const abs = c.path.resolve(root, rel);
  if (!codebase.isInside(abs, root)) return { ok: false, code: 403, reason: '路径越界' };

  let stat;
  try { stat = c.fs.statSync(abs); } catch (_) { return { ok: false, code: 404, reason: '文件不存在' }; }
  if (!stat.isFile()) return { ok: false, code: 400, reason: '不是文件' };

  const base = {
    ok: true, projectId: String(projectId), path: rel, abs,
    size: stat.size, language: languageOf(rel), stack: info.stack || '',
  };
  if (stat.size > MAX_TEXT_BYTES) {
    return { ...base, binary: true, totalLines: 0, reason: '文件较大，仅支持下载' };
  }
  let buf;
  try { buf = c.fs.readFileSync(abs); } catch (e) { return { ok: false, code: 500, reason: '读取失败：' + e.message }; }
  // 前 8KB 出现 NUL 视为二进制，避免把图片/字体当文本塞进 <pre>
  if (buf.slice(0, 8192).includes(0)) {
    return { ...base, binary: true, totalLines: 0, reason: '二进制文件，仅支持下载' };
  }
  const content = buf.toString('utf8');
  return { ...base, binary: false, content, totalLines: content.split('\n').length };
}

/**
 * 解析预览资源：空路径补 index.html；只放行白名单扩展名；同样做路径硬闸。
 */
function previewTarget(projectId, relPath, opts = {}) {
  const c = ctx(opts);
  const info = c.workspaceFn(projectId);
  if (!info || !info.root) return { ok: false, code: 404, reason: '编码项目不存在' };
  let rel = normalizeRel(relPath || '');
  if (rel === null) return { ok: false, code: 403, reason: '路径越界' };
  if (!rel || /\/$/.test(String(relPath || ''))) rel = rel ? rel + '/index.html' : 'index.html';
  if (isBlocked(rel)) return { ok: false, code: 403, reason: '该资源不允许预览' };
  const ext = c.path.extname(rel).toLowerCase();
  if (!PREVIEW_EXTS.has(ext)) return { ok: false, code: 403, reason: '不支持预览的资源类型：' + (ext || '无扩展名') };

  const root = c.path.resolve(info.root);
  const abs = c.path.resolve(root, rel);
  if (!codebase.isInside(abs, root)) return { ok: false, code: 403, reason: '路径越界' };
  return { ok: true, abs, path: rel, ext, root };
}

/** 从 /tree 结果里挑默认预览页：优先 index.html，其次入口里的 html，再退到第一个 html。 */
function choosePreviewEntry(tree, entry) {
  const list = Array.isArray(tree) ? tree : [];
  for (const p of ['index.html', 'index.htm']) if (list.includes(p)) return p;
  if (Array.isArray(entry)) {
    const hit = entry.find((p) => /\.html?$/i.test(p) && list.includes(p));
    if (hit) return hit;
  }
  const html = list.filter((p) => /\.html?$/i.test(p));
  return html.length ? html[0] : null;
}

module.exports = {
  inspect, previewTarget, choosePreviewEntry, normalizeRel, isBlocked, languageOf,
  PREVIEW_EXTS, BLOCKED_DIRS, BLOCKED_FILES, MAX_TEXT_BYTES,
};
