'use strict';
// 文档生成附件：资料拼装 / 截断 / 句子池 / 参考来源 的纯函数回归
const assert = require('assert');
const ga = require('../lib/gen-attach');
const gen = require('../lib/gen');

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); pass++; }
  catch (e) { fails.push(`${name}: ${e.message}`); }
}

// ---------- cleanText ----------
t('cleanText 去掉 NUL、压空格与多余换行', () => {
  assert.strictEqual(ga.cleanText('a\u0000b  c\n\n\n\nd', 100), 'a b c\n\nd');
});
t('cleanText 按上限截断', () => {
  assert.strictEqual(ga.cleanText('abcdef', 3), 'abc');
});

// ---------- buildContext ----------
const DOC = {
  name: '年度预算.txt', ext: 'txt', kind: 'doc',
  text: '灵犀测试项目总预算为 9876 万元。负责人张三，交付日期 2026 年 12 月。',
  chars: 40, note: '',
};
t('buildContext 产出资料块与参考来源', () => {
  const r = ga.buildContext([DOC]);
  assert.ok(r.text.includes(ga.HEAD));
  assert.ok(r.text.includes('[资料1]'));
  assert.ok(r.text.includes('《年度预算.txt》'));
  assert.ok(r.text.includes('9876 万元'));
  assert.strictEqual(r.parts, 1);
  assert.strictEqual(r.refs.length, 1);
  assert.strictEqual(r.refs[0].doc, '年度预算.txt');
  assert.strictEqual(r.refs[0].loc, '上传附件');
});
t('buildContext 多附件按序编号', () => {
  const r = ga.buildContext([DOC, { ...DOC, name: '第二份.pdf', ext: 'pdf' }]);
  assert.ok(r.text.includes('[资料1]'));
  assert.ok(r.text.includes('[资料2]'));
  assert.strictEqual(r.refs.length, 2);
  assert.strictEqual(r.refs[1].doc, '第二份.pdf');
});
t('buildContext 跳过无正文的附件', () => {
  const r = ga.buildContext([{ ...DOC, name: '空.txt', text: '   ' }, DOC]);
  assert.strictEqual(r.parts, 1);
  assert.ok(r.text.includes('《年度预算.txt》'));
  assert.ok(!r.text.includes('《空.txt》'));
});
t('buildContext 单个附件超预算时截断并标注节选', () => {
  const long = '甲'.repeat(ga.PER_DOC + 500);
  const r = ga.buildContext([{ ...DOC, text: long, chars: long.length }], ga.PER_DOC + 100);
  assert.ok(r.text.includes('正文较长，此处为节选'));
  assert.ok(r.text.indexOf('甲') >= 0);
  // 正文长度被限制在 PER_DOC，不应把全文塞进提示词
  const body = r.text.split('\n').slice(1).join('\n');
  assert.ok(body.length < ga.PER_DOC + 1000);
});
t('buildContext 总预算耗尽后不再追加', () => {
  const parts = Array.from({ length: 5 }, (_, i) => ({
    ...DOC, name: `附件${i}.txt`,
    text: '数'.repeat(1500), chars: 1500,
  }));
  const r = ga.buildContext(parts, 3200);
  assert.ok(r.parts <= 3, `实际 ${r.parts} 个资料块`);
  assert.strictEqual(r.refs.length, r.parts);
});
t('buildContext 无有效资料时返回空文本', () => {
  const r = ga.buildContext([]);
  assert.strictEqual(r.text, '');
  assert.deepStrictEqual(r.refs, []);
});
t('buildContext 图片资料的来源标注与 refs', () => {
  const r = ga.buildContext([{
    name: '白板照片.png', ext: 'png', kind: 'image',
    text: '[图片1] 白板上写着 Q3 目标 3200 万。', chars: 25, note: '模型读图摘要',
  }]);
  assert.ok(r.text.includes('用户上传图片（模型读图摘要）'));
  assert.ok(r.text.includes('模型读图摘要'));
  assert.strictEqual(r.refs[0].loc, '上传图片 · 读图摘要');
});

// ---------- gen.attachSentences（模板兜底路径） ----------
t('attachSentences 能从资料文本切出带出处的句子', () => {
  const ctx = ga.buildContext([DOC]).text;
  const s = gen.attachSentences(ctx);
  assert.ok(s.length >= 2, `实际 ${s.length} 句`);
  assert.ok(s.some((x) => x.text.includes('9876')));
  assert.ok(s.every((x) => x.src === '附件《年度预算.txt》'));
  assert.ok(s.every((x) => x.text.length >= 8 && x.text.length <= 92));
});
t('attachSentences 空输入返回空数组', () => {
  assert.deepStrictEqual(gen.attachSentences(''), []);
});
t('attachSentences 不把说明文字当正文', () => {
  const ctx = ga.buildContext([DOC]).text;
  const s = gen.attachSentences(ctx);
  assert.ok(!s.some((x) => x.text.includes('以上资料仅作为写作依据')));
  assert.ok(!s.some((x) => x.text.includes('————')));
});

// ---------- gen.mergeRefs ----------
const A = { doc: '预算.txt', loc: '上传附件', snippet: 'a' };
const B = { doc: '知识库.pdf', loc: '第 2 页', snippet: 'b' };
t('mergeRefs 附件排在知识库之前', () => {
  assert.deepStrictEqual(gen.mergeRefs([A], [B]), [A, B]);
});
t('mergeRefs 去重同名同位置', () => {
  assert.deepStrictEqual(gen.mergeRefs([A], [A, B]), [A, B]);
});
t('mergeRefs 遵守条数上限', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ ...A, doc: `f${i}.txt` }));
  assert.strictEqual(gen.mergeRefs([], many, 5).length, 5);
});

console.log(`gen-attach: ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.error('  ✗ ' + f);
  process.exit(1);
}
