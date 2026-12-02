'use strict';
/*
 * 二维权限闸门离线自测（批次 1 · 立规矩）。
 * 覆盖详细设计 8 节点名的全部规则：三档位矩阵、二维交集、
 * readonly 无副作用、upgrade+auto 强制回退、路径硬闸、自身目录拒写、二次校验、拒绝即审计。
 * 全部离线、不联网、不依赖真实项目。
 */
const assert = require('assert');
const path = require('path');
const mr = require('../lib/mode-router');

const PID = 'test-proj';
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ✓', name); }

console.log('# 二维权限闸门 mode-router 自测');

// ---- 缺省与归一化 ----
ok('缺省 mode=chat / freedom=plan', () => {
  const v = mr.parse({}, PID);
  assert.strictEqual(v.mode, 'chat');
  assert.strictEqual(v.effectiveFreedom, 'plan');
  assert.strictEqual(v.behavior, 'qa');
});
ok('非法 mode/freedom 归一到安全默认', () => {
  assert.strictEqual(mr.parse({ mode: 'god', freedom: 'yolo' }, PID).mode, 'chat');
  assert.strictEqual(mr.parse({ mode: 'god', freedom: 'yolo' }, PID).effectiveFreedom, 'plan');
});

// ---- 三档位能力矩阵 ----
ok('chat 档位全禁读写/命令/自我改造', () => {
  const v = mr.parse({ mode: 'chat', freedom: 'auto' }, PID);
  assert.deepStrictEqual(v.allowed, { read: false, write: false, shell: false, selfModify: false, sideEffects: false });
});
ok('work 档位放行读写与命令，但不自我改造', () => {
  const v = mr.parse({ mode: 'work', freedom: 'plan' }, PID);
  assert.strictEqual(v.allowed.read, true);
  assert.strictEqual(v.allowed.write, true);
  assert.strictEqual(v.allowed.shell, true);
  assert.strictEqual(v.allowed.selfModify, false);
  assert.strictEqual(v.allowed.sideEffects, true);
});
ok('upgrade 档位 P0 不挂任何写/执行工具', () => {
  const v = mr.parse({ mode: 'upgrade', freedom: 'plan' }, PID);
  assert.strictEqual(v.allowed.write, false);
  assert.strictEqual(v.allowed.shell, false);
  assert.strictEqual(v.allowed.selfModify, false);
});

// ---- 二维交集 + readonly 无副作用 ----
ok('work+readonly：有读无副作用，write/shell 全关', () => {
  const v = mr.parse({ mode: 'work', freedom: 'readonly' }, PID);
  assert.strictEqual(v.behavior, 'preview');
  assert.strictEqual(v.allowed.read, true);
  assert.strictEqual(v.allowed.write, false);
  assert.strictEqual(v.allowed.shell, false);
  assert.strictEqual(v.allowed.sideEffects, false);
});
ok('work+plan：默认暂停在计划阶段', () => {
  const v = mr.parse({ mode: 'work', freedom: 'plan' }, PID);
  assert.strictEqual(v.behavior, 'pause');
});
ok('work+auto：规划后直跑', () => {
  const v = mr.parse({ mode: 'work', freedom: 'auto' }, PID);
  assert.strictEqual(v.behavior, 'run');
});
ok('chat 档位三个自由度都退化为问答', () => {
  for (const f of mr.FREEDOMS) {
    assert.strictEqual(mr.parse({ mode: 'chat', freedom: f }, PID).behavior, 'qa');
  }
});

// ---- upgrade+auto 强制回退 ----
ok('upgrade+auto 强制回退 plan 并标记 downgraded', () => {
  const v = mr.parse({ mode: 'upgrade', freedom: 'auto' }, PID);
  assert.strictEqual(v.freedom, 'auto');       // 保留用户原始声明
  assert.strictEqual(v.effectiveFreedom, 'plan'); // 实际生效被改
  assert.strictEqual(v.downgraded, true);
  assert.match(v.note, /禁用「直接执行」/);
});

