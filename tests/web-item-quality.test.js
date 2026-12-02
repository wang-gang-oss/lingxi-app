'use strict';
/**
 * 素材质量筛选回归测试：pickWebItems 应先按质量排序再取，
 * 不能让网页噪声/标题党挤掉含确切事实的权威结果。
 * 运行：node tests/web-item-quality.test.js
 */
const assert = require('assert');
const { webItemQuality, factLines, cleanWebText } = require('../lib/websearch');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + e.message); }
}
function factsOf(title, raw, query) {
  const src = title ? `${title}。${raw}` : raw;
  const f = factLines(src, { query, maxLines: 4, maxLen: 160 });
  return f.length ? f : [cleanWebText(raw, 140)];
}

const Q = '特朗普什么时候来中国';
// 真实复现里的 6 条候选：1 条有价值，5 条垃圾
const valuable = { site: 'gov.cn', title: '第33次APEC领导人非正式会议定于11月18日至19日在深圳举行', content: '第33次APEC领导人非正式会议定于2026年11月18日至19日在中国深圳举行。' };
const noise1 = { site: 'video.sina.com.cn', title: '特朗普明日将开启访华行程', content: '正在加载中... 新浪视频 桌面客户端 Windows版下载 新浪视频官方交流群 关注' };
const noise2 = { site: 'toutiao.com', title: '特朗普要来中国了,背后藏着什么大棋?', content: '特朗普要来中国串门?最近听说计划今年4月访华,具体的日子和干啥还没个准信。' };
const noise3 = { site: 'baijiahao.baidu.com', title: '嘴上说得天花乱坠!特朗普答应中国的,可能全不作数', content: '事情得从11月3号那场美国中期选举说起,可能全不作数,拭目以待。' };

console.log('单条质量打分：');
const qv = webItemQuality(valuable, factsOf(valuable.title, valuable.content, Q), Q);
const qn1 = webItemQuality(noise1, factsOf(noise1.title, noise1.content, Q), Q);
const qn2 = webItemQuality(noise2, factsOf(noise2.title, noise2.content, Q), Q);
const qn3 = webItemQuality(noise3, factsOf(noise3.title, noise3.content, Q), Q);
console.log(`  有价值=${qv} 噪声1=${qn1} 噪声2=${qn2} 噪声3=${qn3}`);
check('权威确切事实分 > 网页UI噪声', () => assert(qv > qn1, `${qv} 应 > ${qn1}`));
check('权威确切事实分 > 标题党预测', () => assert(qv > qn2, `${qv} 应 > ${qn2}`));
check('权威确切事实分 > 传闻文', () => assert(qv > qn3, `${qv} 应 > ${qn3}`));

console.log('\n排序后有价值条目应排第一：');
check('按质量排序 valuable 在最前', () => {
  const items = [noise1, noise2, valuable, noise3];
  const ranked = items
    .map((it) => ({ it, q: webItemQuality(it, factsOf(it.title, it.content, Q), Q) }))
    .sort((a, b) => b.q - a.q);
  assert.strictEqual(ranked[0].it, valuable, '排第一的不是有价值条目：' + ranked.map((r) => r.q).join(','));
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
