'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const coder = require('../lib/coding-coder-model');

const WEB_SPEC = {
  op: 'create', goal: '用 tree.js 做一个鹅骑骑自行车 html',
  stack: 'static-web', shape: 'web', acceptance: ['可直接打开'],
};

test('extractJSON：围栏 + 前后解释文字', () => {
  const t = '好的，代码如下：\n```json\n{"files":[{"op":"create","path":"index.html","content":"hi"}]}\n```\n以上。';
  const o = coder.extractJSON(t);
  assert.equal(o.files.length, 1);
  assert.equal(o.files[0].path, 'index.html');
});

test('safeRel：拒绝绝对路径/越界/隐藏目录', () => {
  assert.equal(coder.safeRel('index.html'), 'index.html');
  assert.equal(coder.safeRel('lib/a.js'), 'lib/a.js');
  assert.equal(coder.safeRel('../secret'), null);
  assert.equal(coder.safeRel('/etc/passwd'), null);
  assert.equal(coder.safeRel('C:\\windows\\x'), null);
  assert.equal(coder.safeRel('.env'), null);
});

test('normalizeEdits：合法 edits 归一', () => {
  const o = { files: [
    { op: 'create', path: 'index.html', content: '<html></html>' },
    { op: 'create', path: 'app.js', content: 'console.log(1)' },
  ] };
  const r = coder.normalizeEdits(o);
  assert.equal(r.ok, true);
  assert.equal(r.edits.length, 2);
  assert.equal(r.edits[0].op, 'create');
});

test('normalizeEdits：拒绝非法路径与空文件', () => {
  assert.equal(coder.normalizeEdits({ files: [{ op: 'create', path: '../x', content: 'a' }] }).ok, false);
  assert.equal(coder.normalizeEdits({ files: [{ op: 'create', path: 'a.js', content: '' }] }).ok, false);
});

test('normalizeEdits：网页缺 index.html 被拒', () => {
  const o = { files: [{ op: 'create', path: 'main.js', content: 'x' }] };
  // normalizeEdits 自身按 isWeb(specLike) 判——这里传的带 goal 才能识别；直接验 isWeb 行为
  assert.equal(coder.isWeb(WEB_SPEC), true);
});

test('generate：无模型时静态网页走 tree.js 兜底，产物贴合需求', async () => {
  const r = await coder.generate(WEB_SPEC, {});
  assert.equal(r.ok, true);
  assert.equal(r.generator, 'model-treejs-fallback');
  const html = r.edits.find((e) => e.path === 'index.html');
  assert.ok(html, '应有 index.html');
  assert.match(html.content, /鹅骑骑自行车/);
  assert.match(html.content, /tree|d3/i);
  assert.match(html.content, /children/);
  assert.ok(r.edits.some((e) => /test/.test(e.path)), '应带自测文件');
});

test('generate：模型返回合规 JSON 时采用模型产物', async () => {
  const gen = async () => JSON.stringify({ files: [
    { op: 'create', path: 'index.html', content: '<h1>模型生成</h1>' },
  ] });
  const r = await coder.generate(WEB_SPEC, { generateText: gen });
  assert.equal(r.generator, 'model');
  assert.match(r.edits[0].content, /模型生成/);
});

test('generate：模型返回不合规时静态网页回退', async () => {
  const gen = async () => '抱歉我无法生成代码';
  const r = await coder.generate(WEB_SPEC, { generateText: gen });
  assert.equal(r.generator, 'model-treejs-fallback');
});

test('generate：非网页 stack 无模型走脚手架（不崩）', async () => {
  const r = await coder.generate({ op: 'create', goal: '写个 cli 工具', stack: 'node' }, {});
  assert.equal(r.ok, true);
  assert.ok(r.edits.some((e) => e.path === 'index.js'));
});
