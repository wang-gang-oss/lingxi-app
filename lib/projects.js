'use strict';
// 项目（会话分组）持久化：data/projects.json
// 结构：{ version, list: [{ id, name, createdAt, kbGroupId? }] }
// 老用户没有这个文件 —— load() 返回空列表即可，不影响任何现有会话。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const DATA_DIR = cfg.dataRoot();
const FILE = path.join(DATA_DIR, 'projects.json');
let cache = null;

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function cleanName(name) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 40) || '未命名项目';
}

function load() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cache = { version: 1, list: Array.isArray(j.list) ? j.list.filter((p) => p && p.id) : [] };
    } else {
      cache = { version: 1, list: [] };
    }
  } catch (e) {
    console.error('[projects] 读取失败，重建:', e.message);
    cache = { version: 1, list: [] };
  }
  return cache;
}

function save() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[projects] 写入失败:', e.message);
  }
}

function list() {
  return load().list.slice();
}

function get(id) {
  return load().list.find((p) => p.id === id) || null;
}

function create(name, opts = {}) {
  const db = load();
  const p = {
    id: newId(),
    name: cleanName(name),
    createdAt: Date.now(),
  };
  if (opts.kbGroupId) p.kbGroupId = String(opts.kbGroupId);
  db.list.push(p);
  save();
  return p;
}

function rename(id, name) {
  const p = get(id);
  if (!p) return null;
  if (name !== undefined) p.name = cleanName(name);
  save();
  return p;
}

function setKbGroup(id, kbGroupId) {
  const p = get(id);
  if (!p) return null;
  if (kbGroupId) p.kbGroupId = String(kbGroupId);
  else delete p.kbGroupId;
  save();
  return p;
}

// 删除项目只删分组本身，会话解绑为「未分组」——绝不连带删会话
function remove(id) {
  const db = load();
  const i = db.list.findIndex((p) => p.id === id);
  if (i < 0) return false;
  db.list.splice(i, 1);
  save();
  return true;
}

function clear() {
  cache = { version: 1, list: [] };
  save();
}

module.exports = {
  list, get, create, rename, setKbGroup, remove, clear,
  _reset: () => { cache = null; },
};
