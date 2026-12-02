'use strict';
/**
 * 自我测试验证器（批次 5 · 串闭环）
 * ---------------------------------------------------------------------------
 * 四层按序验证，不跳层（设计 4.4）：
 *   L1 静态   node --check / py_compile / go vet / cargo check
 *   L2 单元   project.json.testCmd
 *   L3 集成   模板 smoke 脚本 / 项目既有集成测试（integrationCmd）
 *   L4 冒烟   startCmd 启动 + 打一次主路径（smokeCmd）
 * modify 路径追加「回归层」：跑 baseline.json 全部既有测试，与改前基线逐条对比，
 * 出现「改前绿 → 改后红」即判回归失败（区分历史遗留红灯）。
 *
 * 报告落 tests/<ts>.json，发 test_result 帧；「没跑过测试不允许标记完成」。
 * 自修复 3 轮上限由编排器控制，本模块提供 canRetry/MAX_FIX_ROUNDS 单一数据源。
 *
 * 依赖注入：runner(cmd,args,opts)、fs/path/dataRoot/now 全部可替换，单测不真跑命令。
 * 本模块不做权限判定——执行测试命令由调用方先用 mode-router.assertAllowed(v,'test.run',cwd) 校验过。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const MAX_FIX_ROUNDS = 3;
const DEFAULTS = {
  fs, path,
  dataRootFn: () => cfg.dataRoot(),
  runner: null, // (cmd, args, opts) => {ok, exitCode, stdout, stderr}
  now: () => Date.now(),
};
function ctx(opts) { return { ...DEFAULTS, ...(opts || {}) }; }

function toResult(raw) {
  const r = raw || {};
  return {
    ok: !!r.ok && (r.exitCode == null ? true : Number(r.exitCode) === 0),
    exitCode: r.exitCode,
    stdout: String(r.stdout || '').slice(-8000),
    stderr: String(r.stderr || '').slice(-8000),
    reason: r.reason || '',
    timedOut: !!r.timedOut,
  };
}

/** 静态检查命令（按栈）。返回 {cmd,args} 或 null（无需静态层）。 */
function staticCommand(stack, files) {
  const list = Array.isArray(files) ? files.filter((f) => typeof f === 'string') : [];
  if (stack === 'python') {
    return list.length ? { cmd: 'python', args: ['-m', 'py_compile', ...list] } : null;
  }
  if (stack === 'go') return { cmd: 'go', args: ['vet', './...'] };
  if (stack === 'rust') return { cmd: 'cargo', args: ['check'] };
  // node / static-web：对每个 js 文件 node --check；分批逐个由执行层展开
  const js = list.filter((f) => /\.(js|cjs|mjs|ts)$/i.test(f));
  return js.length ? { cmd: 'node', args: ['--check', ...js], perFile: true } : null;
}

/** 把一条命令拆成 cmd + args（兼容字符串与数组）。 */
function splitCmd(v) {
  if (Array.isArray(v)) return { cmd: String(v[0] || ''), args: v.slice(1).map(String) };
  const parts = String(v || '').trim().split(/\s+/).filter(Boolean);
  return { cmd: parts[0] || '', args: parts.slice(1) };
}

/**
 * 跑一层。resolve 为 (layerCfg)=>{cmd,args} 或 null；null 标记 skipped。
 * perFile=true 时逐个文件跑，任一失败即该层失败。
 */
async function runLayer(c, layerName, spec, baseOpts) {
  if (!spec) return { name: layerName, ran: false, skipped: true, ok: true, reason: '未配置，跳过' };
  if (!c.runner) return { name: layerName, ran: false, ok: false, reason: '未注入 runner，无法执行' };
  const t0 = c.now();
  const cmdSpec = spec.cmd ? spec : splitCmd(spec.command || spec.cmdStr);
  const execOne = async (args) => toResult(await c.runner(cmdSpec.cmd, args, { ...baseOpts, timeoutMs: baseOpts.timeoutMs || 120000 }));
  let result;
  if (cmdSpec.perFile && Array.isArray(cmdSpec.args) && cmdSpec.args.length > 1) {
    // node --check 需逐文件：每个文件单独一次
    const fileArgs = cmdSpec.args.slice(cmdSpec.args[0] === '--check' ? 1 : 0);
    const results = [];
    for (const f of fileArgs) {
      results.push(await execOne(cmdSpec.cmd === 'node' ? ['--check', f] : [f]));
    }
    result = {
      ok: results.every((r) => r.ok),
      exitCode: results.find((r) => !r.ok)?.exitCode ?? 0,
      stdout: results.map((r) => r.stdout).join('\n'),
      stderr: results.filter((r) => !r.ok).map((r) => r.stderr).join('\n'),
    };
  } else {
    result = await execOne(cmdSpec.args || []);
  }
  return {
    name: layerName, ran: true, skipped: false,
    ok: result.ok, exitCode: result.exitCode,
    stdout: result.stdout, stderr: result.stderr,
    reason: result.reason, timedOut: result.timedOut,
    ms: c.now() - t0,
  };
}

