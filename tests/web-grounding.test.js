'use strict';
/**
 * 回归测试：联网资料不再被小模型原样照抄。
 *
 * 样本来自真实截图（用户问「杭州LGDnbw最近的比赛」，gemma3:4b 把虎扑帖子
 * 连导航、回复数、分页、发帖时间一起抄进了答案）。
 * 运行：node tests/web-grounding.test.js
 */
const assert = require('assert');
const {
  cleanWebText, factLines, looksLikeDump, composeFacts,
  isFollowup, resolveFollowup, variantQueries, extraContextQueries,
} = require('../lib/websearch');

const RAW1 = '社区 » 游戏 » 王者荣耀 » [留言板]恭喜杭州LGD.NBW晋级2026KPL年总淘汰赛败者组第二轮！ 21 回复 / 10 亮 8000 浏览 上一页 1 2 下一页 到第 页 GO 虎扑游戏电竞资讯 ( 56 级) 楼主 2026-11-01 22:06:03 发布于 上海 [留言板]恭喜杭州LGD.NBW晋级2026KPL年总淘汰赛败者组第二轮！ 久蓄微光凝锐势，燃开云翳启新驰！ 在今日的比赛中以4:3的比分战胜对手后，杭州LGD.NBW成功晋级2026年王者荣耀KPL年度总决赛淘汰赛败者组第二轮！';
const RAW2 = '杭州 LGD.NBW 超话-微博超话社区 (weibo.com) 2026-11-02 2天前 - 真拿你没办法,听好了兄弟们在 2026 年 11月1号晚上9点51分,我们杭州LGDNBW 4:3 战胜 KSG 晋级败者组第二轮，下一场对阵重庆狼队。';

const items = [
  { title: '恭喜杭州LGD.NBW晋级2026KPL年总淘汰赛败者组第二轮', site: 'bbs.hupu.com', content: RAW1, date: '2026-11-01', ageDays: 3 },
  { title: '杭州LGD.NBW超话', site: 'weibo.com', content: RAW2, date: '2026-11-02', ageDays: 2 },
];

const c1 = cleanWebText(RAW1);
console.log('清洗后：', c1);
assert(!c1.includes('上一页'), '分页控件未被清除');
assert(!c1.includes('8000 浏览'), '浏览数未被清除');
assert(!c1.includes('发布于 上海'), '发帖时间未被清除');
assert(!c1.includes('社区 »'), '面包屑未被清除');
assert(c1.includes('4:3'), '核心比分被误删');

const f1 = factLines(RAW1, { query: '杭州LGDnbw最近的比赛' });
console.log('事实行：', f1);
assert(f1.length >= 1, '没有抽出事实句');
assert(f1.join('').includes('4:3'), '比分事实没被保留');
assert(!f1.join('').includes('上一页'), '事实行里仍有网页噪声');

const dumped = '杭州LGD.NBW最近的比赛信息如下：\n[1] 社区 » 游戏 » 王者荣耀 » [留言板]恭喜杭州LGD.NBW晋级2026KPL年总淘汰赛败者组第二轮！ 21 回复 / 10 亮 8000 浏览 上一页 1 2 下一页 到第 页 GO 虎扑游戏电竞资讯 楼主 2026-11-01 22:06:03 发布于 上海\n[2] 杭州 LGD.NBW 超话-微博超话社区 2天前 - 真拿你没办法';
assert.strictEqual(looksLikeDump(dumped, items), true, '罗列式答案没有被识别');

const good = '最近一场是 11 月 1 日的 KPL 年度总决赛淘汰赛败者组第二轮，杭州 LGD.NBW 以 4:3 战胜 KSG 晋级，下一场将对阵重庆狼队。';
assert.strictEqual(looksLikeDump(good, items), false, '正常归纳被误判为照抄');

