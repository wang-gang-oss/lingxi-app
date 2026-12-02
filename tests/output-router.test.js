'use strict';
// 主 Agent 产出路由：意图判定 / 素材组装 / 规划解析 / 规则兜底 / 工具注册与降级
const assert = require('assert');
const chatDoc = require('../lib/chat-doc');
const router = require('../lib/output-router');
const tools = require('../lib/output-tools');

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); pass++; }
  catch (e) { fails.push(`${name}: ${e.message}`); }
}
function tAsync(name, fn) {
  return fn().then(() => { pass++; }, (e) => { fails.push(`${name}: ${e.message}`); });
}

// ---------- 1. 意图与主题 ----------
t('写报告 → 文档意图，主题去掉指令词', () => {
  const r = chatDoc.detectIntent('帮我写一份2026年度产品规划报告');
  assert.strictEqual(r.want, true);
  assert.strictEqual(r.docType, 'word');
  assert.strictEqual(r.theme, '2026年度产品规划');
  assert.strictEqual(r.source, 'natural');
});
t('PPT / Excel 格式推断', () => {
  assert.strictEqual(chatDoc.detectIntent('做个 PPT 介绍公司').docType, 'ppt');
  assert.strictEqual(chatDoc.detectIntent('导出 Excel 数据表').docType, 'excel');
});
t('只说格式名 → 主题用兜底，不把 Word 当标题', () => {
  assert.strictEqual(chatDoc.detectIntent('生成一份 Word 文档').theme, '当前对话整理');
  assert.strictEqual(chatDoc.detectIntent('导出 Excel').theme, '当前对话整理');
});
t('关于句 / 把字句提取主题', () => {
  assert.strictEqual(chatDoc.detectIntent('帮我写一份关于新能源行业的研究报告').theme, '新能源行业研究');
  assert.strictEqual(chatDoc.detectIntent('把上面的内容整理成一份项目汇报').theme, '项目汇报');
  assert.strictEqual(chatDoc.detectIntent('请帮我生成一份供应商管理制度文档').theme, '供应商管理制度');
});
t('纯知识问答不误判为要产出文件', () => {
  for (const q of ['天空为什么是蓝色的', 'Word 和 PPT 有什么区别', '怎么用 Word 生成目录', '这份报告讲了什么']) {
    assert.strictEqual(chatDoc.detectIntent(q).want, false, q);
  }
});
t('显式产出按钮：强制接管并按按钮类型定格式', () => {
  const a = chatDoc.detectIntent('2026年度产品规划', { docMode: 'word' });
  assert.strictEqual(a.want, true);
  assert.strictEqual(a.explicit, true);
  assert.strictEqual(a.theme, '2026年度产品规划');
  const b = chatDoc.detectIntent('把刚才聊的做成PPT', { docMode: 'ppt' });
  assert.strictEqual(b.docType, 'ppt');
  assert.strictEqual(b.theme, '当前对话整理');
});
t('未知按钮值不接管', () => {
  assert.strictEqual(chatDoc.detectIntent('随便问问', { docMode: 'unknown-xyz' }).want, false);
});

// ---------- 2. 对话素材 ----------
const HISTORY = [
  { role: 'user', content: '预算是多少' },
  { role: 'assistant', content: '总预算 9876 万元' },
  { role: 'user', content: '负责人是谁' },
  { role: 'assistant', content: '张三' },
  { role: 'user', content: '整理成文档' },
];
t('素材排除本轮命令、保留最近问答', () => {
  const m = chatDoc.buildChatMaterial(HISTORY);
  assert.ok(m.text.includes('9876 万元'));
  assert.ok(m.text.includes('张三'));
  assert.ok(!m.text.includes('整理成文档'));
  assert.strictEqual(m.count, 4);
  assert.strictEqual(m.turns, 2);
});
t('maxTurns / maxChars 生效', () => {
  const m = chatDoc.buildChatMaterial(HISTORY, { maxTurns: 1, maxChars: 200 });
  assert.strictEqual(m.count, 2);
  assert.ok(!m.text.includes('9876 万元'));
  assert.ok(m.text.length <= 200);
});
t('composeContext 把附件资料与主 Agent 要求按顺序拼好', () => {
  const s = chatDoc.composeContext({ attachText: '【附件资料】预算 9876 万元', chatText: '【主 Agent 的撰写要求】突出风险\n用户：预算是多少' });
  assert.ok(s.indexOf('【附件资料】') < s.indexOf('【当前对话素材'));
  assert.ok(s.includes('突出风险'));
  assert.ok(s.includes('用户：预算是多少'));
  assert.strictEqual(chatDoc.composeContext({}), '');
});
t('describeResult 写明章节数与素材来源', () => {
  const s = chatDoc.describeResult({
    meta: { sectionCount: 5, references: [1, 2] },
    intent: { theme: '年度规划', label: 'Word 文档' },
    attachCount: 2, chatTurns: 3,
  });
  assert.ok(s.includes('5 章'));
  assert.ok(s.includes('2 个附件'));
  assert.ok(s.includes('最近 3 轮对话'));
  assert.ok(s.includes('参考来源 2 条'));
});

