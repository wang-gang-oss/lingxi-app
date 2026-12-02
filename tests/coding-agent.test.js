'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const agent = require('../lib/coding-agent');
const stateMod = require('../lib/agent-state');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codingagent-'));
  const projectId = 'cp' + Math.random().toString(36).slice(2, 8);
  const workspace = path.join(dir, 'coding', projectId, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const deps = {
    fs, path, dataRootFn: () => dir, now: () => Date.now(),
    modelCapability: { check: async () => ({ pass: true, reason: '', checks: {} }) },
    envSetup: { plan: () => ({ required: [] }), detect: async () => ({}), install: async () => ({ ready: true, steps: [] }) },
    existingProject: { load: async () => ({ ok: true, codeMap: { tree: [] }, baselineTest: { ok: true } }), analyzeImpact: () => ({ files: [], symbols: [], risk: 'scoped' }), rollback: () => ({ ok: true }) },
  };
  const frames = [];
  const base = {
    projectId, workspace, deps,
    emit: (f) => frames.push(f),
    skipCapability: false,
    runner: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    testCmd: 'node --test',
  };
  return { dir, projectId, workspace, deps, frames, base };
}

const createSpec = { op: 'create', goal: '写个查天气 cli 小工具', stack: 'node', shape: 'cli', complexity: 2 };

test('create + auto：门禁→规划→编码→四层测试→done，真实落盘可运行', async () => {
  const e = env();
  const r = await agent.run({ ...e.base, spec: createSpec, freedom: 'auto', assumeConfirmed: true,
    verdict: { mode: 'work', effectiveFreedom: 'auto' } });
  assert.equal(r.ok, true, JSON.stringify({ reason: r.reason, frames: e.frames.map((f) => f.type) }));
  assert.equal(r.status, 'done');
  assert.ok(fs.existsSync(path.join(e.workspace, 'package.json')));
  assert.ok(fs.existsSync(path.join(e.workspace, 'lib', 'core.js')));
  const types = e.frames.map((f) => f.type);
  for (const t of ['task_spec', 'capability_check', 'task_plan', 'code_edit', 'test_result', 'done']) {
    assert.ok(types.includes(t), '缺帧 ' + t);
  }
  // 产物真能跑
  const out = require('child_process').execFileSync(process.execPath, ['index.js', 'upper', 'hi'], { cwd: e.workspace, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
  assert.match(out, /HI/);
});

test('readonly：仅出计划 + Diff 预览，磁盘零变化，status=preview_done', async () => {
  const e = env();
  const r = await agent.run({ ...e.base, spec: createSpec, freedom: 'readonly' });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'preview_done');
  assert.equal(fs.existsSync(path.join(e.workspace, 'package.json')), false, 'readonly 不得落盘');
  const preview = e.frames.find((f) => f.type === 'code_edit');
  assert.ok(preview && preview.previewOnly === true);
  assert.ok(!e.frames.some((f) => f.type === 'env_plan'));
});

test('plan：规划后暂停，需确认令牌才续跑', async () => {
  const e = env();
  const r1 = await agent.run({ ...e.base, spec: createSpec, freedom: 'plan', tokenStore: new Map() });
  assert.equal(r1.status, 'paused');
  assert.equal(r1.needConfirm, true);
  assert.ok(r1.token);
  assert.equal(fs.existsSync(path.join(e.workspace, 'package.json')), false, '未确认前不得落盘');
  // 用令牌续跑（任务单从 state 恢复）
  const tokenStore = new Map();
  const e2 = env();
  // 在同一项目上重放：先 plan 暂停签令牌，再用令牌跑
  const a = await agent.run({ ...e.base, spec: createSpec, freedom: 'plan', tokenStore });
  const b = await agent.run({ ...e.base, spec: createSpec, freedom: 'plan', confirmToken: a.token, tokenStore, resume: true, assumeConfirmed: true });
  assert.equal(b.ok, true, JSON.stringify({ reason: b.reason, frames: e.frames.map((f) => f.type) }));
  assert.ok(fs.existsSync(path.join(e.workspace, 'package.json')));
});

test('能力预检失败：整轮硬停，不编码不落盘，blockReason=capability', async () => {
  const e = env();
  const deps = { ...e.deps, modelCapability: { check: async () => ({ pass: false, reason: '模型能力不足', suggestModels: [] }) } };
  const r = await agent.run({ ...e.base, deps, spec: createSpec, freedom: 'auto', verdict: { mode: 'work', effectiveFreedom: 'auto' } });
  assert.equal(r.ok, false);
  assert.equal(r.blocked, true);
  assert.equal(r.status, 'blocked');
  assert.equal(fs.existsSync(path.join(e.workspace, 'package.json')), false);
  const s = stateMod.read(e.projectId, { fs, path, dataRootFn: () => e.dir });
  assert.equal(s.blockReason, 'capability');
});

test('自修复：注入式 coder 第一轮失败、第二轮修复，最终 done（≤3 轮）', async () => {
  const e = env();
  let runnerCalls = 0;
  const coder = {
    generate: () => ({ ok: true, edits: [
      { op: 'create', path: 'package.json', content: JSON.stringify({ scripts: { test: 'node --test' } }) },
      { op: 'create', path: 'test/x.test.js', content: "require('node:test')('x',()=>{});\n" },
    ] }),
    repair: () => ({ ok: true, edits: [{ op: 'create', path: 'FIXED', content: 'ok' }] }),
  };
  const runner = async () => {
    runnerCalls++;
    return runnerCalls === 1 ? { ok: false, exitCode: 1, stdout: '', stderr: 'FAIL' } : { ok: true, exitCode: 0, stdout: '', stderr: '' };
  };
  const r = await agent.run({ ...e.base, spec: createSpec, freedom: 'auto', assumeConfirmed: true,
    coder, runner, verdict: { mode: 'work', effectiveFreedom: 'auto' } });
  assert.equal(r.ok, true, JSON.stringify({ reason: r.reason, frames: e.frames.map((f) => f.type) }));
  assert.equal(r.status, 'done');
  assert.ok(fs.existsSync(path.join(e.workspace, 'FIXED')));
  const s = stateMod.read(e.projectId, { fs, path, dataRootFn: () => e.dir });
  assert.equal(s.testRounds, 2);
});

test('3 轮仍失败 → blocked，不假成功', async () => {
  const e = env();
  const coder = {
    generate: () => ({ ok: true, edits: [{ op: 'create', path: 'x.js', content: 'x' }] }),
    repair: (spec, round) => ({ ok: true, edits: [{ op: 'create', path: `y${round}.js`, content: 'y' }] }),
  };
  const r = await agent.run({ ...e.base, spec: createSpec, freedom: 'auto', assumeConfirmed: true,
    coder, runner: async () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'FAIL' }),
    verdict: { mode: 'work', effectiveFreedom: 'auto' } });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'blocked');
  const s = stateMod.read(e.projectId, { fs, path, dataRootFn: () => e.dir });
  assert.equal(s.blockReason, 'test');
  assert.equal(s.testRounds, 3);
});

test('叫停：isStopped 命中 → paused', async () => {
  const e = env();
  const r = await agent.run({ ...e.base, spec: createSpec, freedom: 'auto', assumeConfirmed: true,
    isStopped: () => true });
  assert.equal(r.status, 'paused');
});
