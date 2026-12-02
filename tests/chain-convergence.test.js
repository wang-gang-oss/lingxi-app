'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const ac = fs.readFileSync(path.join(root, 'lib', 'agent-chat.js'), 'utf8');
const sv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const quick = fs.readFileSync(path.join(root, 'electron', 'quick.html'), 'utf8');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

ok('浮窗补齐 answer_replace 帧解析（与主界面口径一致）', () => {
  assert.ok(/j\.type === 'answer_replace'/.test(quick));
  assert.ok(/got = j\.text/.test(quick), '未用帧里的 text 整体替换');
});

ok('旧链路让位时记录路由统计', () => {
  assert.ok(/fallbackStats\.record\('legacy_route'/.test(sv));
  assert.ok(/reason: .*attachment/.test(sv), '未区分附件让位');
  assert.ok(/reason: 'agent_error'/.test(sv), '未记录异常回退');
});

ok('三处事实块构造已抽为单一 helper', () => {
  assert.ok(/function buildFactBlock\(items, query\)/.test(ac));
  const calls = (ac.match(/buildFactBlock\(/g) || []).length;
  assert.ok(calls >= 4, `调用次数不足：${calls}`); // 1 定义 + 3 调用
  // 旧的内联构造已消失
  assert.ok(!/keyFacts2/.test(ac));
  assert.ok(!/keyFacts3/.test(ac));
});

ok('不删任何链路：agentChat 前置调用与旧链路主体仍在', () => {
  assert.ok(/const handled = await agentChat\(req, res\)/.test(sv));
  assert.ok(/serveLocalModel|baseSysForCloud/.test(sv));
  assert.ok(/function runScheduledTask/.test(sv));
});

ok('二次生成与防编造层未被移除', () => {
  ['findUngroundedClaims', 'timeAnswerMissesFact', 'composeFacts', 'detectContextLeak'].forEach((fn) => {
    assert.ok(ac.includes(fn), '缺少 ' + fn);
  });
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
