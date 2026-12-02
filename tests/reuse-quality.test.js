'use strict';
/**
 * 低质答案不再复用：被「重新查询 / 重新生成」标记过的答案不再进复用池。
 * 运行：node tests/reuse-quality.test.js
 */
process.env.LINGXI_DEFAULT_DATA = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'lingxi-reuse-')
);
const assert = require('assert');
const conv = require('../lib/conv');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };

const c = conv.create('复用质量测试');
conv.append(c.id, { role: 'user', content: '量子纠缠的基本原理是什么' });
const a = conv.appendWithId(c.id, {
  role: 'assistant',
  content: '量子纠缠是两个粒子共享量子态的现象，测量一个会瞬时影响另一个的状态，但无法超光速传递信息。',
});
ok(a && a.id, '答案已落库');
ok(!!conv.findReusableAnswer({ query: '量子纠缠的基本原理是什么' }), '标记前能命中复用');

const n = conv.blockReuse([a.id]);
ok(n === 1, 'blockReuse 标记一条');
ok(conv.blockReuse([a.id]) === 0, '重复标记不重复计数');
ok(!conv.findReusableAnswer({ query: '量子纠缠的基本原理是什么' }), '标记后不再命中复用');
ok(conv.get(c.id).messages.some((m) => m.id === a.id && m.reuseBlocked), '标记已持久化到消息');

console.log(`\n复用质量：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
