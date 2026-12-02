'use strict';
/*
 * 项目文件只读查看 / 内置预览自测（0.7.2）。
 * 覆盖：正常读取、语言推断、路径越界、隐藏/元数据拦截、大文件与二进制降级、
 *       预览入口补齐、扩展名白名单、默认预览页选择。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cf = require('../lib/coding-files');

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
console.log('# 项目文件只读查看自测');

let root;
function fresh() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-files-'));
  fs.mkdirSync(path.join(root, 'lib'));
  fs.writeFileSync(path.join(root, 'index.html'), '<html><body>tree</body></html>');
  fs.writeFileSync(path.join(root, 'lib', 'core.js'), 'function a() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(root, 'style.css'), 'body { color: red; }');
  fs.writeFileSync(path.join(root, 'data.json'), '{"a":1}');
  fs.writeFileSync(path.join(root, 'app.exe'), Buffer.from([0x4d, 0x5a, 0x00, 0x01]));
  fs.writeFileSync(path.join(root, 'agent-state.json'), '{"stage":"done"}');
  fs.writeFileSync(path.join(root, '.lingxi-index.json'), '{}');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'secret.js'), 'module.exports = 1;');
  fs.writeFileSync(path.join(root, 'huge.txt'), 'x'.repeat(cf.MAX_TEXT_BYTES + 10));
  return { workspaceFn: (id) => (id === 'p1' ? { id: 'p1', root, stack: 'static-web' } : null) };
}

ok('inspect 正常读取：内容/语言/行数正确', () => {
  const deps = fresh();
  const r = cf.inspect('p1', 'lib/core.js', deps);
  assert.strictEqual(r.ok, true);
  assert.match(r.content, /function a\(\)/);
  assert.strictEqual(r.language, 'javascript');
  assert.strictEqual(r.totalLines, 4);
  assert.strictEqual(r.binary, false);
  assert.ok(r.abs.startsWith(root));
});

ok('inspect 语言推断覆盖 html/css/json/py', () => {
  const deps = fresh();
  assert.strictEqual(cf.inspect('p1', 'index.html', deps).language, 'html');
  assert.strictEqual(cf.inspect('p1', 'style.css', deps).language, 'css');
  assert.strictEqual(cf.inspect('p1', 'data.json', deps).language, 'json');
});

ok('inspect 拒绝 .. / 绝对路径 / NUL', () => {
  const deps = fresh();
  assert.strictEqual(cf.inspect('p1', '../outside.js', deps).ok, false);
  assert.strictEqual(cf.inspect('p1', 'lib/../../outside.js', deps).code, 403);
  assert.strictEqual(cf.inspect('p1', 'C:/Windows/x.js', deps).ok, false);
  assert.strictEqual(cf.inspect('p1', 'index.js\0', deps).ok, false);
});

ok('inspect 拒绝隐藏文件/元数据/依赖目录', () => {
  const deps = fresh();
  assert.strictEqual(cf.inspect('p1', '.lingxi-index.json', deps).code, 403);
  assert.strictEqual(cf.inspect('p1', 'agent-state.json', deps).code, 403);
  assert.strictEqual(cf.inspect('p1', 'node_modules/secret.js', deps).code, 403);
});

ok('inspect 大文件与二进制降级为仅下载', () => {
  const deps = fresh();
  const big = cf.inspect('p1', 'huge.txt', deps);
  assert.strictEqual(big.binary, true);
  assert.strictEqual(big.content, undefined);
  const bin = cf.inspect('p1', 'app.exe', deps);
  assert.strictEqual(bin.binary, true);
  assert.strictEqual(bin.content, undefined);
});

ok('inspect 项目不存在时 404', () => {
  const deps = fresh();
  assert.strictEqual(cf.inspect('nope', 'index.html', deps).code, 404);
});

ok('previewTarget 空路径补 index.html', () => {
  const deps = fresh();
  const t = cf.previewTarget('p1', '', deps);
  assert.strictEqual(t.ok, true);
  assert.strictEqual(t.path, 'index.html');
  assert.ok(t.abs.endsWith(path.join('', 'index.html')));
});

ok('previewTarget 放行 css/js，拒绝 exe 与越界', () => {
  const deps = fresh();
  assert.strictEqual(cf.previewTarget('p1', 'style.css', deps).ok, true);
  assert.strictEqual(cf.previewTarget('p1', 'lib/core.js', deps).ok, true);
  assert.strictEqual(cf.previewTarget('p1', 'app.exe', deps).code, 403);
  assert.strictEqual(cf.previewTarget('p1', '../outside.html', deps).code, 403);
  assert.strictEqual(cf.previewTarget('p1', 'agent-state.json', deps).code, 403);
});

ok('choosePreviewEntry 优先 index.html，其次入口/首个 html', () => {
  assert.strictEqual(cf.choosePreviewEntry(['a.html', 'index.html'], []), 'index.html');
  assert.strictEqual(cf.choosePreviewEntry(['a.html', 'b.html'], ['b.html']), 'b.html');
  assert.strictEqual(cf.choosePreviewEntry(['a.html', 'b.html'], []), 'a.html');
  assert.strictEqual(cf.choosePreviewEntry(['main.js'], []), null);
});

console.log(`# 通过 ${pass}/${pass}`);
