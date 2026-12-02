'use strict';
/*
 * 编码项目工作区离线自测（批次 2）。
 * 用临时 dataRoot 隔离，不碰真实 data 目录；覆盖 CRUD、路径安全、零侵入会话。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 在 require 之前把 dataRoot 指到临时目录
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ws-'));
process.env.LINGXI_DEFAULT_DATA = tmp;
delete process.env.LINGXI_POINTER;
const ws = require('../lib/coding-workspace');

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
console.log('# 编码项目工作区自测');

let proj;
ok('create 建索引+project.json+workspace/snapshots/tests 骨架', () => {
  proj = ws.create({ name: '天气工具', stack: 'node', testCmd: 'npm test' });
  assert.ok(proj.id);
  assert.strictEqual(proj.name, '天气工具');
  assert.strictEqual(proj.stack, 'node');
  assert.ok(fs.existsSync(path.join(tmp, 'coding', proj.id, 'project.json')));
  assert.ok(fs.existsSync(path.join(tmp, 'coding', proj.id, 'workspace')));
  assert.ok(fs.existsSync(path.join(tmp, 'coding', proj.id, 'snapshots')));
  assert.ok(fs.existsSync(path.join(tmp, 'coding', proj.id, 'tests')));
});

ok('list 返回项目摘要', () => {
  const l = ws.list();
  assert.strictEqual(l.length, 1);
  assert.strictEqual(l[0].id, proj.id);
  assert.strictEqual(l[0].source, 'generated');
});

ok('get 按 id 读回完整配置', () => {
  const p = ws.get(proj.id);
  assert.strictEqual(p.testCmd, 'npm test');
  assert.deepStrictEqual(p.allowedDirs, []);
});

ok('update 只改白名单字段并同步索引', () => {
  const p = ws.update(proj.id, { name: '天气工具v2', startCmd: 'npm start', evil: 'x' });
  assert.strictEqual(p.name, '天气工具v2');
  assert.strictEqual(p.startCmd, 'npm start');
  assert.strictEqual(p.evil, undefined);
  assert.strictEqual(ws.list()[0].name, '天气工具v2');
});

ok('workspaceOf 与 mode-router 锚点一致', () => {
  const mr = require('../lib/mode-router');
  assert.strictEqual(ws.workspaceOf(proj.id), mr.workspaceRootFor(proj.id));
});

ok('safeId 挡路径穿越', () => {
  assert.strictEqual(ws.safeId('../etc'), false);
  assert.strictEqual(ws.safeId('a/b'), false);
  assert.strictEqual(ws.safeId('abc-123_XYZ'), true);
});

ok('get/remove 对非法 id 安全返回', () => {
  assert.strictEqual(ws.get('../../x'), null);
  assert.strictEqual(ws.remove('../x').ok, false);
});

ok('remove 归档目录、删索引，不动会话文件', () => {
  // 造一个假的会话文件，确认删除编码项目不碰它
  const sessFile = path.join(tmp, 'projects.json');
  fs.writeFileSync(sessFile, '{"projects":[]}', 'utf8');
  const r = ws.remove(proj.id);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(ws.list().length, 0);
  assert.ok(fs.existsSync(sessFile), '会话文件必须原样保留');
  // 归档目录以 .archived- 前缀留在 coding 下
  const left = fs.readdirSync(path.join(tmp, 'coding')).filter((n) => n.startsWith('.archived-'));
  assert.strictEqual(left.length, 1);
});

ok('tree 返回代码地图入口', () => {
  const p2 = ws.create({ name: '第二个', stack: 'python' });
  const t = ws.tree(p2.id);
  assert.strictEqual(t.id, p2.id);
  assert.strictEqual(t.stack, 'python');
  assert.ok(t.root.endsWith(path.join(p2.id, 'workspace')));
});

console.log(`总计：${pass} passed, 0 failed`);
