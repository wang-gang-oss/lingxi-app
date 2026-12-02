'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const verifier = require('../lib/verifier');

function fakeCtx(calls, lowDir) {
  return {
    runner: async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      // 约定：命令含 'bad' 的文件/参数就失败
      const bad = args.some((a) => /bad/.test(String(a)));
      return { ok: !bad, exitCode: bad ? 1 : 0, stdout: 'ok', stderr: bad ? 'FAIL bad' : '' };
    },
    dataRootFn: () => lowDir,
    now: (() => { let t = 1000; return () => (t += 1); })(),
  };
}

test('verify: 四层按序跑，全绿 → ok，落盘报告', async () => {
  const calls = [];
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ver-'));
  const deps = fakeCtx(calls, dir);
  const r = await verifier.verify({
    projectId: 'p1', stack: 'node', files: ['index.js'],
    testCmd: 'node --test test/a.test.js',
    integrationCmd: 'node test/integration.js',
    smokeCmd: 'node smoke.js',
    cwd: '/ws', round: 0,
    ...deps,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.layers.map((l) => l.name), ['static', 'unit', 'integration', 'smoke']);
  assert.ok(r.layers.every((l) => l.ran && l.ok));
  assert.ok(r.reportFile && require('fs').existsSync(r.reportFile));
  assert.ok(calls.length >= 4, '四层至少各调用一次');
});

test('verify: 单元层失败 → ok=false，failedLayers 含 unit', async () => {
  const calls = [];
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ver-'));
  const r = await verifier.verify({
    projectId: 'p2', stack: 'node', files: ['index.js'],
    testCmd: 'node bad.test.js',
    cwd: '/ws',
    ...fakeCtx(calls, dir),
  });
  assert.equal(r.ok, false);
  assert.ok(r.failed.some((l) => l.name === 'unit'));
});

test('verify: 未配置层标 skipped，不算失败', async () => {
  const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'ver-'));
  const r = await verifier.verify({
    projectId: 'p3', stack: 'node', testCmd: 'node --test', cwd: '/ws',
    writeReport: false,
    ...fakeCtx([], dir),
  });
  assert.equal(r.layers.find((l) => l.name === 'integration').skipped, true);
  assert.equal(r.layers.find((l) => l.name === 'smoke').skipped, true);
  assert.equal(r.ok, true);
});

test('compareBaseline: 改前绿→改后红 = 回归', () => {
  const baseline = { passing: ['t1', 't2'], failingBefore: [], ok: true };
  const layers = [{ name: 'unit', ran: true, ok: false }];
  const r = verifier.compareBaseline(baseline, layers, [
    { name: 't1', ok: true }, { name: 't2', ok: false },
  ]);
  assert.equal(r.regression, true);
  assert.deepEqual(r.newlyRed, ['t2']);
});

test('compareBaseline: 历史红灯不算本次回归', () => {
  const baseline = { passing: ['t1'], failingBefore: ['t9'], ok: false };
  const layers = [{ name: 'unit', ran: true, ok: false }];
  const r = verifier.compareBaseline(baseline, layers, [
    { name: 't1', ok: true }, { name: 't9', ok: false },
  ]);
  assert.equal(r.regression, false);
  assert.deepEqual(r.stillRed, ['t9']);
});

test('compareBaseline: 无逐用例时退化判定（基线全绿 + 本轮整层红）', () => {
  const r = verifier.compareBaseline(
    { passing: ['a'], failingBefore: [], ok: true },
    [{ name: 'unit', ran: true, ok: false }],
    null,
  );
  assert.equal(r.regression, true);
});

test('canRetry: 3 轮上限', () => {
  assert.equal(verifier.canRetry(0), true);
  assert.equal(verifier.canRetry(2), true);
  assert.equal(verifier.canRetry(3), false);
  assert.equal(verifier.MAX_FIX_ROUNDS, 3);
});

test('staticCommand: 各栈命令正确', () => {
  assert.equal(verifier.staticCommand('python', ['a.py']).cmd, 'python');
  assert.equal(verifier.staticCommand('go', []).cmd, 'go');
  assert.equal(verifier.staticCommand('node', ['a.js']).perFile, true);
});

test('resultFrame: 帧结构可用', () => {
  const f = verifier.resultFrame({ ok: true, layers: [], summary: {}, regression: null }, { round: 1 });
  assert.equal(f.type, 'test_result');
  assert.equal(f.round, 1);
});
