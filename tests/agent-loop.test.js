'use strict';
/*
 * Agent 循环离线自测：把 Ollama 的流式单步替换成脚本化的假响应，
 * 覆盖两条动作通道（text / native）与几个已经踩过的坑：
 *   · "CALL kb" 这种半截函数名不能被当成完整调用（曾把 kb_search 截成 kb）
 *   · 模型回显的 CALL 行不能出现在用户看到的正文里
 *   · 步数 / 工具次数预算耗尽后必须能收口
 */
const assert = require('assert');

const ollamaPath = require.resolve('../lib/ollama');
let script = []; // 每次 streamStep 依次取一个
const calls = [];

function fakeStreamStep(req) {
  calls.push(req);
  const step = script.shift();
  if (!step) throw new Error('脚本用尽：循环多跑了一步');
  // 逐字推流，模拟真实 SSE；一旦上层 abort 就立刻停下（真实链路就是这样省时间的）
  const text = step.content || '';
  for (const ch of text) {
    if (req.signal && req.signal.aborted) break;
    if (req.onDelta) req.onDelta({ content: ch });
  }
  return Promise.resolve({
    content: text,
    thinking: '',
    toolCalls: step.toolCalls || [],
    model: req.model,
    stopped: !!(req.signal && req.signal.aborted),
  });
}
require.cache[ollamaPath] = { id: ollamaPath, filename: ollamaPath, loaded: true, exports: { streamStep: fakeStreamStep } };

const { runAgent, scanCall, buildTextProtocol } = require('../lib/agent');

const tool = {
  name: 'kb_search',
  title: '知识库检索',
  description: 'test',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  run: async (args) => ({ ok: true, text: `命中片段：${args.query} 的相关说明` }),
};
const calc = {
  name: 'calculate',
  title: '计算',
  description: 'test',
  parameters: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] },
  run: async (args) => ({ ok: true, text: String(eval(args.expression)) }),
};

const reset = () => { script = []; calls.length = 0; };