const fb = composeFacts(items, '杭州LGDnbw最近的比赛');
console.log('兜底归纳：', fb);
assert(fb.length > 30, '兜底归纳为空');
assert(!fb.includes('上一页') && !fb.includes('浏览'), '兜底归纳含网页噪声');
assert(fb.includes('4:3'), '兜底归纳丢了关键比分');
assert(!fb.includes('真拿你'), '兜底归纳混入了帖子口水话');
assert(!fb.includes('今日'), '兜底归纳把网页里的「今日」当成了提问当天');

// ---------- 追问的上下文承接 ----------
const HISTORY = [
  { role: 'user', content: '杭州LGDnbw最近的比赛' },
  { role: 'assistant', content: '杭州LGD.NBW在2026年11月1日以4:3的比分战胜对手，成功晋级2026年王者荣耀KPL年度总决赛淘汰赛败者组第二轮。' },
];

assert.strictEqual(isFollowup('后续的赛程呢'), true, '「后续的赛程呢」应判为追问');
assert.strictEqual(isFollowup('后续的赛程'), true, '「后续的赛程」应判为追问');
assert.strictEqual(isFollowup('那然后呢'), true, '纯承接词应判为追问');
assert.strictEqual(isFollowup('下一场对手是谁'), true, '「下一场…」应判为追问');
assert.strictEqual(isFollowup('杭州LGDnbw最近的比赛'), false, '独立完整问题不能误判为追问');
assert.strictEqual(isFollowup('今天杭州天气怎么样'), false, '天气问题不能误判为追问');
assert.strictEqual(isFollowup('用Python怎么读csv文件'), false, '带技术实体的长问题不能误判');

const g1 = resolveFollowup('后续的赛程呢', { history: HISTORY });
console.log('承接检索词：', g1);
assert(g1.includes('LGD') || g1.includes('杭州'), '承接后丢了上一问的主体');
assert(g1.includes('赛程'), '承接后丢了本轮问题');

// 上一问本身也是追问时，继续往前找
const g2 = resolveFollowup('那比分多少', {
  history: [
    ...HISTORY,
    { role: 'user', content: '后续的赛程呢' },
    { role: 'assistant', content: '……' },
  ],
});
assert(g2.includes('LGD') || g2.includes('杭州'), '连续追问没有回溯到带主体的那一问');

// 显式锚点优先
const g3 = resolveFollowup('它的优势是什么', { anchor: '向量数据库' });
assert.strictEqual(g3, '向量数据库 它的优势是什么', '锚点拼接不正确');

// 独立问题原样返回，绝不污染
const g4 = resolveFollowup('杭州LGDnbw最近的比赛', { history: HISTORY });
assert.strictEqual(g4, '杭州LGDnbw最近的比赛', '独立问题被承接逻辑改写了');

// 承接后的检索词应派生出带主体的变体
const qs = variantQueries(resolveFollowup('后续的赛程呢', { history: HISTORY }));
console.log('派生检索词：', qs.join(' | '));
assert(qs.some((s) => /LGD/i.test(s)), '派生检索词里没有主体实体');
assert(qs.some((s) => /2026年11月/.test(s)), '派生检索词里没有年月');

// 上一轮回答里的实体补充：KPL 不在检索词里，应补「KPL + 本轮焦点 + 年月」；LGD.NBW 已有，不重复
const extra = extraContextQueries('杭州LGDnbw 比赛 后续的赛程', HISTORY, '后续的赛程呢');
console.log('上文实体补充检索词：', extra.join(' | '));
assert(extra.some((s) => /^KPL 赛程 2026年/.test(s)), '没有补出「KPL + 本轮焦点 + 年月」检索变体：' + extra.join(' | '));
assert(!extra.some((s) => s.startsWith('LGD')), '已有实体被重复补充');
assert(extraContextQueries('杭州LGDnbw最近的比赛', [], '杭州LGDnbw最近的比赛').length === 0, '没有上文时不应补变体');

console.log('\n✅ 全部通过');
