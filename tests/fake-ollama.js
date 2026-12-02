'use strict';
// 假 Ollama：只为端到端验证 Agent 链路（/api/tags、/api/show、/api/chat 流式、/api/embed）。
// 行为：第一轮返回一个 calculate 的 tool_calls，收到 tool 结果后的第二轮给出最终答案。
const http = require('http');

const PORT = Number(process.env.FAKE_OLLAMA_PORT || 11500);
const MODELS = [
  { name: 'qwen2.5:7b', size: 4e9, details: { parameter_size: '7B', quantization_level: 'Q4_K_M', family: 'qwen2' }, capabilities: ['completion', 'tools'] },
  { name: 'bge-m3:latest', size: 1e9, details: { parameter_size: '568M', quantization_level: 'F16', family: 'bert' }, capabilities: ['embedding'] },
];

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: MODELS }));
  }

  if (url === '/api/show') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ capabilities: ['completion', 'tools'], model_info: { 'qwen2.context_length': 32768 } }));
  }

  if (url === '/api/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ version: '0.0.0-fake' }));
  }

  if (url === '/api/embed') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const input = Array.isArray(body.input) ? body.input : [body.input];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ embeddings: input.map(() => Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0))) }));
  }

  if (url === '/api/chat') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const msgs = body.messages || [];
    const hasToolResult = msgs.some((m) => m.role === 'tool');
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const send = (o) => res.write(JSON.stringify(o) + '\n');

    if (hasTools && !hasToolResult) {
      // 第一步：模拟模型决定调 calculate
      send({ model: body.model, message: { role: 'assistant', content: '' }, done: false });
      send({
        model: body.model,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'calculate', arguments: { expression: '2+2' } } }],
        },
        done: false,
      });
      send({ model: body.model, message: { role: 'assistant', content: '' }, done: true, eval_count: 12, eval_duration: 1e9 });
      return res.end();
    }

    // 第二步（或本来就不需要工具）：正常输出
    for (const ch of ['计算结果是 ', '4', '（来自 calculate 工具）。']) {
      send({ model: body.model, message: { role: 'assistant', content: ch }, done: false });
    }
    send({ model: body.model, message: { role: 'assistant', content: '' }, done: true, eval_count: 20, eval_duration: 2e9 });
    return res.end();
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found: ' + url }));
});

server.listen(PORT, '127.0.0.1', () => console.log('[fake-ollama] listening', PORT));
