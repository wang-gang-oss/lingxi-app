'use strict';
/**
 * 编码项目工作区（批次 2 · 建地基）
 * ---------------------------------------------------------------------------
 * 管理 data/coding/ 下的编码项目索引与目录骨架。每一个编码项目独占一个
 * data/coding/<id>/workspace/ 作为代码根目录，这是该项目「唯一可写区」。
 *
 * 设计约束：
 *   · 现有 data/projects.json 是「会话分组」，本模块的 coding-projects.json 是「编码项目索引」，
 *     两者用 project.json 里的 projectId 关联，互不改动对方文件（零侵入）。
 *   · 所有路径基于 config.dataRoot()（桌面壳下指向用户数据目录，符合数据本地化）。
 *   · workspaceRoot 的计算与 mode-router.workspaceRootFor 一致，路径硬闸才有同一锚点。
 *
 * 外部既有目录的导入/基线/回滚在批次 4 的 existing-project.js 里做；本模块只管内部项目 CRUD。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config');

const INDEX_FILE = () => path.join(cfg.dataRoot(), 'coding', 'coding-projects.json');
const CODE_BASE = () => path.join(cfg.dataRoot(), 'coding');

function newId() {
  return 'c' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

function readIndex() {
  try {
    const j = JSON.parse(fs.readFileSync(INDEX_FILE(), 'utf8'));
    return Array.isArray(j.projects) ? j.projects : [];
  } catch (_) { return []; }
}

function writeIndex(list) {
  const f = INDEX_FILE();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ version: 1, projects: list }, null, 2), 'utf8');
}

function projectDir(id) { return path.join(CODE_BASE(), String(id)); }
function projectFile(id) { return path.join(projectDir(id), 'project.json'); }
function workspaceOf(id) { return path.join(projectDir(id), 'workspace'); }

/** 校验 id 安全：只允许字母数字下划线短横线，挡路径穿越。 */
function safeId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/** 列出所有编码项目（摘要，不含大字段）。 */
function list() {
  return readIndex().map((p) => ({
    id: p.id, name: p.name, stack: p.stack || '',
    createdAt: p.createdAt, updatedAt: p.updatedAt,
    source: p.source || 'generated',
  }));
}

/** 取单个项目配置。找不到返回 null（不抛）。 */
function get(id) {
  if (!safeId(id)) return null;
  const idx = readIndex().find((p) => p.id === id);
  if (!idx) return null;
  try { return JSON.parse(fs.readFileSync(projectFile(id), 'utf8')); } catch (_) { return idx; }
}

/** 创建项目：建索引条目 + project.json + workspace/ 骨架。 */
function create(opts = {}) {
  const id = newId();
  const now = Date.now();
  const proj = {
    id,
    name: String(opts.name || '未命名项目').slice(0, 80),
    createdAt: now,
    updatedAt: now,
    stack: String(opts.stack || 'node').slice(0, 40),
    workspaceDir: 'workspace',
    buildCmd: opts.buildCmd || '',
    testCmd: opts.testCmd || '',
    startCmd: opts.startCmd || '',
    allowedDirs: [],
    projectId: opts.projectId || '',
    source: 'generated',
  };
  const dir = projectDir(id);
  fs.mkdirSync(workspaceOf(id), { recursive: true });
  fs.mkdirSync(path.join(dir, 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(projectFile(id), JSON.stringify(proj, null, 2), 'utf8');
  const list = readIndex();
  list.push({ id, name: proj.name, stack: proj.stack, createdAt: now, updatedAt: now, source: proj.source });
  writeIndex(list);
  return proj;
}

/** 更新项目配置（仅白名单字段），同步索引摘要。 */
function update(id, patch = {}) {
  if (!safeId(id)) return null;
  const proj = get(id);
  if (!proj) return null;
  const allowed = ['name', 'stack', 'buildCmd', 'testCmd', 'startCmd', 'projectId'];
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, k)) proj[k] = patch[k];
  }
  proj.updatedAt = Date.now();
  fs.writeFileSync(projectFile(id), JSON.stringify(proj, null, 2), 'utf8');
  const list = readIndex().map((p) => p.id === id
    ? { ...p, name: proj.name, stack: proj.stack, updatedAt: proj.updatedAt }
    : p);
  writeIndex(list);
  return proj;
}

/**
 * 删除编码项目：只删索引条目 + 归档目录（改名留痕），不动 data/projects.json 会话。
 * 归档而非直接删，避免误删后无法恢复；归档目录以 .archived- 前缀留在 coding/ 下。
 */
function remove(id) {
  if (!safeId(id)) return { ok: false, reason: '非法项目 id' };
  const list = readIndex();
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return { ok: false, reason: '项目不存在' };
  writeIndex(next);
  const dir = projectDir(id);
  try {
    if (fs.existsSync(dir)) fs.renameSync(dir, path.join(CODE_BASE(), `.archived-${id}-${Date.now()}`));
  } catch (_) {}
  return { ok: true };
}

/** 代码地图入口路径（批次 2 的 codebase 会用它）。 */
function tree(id) {
  const proj = get(id);
  if (!proj) return null;
  return { id, root: workspaceOf(id), stack: proj.stack };
}

/** 写项目元数据字段（source/originPath/lastBaseline/baselineTest/importedAt 等），供导入/基线流程用。 */
function patchMeta(id, fields = {}) {
  if (!safeId(id)) return null;
  const proj = get(id);
  if (!proj) return null;
  const allowed = ['source', 'originPath', 'lastBaseline', 'baselineTest', 'importedAt', 'allowedDirs'];
  for (const k of allowed) {
    if (Object.prototype.hasOwnProperty.call(fields, k)) proj[k] = fields[k];
  }
  proj.updatedAt = Date.now();
  fs.writeFileSync(projectFile(id), JSON.stringify(proj, null, 2), 'utf8');
  return proj;
}

module.exports = {
  list, get, create, update, patchMeta, remove, tree,
  workspaceOf, projectDir, projectFile, safeId,
  INDEX_FILE, CODE_BASE,
};
