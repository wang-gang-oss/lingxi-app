'use strict';
/**
 * 回归测试：联网回答里出现「素材根本没有的精确事实」必须被识别。
 * 样本来自真实截图：用户问「LGDnbw下一场比赛是哪天」，素材只到 11-07
 * （LGD.NBW 被 TTG 4:0 淘汰、告别年总），模型却编出「11月18日 15:00 对阵 深圳 VSG」。
 * 运行：node tests/grounding-claims.test.js
 */
const assert = require('assert');
const { findUngroundedClaims } = require('../lib/agent-chat');

// 用真实检索复现时的素材（pickWebItems 后的形态）
const items = [
  { title: 'TTG回应挺进年总败决', date: '2026-11-07', site: 'sina.cn',
    _facts: ['11月7日，广州TTG以4:0战胜杭州LGD.NBW，晋级2026KPL年度总决赛淘汰赛败者组决赛'],
    _text: '11月7日 广州TTG 4:0 胜 杭州LGD.NBW' },
  { title: '流言板 杭州LGD.NBW遗憾告别2026KPL年度总决赛淘汰赛舞台', date: '2026-11-07', site: 'bbs.hupu.com',
    _facts: ['杭州LGD.NBW遗憾告别2026KPL年度总决赛淘汰赛舞台'],
    _text: '杭州LGD.NBW遗憾告别淘汰赛舞台' },
  { title: 'LGD.NBW晋级败者组第二轮', date: '2026-11-01', site: 'bbs.hupu.com',
    _facts: ['2026-11-01以4:3战胜对手后，杭州LGD.NBW晋级KPL年度总决赛淘汰赛败者组第二轮'],
    _text: '11月1日 LGD.NBW 4:3 胜 KSG' },
];

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '→', e.message); }
}

console.log('接地校验测试：');
check('真实幻觉：11月18日 15:00 深圳 VSG → 拦', () => {
  const r = findUngroundedClaims('杭州LGD.NBW下一场比赛是2026年11月18日，15:00，对阵深圳VSG。', items);
  assert.strictEqual(r.bad, true, '没拦住编造答案');
  assert(r.reasons.some((x) => x.includes('11月18日')), '没指出未知日期');
  assert(r.reasons.some((x) => x.includes('VSG')) || r.reasons.some((x) => x.includes('15:00')), '没指出未知对手/时刻');
});

check('豆包式正确推断：已淘汰无下一场 → 不拦', () => {
  const r = findUngroundedClaims('目前没有下一场了：LGD.NBW本赛季已出局。11月7日他被广州TTG 4:0 淘汰，止步于此；11月14日总决赛是WB对JDG，与LGD无关。', items);
  assert.strictEqual(r.bad, false, '正确推断被误判为编造：' + r.reasons.join('/'));
});

check('只从素材日期推断（无对手无时刻）→ 不拦', () => {
  const r = findUngroundedClaims('他们11月7日被淘汰了，之后就没有比赛安排。', items);
  assert.strictEqual(r.bad, false, '单未知日期被误判');
});

check('未知对手但日期来自素材 → 不拦（避免误伤合法推断）', () => {
  const r = findUngroundedClaims('11月7日他们输给了对手，接下来对阵新对手。', items);
  assert.strictEqual(r.bad, false, '日期来自素材不应因对手词单独拦截');
});

check('编造日期+未知时刻 → 拦', () => {
  const r = findUngroundedClaims('下一场是12月3日晚上19:30开打。', items);
  assert.strictEqual(r.bad, true, '编造日期+时刻没拦住');
});

check('编造日期+未知对手 → 拦', () => {
  const r = findUngroundedClaims('12月3日对阵北京WB。', items);
  assert.strictEqual(r.bad, true, '编造日期+对手没拦住');
});

check('素材里真实存在的日期+对手 → 不拦', () => {
  const r = findUngroundedClaims('11月1日LGD.NBW对阵KSG，以4:3取胜。', items);
  assert.strictEqual(r.bad, false, '真实事实被误判：' + r.reasons.join('/'));
});

check('空答案不拦', () => {
  assert.strictEqual(findUngroundedClaims('', items).bad, false);
  assert.strictEqual(findUngroundedClaims('不知道', []).bad, false);
});

// 时态倒置检测（用固定 now=2026-11-18）
console.log('\n时态倒置检测：');
const NOW = new Date(2026, 10, 18);
check('「将于11月7日对阵」→ 拦（过去的日期说成将来）', () => {
  const r = findUngroundedClaims('LGD.NBW将于11月7日在败者组半决赛对阵广州TTG。', items, NOW);
  assert.strictEqual(r.bad, true, '时态倒置没拦住');
  assert(r.reasons.some((x) => x.includes('过去的日期说成将来')), '没给出时态倒置原因');
});
check('「下一场是11月5日」→ 拦', () => {
  const r = findUngroundedClaims('下一场比赛是11月5日对阵EDG.M。', items, NOW);
  assert.strictEqual(r.bad, true, '下一场+过去日期没拦住');
});
check('「11月7日被淘汰了」（过去时，无将来措辞）→ 不拦', () => {
  const r = findUngroundedClaims('他们11月7日被广州TTG 4:0淘汰，已出局。', items, NOW);
  assert.strictEqual(r.bad, false, '正常过去时陈述被误判：' + r.reasons.join('/'));
});
check('「目前没有下一场，已结束」→ 不拦', () => {
  const r = findUngroundedClaims('目前没有下一场比赛，已结束。11月7日被广州TTG淘汰。', items, NOW);
  assert.strictEqual(r.bad, false, '正确答案被误判：' + r.reasons.join('/'));
});
check('「下一场12月3日」（未来日期）→ 不算时态倒置', () => {
  const r = findUngroundedClaims('下一场是12月3日对阵北京WB。', items, NOW);
  // 12月3日 > 11月18日，不是时态倒置；但它是素材没有的日期+对手 → 仍应拦（fabricated）
  assert.strictEqual(r.bad, true, '纯编造的未来事实也应拦');
  assert(!r.reasons.some((x) => x.includes('过去的日期说成将来')), '未来日期不该判时态倒置');
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
