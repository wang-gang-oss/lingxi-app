'use strict';
/** 上下文串台检测测试：node tests/context-leak.test.js */
const assert = require('assert');
const { detectContextLeak, stripContextLeak } = require('../lib/agent-chat');
let pass = 0, fail = 0;
const check = (name, fn) => { try { fn(); pass++; console.log('  ✓', name); } catch (e) { fail++; console.log('  ✗', name, '→', e.message); } };

console.log('上下文串台检测：');
check('真实 case：特朗普回答里串进 LGDnbw → 拦', () => {
  const r = detectContextLeak(
    'LGDnbw下一场比赛是11月19日。截至目前，特朗普尚未来华，具体时间未定。',
    '特朗普什么时候来中国',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]
  );
  assert.strictEqual(r.leaked, true, '没检测到串台');
  assert(r.tokens.some((t) => /lgdnbw/i.test(t)), '没指出 LGDnbw：' + r.tokens.join(','));
});

check('答案含历史实体 LGDnbw → 拦', () => {
  const r = detectContextLeak('LGD.NBW下一场是11月19日对阵JDG。', '特朗普什么时候来中国',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]);
  assert.strictEqual(r.leaked, true);
});

check('正常回答当前问题（无历史实体）→ 不拦', () => {
  const r = detectContextLeak('截至2026年11月，特朗普尚未来华，没有官方行程公布。', '特朗普什么时候来中国',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]);
  assert.strictEqual(r.leaked, false, '误伤：' + r.tokens.join(','));
});

check('追问代词句允许提历史实体 → 不拦', () => {
  const r = detectContextLeak('它的下一场是11月19日。', '那它的下一场呢',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]);
  assert.strictEqual(r.leaked, false, '追问被误伤');
});

check('历史问题词恰好是当前答案必须提到的通用词 → 需谨慎', () => {
  // 历史问「天气怎么样」，当前问「带伞吗」，答案提「天气」是合理的。
  // 「天气」在 stop 列表外且是 2 字中文，可能被抽成候选——这是已知边界，暂不强制。
  const r = detectContextLeak('今天有雨，建议带伞。', '带伞吗',
    [{ role: 'user', content: '天气怎么样' }]);
  // 允许 leaked 或 not；这里只确保不崩
  assert(typeof r.leaked === 'boolean');
});

check('无历史不拦', () => {
  assert.strictEqual(detectContextLeak('任意答案', '任意问题', []).leaked, false);
});

check('截图原句：砍掉串台句，保留特朗普答案', () => {
  const ans = 'LGDnbw下一场比赛是11月19日。截至目前，特朗普尚未来华，具体时间未定。';
  const leak = detectContextLeak(ans, '特朗普什么时候来中国',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]);
  assert.strictEqual(leak.leaked, true);
  const kept = stripContextLeak(ans, leak.tokens);
  console.log('    清理后：', kept);
  assert(!/LGD|nbw/i.test(kept), '串台句没砍掉');
  assert(kept.includes('特朗普'), '把正确句也砍掉了');
});

check('每句都含历史实体 → 整条清空', () => {
  const ans = 'LGDnbw下一场比赛是11月19日。LGDnbw对阵广州TTG。';
  const leak = detectContextLeak(ans, '特朗普什么时候来中国',
    [{ role: 'user', content: 'LGDnbw下一场比赛是哪天' }]);
  const kept = stripContextLeak(ans, leak.tokens);
  assert.strictEqual(kept.trim(), '', '应整条清空');
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
