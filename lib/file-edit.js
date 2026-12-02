'use strict';
/**
 * 结构化文件编辑（批次 2 · 建地基）
 * ---------------------------------------------------------------------------
 * 不让模型整文件重写——只接受精确的结构化操作：
 *   edit(old,new) / insert_at(line,text) / create / delete / rename。
 *
 * 硬约束：
 *   · 一批编辑「原子提交」：全部成功或全部回滚；写前把原文件存 snapshots/<ts>/。
 *   · 精确替换失败（old 找不到或不唯一）→ 结构化报错让模型重试，绝不静默跳过。
 *   · 路径白名单 + path.resolve 前缀校验，挡 ../ 穿越。
 *   · 返回 unified Diff 供 SSE code_edit 帧与前端逐条审阅。
 *
 * 本模块只落盘到给定的 workspaceRoot，不判断权限——调用方必须先用 mode-router.assertAllowed
 * 做过二次校验（写操作还会排除灵犀自身目录）。
 */

const fs = require('fs');
const path = require('path');

function isInside(child, parent) {
  if (!child || !parent) return false;
  const lower = process.platform === 'win32' ? (x) => String(x).toLowerCase() : (x) => String(x);
  const c = path.resolve(lower(child));
  const p = path.resolve(lower(parent));
  return c === p || c.startsWith(p + path.sep);
}

function resolveIn(root, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return { ok: false, reason: '非法相对路径' };
  const full = path.resolve(root, rel);
  if (!isInside(full, root)) return { ok: false, reason: `路径越界：${rel}` };
  return { ok: true, full };
}

function readText(full) {
  try { return fs.readFileSync(full, 'utf8'); } catch (e) { return { err: e.message }; }
}

/** 极简 unified diff（逐行 LCS 的退化版：按块对比）。够前端展示与审阅，不追求 git 级精确。 */
function makeDiff(rel, before, after) {
  const bl = before == null ? [] : String(before).split('\n');
  const al = after == null ? [] : String(after).split('\n');
  const head = `--- a/${rel}\n+++ b/${rel}`;
  // 找首个与末个差异行，夹成一个 hunk（对小改动足够）
  let first = 0;
  while (first < bl.length && first < al.length && bl[first] === al[first]) first++;
  let bEnd = bl.length, aEnd = al.length;
  while (bEnd > first && aEnd > first && bl[bEnd - 1] === al[aEnd - 1]) { bEnd--; aEnd--; }
  const start = Math.max(1, first + 1);
  const bCount = Math.max(1, bEnd - first);
  const aCount = Math.max(1, aEnd - first);
  const lines = [`@@ -${start},${bCount} +${start},${aCount} @@`];
  for (let i = first; i < bEnd; i++) lines.push('-' + bl[i]);
  for (let i = first; i < aEnd; i++) lines.push('+' + al[i]);
  return head + '\n' + lines.join('\n');
}

/**
 * 原子执行一批编辑。
 * @param {string} root workspaceRoot
 * @param {Array} edits [{op:'edit',path,old,new}|{op:'insert',path,line,text}|{op:'create',path,content}|{op:'delete',path}|{op:'rename',from,to}]
 * @returns {{ok, applied, diff, snapshot, reason?, error?}}
 */
