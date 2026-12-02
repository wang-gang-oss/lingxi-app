'use strict';
// 文档生成的「记忆」与「跨会话上下文」持久化：data/gen-memory.json
// - profile：用户写作偏好（组织/行业/读者/语气/额外要求）+ 上次使用的生成设置
// - history：历次生成记录（主题、类型、模板、大纲、摘要、下载信息），跨会话保留
// 生成时把 profile 与最近相关历史注入提示词，实现「记忆 + 上下文」。

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'gen-memory.json');
const MAX_HISTORY = 60;
const MAX_OUTLINE = 12;
const MAX_EXTRA = 300;

const str = (v, max) => String(v == null ? '' : v).replace(/\u0000/g, '').trim().slice(0, max);

const DEFAULT_PROFILE = {
  enabled: true,   // 记忆总开关：关闭后生成不参考偏好/历史
  org: '',
  industry: '',
  audience: '',
  tone: '',
  extra: '',
  docType: '',     // 上次使用的文档类型
  template: '',    // 上次使用的模板
  useAI: true,     // 上次是否用本地模型撰写
  updatedAt: 0,
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cache = {
        version: 1,
        profile: { ...DEFAULT_PROFILE, ...(j.profile || {}) },
        history: Array.isArray(j.history) ? j.history : [],
      };
    } else {
      cache = { version: 1, profile: { ...DEFAULT_PROFILE }, history: [] };
    }
  } catch (e) {
    console.error('[genmem] 读取记忆失败，重建:', e.message);
    cache = { version: 1, profile: { ...DEFAULT_PROFILE }, history: [] };
  }
  return cache;
}

let flushTimer = null;
function save(immediate = false) {
  const doWrite = () => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), 'utf8');
      fs.renameSync(tmp, FILE);
    } catch (e) {
      console.error('[genmem] 写入记忆失败:', e.message);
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

function getProfile() {
  return { ...load().profile };
}

function setProfile(patch = {}) {
  const db = load();
  const p = db.profile;
  const put = (k, max) => { if (patch[k] !== undefined) p[k] = str(patch[k], max); };
  put('org', 60);
  put('industry', 60);
  put('audience', 80);
  put('tone', 80);
  put('extra', MAX_EXTRA);
  put('docType', 12);
  put('template', 16);
  if (patch.enabled !== undefined) p.enabled = !!patch.enabled;
  if (patch.useAI !== undefined) p.useAI = !!patch.useAI;
  p.updatedAt = Date.now();
  save();
  return { ...p };
}

function listHistory() {
  return load().history.slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function addHistory(entry = {}) {
  const db = load();
  const theme = str(entry.theme, 200);
  if (!theme) return null;
  const docType = str(entry.docType, 12) || 'word';
  const outline = Array.isArray(entry.outline)
    ? entry.outline.map((s) => str(s, 40)).filter(Boolean).slice(0, MAX_OUTLINE)
    : [];
  const item = {
    id: entry.id || newId(),
    theme,
    docType,
    template: str(entry.template, 16) || 'business',
    outline,
    sectionCount: Number(entry.sectionCount) || outline.length || 0,
    file: str(entry.file, 200),
    ext: str(entry.ext, 10),
    downloadUrl: str(entry.downloadUrl, 400),
    engine: str(entry.engine, 20),
    refs: Number(entry.refs) || 0,
    gist: str(entry.gist, 200),
    createdAt: Number(entry.createdAt) || Date.now(),
  };
  // 同主题同类型视为同一次「再生成」：更新并置顶，避免重复堆积
  const i = db.history.findIndex((h) => h.theme === theme && h.docType === docType);
  if (i >= 0) {
    item.id = db.history[i].id;
    db.history.splice(i, 1);
  }
  db.history.unshift(item);
  if (db.history.length > MAX_HISTORY) db.history = db.history.slice(0, MAX_HISTORY);
  save();
  return item;
}

function removeHistory(id) {
  const db = load();
  const i = db.history.findIndex((h) => h.id === id);
  if (i < 0) return false;
  db.history.splice(i, 1);
  save(true);
  return true;
}

function clearHistory() {
  const db = load();
  db.history = [];
  save(true);
  return true;
}

function snapshot() {
  const db = load();
  const history = listHistory();
  return {
    profile: { ...db.profile },
    history,
    stats: {
      count: history.length,
      lastAt: history[0] ? history[0].createdAt : 0,
      enabled: db.profile.enabled !== false,
    },
  };
}

// 生成用的上下文：偏好块 + 最近相关文档块（跨会话）
// 返回 { profile, prefText, prior, priorText }，全部为空表示无记忆可用
function getContext({ theme = '', docType = null, limit = 3 } = {}) {
  const db = load();
  const p = db.profile;
  if (p.enabled === false) return { profile: null, prefText: '', prior: [], priorText: '' };

  const parts = [];
  if (p.org) parts.push(`所属组织：${p.org}`);
  if (p.industry) parts.push(`行业领域：${p.industry}`);
  if (p.audience) parts.push(`目标读者：${p.audience}`);
  if (p.tone) parts.push(`语气风格：${p.tone}`);
  if (p.extra) parts.push(`其他要求：${p.extra}`);
  const prefText = parts.join('；');

  // 相关历史：同类型 + 主题重叠优先，其次最近
  const scored = db.history.map((h) => {
    let s = docType && h.docType === docType ? 10 : 0;
    s += overlap(theme, h.theme);
    return { h, s };
  });
  scored.sort((a, b) => b.s - a.s || (b.h.createdAt || 0) - (a.h.createdAt || 0));
  const prior = scored.slice(0, limit).map((x) => x.h);

  const priorText = prior
    .map((h, i) => {
      const kind = h.docType === 'ppt' ? '演示文稿' : h.docType === 'excel' ? '数据表' : '文档';
      const outline = (h.outline || []).slice(0, 6).join('；');
      const gist = h.gist ? `摘要：${h.gist}` : '';
      return `[既往${i + 1}]《${h.theme}》（${kind}${outline ? `，结构：${outline}` : ''}）${gist}`;
    })
    .join('\n')
    .slice(0, 900);

  return { profile: p, prefText, prior, priorText };
}

// 主题词重叠数（中文按二元组粗略比对），用于挑出更相关的既往文档
function overlap(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s || !t) return 0;
  let n = 0;
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    if (g.trim().length === 2 && t.includes(g)) n++;
  }
  return Math.min(n, 5);
}

module.exports = {
  getProfile,
  setProfile,
  listHistory,
  addHistory,
  removeHistory,
  clearHistory,
  snapshot,
  getContext,
};
