'use strict';

/**
 * 关键事实优先：验证「素材里有答案但被噪声淹没」时，确定性重排能把答案句顶到最前。
 * 运行：node tests/fact-focus.test.js
 */
const assert = require('assert');
const w = require('../lib/websearch');
const triage = require('../lib/triage');
const { timeAnswerMissesFact } = require('../lib/agent-chat');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.error('  ✗ ' + name + '\n    ' + (e && e.message)); fail++; }
}

/*
 * 测试里的「未来日期」必须跟着今天算，不能写死。
 * 教训：原先写死 11月18日至19日，到了 11月19日 这天就变成"过去/今天"，
 * 兜底归纳不再把它当未来事件，4 条断言集体失败——产品没问题，是测试过期了。
 */
function futureRange(offset) {
  const a = new Date();
  a.setDate(a.getDate() + offset);
  const b = new Date(a);
  b.setDate(a.getDate() + 1);
  return { from: `${a.getMonth() + 1}月${a.getDate()}日`, to: `${b.getMonth() + 1}月${b.getDate()}日` };
}
const FR = futureRange(3);
const FUT = `${FR.from}至${FR.to}`; // 形如「11月22日至23日」
const FUT_CN = `${FR.from.replace(/^\d+月/, '')}至${FR.to.replace(/^\d+月/, '')}`; // 形如「22日至23日」

const trumpItems = [
  {
    site: 'news.qq.com', date: '2026-11-08', ageDays: 10,
    title: '财经早报丨特朗普政府寻求中国帮助,外交部回应丨2026年11月10日',
    _facts: ['黄仁勋陷出轨门中方驳斥“间谍论”', '在2个月内继续暂停实施24%的对美加征关税税率'],
  },
  {
    site: 'sohu.com', date: '', ageDays: null,
    title: '一年两次访华，特朗普确认赴深圳APEC，是想借中国主场 ...',
    _facts: ['美方确认特朗普将赴深圳出席' + FUT + '的APEC领导人非正式会议——距离5月那场国事访问刚过去半年'],
  },
  {
    site: 'baijiahao.baidu.com', date: '2026-11-08', ageDays: 10,
    title: '果然不出所料:特朗普请中国出山了',
    _facts: ['白宫同时公布了两条方向完全相反的消息', '到了11月9日下午的外交部例行记者会'],
  },
];

console.log('\n关键事实重排：');
ok('问「什么时候」识别为 time 焦点', () => {
  assert.strictEqual(w.questionFocus('特朗普什么时候来中国'), 'time');
  assert.strictEqual(w.questionFocus('腾讯总部在哪里'), 'place');
  assert.strictEqual(w.questionFocus('这张显卡多少钱'), 'number');
});

const ranked = w.rankFactsForQuestion(trumpItems, '特朗普什么时候来中国', 3);
ok('确切日期 + 确定动词的事实排第一', () => {
  assert.strictEqual(ranked[0], '美方确认特朗普将赴深圳出席' + FUT + '的APEC领导人非正式会议——距离5月那场国事访问刚过去半年');
});

const composed = w.composeFacts(trumpItems, '特朗普什么时候来中国');
ok('兜底归纳第一句就给出确切日期', () => {
  assert.ok(composed.startsWith('美方确认特朗普将赴深圳出席' + FR.from), composed);
  assert.ok(!composed.includes('暂停实施'), composed);
});

ok('兜底归纳没有新增素材外的事实', () => {
  const corpus = trumpItems.map((it) => it._facts.join('')).join('');
  assert.ok(corpus.includes(FUT));
  assert.ok(!composed.includes('12月3日'));
  assert.ok(!composed.includes('深圳 VSG'));
});

ok('问地点时优先处所事实', () => {
  const list = [
    { site: 'a.com', title: 'A', _facts: ['最近有很多讨论，价格也出现过波动'] },
    { site: 'b.com', title: 'B', _facts: ['公司总部设在深圳南山区，已于本月完成搬迁'] },
  ];
  const r = w.rankFactsForQuestion(list, '这家公司总部在哪里', 2);
  assert.ok(r[0].includes('深圳南山区'), JSON.stringify(r));
});

ok('问价格时优先带数值的事实', () => {
  const list = [
    { site: 'a.com', title: 'A', _facts: ['网友讨论热度很高，评论很多'] },
    { site: 'b.com', title: 'B', _facts: ['官方售价为 3999 元，首批现货已售罄'] },
  ];
  const r = w.rankFactsForQuestion(list, '这张显卡多少钱', 2);
  assert.ok(r[0].includes('3999 元'), JSON.stringify(r));
});

