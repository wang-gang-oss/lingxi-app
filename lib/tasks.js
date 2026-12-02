'use strict';
// 定时任务持久化：data/tasks.json
// 结构：{ version, list: [{ id, name, prompt, type, value, enabled, projectId,
//                          lastRunAt, nextRunAt, createdAt }] }
// type: 'daily'（每天 HH:MM）/ 'interval'（每 N 分钟）
// 到点由 server 的调度器调用 runDue() 取回到期任务，生成答案后落库并回写 lastRunAt。

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const DATA_DIR = cfg.dataRoot();
const FILE = path.join(DATA_DIR, 'tasks.json');
let cache = null;

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function load() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cache = { version: 1, list: Array.isArray(j.list) ? j.list.filter((t) => t && t.id) : [] };
    } else {
      cache = { version: 1, list: [] };
    }
  } catch (e) {
    console.error('[tasks] 读取失败，重建:', e.message);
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
    console.error('[tasks] 写入失败:', e.message);
  }
}

function list() {
  return load().list.slice();
}

function get(id) {
  return load().list.find((t) => t.id === id) || null;
}

// 计算下一次运行时间（毫秒时间戳）
function nextRunAt(task, from = Date.now()) {
  const d = new Date(from);
  if (task.type === 'interval') {
    const mins = Math.max(1, Math.min(10080, Number(task.value) || 60));
    return from + mins * 60 * 1000;
  }
  // daily: 'HH:MM'
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(task.value || ''));
  const hh = m ? Math.min(23, Number(m[1])) : 9;
  const mm = m ? Math.min(59, Number(m[2])) : 0;
  const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0);
  if (next.getTime() <= from) next.setDate(next.getDate() + 1);
  return next.getTime();
}

function normalize(patch, existing) {
  const t = existing || {};
  const type = patch.type === 'interval' ? 'interval' : 'daily';
  let value;
  if (type === 'interval') {
    const n = Number(patch.value);
    value = String(Math.max(1, Math.min(10080, Number.isFinite(n) ? Math.round(n) : 60)));
  } else {
    const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(patch.value || ''));
    value = m ? `${String(Math.min(23, Number(m[1]))).padStart(2, '0')}:${String(Math.min(59, Number(m[2]))).padStart(2, '0')}` : '09:00';
  }
  const now = Date.now();
  return {
    id: t.id || newId(),
    name: String(patch.name || t.name || '定时任务').replace(/\s+/g, ' ').trim().slice(0, 60),
    prompt: String(patch.prompt || t.prompt || '').slice(0, 2000),
    type,
    value,
    enabled: patch.enabled === undefined ? (t.enabled !== false) : !!patch.enabled,
    projectId: patch.projectId !== undefined ? String(patch.projectId || '') : (t.projectId || ''),
    lastRunAt: t.lastRunAt || 0,
    nextRunAt: t.nextRunAt || nextRunAt({ type, value }, now),
    createdAt: t.createdAt || now,
  };
}

function create(patch) {
  const db = load();
  const t = normalize(patch || {});
  db.list.push(t);
  save();
  return t;
}

function update(id, patch) {
  const db = load();
  const i = db.list.findIndex((t) => t.id === id);
  if (i < 0) return null;
  const old = db.list[i];
  const merged = normalize(patch || {}, old);
  // 调度规则变了就重算下一次；否则沿用旧值，避免编辑名字把倒计时重置
  const scheduleChanged = (patch && (patch.type !== undefined || patch.value !== undefined));
  merged.nextRunAt = scheduleChanged ? nextRunAt(merged) : old.nextRunAt;
  db.list[i] = merged;
  save();
  return merged;
}

function remove(id) {
  const db = load();
  const i = db.list.findIndex((t) => t.id === id);
  if (i < 0) return false;
  db.list.splice(i, 1);
  save();
  return true;
}

function setEnabled(id, enabled) {
  return update(id, { enabled: !!enabled });
}

// 取出所有到期任务（含启用的），并把 nextRunAt 推进到下一周期。
// 先推进再返回，避免调度器卡顿时同一任务被重复触发。
function takeDue(now = Date.now()) {
  const db = load();
  const due = [];
  for (const t of db.list) {
    if (!t.enabled) continue;
    if (!t.nextRunAt || t.nextRunAt <= now) {
      due.push({ ...t });
      t.nextRunAt = nextRunAt(t, now);
    }
  }
  if (due.length) save();
  return due;
}

// 任务执行完成后回写运行时间（不影响已推进的 nextRunAt）
function markRun(id, at = Date.now()) {
  const t = get(id);
  if (!t) return null;
  t.lastRunAt = at;
  save();
  return t;
}

function clear() {
  cache = { version: 1, list: [] };
  save();
}

module.exports = {
  list, get, create, update, remove, setEnabled, takeDue, markRun, nextRunAt, clear,
  _reset: () => { cache = null; },
};
