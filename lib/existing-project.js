'use strict';
/**
 * 读取已有项目护栏（批次 4）—— 复制副本 + 基线快照 + 基线测试 + 一键回滚
 * ---------------------------------------------------------------------------
 * 职责：把「灵犀以前生成的项目」和「用户本机既有项目」接进编码 Agent，作为与
 * 「从零生成」并列的一等路径。核心护栏：先留退路，再动手改；随时能一键回滚。
 *
 * 写回策略（11-19 用户拍板第 12 项）：**默认复制副本再改，用户原目录绝不被碰**。
 *   · 外部目录导入 → 复制到 data/coding/<id>/workspace/，原路径只读；
 *   · 副本天然落在 mode-router 的 workspaceRoot 内，受路径硬闸与二次校验约束；
 *   · 项目配置记 source='imported' + originPath，改动与回滚都只发生在副本。
 *
 * 基线护栏：
 *   · 改前整目录快照 + sha256 文件哈希清单 → 回滚锚点；
 *   · 基线测试跑一次现有测试，记「原本绿/原本红」，区分历史遗留与本次回归（批次5补齐四层）；
 *   · 一键回滚：完整恢复到基线（含删除基线后新增的文件），不把项目留在半坏状态。
 *
 * 依赖注入：fs / path / dataRootFn / runner / now / audit 均可替换，单测不真复制大目录、
 * 不真跑测试。本模块不直接 require mode-router，写权限由调用方（server）二次校验后
 * 通过 opts.verdict 传入；这里再做一道 defense-in-depth 的 freedom 检查。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

let auditSink = null;
function setAuditSink(fn) { auditSink = typeof fn === 'function' ? fn : null; }
function audit(event) { if (auditSink) { try { auditSink(event); } catch (_) {} } }

const DEFAULTS = {
  fs: fs,
  path: path,
  dataRootFn: () => cfg.dataRoot(),
  // runner(cmd, args, opts) -> { ok, exitCode, stdout, stderr }；默认不执行，交调用方注入
  runner: null,
  now: () => Date.now(),
};
function ctx(opts) { return { ...DEFAULTS, ...(opts || {}) }; }

function cryptoSha(buf) { return require('crypto').createHash('sha256').update(buf).digest('hex'); }

function codingRoot(c) { c = ctx(c); return c.path.join(c.dataRootFn(), 'coding'); }
function projectDir(c, id) { c = ctx(c); return c.path.join(codingRoot(c), String(id)); }
function workspaceOf(c, id) { c = ctx(c); return c.path.join(projectDir(c, id), 'workspace'); }

// ---------------------------------------------------------------------------
// 路径安全：目标必须在 workspace 内（防越界读/写/回滚）
// ---------------------------------------------------------------------------
function isInside(c, child, parent) {
  if (!child || !parent) return false;
  const fsp = c.fs;
  const resolve = (p) => fsp.realpathSync && fsp.existsSync(p) ? fsp.realpathSync(p) : c.path.resolve(p);
  let cc, pp;
  try { cc = resolve(child); } catch (_) { cc = c.path.resolve(child); }
  try { pp = resolve(parent); } catch (_) { pp = c.path.resolve(parent); }
  const norm = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
  cc = norm(cc); pp = norm(pp);
  return cc === pp || cc.startsWith(pp + c.path.sep);
}

// ---------------------------------------------------------------------------
// 配置反推：从 package.json / requirements.txt / pyproject.toml / go.mod 推导
// ---------------------------------------------------------------------------
function detectStack(c, root) {
  c = ctx(c);
  const F = c.fs, P = c.path;
  const out = { stack: 'node', buildCmd: '', testCmd: '', startCmd: '' };
  try {
    const pj = JSON.parse(F.readFileSync(P.join(root, 'package.json'), 'utf8'));
    const scripts = (pj && pj.scripts) || {};
    out.stack = 'node';
    out.testCmd = scripts.test ? 'npm test' : '';
    out.buildCmd = scripts.build ? 'npm run build' : '';
    out.startCmd = scripts.start ? 'npm start' : (scripts.dev ? 'npm run dev' : '');
    return out;
  } catch (_) {}
  const has = (f) => { try { return F.existsSync(P.join(root, f)); } catch (_) { return false; } };
  if (has('requirements.txt') || has('pyproject.toml') || has('setup.py')) {
    return { stack: 'python', buildCmd: '', testCmd: 'pytest', startCmd: '' };
  }
  if (has('go.mod')) return { stack: 'go', buildCmd: 'go build ./...', testCmd: 'go test ./...', startCmd: 'go run .' };
  if (has('Cargo.toml')) return { stack: 'rust', buildCmd: 'cargo build', testCmd: 'cargo test', startCmd: 'cargo run' };
  return out;
}

// ---------------------------------------------------------------------------
// 目录复制（原目录只读）：把 src 递归复制到 dst，忽略指定的重目录
// ---------------------------------------------------------------------------
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__', '.lingxi-snapshots']);
function copyDir(c, src, dst) {
  const F = c.fs, P = c.path;
  let copied = 0;
  F.mkdirSync(dst, { recursive: true });
  const walk = (from, to) => {
    F.mkdirSync(to, { recursive: true });
    for (const ent of F.readdirSync(from, { withFileTypes: true })) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      const sf = P.join(from, ent.name), df = P.join(to, ent.name);
      if (ent.isDirectory()) walk(sf, df);
      else if (ent.isFile()) { F.copyFileSync(sf, df); copied++; }
    }
  };
  walk(src, dst);
  return copied;
}

// ---------------------------------------------------------------------------
// 基线快照：把 workspace 整目录拷到 snapshots/baseline-<ts>/ + sha256 清单
// ---------------------------------------------------------------------------
function listFiles(c, root, base, out) {
  const F = c.fs, P = c.path;
  base = base || root; out = out || [];
  let ents;
  try { ents = F.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const ent of ents) {
    if (IGNORE_DIRS.has(ent.name)) continue;
    const full = P.join(root, ent.name);
    if (ent.isDirectory()) listFiles(c, full, base, out);
    else if (ent.isFile()) out.push(P.relative(base, full).split(P.sep).join('/'));
  }
  return out;
}

function makeSnapshot(c, id, opts) {
  const o = opts || {};
  const ws = workspaceOf(c, id);
  if (!c.fs.existsSync(ws)) return { ok: false, reason: '项目工作区不存在：' + ws };
  const ts = o.ts || c.now();
  const snapDir = c.path.join(projectDir(c, id), 'snapshots', `baseline-${ts}`);
  c.fs.mkdirSync(snapDir, { recursive: true });
  const rels = listFiles(c, ws, ws, []);
  const fileHashes = {};
  for (const rel of rels) {
    const full = c.path.join(ws, ...rel.split('/'));
    const buf = c.fs.readFileSync(full);
    fileHashes[rel] = cryptoSha(buf);
    const dest = c.path.join(snapDir, ...rel.split('/'));
    c.fs.mkdirSync(c.path.dirname(dest), { recursive: true });
    c.fs.writeFileSync(dest, buf);
  }
  const snapshot = { createdAt: ts, dir: snapDir, fileHashes, fileCount: rels.length };
  writeJson(c, c.path.join(snapDir, 'baseline-meta.json'), snapshot);
  audit({ type: 'baseline_created', projectId: id, snapshot: snapDir, fileCount: rels.length });
  return { ok: true, snapshot };
}

// ---------------------------------------------------------------------------
// 基线测试：注入 runner 跑一次现有测试，记「原本绿/原本红」（执行骨架，批次5补四层）
// ---------------------------------------------------------------------------
async function runBaselineTest(c, id, testCmd, opts) {
  const o = opts || {};
  if (!testCmd) return { ok: true, skipped: true, reason: '项目未配置 testCmd，跳过基线测试' };
  if (!c.runner) return { ok: false, reason: '未注入测试执行器（runner），无法跑基线测试' };
  const ts = o.ts || c.now();
  const ws = workspaceOf(c, id);
  const [cmd, ...args] = String(testCmd).split(/\s+/);
  let res;
  try {
    res = await c.runner(cmd, args, { cwd: ws, projectId: id });
  } catch (e) {
    res = { ok: false, exitCode: -1, stdout: '', stderr: String(e && e.message || e) };
  }
  // 骨架：整体按 exitCode 记基线；批次5的 verifier 会替换为逐用例解析（区分原本红的用例）。
  const report = {
    createdAt: ts, projectId: id, testCmd,
    ok: !!res.ok, exitCode: res.exitCode,
    stdout: String(res.stdout || '').slice(-8000),
    stderr: String(res.stderr || '').slice(-8000),
    // 批次5补齐：passing[] / failingBefore[] 逐用例清单
    passing: [], failingBefore: res.ok ? [] : ['<suite>'],
  };
  const testFile = c.path.join(projectDir(c, id), 'tests', `baseline-${ts}.json`);
  writeJson(c, testFile, report);
  audit({ type: 'baseline_test', projectId: id, ok: report.ok, exitCode: report.exitCode });
  return { ok: true, report, testFile };
}

// ---------------------------------------------------------------------------
// 一键回滚：完整恢复到某基线快照（覆盖 + 删除基线后新增的文件）
// ---------------------------------------------------------------------------
function rollback(id, opts) {
  const c = ctx(opts);
  const o = opts || {};
  // defense-in-depth：readonly 下禁止回滚（写操作）
  if (o.freedom === 'readonly') return { ok: false, reason: '「仅预览」模式禁止回滚（无副作用）' };
  const projDir = projectDir(c, id);
  const ws = workspaceOf(c, id);
  let snapshotDir = o.snapshotDir;
  if (!snapshotDir) {
    const meta = readJson(c, c.path.join(projDir, 'baseline.json'));
    if (!meta) return { ok: false, reason: '没有可用的基线快照' };
    snapshotDir = meta.snapshot || meta.dir;
    if (!snapshotDir) return { ok: false, reason: '没有可用的基线快照' };
  }
  if (!isInside(c, snapshotDir, projDir)) return { ok: false, reason: '快照路径越界' };
  if (!c.fs.existsSync(snapshotDir)) return { ok: false, reason: '基线快照不存在：' + snapshotDir };

  const meta = readJson(c, c.path.join(snapshotDir, 'baseline-meta.json')) || {};
  const baselineRels = Object.keys(meta.fileHashes || {});
  const before = listFiles(c, ws, ws, []);
  // 删除基线之后新增的文件（不在基线哈希清单里的）
  let removed = 0;
  for (const rel of before) {
    if (!baselineRels.includes(rel)) {
      const full = c.path.join(ws, ...rel.split('/'));
      try { c.fs.unlinkSync(full); removed++; } catch (_) {}
    }
  }
  // 覆盖恢复基线文件
  let restored = 0;
  for (const rel of baselineRels) {
    const src = c.path.join(snapshotDir, ...rel.split('/'));
    const dst = c.path.join(ws, ...rel.split('/'));
    if (!c.fs.existsSync(src)) continue;
    if (!isInside(c, dst, ws)) continue;
    c.fs.mkdirSync(c.path.dirname(dst), { recursive: true });
    c.fs.copyFileSync(src, dst);
    restored++;
  }
  // 清理空目录（基线后新增的目录）
  pruneEmptyDirs(c, ws, new Set(baselineRels.map((r) => r.split('/')[0])));
  const result = { ok: true, restored, removed, snapshotDir };
  audit({ type: 'rollback', projectId: id, restored, removed, snapshotDir });
  return result;
}

function pruneEmptyDirs(c, root, keepTop) {
  const F = c.fs, P = c.path;
  let ents;
  try { ents = F.readdirSync(root, { withFileTypes: true }); } catch (_) { return; }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const full = P.join(root, ent.name);
    // 只清理基线里完全没有的顶层目录分支
    pruneEmptyDirs(c, full, keepTop);
    try { if (F.readdirSync(full).length === 0) F.rmdirSync(full); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// 影响范围：用 codeMap 的符号/文件定位需求相关文件（骨架，批次5接 coding-planner 增强）
// ---------------------------------------------------------------------------
function analyzeImpact(c, id, taskSpec) {
  c = ctx(c);
  const codeMap = readJson(c, c.path.join(workspaceOf(c, id), '.lingxi-index.json'));
  const hints = ((taskSpec && taskSpec.targets) || []).map((s) => String(s));
  const files = new Set();
  const symbols = new Set();
  if (codeMap) {
    for (const t of hints) {
      for (const f of (codeMap.files || [])) {
        if (f.path && (f.path.includes(t) || String(f.symbols || '').includes(t))) {
          files.add(f.path);
        }
      }
      for (const s of (codeMap.symbols || [])) {
        if (s.name === t) { symbols.add(s.name); if (s.file) files.add(s.file); }
      }
    }
  }
  return { files: [...files], symbols: [...symbols], risk: hints.length === 0 ? 'unclear' : 'scoped' };
}

// ---------------------------------------------------------------------------
// 顶层 API
// ---------------------------------------------------------------------------
function writeJson(c, file, obj) {
  c.fs.mkdirSync(c.path.dirname(file), { recursive: true });
  c.fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}
function readJson(c, file) { try { return JSON.parse(c.fs.readFileSync(file, 'utf8')); } catch (_) { return null; } }

/**
 * 导入外部目录为副本。opts.workspaceId 由调用方先 coding-workspace.create() 生成。
 * @returns {{ok, projectId?, workspace?, copied?, reason?}}
 */
