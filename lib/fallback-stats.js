'use strict';
/**
 * 兜底链触发统计（本地文件，不上报）
 * ---------------------------------------------------------------------------
 * 目的：弱模型为什么慢、为什么答错，过去只能靠猜。这里把「系统代查 / 接地重生成 /
 * composeFacts 兜底 / 上下文串台清理」等兜底的触发次数与耗时记到本地，用来判断：
 *   · 哪类兜底高频 → 该做规则直答或减少 rounds；
 *   · 哪类兜底从不触发 → 相关代码是死路径，不必再优化。
 *
 * 只记事件类型和问题长度，不记原始问题（用户数据不出本机）。
 * 文件：data/fallback-stats.json（滚动窗口，最多 500 条）
 */
const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const FILE = () => path.join(cfg.dataRoot(), 'fallback-stats.json');
const MAX = 500;
let cache = null;

function load() {
  if (cache) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    cache = Array.isArray(j.events) ? j.events.slice(-MAX) : [];
  } catch (_) {
    cache = [];
  }
  return cache;
}

function record(type, detail = {}) {
  try {
    const events = load();
    events.push({
      at: Date.now(),
      type: String(type || 'unknown').slice(0, 40),
      reason: String(detail.reason || '').slice(0, 80),
      qLen: Number(detail.qLen) || 0,
      ms: Number(detail.ms) || 0,
    });
    if (events.length > MAX) events.splice(0, events.length - MAX);
    cache = events;
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), JSON.stringify({ version: 1, events }, null, 1), 'utf8');
  } catch (e) {
    // 统计失败绝不能影响问答主链路
    console.warn('[fallback-stats] 记录失败:', e.message);
  }
}

function summary() {
  const events = load();
  const byType = {};
  for (const e of events) {
    const t = e.type;
    if (!byType[t]) byType[t] = { count: 0, totalMs: 0, lastAt: 0, reasons: {} };
    const row = byType[t];
    row.count += 1;
    row.totalMs += e.ms || 0;
    row.lastAt = Math.max(row.lastAt, e.at || 0);
    if (e.reason) row.reasons[e.reason] = (row.reasons[e.reason] || 0) + 1;
  }
  const types = Object.entries(byType)
    .map(([type, v]) => ({
      type,
      count: v.count,
      avgMs: v.count ? Math.round(v.totalMs / v.count) : 0,
      lastAt: v.lastAt,
      topReason: Object.entries(v.reasons).sort((a, b) => b[1] - a[1])[0] || null,
    }))
    .sort((a, b) => b.count - a.count);
  return { total: events.length, kept: MAX, types };
}

function clear() {
  cache = [];
  try {
    if (fs.existsSync(FILE())) fs.writeFileSync(FILE(), JSON.stringify({ version: 1, events: [] }), 'utf8');
  } catch (_) {}
  return true;
}

module.exports = { record, summary, clear };
