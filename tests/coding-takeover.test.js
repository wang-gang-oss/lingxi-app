'use strict';
/**
 * 编码接管判定回归测试：验证「编码模式下明确编码需求直接进编码闭环，不先联网搜索」。
 * 由于 shouldTakeCodingTurn 定义在 server.js 内且未导出，这里用同样逻辑 + 真实模块复现判定。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const codingIntent = require('../lib/coding-intent');

// 与 server.js 中 shouldTakeCodingTurn 保持同步的判定逻辑
function shouldTake(modeVerdict, body, question) {
  const b = body || {};
  if (modeVerdict && modeVerdict.mode === 'work') {
    if (b.codingTask === true || b.codingProjectId) return true;
    if (b.skipCoding) return false;
    try {
      const spec = codingIntent.detect(question, 'work');
      return !!spec && (spec.op === 'create' || spec.op === 'modify');
    } catch (_) { return false; }
  }
  if (b.codingTask === true || b.codingProjectId) return true;
  if (modeVerdict && modeVerdict.mode === 'upgrade') return false;
  if (b.skipCoding) return false;
  try {
    const spec = codingIntent.detect(question, 'work');
    return !!spec && spec.op === 'create';
  } catch (_) { return false; }
}

const WORK = { mode: 'work' };
const CHAT = { mode: 'chat' };

test('work 档未选项目时，明确编码需求也应接管（直接编码，不联网）', () => {
  const q = '一个骑行骑手骑自行车的场景，可以使用Tree.js生成动态的骑行画面';
  assert.equal(shouldTake(WORK, {}, q), true);
  assert.equal(shouldTake(WORK, {}, '用tree.js做一个鹅骑骑自行车html'), true);
  assert.equal(shouldTake(WORK, {}, '写个把字符串转大写的命令行工具'), true);
});

test('work 档普通问答不接管（不误伤）', () => {
  assert.equal(shouldTake(WORK, {}, '解释一下这段代码的意思'), false);
  assert.equal(shouldTake(WORK, {}, '今天天气怎么样'), false);
  assert.equal(shouldTake(WORK, {}, 'Tree.js 是什么'), false);
});

test('显式标记与 skipCoding 优先级', () => {
  assert.equal(shouldTake(WORK, { codingProjectId: 'p1' }, '随便问问'), true);
  assert.equal(shouldTake(WORK, { codingTask: true }, '随便问问'), true);
  assert.equal(shouldTake(WORK, { skipCoding: true }, '写个cli工具'), false);
});

test('chat 档仍只对 create 自动接管，modify 不自动接管', () => {
  assert.equal(shouldTake(CHAT, {}, '写个cli工具'), true);
  assert.equal(shouldTake(CHAT, {}, '解释一下这段代码'), false);
});