// ---------- 3. 候选预筛（决定要不要跑规划模型） ----------
t('产出类请求进入规划', () => {
  for (const q of ['帮我写一份项目汇报', '导出Excel', '画一张海边的图', '做个短视频介绍产品']) {
    assert.strictEqual(router.shouldPlan(q, {}), true, q);
  }
});
t('普通问答零额外模型调用', () => {
  for (const q of ['这份报告讲了什么', 'Word 和 PPT 有什么区别', '今天天气怎么样', '怎么用 Word 生成目录']) {
    assert.strictEqual(router.shouldPlan(q, {}), false, q);
  }
});
t('显式按钮绕过预筛；重新提问/追问不接管', () => {
  assert.strictEqual(router.shouldPlan('随便说点什么', { docMode: 'word' }), true);
  assert.strictEqual(router.shouldPlan('写份报告', { regenerateId: 'a1' }), false);
  assert.strictEqual(router.shouldPlan('写份报告', { followUpOf: 'a1' }), false);
  assert.strictEqual(router.shouldPlan('', {}), false);
});

// ---------- 4. 规划输出解析 ----------
t('解析带代码块的 JSON 规划', () => {
  const p = router.parsePlan('```json\n{"type":"doc","docType":"ppt","theme":"年度总结","prompt":"做一份年度总结","reason":"用户要文件"}\n```');
  assert.strictEqual(p.type, 'doc');
  assert.strictEqual(p.docType, 'ppt');
  assert.strictEqual(p.theme, '年度总结');
});
t('解析正文里夹带解释的 JSON', () => {
  const p = router.parsePlan('好的，我的判断是：{"type":"image","prompt":"海边日落"} 就这样');
  assert.strictEqual(p.type, 'image');
});
t('非法输出与未知类型返回 null', () => {
  assert.strictEqual(router.parsePlan('没有 JSON'), null);
  assert.strictEqual(router.parsePlan('{"type":"music"}'), null);
  assert.strictEqual(router.parsePlan('{bad json}'), null);
});
t('document 归一化为 doc', () => {
  assert.strictEqual(router.parsePlan('{"type":"document"}').type, 'doc');
});

// ---------- 5. 规则兜底 ----------
t('模型不可用时，自然语言文档请求仍走文档工具', () => {
  const p = router.fallbackPlan('帮我写一份年度总结', {}, '本地模型未启动');
  assert.strictEqual(p.type, 'doc');
  assert.strictEqual(p.tool, 'export_doc');
  assert.strictEqual(p.planner.channel, 'rule');
  assert.ok(p.prompt.includes('年度总结'));
});
t('显式 docMode 时以用户选择为准', () => {
  const p = router.fallbackPlan('把上面聊的整理一下', { docMode: 'excel' }, '超时');
  assert.strictEqual(p.type, 'doc');
  assert.strictEqual(p.docType, 'excel');
});
t('图/视频请求兜底到对应工具', () => {
  assert.strictEqual(router.fallbackPlan('画一张海边日落的图', {}, '超时').tool, 'image_gen');
  assert.strictEqual(router.fallbackPlan('做一段短视频介绍产品', {}, '超时').tool, 'video_gen');
});
t('纯文字兜底返回 null，不接管问答', () => {
  assert.strictEqual(router.fallbackPlan('今天天气怎么样', {}, '超时'), null);
});
t('makePlan 强制类型覆盖模型误判', () => {
  const p = router.makePlan({ type: 'image', prompt: '画一只猫' }, '把上面聊的做成PPT', { channel: 'rule' });
  // 显式强制在 plan() 里做，这里验证 makePlan 本身按传入类型选工具
  assert.strictEqual(p.tool, 'image_gen');
  assert.strictEqual(p.args.prompt, '画一只猫');
  // 显式场景：把 type 改成 doc 后应切到文档工具
  const forced = router.makePlan({ type: 'doc', prompt: '画一只猫' }, '把上面聊的做成PPT', { channel: 'rule' });
  assert.strictEqual(forced.tool, 'export_doc');
});

