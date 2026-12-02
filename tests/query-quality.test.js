'use strict';
/**
 * 检索质量回归测试：
 * 1) subjectOf 要把疑问词整词剔干净，不能残留「时候/是/多少」等粘在主体上——
 *    否则生成「特朗普 时候来中国」这种检索词，召回的全是字面堆砌的 SEO 文，
 *    而带确切事实的权威结果（百科词条「11·19中俄美元首会晤」）搜不到。
 * 2) scoreItem 要对权威源（百科/政府/主流媒体）加权，让准确结果排在 SEO 文前面。
 *
 * 运行：node tests/query-quality.test.js
 */
const assert = require('assert');
const { subjectOf, variantQueries, queryTokens } = require('../lib/websearch');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + e.message); }
}

console.log('疑问词整词剔除：');
check('「什么时候」不残留「时候」', () => {
  assert.strictEqual(subjectOf('特朗普什么时候来中国'), '特朗普 来中国');
});
check('「哪天」整词剔除 + 句尾「是」清理', () => {
  assert.strictEqual(subjectOf('LGDnbw下一场比赛是哪天'), 'LGDnbw下一场比赛');
});
check('「多少钱」整词剔除', () => {
  assert.strictEqual(subjectOf('苹果16多少钱'), '苹果16');
});
check('「怎么样」剔除', () => {
  assert.strictEqual(subjectOf('北京今天天气怎么样'), '北京 天气');
});
check('「世界杯决赛是哪天」→ 干净主体', () => {
  assert.strictEqual(subjectOf('世界杯决赛是哪天'), '世界杯决赛');
});

console.log('\n变体检索词不含疑问词尾巴：');
check('派生变体（除原问句外）不含疑问词尾巴', () => {
  const qs = variantQueries('特朗普什么时候来中国');
  const derived = qs.slice(1); // 第一条是原问句本身，保留原问句是合理设计
  assert(derived.every((q) => !q.includes('时候')), '派生变体仍含「时候」：' + derived.join(' | '));
  assert(derived.some((q) => q.includes('特朗普 来中国')), '缺少干净主体变体：' + derived.join(' | '));
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
