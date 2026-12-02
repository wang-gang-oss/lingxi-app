'use strict';
// DashScope (通义千问) OpenAI-compatible API wrappers.
// 仅在服务端使用，密钥从 process.env.DASHSCOPE_API_KEY 读取，绝不出现在前端。

const KEY = process.env.DASHSCOPE_API_KEY || '';
const BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const CHAT_URL = `${BASE}/chat/completions`;
const EMB_URL = `${BASE}/embeddings`;

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${KEY}`,
  };
}

// DashScope 模型名映射：前端可选标签 -> 真实模型
const MODEL_MAP = {
  '内置兜底': 'qwen-plus',
  'Qwen3:8B': 'qwen-plus',
  'DeepSeek': 'qwen-plus',
  'qwen-plus': 'qwen-plus',
  'qwen-turbo': 'qwen-turbo',
  'qwen-max': 'qwen-max',
};

function resolveModel(name) {
  if (!name) return 'qwen-plus';
  return MODEL_MAP[name] || 'qwen-plus';
}

// 流式对话：返回上游 Response（body 为 SSE 流），由调用方直接转发给前端
async function chatStream({ model, messages, temperature = 0.7, enableSearch = false }) {
  const body = {
    model: resolveModel(model),
    messages,
    stream: true,
    temperature,
    enable_search: enableSearch,
  };
  const resp = await fetch(CHAT_URL, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`DashScope chat ${resp.status}: ${text.slice(0, 300)}`);
  }
  return resp;
}

// 文本向量化（text-embedding-v3，维度默认 1024）
async function embed(text) {
  const resp = await fetch(EMB_URL, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ model: 'text-embedding-v3', input: text }),
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => '');
    throw new Error(`DashScope embed ${resp.status}: ${t.slice(0, 300)}`);
  }
  const json = await resp.json();
  const emb = json?.data?.[0]?.embedding;
  if (!Array.isArray(emb)) throw new Error('embedding 返回格式异常');
  return emb;
}

// 批量向量化（带简单限流，避免并发过高）
async function embedBatch(texts, concurrency = 4) {
  const out = [];
  for (let i = 0; i < texts.length; i += concurrency) {
    const slice = texts.slice(i, i + concurrency);
    const res = await Promise.all(slice.map((t) => embed(t)));
    out.push(...res);
  }
  return out;
}

module.exports = { chatStream, embed, embedBatch, resolveModel, MODEL_MAP, hasKey: !!KEY };