/**
 * 四层 + 回归层验证。
 * @param {object} opts {
 *   projectId, stack, files:[相对路径], testCmd, buildCmd, startCmd,
 *   integrationCmd, smokeCmd, cwd, freedom, baselineReport, baselineFile,
 *   runner, dataRootFn, now, ts, writeReport:true
 * }
 * @returns {Promise<{ok, layers, failed, regression, reportFile, summary}>}
 */
async function verify(opts = {}) {
  const c = ctx(opts);
  const o = opts || {};
  const base = { cwd: o.cwd, projectId: o.projectId, network: false };
  const layers = [];

  // L1 静态
  const staticSpec = o.staticCmd || staticCommand(o.stack || 'node', o.files || []);
  layers.push(await runLayer(c, 'static', staticSpec, base));
  // L2 单元
  layers.push(await runLayer(c, 'unit', o.testCmd ? splitCmd(o.testCmd) : null, base));
  // L3 集成
  layers.push(await runLayer(c, 'integration', o.integrationCmd ? splitCmd(o.integrationCmd) : null, base));
  // L4 冒烟
  layers.push(await runLayer(c, 'smoke', o.smokeCmd ? splitCmd(o.smokeCmd) : (o.startCmd ? splitCmd(o.startCmd) : null), base));

  // 回归层（modify）：对比基线逐条结果
  let regression = null;
  if (o.baselineReport) {
    regression = compareBaseline(o.baselineReport, layers, o.testRows);
  }

  const ran = layers.filter((l) => l.ran);
  const failed = layers.filter((l) => l.ran && !l.ok);
  const ok = ran.length > 0 && failed.length === 0 && (!regression || !regression.regression);
  const summary = {
    layersTotal: layers.length,
    layersRan: ran.length,
    layersPassed: ran.filter((l) => l.ok).length,
    failedLayers: failed.map((l) => l.name),
    regression: regression ? regression.regression : false,
  };
  const report = {
    createdAt: o.ts || c.now(),
    projectId: o.projectId || '',
    op: o.op || 'create',
    round: Number(o.round) || 0,
    layers, regression, summary, ok,
  };

  // 落盘 tests/<ts>.json
  let reportFile = null;
  if (o.writeReport !== false && o.projectId) {
    const dir = c.path.join(c.dataRootFn(), 'coding', String(o.projectId), 'tests');
    try {
      c.fs.mkdirSync(dir, { recursive: true });
      const ts = o.ts || c.now();
      reportFile = c.path.join(dir, `${ts}.json`);
      c.fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
    } catch (_) { reportFile = null; }
  }
  return { ok, layers, failed, regression, reportFile, report, summary };
}

/**
 * 回归对比：baseline.passing 里的用例，本轮失败即「改前绿→改后红」。
 * baselineReport.passing / failingBefore 为用例名数组；testRows 为本轮逐用例结果 [{name,ok}]。
 * 若本轮无逐用例数据，退化为「单元层整层失败 + 基线整层绿」判定。
 */
function compareBaseline(baselineReport, layers, testRows) {
  const before = new Set(Array.isArray(baselineReport.passing) ? baselineReport.passing : []);
  const failingBefore = new Set(Array.isArray(baselineReport.failingBefore) ? baselineReport.failingBefore : []);
  const unit = (layers || []).find((l) => l.name === 'unit') || {};
  let newlyRed = [];
  if (Array.isArray(testRows) && testRows.length) {
    newlyRed = testRows.filter((r) => before.has(r.name) && !r.ok && !failingBefore.has(r.name)).map((r) => r.name);
  } else if (before.size && unit.ran && !unit.ok && (!baselineReport.failingBefore || baselineReport.failingBefore.length === 0)) {
    newlyRed = ['<suite>']; // 基线全绿、本轮单元整层红 → 判回归
  }
  return {
    regression: newlyRed.length > 0,
    newlyRed,
    stillRed: [...failingBefore],
    baselineOk: baselineReport.ok !== false,
    note: newlyRed.length
      ? `回归失败：${newlyRed.join('、')} 原本通过，现在失败`
      : '无回归（原本绿的用例仍绿）',
  };
}

/** 自修复是否还能继续（3 轮上限）。 */
function canRetry(round) { return Number(round) < MAX_FIX_ROUNDS; }

/** test_result SSE 帧数据。 */
function resultFrame(result, extra = {}) {
  return {
    type: 'test_result',
    ok: !!result.ok,
    layers: (result.layers || []).map((l) => ({
      name: l.name, ok: l.ok, ran: l.ran, skipped: !!l.skipped,
      exitCode: l.exitCode, reason: l.reason || '', stderr: (l.stderr || '').slice(-1000), ms: l.ms,
    })),
    regression: result.regression || null,
    summary: result.summary || {},
    round: Number(extra.round) || 0,
    reportFile: result.reportFile || null,
  };
}

module.exports = {
  verify, compareBaseline, staticCommand, canRetry, resultFrame,
  MAX_FIX_ROUNDS, splitCmd,
};