function importCopy(sourcePath, workspaceId, opts) {
  const c = ctx(opts);
  const o = opts || {};
  if (o.freedom === 'readonly') return { ok: false, reason: '「仅预览」模式禁止导入（无副作用）' };
  if (!sourcePath || !c.fs.existsSync(sourcePath)) return { ok: false, reason: '源目录不存在：' + sourcePath };
  let stat;
  try { stat = c.fs.statSync(sourcePath); } catch (_) { return { ok: false, reason: '无法读取源目录' }; }
  if (!stat.isDirectory()) return { ok: false, reason: '源路径不是目录' };
  const ws = workspaceOf(c, workspaceId);
  const realWs = c.path.resolve(ws);
  const realSrc = c.path.resolve(sourcePath);
  // 拒绝把项目自己导入自己（副本目录 ⊆ 源目录或反之），避免无限递归复制
  if (realSrc === realWs || realSrc.startsWith(realWs + c.path.sep)) {
    return { ok: false, reason: '源目录不能是灵犀自己的工作区' };
  }
  let copied;
  try { copied = copyDir(c, realSrc, realWs); }
  catch (e) { return { ok: false, reason: '复制失败：' + e.message }; }
  const stack = detectStack(c, realWs);
  audit({ type: 'import_copy', projectId: workspaceId, originPath: realSrc, copied });
  return { ok: true, projectId: workspaceId, workspace: realWs, copied, stack, originPath: realSrc };
}