ok('问未来时间但只有过期安排时不输出旧日期', () => {
  const stale = [{
    site: 'video.sina.com.cn', date: '2026-11-07', ageDays: 11,
    title: '特朗普明日将开启访华行程',
    _facts: ['将于11月8日到10日访问中国'],
  }];
  const out = w.composeFacts(stale, '特朗普什么时候来中国');
  assert.ok(!out.includes('11月8日'), out);
  assert.ok(out.includes('没有给出明确的未来时间'), out);
});

ok('剥掉摘要里的发帖日期残片', () => {
  const list = [{
    site: 'toutiao.com', title: 'A',
    _facts: ['年8月24日 - 第33次APEC领导人非正式会议定于 2026年 ' + FUT + '在 中国 深圳举行.同时'],
  }];
  const out = w.composeFacts(list, '特朗普什么时候来中国');
  assert.ok(out.startsWith('第33次APEC领导人非正式会议定于'), out);
  assert.ok(!out.includes('年8月24日'), out);
});

ok('「下一场 + 已淘汰」确定性推断不被重排破坏', () => {
  const list = [
    { site: 'a.com', title: 'A', _facts: ['11月7日 TTG 4:0 战胜 LGD.NBW，LGD.NBW 遗憾告别淘汰赛'] },
  ];
  const out = w.composeFacts(list, 'LGDnbw下一场比赛是哪天');
  assert.ok(out.startsWith('目前没有下一场了'), out);
  assert.ok(!out.includes('下一场11月7日'));
});

console.log('\n分诊与事件锚点：');
ok('疑问式时间问法必须联网且不可复用', () => {
  const s = triage.signals('特朗普什么时候来中国');
  assert.strictEqual(s.realtime, true);
  assert.strictEqual(s.volatile, true);
  assert.strictEqual(triage.decide('特朗普什么时候来中国', {}).mode, 'retrieve');
});

ok('从标题里抽出可补搜的事件锚点', () => {
  const results = [{
    ok: true,
    query: '特朗普什么时候来中国',
    items: [{
      site: 'sohu.com',
      title: '一年两次访华，特朗普确认赴深圳APEC，是想借中国主场',
      snippet: '2026年9月中旬，美方确认特朗普将赴深圳出席' + FUT + '的APEC领导人非正式会议',
    }],
  }];
  const anchors = w.eventAnchors(results, '特朗普什么时候来中国');
  assert.ok(anchors.includes('深圳'), JSON.stringify(anchors));
  assert.ok(anchors.includes('APEC'), JSON.stringify(anchors));
});

ok('正文里的随机缩写不会被当成锚点', () => {
  const results = [{
    ok: true,
    query: '特朗普什么时候来中国',
    items: [{
      site: '56.com',
      title: '特朗普：对伊朗采取进一步军事行动似乎没有必要',
      snippet: 'TBS 现场报道，白宫临时举行的记者会',
    }],
  }];
  assert.deepStrictEqual(w.eventAnchors(results, '特朗普什么时候来中国'), []);
});

console.log('\n时间答案完整性：');
const timeItems = [{
  site: 'sohu.com',
  title: 'A',
  _facts: ['美方确认特朗普将赴深圳出席' + FUT + '的APEC领导人非正式会议'],
}];
ok('模糊回答触发兜底', () => {
  assert.strictEqual(timeAnswerMissesFact('特朗普计划于2026年访问中国。', timeItems, '特朗普什么时候来中国'), true);
});
ok('给出确切日期不误伤', () => {
  assert.strictEqual(timeAnswerMissesFact('特朗普将于' + FUT + '赴深圳参会。', timeItems, '特朗普什么时候来中国'), false);
  assert.strictEqual(timeAnswerMissesFact('下周三出发。', timeItems, '特朗普什么时候来中国'), false);
});
ok('素材没有未来日期时不误伤历史事实', () => {
  const past = [{ site: 'a.com', title: 'A', _facts: ['11月7日 TTG 淘汰 LGD.NBW'] }];
  assert.strictEqual(timeAnswerMissesFact('11月7日被淘汰了。', past, 'LGDnbw上一场比赛是哪天'), false);
});

ok('问未来却只给过去的日期要兜底', () => {
  assert.strictEqual(timeAnswerMissesFact('11月3日后可能全不作数，预计11月安排峰会。', [], '特朗普什么时候来中国'), true);
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
