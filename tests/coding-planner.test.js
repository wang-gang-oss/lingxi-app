'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const planner = require('../lib/coding-planner');

const createSpec = { op: 'create', goal: '写个查天气 CLI', stack: 'node', shape: 'cli' };
const modifySpec = { op: 'modify', goal: '加缓存', stack: 'node', targets: ['lib/core.js', 'index.js'] };
const codeMap = { tree: ['lib/core.js', 'package.json'], entry: ['index.js'], files: [] };

test('plan: create 拆 4 步，含骨架/实现/测试/自测，依赖有序', () => {
  const p = planner.plan(createSpec, null, { freedom: 'auto' });
  assert.equal(p.op, 'create');
  assert.ok(p.tasks.length >= 4);
  assert.deepEqual(p.tasks.map((t) => t.id), ['t1', 't2', 't3', 't4']);
  assert.equal(p.tasks[1].dependsOn[0], 't1');
  assert.equal(p.tasks[3].verify, 'verify');
  assert.ok(p.tasks.every((t) => Array.isArray(t.files)));
});

test('plan: modify 受 analyzeImpact 约束，超范围文件被拒', () => {
  const impact = { files: ['lib/core.js'], symbols: ['getWeather'], risk: 'scoped' };
  const p = planner.plan(modifySpec, codeMap, { impact });
  const allFiles = p.tasks.flatMap((t) => t.files);
  assert.ok(allFiles.includes('lib/core.js'));
  assert.ok(!allFiles.includes('index.js'), 'index.js 不在影响范围内，应被约束掉');
  const verifyTask = p.tasks[p.tasks.length - 1];
  assert.match(verifyTask.note || '', /超出影响范围/);
  assert.equal(p.impactScope.files[0], 'lib/core.js');
});

test('plan: modify 标注新增 vs 修改既有', () => {
  const impact = { files: ['lib/core.js', 'lib/cache.js'], symbols: [], risk: 'scoped' };
  const p = planner.plan(
    { ...modifySpec, targets: ['lib/core.js', 'lib/cache.js'] },
    codeMap, { impact },
  );
  const edit = p.tasks.find((t) => t.kind === 'edit');
  const create = p.tasks.find((t) => t.kind === 'create');
  assert.ok(edit.files.includes('lib/core.js'), 'core.js 既有 → 修改');
  assert.ok(create && create.files.includes('lib/cache.js'), 'cache.js 新 → 新增');
});

test('plan: 无影响范围时按待澄清处理，不盲列文件', () => {
  const p = planner.plan(modifySpec, null, {});
  assert.match(p.tasks[1].note || '', /未定位|澄清/);
});

test('constrainFiles: 挡住 ../ 穿越', () => {
  const r = planner.constrainFiles(['ok.js', '../../evil.js'], null);
  assert.deepEqual(r.files, ['ok.js']);
});

test('behaviorFor: 三自由度行为对齐二维矩阵', () => {
  assert.deepEqual(planner.behaviorFor('readonly'), { pauseAtPlan: true, sideEffects: false, shouldRun: false, label: '仅预览' });
  assert.equal(planner.behaviorFor('plan').pauseAtPlan, true);
  assert.equal(planner.behaviorFor('plan').shouldRun, true);
  assert.equal(planner.behaviorFor('auto').pauseAtPlan, false);
});

test('planFrame / progressFrame: 帧结构可用', () => {
  const p = planner.plan(createSpec, null, {});
  const f = planner.planFrame(p);
  assert.equal(f.type, 'task_plan');
  assert.ok(Array.isArray(f.tasks));
  const pr = planner.progressFrame(p.tasks[0], 'running');
  assert.equal(pr.type, 'task_progress');
  assert.equal(pr.status, 'running');
});

test('staticVerify: 各栈正确映射', () => {
  assert.match(planner.staticVerify('node'), /node --check/);
  assert.match(planner.staticVerify('python'), /py_compile/);
  assert.match(planner.staticVerify('go'), /go vet/);
});