/** 加载项目：建代码地图（调注入的 mapFn）+ 配置反推 + 基线快照 + 基线测试。 */
async function load(workspaceId, opts) {
  const c = ctx(opts);
  const o = opts || {};
  const ws = workspaceOf(c, workspaceId);
  if (!c.fs.existsSync(ws)) return { ok: false, reason: '项目工作区不存在：' + ws };
  // 代码地图：由注入的 mapFn 生成（默认 no-op，交调用方传 codebase.map）
  let codeMap = null;
  if (typeof o.mapFn === 'function') {
    try { codeMap = o.mapFn(ws); } catch (e) { codeMap = { error: e.message }; }
    // 落盘索引，供 analyzeImpact / 后续读取复用（与 codebase.map 行为一致）
    if (codeMap && !codeMap.error) writeJson(c, c.path.join(ws, '.lingxi-index.json'), codeMap);
  }
  const cfgDetected = detectStack(c, ws);
  const snap = makeSnapshot(c, workspaceId, o);
  if (!snap.ok) return snap;
  let baselineTest = { ok: true, skipped: true };
  let baselineTestFile = null;
  if (o.testCmd || cfgDetected.testCmd) {
    const t = await runBaselineTest(c, workspaceId, o.testCmd || cfgDetected.testCmd, o);
    baselineTest = t.ok ? t.report : { ok: false, reason: t.reason };
    baselineTestFile = t.testFile || null;
  }
  // 写 baseline.json 指针（回滚锚点 + 测试基线指针）
  writeJson(c, c.path.join(projectDir(c, workspaceId), 'baseline.json'), {
    createdAt: snap.snapshot.createdAt,
    snapshot: snap.snapshot.dir,
    fileHashes: snap.snapshot.fileHashes,
    config: cfgDetected,
    baselineTestFile,
  });
  return {
    ok: true, projectId: workspaceId, workspace: ws,
    codeMap: codeMap ? { files: (codeMap.files || []).length, symbols: (codeMap.symbols || []).length, entry: codeMap.entry || [] } : null,
    config: cfgDetected, baseline: snap.snapshot, baselineTest,
  };
}

module.exports = {
  importCopy, load, makeSnapshot, runBaselineTest, rollback, analyzeImpact,
  detectStack, copyDir, listFiles, isInside, workspaceOf, projectDir,
  setAuditSink, IGNORE_DIRS,
};