// ---------- 5.1 模型判断与规则对齐 ----------
t('明确的文档请求不被弱模型判成纯文字', () => {
  const p = router.reconcile({ type: 'text', reason: '像闲聊' }, '帮我写一份2026年度产品规划报告', null);
  assert.strictEqual(p.type, 'doc');
  assert.ok(p.reason.includes('规则校验'));
});
t('明确文档请求不被弱模型判成图片', () => {
  assert.strictEqual(router.reconcile({ type: 'image' }, '导出 Excel 数据表', null).type, 'doc');
});
t('模糊请求仍以模型判断为准', () => {
  assert.strictEqual(router.reconcile({ type: 'text' }, '上面聊的这些内容你怎么看', null).type, 'text');
  assert.strictEqual(router.reconcile({ type: 'image' }, '画一张海边的图', null).type, 'image');
});
t('显式按钮优先级最高', () => {
  assert.strictEqual(router.reconcile({ type: 'text' }, '随便说点什么', { type: 'doc' }).type, 'doc');
  assert.strictEqual(router.reconcile({ type: 'doc' }, '帮我写份报告', { type: 'image' }).type, 'image');
});

// ---------- 6. 工具注册表与降级 ----------
t('三类工具齐全且元数据完整', () => {
  const l = tools.list();
  assert.deepStrictEqual(l.map((x) => x.name), ['export_doc', 'image_gen', 'video_gen']);
  assert.ok(l.every((x) => x.title && x.description && x.output));
  assert.strictEqual(tools.forOutput('doc').name, 'export_doc');
  assert.strictEqual(tools.get('video_gen').title, '视频生成');
  assert.strictEqual(tools.forOutput('music'), null);
});
t('compactDoc 只留卡片字段，不把章节正文塞进历史', () => {
  const c = tools.compactDoc({
    docId: 'd1', file: 'a.docx', downloadUrl: '/api/gen/download/a.docx',
    format: 'Word', ext: 'docx', mime: 'm', size: 1000, sectionCount: 2,
    engine: 'template', sections: [{ title: '第一章', body: '很长很长的正文'.repeat(100) }],
    references: [{}],
  });
  assert.strictEqual(c.docId, 'd1');
  assert.deepStrictEqual(c.outline, ['第一章']);
  assert.ok(!('sections' in c));
  assert.strictEqual(c.referenceCount, 1);
});
t('compactDoc 补回主 Agent 定的主题与格式', () => {
  const c = tools.compactDoc({ docId: 'd2', sections: [], references: [] }, '年度总结', 'ppt');
  assert.strictEqual(c.theme, '年度总结');
  assert.strictEqual(c.docType, 'ppt');
});

(async () => {
  await tAsync('文生图未配置端点时诚实降级并交付 prompt', async () => {
    const old = process.env.LINGXI_IMAGE_TOOL_URL;
    delete process.env.LINGXI_IMAGE_TOOL_URL;
    const frames = [];
    const r = await tools.dispatch(
      { tool: 'image_gen', args: { prompt: '一只在海边看日落的猫，水彩风格' } },
      { send: (f) => frames.push(f) }
    );
    assert.strictEqual(r.status, 'unavailable');
    assert.strictEqual(r.kind, 'image');
    assert.strictEqual(r.prompt, '一只在海边看日落的猫，水彩风格');
    assert.ok(r.hint.includes('未配置'));
    assert.ok(frames.some((f) => f.type === 'tool' && f.phase === 'call'));
    assert.ok(frames.some((f) => f.type === 'tool' && f.phase === 'result' && f.ok === false));
    if (old !== undefined) process.env.LINGXI_IMAGE_TOOL_URL = old;
  });
  await tAsync('视频工具未配置端点时同样降级', async () => {
    const old = process.env.LINGXI_VIDEO_TOOL_URL;
    delete process.env.LINGXI_VIDEO_TOOL_URL;
    const r = await tools.dispatch({ tool: 'video_gen', args: { prompt: '产品宣传短片' } }, { send: () => {} });
    assert.strictEqual(r.status, 'unavailable');
    assert.strictEqual(r.tool, 'video_gen');
    if (old !== undefined) process.env.LINGXI_VIDEO_TOOL_URL = old;
  });

  console.log(`\n产出路由单测：${pass} 通过 / ${fails.length} 失败`);
  if (fails.length) {
    fails.forEach((f) => console.error('  ✗ ' + f));
    process.exit(1);
  }
})();
