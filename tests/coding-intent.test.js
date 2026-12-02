'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const intent = require('../lib/coding-intent');

test('detect: chat 档与普通问答返回 null（不误判编码）', () => {
  assert.equal(intent.detect('帮我做个天气 CLI 小工具', 'chat'), null);
  assert.equal(intent.detect('解释一下这段代码的意思', 'work'), null);
  assert.equal(intent.detect('今天天气怎么样', 'work'), null);
  assert.equal(intent.detect('', 'work'), null);
});

test('detect: 从零造新 → op=create，target 为空，带栈/形态/包', () => {
  const spec = intent.detect('帮我用 node 写个查天气的 CLI 命令行小工具，要支持 express', 'work');
  assert.equal(spec.op, 'create');
  assert.equal(spec.target, null);
  assert.equal(spec.stack, 'node');
  assert.equal(spec.shape, 'cli');
  assert.ok(spec.packages.includes('express'));
  assert.ok(spec.goal.length > 0);
  assert.ok(spec.complexity >= 1 && spec.complexity <= 5);
});

test('detect: 可视化场景/画面类需求 → create，归 static-web/web', () => {
  const spec = intent.detect('一个骑行骑手骑自行车的场景，可以使用Tree.js生成动态的骑行画面', 'work');
  assert.ok(spec, '这类带技术栈+动作词的需求应识别为编码任务');
  assert.equal(spec.op, 'create');
  assert.equal(spec.stack, 'static-web');
  assert.equal(spec.shape, 'web');
  // 只有「场景/画面」名词、没有编码动作词时仍不误判
  assert.equal(intent.detect('描述一下这个画面的构图', 'work'), null);
});

test('detect: 读旧改旧 → op=modify，带 target', () => {
  const spec = intent.detect('打开上次那个天气工具，给它加个缓存', 'work', {
    target: { name: '天气工具', id: 'c1', source: 'generated' },
  });
  assert.equal(spec.op, 'modify');
  assert.equal(spec.target.id, 'c1');
  assert.equal(spec.target.source, 'generated');
});

test('detect: 本机路径 / 导入 → modify，uncertain 时按目标判定', () => {
  const spec = intent.detect('导入 D:/myproj 修一下登录 bug', 'work');
  assert.equal(spec.op, 'modify');
});

test('detect: 复杂度偏高原则——并发/DB 抬升，modify 起点更高', () => {
  const simple = intent.detect('写个 hello cli 小工具', 'work');
  const hard = intent.detect('用 go 写个高并发服务，带数据库缓存', 'work');
  assert.ok(hard.complexity > simple.complexity, `${hard.complexity} > ${simple.complexity}`);
  assert.equal(hard.stack, 'go');
  assert.ok(hard.complexity <= 5);
  const modify = intent.detect('修一下天气工具的 bug', 'work', { target: { name: '天气工具' } });
  assert.ok(modify.complexity >= 2);
});

test('detect: 验收点与约束抽取', () => {
  const spec = intent.detect('写个 cli 工具，要支持重试，不能改命令行参数格式', 'work');
  assert.ok(spec.acceptance.some((a) => /重试/.test(a)));
  assert.ok(spec.constraints.some((c) => /命令行参数/.test(c)));
});

test('clarify: modify 无目标时合并追问，不连环', () => {
  const spec = { op: 'modify', target: null };
  const c = intent.clarify(spec);
  assert.equal(c.needClarify, true);
  assert.ok(c.questions.length >= 1 && c.questions.length <= 3);
  const c2 = intent.clarify({ op: 'create', target: null });
  assert.equal(c2.needClarify, false);
});

test('forceOp: 显式指定路径优先级最高', () => {
  const spec = intent.detect('写个脚本', 'work', { forceOp: 'modify', target: { name: 'x' } });
  assert.equal(spec.op, 'modify');
});
