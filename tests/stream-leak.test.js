'use strict';
/** 流式串台过滤测试：node tests/stream-leak.test.js */
const assert = require('assert');
const { createLeakFilter, createSentenceStream } = require('../lib/agent-chat');

let pass = 0, fail = 0;
const check = (name, fn) => {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '→', e.message); }
};

// 用户真实会话（2026-11-18 17:16，「具体一点」那轮）
const H = [
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '国家主席习近平将同俄罗斯总统普京、美国总统特朗普在深圳举行中俄美元首会晤，时间为11月19日。'],
  ['user', '杭州LGDnbw后续的比赛'],
  ['assistant', '目前没有下一场比赛。 2026-03-26以4:3的比分战胜对手后，杭州LGD.NBW成功挺进败者组第二轮，但后续比赛结果显示他们遗憾告别2026王者荣耀挑战者杯淘汰赛舞台。'],
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '特朗普将于11月19日在深圳同俄罗斯总统普京、美国总统特朗普举行中俄美元首会晤。'],
  ['user', '杭州LGDnbw后续的比赛'],
  ['assistant', '目前没有下一场比赛。'],
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '2026年11月18日至19日在深圳举行APEC领导人非正式会议。'],
  ['user', '一般工厂排产系统如何排产'],
  ['assistant', '一般工厂排产系统通过考虑生产任务、资源约束和时间限制，自动生成生产计划，以优化生产效率和资源利用率。'],
  ['user', '具体一点'],
].map(([role, content]) => ({ role, content }));

const MODEL_OUT = [
  '特朗普将于11月19日在深圳同俄罗斯总统普京、美国总统特朗普举行中俄美元首会晤。',
  '一般工厂排产系统通过考虑以下因素来安排生产：',
  '1. 订单优先级：根据客户订单的紧急程度和价值，确定优先顺序。',
  '2. 机器可用时间：记录每台机器的维护时间、故障时间以及实际生产时间。',
  '3. 物料供应：确保有足够的原材料和半成品，避免因物料短缺而延误生产。',
].join('\n');

console.log('流式串台过滤：');

check('真实 case：脏句不播出、本轮正确内容全部保留', () => {
  const f = createLeakFilter('具体一点', H);
  assert.strictEqual(f.isExempt, false);
  let emitted = '';
  const stream = createSentenceStream(f.isBad, (t) => { emitted += t; });
  // 模拟逐 token 流式，验证跨 chunk 的句子也能正确缓冲
  for (let i = 0; i < MODEL_OUT.length; i += 7) stream.push(MODEL_OUT.slice(i, i + 7));
  stream.flush();
  assert(!/特朗普|LGD|会晤/.test(emitted), '脏句混进了流式输出：' + emitted);
  assert(/排产/.test(emitted), '本轮开场句被误删');
  assert(/订单优先级/.test(emitted) && /物料供应/.test(emitted), '本轮要点被误删');
  assert(stream.dropped >= 1, '应记录丢弃句数');
});

check('流式输出与最终 strip 结果一致（不会先出现后删除）', () => {
  const f = createLeakFilter('具体一点', H);
  let emitted = '';
  const stream = createSentenceStream(f.isBad, (t) => { emitted += t; });
  stream.push(MODEL_OUT);
  stream.flush();
  const cleaned = f.strip(MODEL_OUT);
  assert.strictEqual(emitted.trim(), cleaned.trim(), '界面与落库会不一致');
});

check('正常答案（无历史话题）逐字原样播出', () => {
  const f = createLeakFilter('具体一点', H);
  const good = '工厂排产系统通常会根据以下因素进行排产：\n\n1. 订单需求：按优先级和交期排序。\n2. 工序时间：评估设置与维护时间。\n';
  let emitted = '';
  const stream = createSentenceStream(f.isBad, (t) => { emitted += t; });
  for (let i = 0; i < good.length; i += 3) stream.push(good.slice(i, i + 3));
  stream.flush();
  assert.strictEqual(emitted, good, '干净答案被改动');
  assert.strictEqual(stream.dropped, 0);
});

check('无历史 / 豁免场景不拦截任何内容', () => {
  const f = createLeakFilter('特朗普什么时候来深圳', [{ role: 'user', content: '特朗普什么时候来深圳' }]);
  let emitted = '';
  const stream = createSentenceStream(f.isBad, (t) => { emitted += t; });
  stream.push('特朗普将于11月19日在深圳出席APEC会议。');
  stream.flush();
  assert(/特朗普/.test(emitted), '当前问题自己的主体被误删');
});

check('长句无标点：超过 160 字兜底放行，不扣住不显示', () => {
  const f = createLeakFilter('具体一点', H);
  let emitted = '';
  const stream = createSentenceStream(f.isBad, (t) => { emitted += t; });
  const long = '排产需要综合考虑设备产能与订单交期，'.repeat(12);
  stream.push(long);
  assert(emitted.length > 0, '长句被吞掉');
});

check('历史答案原句复述（换标点）也能识别', () => {
  const f = createLeakFilter('具体一点', H);
  assert.strictEqual(f.isBad('特朗普将于11月19日在深圳同俄罗斯总统普京、美国总统特朗普举行中俄美元首会晤！'), true);
  assert.strictEqual(f.isBad('3. 物料供应：确保有足够的原材料和半成品。'), false);
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