(async () => {
  /* ---------- 单元：CALL 解析 ---------- */
  assert.strictEqual(scanCall('CALL kb'), null, '半截函数名不能当完整调用');
  assert.strictEqual(scanCall('CALL kb_search'), null, '流式阶段无参数简写先不认');
  assert.strictEqual(scanCall('CALL kb_search', true).name, 'kb_search', '流结束后应认无参数简写');
  assert.strictEqual(scanCall('CALL kb_search {"query":"x"}').name, 'kb_search', '带完整 JSON 应识别');
  assert.deepStrictEqual(scanCall('CALL kb_search {"query":"x"}').argsRaw, '{"query":"x"}');
  assert.strictEqual(scanCall('请 CALL kb_search 查一下'), null, 'CALL 必须在行首');
  console.log('✓ 单元：CALL 解析');

  /* ---------- 单元：协议生成 ---------- */
  const proto = buildTextProtocol([tool, calc]);
  assert.ok(proto.includes('CALL 工具名'), '协议应包含调用格式');
  assert.ok(proto.includes('kb_search(query: string)'), '协议应包含函数签名');
  console.log('✓ 单元：工具协议生成');

  /* ---------- 文本通道：调工具 → 观察 → 收口 ---------- */
  reset();
  script.push(
    { content: 'CALL kb_search {"query": "报销标准"}' },
    { content: '按资料，报销标准是每月 800 元[1]。' }
  );
  const r1 = await runAgent({
    model: 'fake', system: 'sys', channel: 'text',
    messages: [{ role: 'user', content: '报销标准是多少' }],
    tools: [tool],
  });
  assert.strictEqual(r1.results.length, 1, '应执行 1 次工具');
  assert.strictEqual(r1.steps, 2, '应为 2 步');
  assert.ok(r1.content.includes('800 元'), '应拿到最终答案');
  assert.ok(!/CALL/.test(r1.content), '正文不能残留 CALL 行');
  // 文本通道的工具结果用 user 角色回填（gemma 等模板不认 tool 角色）
  const obs = calls[1].messages.find((m) => m.role === 'user' && m.content.includes('【工具结果'));
  assert.ok(obs && obs.content.includes('命中片段'), '工具结果应回填进对话');
  console.log('✓ 文本通道：调工具后收口');

  /* ---------- 文本通道：不调工具直接答 ---------- */
  reset();
  script.push({ content: '我是灵犀智能助手。' });
  const r2 = await runAgent({
    model: 'fake', system: 'sys', channel: 'text',
    messages: [{ role: 'user', content: '你是谁' }], tools: [tool],
  });
  assert.strictEqual(r2.steps, 1, '无需工具时应一步收口');
  assert.strictEqual(r2.results.length, 0, '不该调工具');
  assert.strictEqual(r2.content, '我是灵犀智能助手。');
  console.log('✓ 文本通道：无需工具时直接答');

  /* ---------- 文本通道：模型回显半截 CALL 不能泄漏 ---------- */
  reset();
  const seen = [];
  script.push({ content: 'CALL kb_search {"query": "询价单\n询价单创建流程是：先建基本信息，再填分项清单。' });
  const r3 = await runAgent({
    model: 'fake', system: 'sys', channel: 'text',
    messages: [{ role: 'user', content: '流程' }], tools: [tool],
    onDelta: (d) => d.content && seen.push(d.content),
  });
  const shown = seen.join('');
  assert.ok(!/CALL/.test(shown), '推给前端的流不能含 CALL 行，实际: ' + JSON.stringify(shown.slice(0, 80)));
  assert.ok(!/CALL/.test(r3.content), '落库正文不能含 CALL 行');
  assert.ok(shown.includes('询价单创建流程是'), '正常内容仍要显示');
  console.log('✓ 文本通道：CALL 行不外泄');

  /* ---------- 文本通道：工具不存在时把错误当观察交回去 ---------- */
  reset();
  script.push({ content: 'CALL nonexist_tool {"a": 1}' }, { content: '抱歉，没有这个能力。' });
  const r4 = await runAgent({
    model: 'fake', system: 'sys', channel: 'text',
    messages: [{ role: 'user', content: 'q' }], tools: [tool],
  });
  assert.strictEqual(r4.results[0].ok, false, '不存在的工具应记为失败');
  assert.ok(/不存在/.test(r4.results[0].text), '应给出可读的失败原因');
  console.log('✓ 文本通道：未知工具转为观察');

  /* ---------- 文本通道：步数预算耗尽后强制收口 ---------- */
  reset();
  for (let i = 0; i < 3; i++) script.push({ content: `CALL kb_search {"query": "x${i}"}` });
  script.push({ content: '基于已有信息：……' });
  const r5 = await runAgent({
    model: 'fake', system: 'sys', channel: 'text',
    messages: [{ role: 'user', content: '查个没完' }], tools: [tool],
    budget: { maxSteps: 3 },
  });
  assert.strictEqual(r5.limit, 'step-budget', '应标记步数预算耗尽');
  assert.ok(r5.content.includes('基于已有信息'), '收口应产出答案');
  const finalCall = calls[calls.length - 1];
  assert.ok(!finalCall.tools, '收口调用不应再带 tools');
  console.log('✓ 文本通道：步数耗尽后强制收口');

  /* ---------- 原生通道仍可用 ---------- */
  reset();
  script.push(
    { toolCalls: [{ function: { name: 'calculate', arguments: { expression: '1280*0.85' } } }] },
    { content: '结果是 1088。' }
  );
  const r6 = await runAgent({
    model: 'fake', system: 'sys', channel: 'native',
    messages: [{ role: 'user', content: '(1280*0.85)' }], tools: [calc],
  });
  assert.strictEqual(r6.results.length, 1, '原生通道应执行工具');
  assert.ok(r6.content.includes('1088'));
  assert.ok(Array.isArray(calls[0].tools) && calls[0].tools.length === 1, '原生通道应带 tools 参数');
  const toolMsg = calls[1].messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, '原生通道用 tool 角色回填');
  console.log('✓ 原生通道：tool_calls 路径可用');

  console.log('\n全部通过');
})().catch((e) => {
  console.error('✗ 失败:', e.message);
  process.exit(1);
});
