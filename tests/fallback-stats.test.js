'use strict';
/**
 * 兜底链统计 + 高频稳定问法的规则直答。
 * 运行：node tests/fallback-stats.test.js
 */
process.env.LINGXI_DEFAULT_DATA = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'lingxi-fbstats-')
);
const assert = require('assert');
const triage = require('../lib/triage');
const st = require('../lib/fallback-stats');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };

ok(!!triage.ruleAnswer('你好'), '「你好」走规则直答');
ok(!!triage.ruleAnswer('  HI '), '大小写/空格不敏感');
ok(!triage.ruleAnswer('特朗普什么时候来中国'), '实质问题不走规则直答');
ok(!triage.ruleAnswer('1+1=?'), '算术题不走规则直答');
ok(!triage.ruleAnswer('你好啊'), '非固定寒暄不走规则直答');

st.clear();
st.record('rule_direct', { reason: 'greeting', qLen: 2 });
st.record('grounding_retry', { reason: 'ungrounded-claim', qLen: 30 });
st.record('grounding_retry', { reason: 'time-miss', qLen: 24 });
st.record('compose_facts', { reason: 'recheck-ungrounded', qLen: 30 });
const s = st.summary();
ok(s.total === 4, `事件数=${s.total}`);
const byType = Object.fromEntries(s.types.map((x) => [x.type, x]));
ok(byType.grounding_retry.count === 2, '接地重生成计数');
ok((byType.grounding_retry.topReason || [])[0] === 'ungrounded-claim', '按原因聚合，取最高频原因');
ok(byType.rule_direct.count === 1, '规则直答计数');
ok(byType.compose_facts.count === 1, '系统归纳兜底计数');

console.log(`\n兜底统计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
