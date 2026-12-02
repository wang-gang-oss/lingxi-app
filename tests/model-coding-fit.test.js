'use strict';
const assert = require('assert');
const fit = require('../lib/model-coding-fit');

let pass = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '-', e.message); process.exitCode = 1; }
}

console.log('model-coding-fit 单测');

t('parseParams 解析各类参数量', () => {
  assert.strictEqual(fit.parseParams('7.6B'), 7.6);
  assert.strictEqual(fit.parseParams('9.0B'), 9);
  assert.strictEqual(fit.parseParams('1.5B'), 1.5);
  assert.strictEqual(fit.parseParams('3.9B'), 3.9);
  assert.strictEqual(fit.parseParams(7.6), 7.6);
  assert.strictEqual(fit.parseParams(''), 0);
  assert.strictEqual(fit.parseParams('参数量未知'), 0);
});

t('7B+ 原生工具接口 = 擅长编码', () => {
  const g = fit.grade({ id: 'qwen3.5:9b', paramSize: '9.0B', toolMode: 'native' });
  assert.strictEqual(g.level, 'strong');
  assert.strictEqual(g.label, '擅长编码');
  assert.strictEqual(g.native, true);
});

t('7B+ 文本协议 = 可编码', () => {
  const g = fit.grade({ id: 'big:text', paramSize: '7.6B', toolMode: 'text' });
  assert.strictEqual(g.level, 'ok');
  assert.strictEqual(g.label, '可编码');
});

t('3~7B 原生工具 = 可编码', () => {
  const g = fit.grade({ id: 'mid:native', paramSize: '4.0B', toolMode: 'native' });
  assert.strictEqual(g.level, 'ok');
});

t('小模型（1.5B / 3.9B 文本）= 编码较弱', () => {
  assert.strictEqual(fit.grade({ id: 'small', paramSize: '1.5B' }).level, 'weak');
  assert.strictEqual(fit.grade({ id: 'gemma3:4b', paramSize: '3.9B', toolMode: 'text' }).level, 'weak');
});

t('参数量未知按保守档 weak', () => {
  const g = fit.grade({ id: 'unknown' });
  assert.strictEqual(g.level, 'weak');
  assert.ok(g.reason.includes('保守'));
});

t('云端模型 = 擅长编码', () => {
  const g = fit.grade({ id: 'deepseek', source: 'cloud' });
  assert.strictEqual(g.level, 'strong');
});

t('recommend 本地优先、排除当前选中', () => {
  const cur = fit.grade({ id: 'small', paramSize: '1.5B' });
  const strong = fit.grade({ id: 'qwen3.5:9b', paramSize: '9.0B', toolMode: 'native' });
  const r = fit.recommend([
    { ref: 'local:small', label: '小模型', source: 'local', usable: true, coding: cur, params: 1.5 },
    { ref: 'local:qwen3.5:9b', label: 'qwen3.5:9b', source: 'local', usable: true, coding: strong, params: 9 },
    { ref: 'cloud:deepseek', label: 'DeepSeek', source: 'cloud', usable: true, coding: strong, params: 0 },
  ], 'local:small');
  assert.ok(r);
  assert.strictEqual(r.ref, 'local:qwen3.5:9b'); // 本地优先
  assert.strictEqual(r.label, 'qwen3.5:9b');
});

t('recommend 无可推荐时返回 null', () => {
  assert.strictEqual(fit.recommend([], 'local:x'), null);
  assert.strictEqual(fit.recommend([
    { ref: 'local:small', coding: fit.grade({ paramSize: '1.5B' }), usable: true },
  ], ''), null);
  assert.strictEqual(fit.recommend([
    { ref: 'local:strong', coding: fit.grade({ paramSize: '9B', toolMode: 'native' }), usable: false },
  ], ''), null); // 不可用不推荐
});

console.log(`通过 ${pass}/9`);
