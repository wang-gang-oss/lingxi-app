'use strict';
// 附件资料必须真的进入「AI 撰写 / AI 大纲」的模型提示词，而不只作用于模板兜底。
// 用 mock 拦截模型调用，不联网、不计费、不写文件。
const assert = require('assert');
const cloud = require('../lib/cloud');
const ollama = require('../lib/ollama');
const gen = require('../lib/gen');
const ga = require('../lib/gen-attach');

const calls = [];
cloud.usable = () => true;
cloud.resolve = () => ({ model: 'mock-cloud-model', baseUrl: 'http://mock', key: 'mock' });
cloud.chatOnce = async (p) => {
  calls.push({ kind: 'cloud', messages: p.messages, opts: p });
  // buildOutline 需要至少 3 行合法标题；writeSectionAI 只要非空正文
  if (String(p.messages[1].content || '').includes('设计正式报告的结构')) {
    return { content: '预算总览\n执行计划\n风险保障' };
  }
  return { content: '依据附件资料，本章说明预算口径与执行安排。' };
};
ollama.status = async () => ({ up: false });

const CTX = ga.buildContext([{
  name: '预算说明.txt', ext: 'txt', kind: 'doc',
  text: '灵犀测试项目总预算为 9876 万元。负责人张三。', chars: 30, note: '',
}]).text;

let pass = 0;
const fails = [];
async function t(name, fn) {
  try { await fn(); pass++; } catch (e) { fails.push(`${name}: ${e.message}`); }
}

(async () => {
  await t('大纲提示词带上附件资料', async () => {
    calls.length = 0;
    const outline = await gen.buildOutline({
      theme: '2026 年度预算说明', docType: 'word', useAI: true,
      mem: null, modelRef: 'cloud:mock', attachCtx: CTX,
    });
    assert.ok(outline.length >= 3, JSON.stringify(outline));
    assert.strictEqual(calls.length, 1);
    const user = typeof calls[0].messages[1].content === 'string'
      ? calls[0].messages[1].content : '';
    assert.ok(user.includes('9876'), '大纲提示词缺少附件事实');
    assert.ok(user.includes('《预算说明.txt》'), '大纲提示词缺少附件名');
    assert.ok(user.includes('章节覆盖'), '大纲提示词缺少按资料分章的指令');
  });

  await t('逐章撰写提示词带上附件资料与优先指令', async () => {
    calls.length = 0;
    const r = await gen.writeSectionAI({
      theme: '2026 年度预算说明', docType: 'word', title: '预算总览',
      scope: { use: false }, mem: null,
      localUp: false, cloudOk: true, cloudProfileId: '',
      modelRef: 'cloud:mock', attachCtx: CTX,
    });
    assert.ok(r.body && r.body.length > 0);
    assert.strictEqual(calls.length, 1);
    const user = String(calls[0].messages[1].content || '');
    const sys = String(calls[0].messages[0].content || '');
    assert.ok(user.includes('9876'), '章节提示词缺少附件事实');
    assert.ok(user.includes('必须优先引用'), '章节提示词缺少优先级指令');
    assert.ok(user.includes('预算总览'), '章节提示词缺少本章标题');
    assert.ok(sys.includes('不得编造'), '系统提示词缺少防编造约束');
  });

  await t('无附件时提示词保持原样', async () => {
    calls.length = 0;
    await gen.writeSectionAI({
      theme: '通用总结', docType: 'word', title: '背景',
      scope: { use: false }, mem: null,
      localUp: false, cloudOk: true, cloudProfileId: '', modelRef: 'cloud:mock',
    });
    const user = String(calls[0].messages[1].content || '');
    assert.ok(!user.includes(ga.HEAD), '无附件时不应出现附件资料块');
    assert.ok(!user.includes('必须优先引用'));
  });

  await t('大纲阶段对长附件资料做了截断', async () => {
    calls.length = 0;
    const longCtx = ga.buildContext([{
      name: '长报告.txt', ext: 'txt', kind: 'doc',
      text: '甲'.repeat(9000), chars: 9000, note: '',
    }], 6000).text;
    await gen.buildOutline({
      theme: '长报告', docType: 'word', useAI: true,
      mem: null, modelRef: 'cloud:mock', attachCtx: longCtx,
    });
    const user = String(calls[0].messages[1].content || '');
    assert.ok(user.length < 3200, `大纲提示词过长：${user.length}`);
  });

  console.log(`gen-attach-prompt: ${pass} passed, ${fails.length} failed`);
  if (fails.length) {
    for (const f of fails) console.error('  ✗ ' + f);
    process.exit(1);
  }
})();
