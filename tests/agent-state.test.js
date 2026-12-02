'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const state = require('../lib/agent-state');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentstate-'));
  const c = { dataRootFn: () => dir, now: (() => { let t = 1000; return () => (t += 1); })() };
  return { dir, c };
}

test('create: 新状态落在 intent，create/modify 的 stage 序列不同', () => {
  const { c } = env();
  const s = state.create({ projectId: 'c1', op: 'create', mode: 'work', freedom: 'plan', ...c });
  assert.equal(s.stage, 'intent');
  assert.equal(s.status, 'running');
  assert.equal(s.stages[0], 'intent');
  const s2 = state.create({ projectId: 'c2', op: 'modify', ...c });
  assert.ok(s2.stages.includes('load_existing'));
  assert.equal(state.create({ projectId: 'c3', op: 'create', ...c }).stages.includes('load_existing'), false);
});

test('create + completeStage: 依序推进，已完成前置记录去重', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  let s = state.completeStage('c1', 'intent', { taskSpec: { op: 'create' } }, c);
  assert.equal(s.stage, 'capability_check');
  assert.ok(s.completed.includes('intent'));
  s = state.completeStage('c1', 'capability_check', { capabilityCheck: { pass: true } }, c);
  assert.equal(s.stage, 'plan');
  assert.equal(state.isDone('c1', 'intent', c), true);
  assert.equal(state.isDone('c1', 'plan', c), false);
});

test('block: 记录原因，停在对应 stage', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  const s = state.block('c1', 'capability', { capabilityCheck: { pass: false } }, c);
  assert.equal(s.status, 'blocked');
  assert.equal(s.blockReason, 'capability');
  assert.equal(s.stage, 'intent', '阻塞不改变 stage');
});

test('pause / resume: 叫停保留 stage，恢复清阻塞', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  state.completeStage('c1', 'intent', {}, c);
  let s = state.pause('c1', c);
  assert.equal(s.status, 'paused');
  assert.equal(s.stage, 'capability_check', 'stage 不回退');
  s = state.resume('c1', c);
  assert.equal(s.status, 'running');
  assert.equal(s.blockReason, null);
});

test('nextStage: 已完成前置不重跑，从中断处继续', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  state.completeStage('c1', 'intent', {}, c);
  state.completeStage('c1', 'capability_check', {}, c);
  state.completeStage('c1', 'plan', { plan: [1] }, c);
  assert.equal(state.nextStage('c1', c), 'env_setup');
});

test('nextStage: 改 freedom 为 readonly 且 plan 完成 → preview_done', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', freedom: 'auto', ...c });
  state.completeStage('c1', 'intent', {}, c);
  state.completeStage('c1', 'capability_check', {}, c);
  state.completeStage('c1', 'plan', {}, c);
  assert.equal(state.nextStage('c1', { ...c, freedom: 'readonly' }), 'preview_done');
});

test('previewDone: readonly 规划即终态', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  const s = state.previewDone('c1', { plan: [1] }, c);
  assert.equal(s.status, 'preview_done');
  assert.equal(s.stage, 'preview_done');
  assert.ok(s.completed.includes('plan'));
});

test('完成全部 stage → done；record 追加编辑/轮次', () => {
  const { c } = env();
  state.create({ projectId: 'c1', op: 'create', ...c });
  for (const st of ['intent', 'capability_check', 'plan', 'env_setup', 'coding', 'test']) {
    state.completeStage('c1', st, {}, c);
  }
  let s = state.read('c1', c);
  assert.equal(s.stage, 'done');
  assert.equal(s.status, 'done');
  state.record('c1', 'edits', { op: 'create', path: 'a.js' }, c);
  state.record('c1', 'testRounds', 2, c);
  s = state.read('c1', c);
  assert.equal(s.edits.length, 1);
  assert.equal(s.testRounds, 2);
});

test('落盘文件在 dataRoot/coding/<id>/agent-state.json', () => {
  const { dir, c } = env();
  state.create({ projectId: 'c9', ...c });
  assert.ok(fs.existsSync(path.join(dir, 'coding', 'c9', 'agent-state.json')));
});
