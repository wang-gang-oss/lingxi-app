'use strict';
/**
 * stepwise 渐进模式：需求确认 → 规划确认 → 逐任务编码+测试 → 整体交付，全程可见。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const agent = require('../lib/coding-agent');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codingstep-'));
  const projectId = 'cs' + Math.random().toString(36).slice(2, 8);
  const workspace = path.join(dir, 'coding', projectId, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const deps = {
    fs, path, dataRootFn: () => dir, now: () => Date.now(),
    modelCapability: { check: async () => ({ pass: true, reason: '', checks: {} }) },
    envSetup: { plan: () => ({ required: [] }), detect: async () => ({}), install: async () => ({ ready: true, steps: [] }) },
    existingProject: { load: async () => ({ ok: true, codeMap: { tree: [] } }), analyzeImpact: () => null, rollback: () => ({ ok: true }) },
  };
  const frames = [];
  const tokenStore = new Map();
  const base = {
    projectId, workspace, deps, stepwise: true,
    emit: (f) => frames.push(f), tokenStore,
    freedom: 'plan',
    skipCapability: false,
    runner: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }),
    testCmd: 'node --test',
  };
  return { dir, projectId, workspace, deps, frames, base, tokenStore };
}

const spec = { op: 'create', goal: '写个查天气 cli 小工具', stack: 'node', shape: 'cli', complexity: 1 };

test('stepwise: 第一轮暂停在需求确认（phase=requirement）', async () => {
  const e = env();
  const r = await agent.run({ ...e.base, spec });
  assert.equal(r.status, 'paused');
  assert.equal(r.phase, 'requirement');
  assert.ok(r.token);
  assert.ok(e.frames.some((f) => f.type === 'task_spec'), '应发任务单帧');
  assert.ok(e.frames.some((f) => f.type === 'task_progress' && f.phase === 'requirement'), '应发需求确认进度帧');
});

test('stepwise: 需求确认后暂停在计划确认（phase=plan）', async () => {
  const e = env();
  const r1 = await agent.run({ ...e.base, spec });
  const r2 = await agent.run({ ...e.base, spec, confirmToken: r1.token, resume: true });
  assert.equal(r2.status, 'paused');
  assert.equal(r2.phase, 'plan');
  assert.ok(r2.token);
  assert.ok(e.frames.some((f) => f.type === 'task_plan'), '应发任务计划帧');
  assert.ok(e.frames.some((f) => f.type === 'task_progress' && f.phase === 'plan'), '应发计划确认进度帧');
});

test('stepwise: 两次确认后逐任务执行，全程可见，最后整体交付', async () => {
  const e = env();
  const r1 = await agent.run({ ...e.base, spec });
  const r2 = await agent.run({ ...e.base, spec, confirmToken: r1.token, resume: true });
  const r3 = await agent.run({ ...e.base, spec, confirmToken: r2.token, resume: true });
  assert.equal(r3.status, 'done');
  assert.ok(r3.completedTasks.length >= 1, '应记录已完成任务');

  // 过程可见性：running / testing / passed / delivered 各类进度帧都出现
  const prog = e.frames.filter((f) => f.type === 'task_progress');
  const statuses = new Set(prog.map((f) => f.status));
  assert.ok(statuses.has('running'), '应有 running 帧');
  assert.ok(statuses.has('testing'), '应有 testing 帧');
  assert.ok(statuses.has('passed'), '应有 passed 帧');
  assert.ok(statuses.has('delivered'), '应有 delivered 帧');
  // 每帧都带 step 进度信息
  assert.ok(prog.every((f) => f.step && typeof f.step.current === 'number' && typeof f.step.total === 'number'),
    '每个进度帧都应带 step.current/total');
  assert.ok(e.frames.some((f) => f.type === 'done' && f.status === 'done'), '应有整体交付 done 帧');
});

test('stepwise: assumeConfirmed 一次跑完（E2E 友好）', async () => {
  const e = env();
  const r = await agent.run({ ...e.base, spec, assumeConfirmed: true });
  assert.equal(r.status, 'done');
  assert.ok(r.completedTasks.length >= 1);
});

test('stepwise: 勾选部分任务时只执行选中任务（total 反映选中数）', async () => {
  const e = env();
  const r1 = await agent.run({ ...e.base, spec });
  const r2 = await agent.run({ ...e.base, spec, confirmToken: r1.token, resume: true });
  // 规划出 4 步，其中 t1/t2/t3 是编码任务；只勾 t2
  const planFrame = e.frames.find((f) => f.type === 'task_plan');
  assert.ok(planFrame && planFrame.tasks.length >= 2, '应有多步计划');
  const r3 = await agent.run({ ...e.base, spec, confirmToken: r2.token, resume: true, selectedTaskIds: ['t2'] });
  assert.equal(r3.status, 'done');
  assert.deepEqual(r3.completedTasks, ['t2'], '只应执行勾选的 t2');
  const delivered = e.frames.find((f) => f.type === 'task_progress' && f.phase === 'delivery');
  assert.ok(delivered && delivered.step.total === 1, '交付帧 total 应为选中任务数 1');
});

test('stepwise: selectedTaskIds 缺省时执行全部任务（兼容旧链路）', async () => {
  const e = env();
  const r1 = await agent.run({ ...e.base, spec });
  const r2 = await agent.run({ ...e.base, spec, confirmToken: r1.token, resume: true });
  const r3 = await agent.run({ ...e.base, spec, confirmToken: r2.token, resume: true });
  assert.equal(r3.status, 'done');
  const delivered = e.frames.find((f) => f.type === 'task_progress' && f.phase === 'delivery');
  assert.equal(delivered.step.total, r3.completedTasks.length, '未指定选择时 total 应等于全部编码任务数');
});
