'use strict';
/*
 * 结构化文件编辑离线自测（批次 2）。
 * 覆盖五类操作、原子提交、old 唯一性、路径穿越、Diff、快照回滚。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fe = require('../lib/file-edit');

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
console.log('# 结构化文件编辑自测');

let root;
function fresh() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-edit-'));
  fs.writeFileSync(path.join(root, 'a.js'), 'const a = 1;\nconst b = 2;\n');
  return root;
}

ok('edit：精确 old→new 替换', () => {
  fresh();
  const r = fe.apply(root, [{ op: 'edit', path: 'a.js', old: 'const a = 1;', new: 'const a = 10;' }]);
  assert.strictEqual(r.ok, true);
  assert.match(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), /const a = 10;/);
  assert.match(r.diff, /^-const a = 1;/m);
  assert.match(r.diff, /^\+const a = 10;/m);
});

ok('edit：old 找不到 → 结构化错误且不落盘', () => {
  fresh();
  const before = fs.readFileSync(path.join(root, 'a.js'), 'utf8');
  const r = fe.apply(root, [{ op: 'edit', path: 'a.js', old: 'NOT_EXIST', new: 'x' }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.kind, 'old_not_found');
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), before);
});

ok('edit：old 不唯一 → 拒绝（不静默改第一处）', () => {
  fresh();
  fs.writeFileSync(path.join(root, 'dup.txt'), 'x\nx\nx');
  const r = fe.apply(root, [{ op: 'edit', path: 'dup.txt', old: 'x', new: 'y' }]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.kind, 'old_ambiguous');
});

ok('create / insert / delete / rename 五类操作', () => {
  fresh();
  const r = fe.apply(root, [
    { op: 'create', path: 'new.txt', content: 'hello\nworld' },
    { op: 'insert', path: 'new.txt', line: 2, text: 'inserted' },
  ]);
  assert.strictEqual(r.ok, true);
  assert.match(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), /inserted/);
  const r2 = fe.apply(root, [{ op: 'rename', from: 'new.txt', to: 'renamed.txt' }]);
  assert.strictEqual(r2.ok, true);
  assert.ok(fs.existsSync(path.join(root, 'renamed.txt')));
  const r3 = fe.apply(root, [{ op: 'delete', path: 'renamed.txt' }]);
  assert.strictEqual(r3.ok, true);
  assert.ok(!fs.existsSync(path.join(root, 'renamed.txt')));
});

ok('原子提交：一批里后一步失败 → 全批不落盘', () => {
  fresh();
  const before = fs.readFileSync(path.join(root, 'a.js'), 'utf8');
  const r = fe.apply(root, [
    { op: 'edit', path: 'a.js', old: 'const a = 1;', new: 'const a = 99;' },
    { op: 'edit', path: 'a.js', old: 'MISSING', new: 'x' },
  ]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), before);
});

ok('路径穿越 ../ 被拒', () => {
  fresh();
  const r = fe.apply(root, [{ op: 'create', path: '../evil.txt', content: 'x' }]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /越界/);
});

ok('绝对路径被拒', () => {
  fresh();
  const r = fe.apply(root, [{ op: 'create', path: path.join(os.tmpdir(), 'abs-evil.txt'), content: 'x' }]);
  assert.strictEqual(r.ok, false);
});

ok('同路径重复 create 被拒（第二个报已存在）', () => {
  fresh();
  const r = fe.apply(root, [
    { op: 'create', path: 'x.txt', content: '1' },
    { op: 'create', path: 'x.txt', content: '2' },
  ]);
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /已存在/);
});

ok('快照可恢复', () => {
  fresh();
  const r = fe.apply(root, [{ op: 'edit', path: 'a.js', old: 'const a = 1;', new: 'const a = 777;' }]);
  assert.strictEqual(r.ok, true);
  const back = fe.restoreFromSnapshot(root, r.snapshot);
  assert.strictEqual(back.ok, true);
  assert.match(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), /const a = 1;/);
});

console.log(`总计：${pass} passed, 0 failed`);