// ---- 二次校验 assertAllowed ----
ok('chat 档位任何写工具都被拒', () => {
  const v = mr.parse({ mode: 'chat' }, PID);
  const r = mr.assertAllowed(v, 'file.edit', path.join(v.workspaceRoot, 'a.js'));
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /不允许写文件/);
});
ok('readonly 下 file.create/shell.run/env.install 全拒', () => {
  const v = mr.parse({ mode: 'work', freedom: 'readonly' }, PID);
  for (const tool of ['file.create', 'shell.run', 'env.install']) {
    assert.strictEqual(mr.assertAllowed(v, tool, path.join(v.workspaceRoot, 'a.js')).allowed, false, tool);
  }
  assert.match(mr.assertAllowed(v, 'shell.run', v.workspaceRoot).reason, /禁止执行命令/);
});
ok('readonly 下读工具仍放行', () => {
  const v = mr.parse({ mode: 'work', freedom: 'readonly' }, PID);
  assert.strictEqual(mr.assertAllowed(v, 'codebase.read', path.join(v.workspaceRoot, 'a.js')).allowed, true);
});
ok('work+plan 读写工具在工作区内放行', () => {
  const v = mr.parse({ mode: 'work', freedom: 'plan' }, PID);
  assert.strictEqual(mr.assertAllowed(v, 'file.edit', path.join(v.workspaceRoot, 'src', 'a.js')).allowed, true);
  assert.strictEqual(mr.assertAllowed(v, 'shell.run', v.workspaceRoot).allowed, true);
});

// ---- 路径硬闸 ----
ok('路径越界（../ 穿越）被拒', () => {
  const v = mr.parse({ mode: 'work', freedom: 'plan' }, PID);
  const outside = path.resolve(v.workspaceRoot, '..', '..', 'outside.js');
  const r = mr.assertAllowed(v, 'file.edit', outside);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /路径越界/);
});
ok('写操作拒绝灵犀自身目录（lib/）', () => {
  const v = mr.parse({ mode: 'work', freedom: 'auto' }, PID);
  const selfLib = path.resolve(__dirname, '..', 'lib', 'safety.js');
  const r = mr.assertAllowed(v, 'file.edit', selfLib);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /灵犀自身文件/);
});
ok('写操作拒绝自身根目录文件（package.json）', () => {
  const v = mr.parse({ mode: 'work', freedom: 'auto' }, PID);
  const r = mr.assertAllowed(v, 'file.create', path.resolve(__dirname, '..', 'package.json'));
  assert.strictEqual(r.allowed, false);
});
ok('未给路径的工具调用不被路径闸误伤', () => {
  const v = mr.parse({ mode: 'work', freedom: 'auto' }, PID);
  assert.strictEqual(mr.assertAllowed(v, 'project.list').allowed, true);
});

// ---- 拒绝即审计 ----
ok('拒绝时触发审计回调（mode_block）', () => {
  const events = [];
  mr.setAuditSink((e) => events.push(e));
  const v = mr.parse({ mode: 'chat' }, PID);
  mr.assertAllowed(v, 'file.edit', path.join(v.workspaceRoot, 'a.js'));
  mr.setAuditSink(null);
  assert.ok(events.length >= 1);
  assert.strictEqual(events[0].type, 'mode_block');
  assert.strictEqual(events[0].mode, 'chat');
  assert.strictEqual(events[0].tool, 'file.edit');
});
ok('放行时不写审计', () => {
  const events = [];
  mr.setAuditSink((e) => events.push(e));
  const v = mr.parse({ mode: 'work', freedom: 'auto' }, PID);
  mr.assertAllowed(v, 'file.edit', path.join(v.workspaceRoot, 'a.js'));
  mr.setAuditSink(null);
  assert.strictEqual(events.length, 0);
});

// ---- SSE 帧与定义 API ----
ok('modeFrame 含两个维度与 note', () => {
  const f = mr.modeFrame(mr.parse({ mode: 'work', freedom: 'readonly' }, PID));
  assert.strictEqual(f.type, 'mode');
  assert.strictEqual(f.mode, 'work');
  assert.strictEqual(f.freedom, 'readonly');
  assert.ok(f.note.length > 0);
});
ok('definitions 返回双矩阵与交集规则且不可被外部篡改', () => {
  const d = mr.definitions();
  assert.deepStrictEqual(d.modes.map((m) => m.id), ['chat', 'work', 'upgrade']);
  assert.deepStrictEqual(d.freedoms.map((f) => f.id), ['auto', 'plan', 'readonly']);
  assert.strictEqual(d.defaults.mode, 'chat');
  assert.strictEqual(d.defaults.freedom, 'plan');
  d.matrixByMode.work.caps.write = false; // 篡改返回值
  assert.strictEqual(mr.MODE_MATRIX.work.caps.write, true); // 内部矩阵不受影响
});

console.log(`总计：${pass} passed, 0 failed`);
