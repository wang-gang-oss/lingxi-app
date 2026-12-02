'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 用隔离的数据目录，不碰用户真实数据
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-proj-'));
process.env.LINGXI_DEFAULT_DATA = tmp;

const projects = require('../lib/projects');
const conv = require('../lib/conv');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

projects.clear();
conv.clear();

ok('新建项目返回 id 与规范化名称', () => {
  const p = projects.create('  客户A  ', { kbGroupId: 'g1' });
  assert.ok(p.id);
  assert.strictEqual(p.name, '客户A');
  assert.strictEqual(p.kbGroupId, 'g1');
});

ok('项目列表可读、重命名、关联知识库分组', () => {
  const p = projects.list()[0];
  const renamed = projects.rename(p.id, '客户A-华东');
  assert.strictEqual(renamed.name, '客户A-华东');
  const bound = projects.setKbGroup(p.id, 'g2');
  assert.strictEqual(bound.kbGroupId, 'g2');
  const unbound = projects.setKbGroup(p.id, '');
  assert.ok(!unbound.kbGroupId);
});

ok('会话创建带 projectId，list 白名单带出', () => {
  const p = projects.list()[0];
  const c = conv.create('测试会话', p.id);
  assert.strictEqual(c.projectId, p.id);
  const row = conv.list().find((x) => x.id === c.id);
  assert.strictEqual(row.projectId, p.id);
});

ok('老会话（无 projectId）list 里为空串，不报错', () => {
  const c = conv.create('老会话');
  const row = conv.list().find((x) => x.id === c.id);
  assert.strictEqual(row.projectId, '');
});

ok('会话可移入/移出项目', () => {
  const p = projects.list()[0];
  const c = conv.list().find((x) => x.title === '老会话');
  const moved = conv.setProject(c.id, p.id);
  assert.strictEqual(moved.projectId, p.id);
  const out = conv.setProject(c.id, '');
  assert.ok(!out.projectId);
});

ok('删项目只解绑会话，不删会话', () => {
  const p = projects.list()[0];
  const c = conv.list().find((x) => x.title === '测试会话');
  conv.setProject(c.id, p.id);
  const before = conv.list().length;
  assert.strictEqual(projects.remove(p.id), true);
  assert.strictEqual(conv.list().length, before);
  assert.ok(conv.get(c.id));
});

ok('删项目后会话 projectId 指向已不存在的 id（前端按未分组处理）', () => {
  const p2 = projects.create('临时');
  const c = conv.create('临时会话', p2.id);
  projects.remove(p2.id);
  const row = conv.list().find((x) => x.id === c.id);
  assert.strictEqual(row.projectId, p2.id); // 数据保留，由 loadHistory 回落到全部
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