function apply(root, edits) {
  const abs = path.resolve(root);
  if (!Array.isArray(edits) || !edits.length) return { ok: false, reason: '编辑列表为空' };

  // ---- 阶段 1：全部预览校验，任何一步失败都不落盘 ----
  // vfs：批内「虚拟文件系统」——rel → 内容字符串 或 null(已删)。让同批次后一步能读到前一步的写入
  // （如先 create 再 insert），而不必先落盘，从而保持原子性。
  const plan = [];
  const vfs = new Map();
  const readVirtual = (rel, full) => {
    if (vfs.has(rel)) return vfs.get(rel);
    if (!fs.existsSync(full)) return null;
    return readText(full);
  };
  for (const ed of edits) {
    const rel = ed.path || ed.from;
    const r = resolveIn(abs, rel);
    if (!r.ok) return { ok: false, reason: r.reason, error: { op: ed.op, path: rel } };
    if (ed.op === 'rename') {
      const rt = resolveIn(abs, ed.to);
      if (!rt.ok) return { ok: false, reason: rt.reason, error: { op: ed.op, path: ed.to } };
    }
    // 允许同路径连续操作（create→insert、edit→edit 等流水线），由 vfs 串联前后结果；
    // 真正的冲突（重复 create 同一文件）由各操作的 before 检查拦截。

    const before = readVirtual(rel, r.full);
    if (before && typeof before !== 'string') {
      return { ok: false, reason: before.err || '读取文件失败', error: { op: ed.op, path: rel } };
    }
    let after;
    switch (ed.op) {
      case 'edit': {
        if (before == null) return { ok: false, reason: `文件不存在：${rel}`, error: { op: ed.op, path: rel } };
        const occ = before.split(ed.old).length - 1;
        if (occ === 0) return { ok: false, reason: `old 段未找到：${rel}`, error: { op: ed.op, path: rel, kind: 'old_not_found' } };
        if (occ > 1) return { ok: false, reason: `old 段不唯一（${occ} 处）：${rel}`, error: { op: ed.op, path: rel, kind: 'old_ambiguous' } };
        after = before.replace(ed.old, ed.new);
        break;
      }
      case 'insert': {
        if (before == null) return { ok: false, reason: `文件不存在：${rel}`, error: { op: ed.op, path: rel } };
        const lines = before.split('\n');
        const at = Math.max(0, Math.min(lines.length, (Number(ed.line) || 1) - 1));
        lines.splice(at, 0, String(ed.text ?? ''));
        after = lines.join('\n');
        break;
      }
      case 'create': {
        if (before != null) return { ok: false, reason: `文件已存在：${rel}`, error: { op: ed.op, path: rel } };
        after = String(ed.content ?? '');
        break;
      }
      case 'delete': {
        if (before == null) return { ok: false, reason: `文件不存在：${rel}`, error: { op: ed.op, path: rel } };
        after = null;
        break;
      }
      case 'rename': {
        if (before == null) return { ok: false, reason: `源文件不存在：${rel}`, error: { op: ed.op, path: rel } };
        const rt = resolveIn(abs, ed.to);
        const toRel = ed.to;
        const toBefore = readVirtual(toRel, rt.full);
        if (toBefore != null) return { ok: false, reason: `目标已存在：${ed.to}`, error: { op: ed.op, path: ed.to } };
        after = before;                 // 内容随 rename 走
        vfs.set(toRel, before);         // 目标路径现在是源内容
        break;
      }
      default:
        return { ok: false, reason: `未知操作：${ed.op}`, error: { op: ed.op, path: rel } };
    }
    vfs.set(rel, after);
    plan.push({ ed, rel, full: r.full, before, after, to: ed.op === 'rename' ? resolveIn(abs, ed.to).full : null });
  }

  // ---- 阶段 2：写前快照 ----
  const ts = Date.now();
  const snapDir = path.join(abs, '.lingxi-snapshots', String(ts));
  try {
    fs.mkdirSync(snapDir, { recursive: true });
    for (const step of plan) {
      if (step.before == null) continue;
      const snapFile = path.join(snapDir, step.rel.replace(/[\\/]/g, '__'));
      fs.writeFileSync(snapFile, step.before, 'utf8');
    }
  } catch (e) {
    return { ok: false, reason: '创建快照失败：' + e.message, snapshot: null };
  }

  // ---- 阶段 3：落盘；任一失败则回滚已写入的 ----
  const written = [];
  try {
    for (const step of plan) {
      if (step.ed.op === 'rename') {
        fs.mkdirSync(path.dirname(step.to), { recursive: true });
        fs.renameSync(step.full, step.to);
        written.push({ kind: 'rename', from: step.full, to: step.to });
      } else if (step.after == null) {
        fs.unlinkSync(step.full);
        written.push({ kind: 'delete', full: step.full, before: step.before });
      } else {
        fs.mkdirSync(path.dirname(step.full), { recursive: true });
        fs.writeFileSync(step.full, step.after, 'utf8');
        written.push({ kind: 'write', full: step.full, before: step.before });
      }
    }
  } catch (e) {
    // 回滚：逆序恢复
    for (const w of written.reverse()) {
      try {
        if (w.kind === 'rename') fs.renameSync(w.to, w.from);
        else if (w.kind === 'delete' && w.before != null) fs.writeFileSync(w.full, w.before, 'utf8');
        else if (w.kind === 'write') {
          if (w.before == null) fs.unlinkSync(w.full); else fs.writeFileSync(w.full, w.before, 'utf8');
        }
      } catch (_) {}
    }
    return { ok: false, reason: '落盘失败已回滚：' + e.message, snapshot: snapDir };
  }

  const diff = plan.map((s) => makeDiff(s.rel, s.before, s.after)).join('\n');
  return {
    ok: true,
    applied: plan.map((s) => ({ op: s.ed.op, path: s.rel })),
    diff,
    snapshot: snapDir,
  };
}

/** 从快照恢复（供回滚/自修复用）。 */
function restoreFromSnapshot(root, snapDir) {
  const abs = path.resolve(root);
  const snapAbs = path.resolve(snapDir);
  if (!isInside(snapAbs, abs)) return { ok: false, reason: '快照路径越界' };
  let files;
  try { files = fs.readdirSync(snapAbs); } catch (e) { return { ok: false, reason: e.message }; }
  for (const name of files) {
    const rel = name.replace(/__/g, path.sep); // 快照文件名把分隔符替换成 __
    const r = resolveIn(abs, rel);
    if (!r.ok) continue;
    fs.mkdirSync(path.dirname(r.full), { recursive: true });
    fs.writeFileSync(r.full, fs.readFileSync(path.join(snapAbs, name)), 'utf8');
  }
  return { ok: true, restored: files.length };
}

module.exports = { apply, makeDiff, restoreFromSnapshot, isInside, resolveIn };
