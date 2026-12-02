'use strict';
// 本地 Ollama 客户端：模型探测 / 向量化 / 对话（流式）
// 无第三方依赖，直接走 Ollama HTTP API。

const BASE = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const cfg = require('./config');
// 保留模型在显存/内存中的时间，避免每次请求重复冷加载（实测冷加载约 20s）
const KEEP_ALIVE = process.env.OLLAMA_KEEP_ALIVE || '30m';

// 默认对话模型优先选轻量小模型（qwen2.5:1.5b ≈1GB），纯 CPU / 小内存机器也能流畅问答；
// 用户本机内存长期紧张，大模型中换页会巨慢。小模型不存在时回退到 gemma3:4b 等。
const CHAT_PREFS = ['qwen2.5:1.5b', 'gemma3:4b', 'qwen3:8b', 'qwen2.5:7b', 'llama3.1:8b', 'deepseek-r1:7b'];
const EMBED_PREFS = ['bge-m3:latest', 'bge-m3', 'nomic-embed-text', 'mxbai-embed-large', 'bge-large-zh'];

let cache = { at: 0, up: false, models: [], error: null };
const TTL = 4000;

function nameOf(m) {
  return m.name || m.model || '';
}
function sizeOf(m) {
  return m.size || 0;
}
function capsOf(m) {
  return Array.isArray(m.capabilities) ? m.capabilities : [];
}

async function req(url, { method = 'GET', body, timeout = 4000, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  // 外部中断（用户点「停止」）与超时共用同一个 controller
  const onOuter = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onOuter, { once: true });
  }
  try {
    return await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
    try { signal && signal.removeEventListener('abort', onOuter); } catch (_) {}
  }
}

// 探测服务与模型清单（带短 TTL 缓存，避免每次请求都打）
async function status(force = false) {
  if (!force && Date.now() - cache.at < TTL) return cache;
  try {
    const r = await req(`${BASE}/api/tags`, { timeout: 2500 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    cache = { at: Date.now(), up: true, models: j.models || [], error: null };
  } catch (e) {
    cache = { at: Date.now(), up: false, models: [], error: e.message };
  }
  return cache;
}

async function listModels(force = false) {
  const s = await status(force);
  return s.models.map((m) => ({
    name: nameOf(m),
    size: sizeOf(m),
    paramSize: (m.details && m.details.parameter_size) || '',
    quant: (m.details && m.details.quantization_level) || '',
    family: (m.details && m.details.family) || '',
    caps: capsOf(m),
    modifiedAt: m.modified_at || null,
  }));
}

function isChatModel(m) {
  const caps = m.caps || [];
  // 有 completion 且不是纯 embedding 模型
  if (caps.length) return caps.includes('completion') && !caps.includes('embedding');
  return !/embed|rerank|bge-|gte-|e5-/i.test(m.name);
}
function isEmbedModel(m) {
  const caps = m.caps || [];
  if (caps.length) return caps.includes('embedding');
  return /embed|bge-m3|nomic/i.test(m.name);
}

async function pickChatModel(preferred) {
  const list = await listModels();
  const cands = list.filter(isChatModel);
  if (!cands.length) return null;
  if (preferred) {
    const base = String(preferred).split(':')[0];
    const hit = cands.find((m) => m.name === preferred || m.name.split(':')[0] === base);
    if (hit) return hit.name;
  }
  for (const p of CHAT_PREFS) {
    const hit = cands.find((m) => m.name === p || m.name.split(':')[0] === p.split(':')[0]);
    if (hit) return hit.name;
  }
  return cands[0].name;
}

// 选择向量化模型：优先用系统设置里指定的那个（embedModel），
// 指定模型被删掉时自动回退到偏好顺序，保证知识库链路不会因为换了模型就直接断。
// 快速模式专用：挑本机参数规模最小的对话模型。
// 若指定了 preferredName 且本机存在，优先用它（让用户能锁定某个具体小模型）；
// 否则按参数规模（B）升序、再按文件体积升序，取最小的 chat 模型。
// CPU / 内存紧张时，小模型能常驻不换页、单 token 计算量小，本地问答快 5~10 倍。
function paramSizeB(name) {
  const m = /([\d.]+)\s*([BMK])/i.exec(String(name || ''));
  if (!m) return Infinity;
  const v = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  if (unit === 'B') return v;
  if (unit === 'M') return v / 1000;
  if (unit === 'K') return v / 1e6;
  return v;
}
async function pickFastModel(preferredName) {
  const list = await listModels();
  const cands = list.filter(isChatModel);
  if (!cands.length) return null;
  if (preferredName) {
    const base = String(preferredName).split(':')[0];
    const hit = cands.find((m) => m.name === preferredName || String(m.name).split(':')[0] === base);
    if (hit) return hit.name;
  }
  const sorted = cands.slice().sort((a, b) => {
    const pa = paramSizeB(a.details && a.details.parameter_size) - paramSizeB(b.details && b.details.parameter_size);
    if (pa !== 0) return pa;
    return (a.size || 0) - (b.size || 0);
  });
  return sorted[0].name;
}

async function pickEmbedModel(preferred) {
  const list = await listModels();
  const cands = list.filter(isEmbedModel);
  if (!cands.length) return null;
  let want = preferred;
  if (want === undefined) {
    try { want = cfg.effective().embedModel || ''; } catch (_) { want = ''; }
  }
  if (want) {
    const base = String(want).split(':')[0];
    const hit = cands.find((m) => m.name === want || m.name.split(':')[0] === base);
    if (hit) return hit.name;
  }
  for (const p of EMBED_PREFS) {
    const hit = cands.find((m) => m.name === p || m.name.split(':')[0] === p.split(':')[0]);
    if (hit) return hit.name;
  }
  return cands[0].name;
}

// 是否为多模态（能看图）模型：优先读 /api/tags 的 capabilities，缺失时问 /api/show
const visionCache = new Map();
async function hasVision(name) {
  if (!name) return false;
  const hit = visionCache.get(name);
  if (hit && Date.now() - hit.at < 600000) return hit.ok;
  let ok = false;
  try {
    const list = await listModels();
    const base = String(name).split(':')[0];
    const m = list.find((x) => x.name === name || String(x.name).split(':')[0] === base);
    if (m && Array.isArray(m.caps) && m.caps.length) {
      ok = m.caps.includes('vision');
    } else {
      const r = await req(`${BASE}/api/show`, { method: 'POST', body: { model: name }, timeout: 5000 });
      if (r.ok) {
        const j = await r.json();
        ok = Array.isArray(j.capabilities) && j.capabilities.includes('vision');
      }
    }
  } catch (_) {
    ok = false;
  }
  visionCache.set(name, { at: Date.now(), ok });
  return ok;
}

// 批量向量化；返回 number[][] ，失败抛错
async function embed(input, model) {
  const arr = Array.isArray(input) ? input : [input];
  if (!arr.length) return [];
  const m = model || (await pickEmbedModel());
  if (!m) throw new Error('本机未发现可用的嵌入模型（建议 ollama pull bge-m3）');
  const r = await req(`${BASE}/api/embed`, {
    method: 'POST',
    body: { model: m, input: arr, keep_alive: KEEP_ALIVE },
    timeout: 120000,
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`嵌入失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }
  const j = await r.json();
  const out = j.embeddings || (j.embedding ? [j.embedding] : []);
  if (out.length !== arr.length) throw new Error('嵌入返回数量不匹配');
  return out;
}

// 非流式对话；返回 { content, thinking, model, usage, toolCalls }
// tools 传 OpenAI 风格的工具定义时，模型可以直接发起 tool_calls（Agent 循环用）
async function chat({ model, messages, options = {}, think, tools }) {
  const m = model || (await pickChatModel());
  if (!m) throw new Error('本机未发现可用的对话模型');
  const body = {
    model: m,
    messages,
    stream: false,
    keep_alive: KEEP_ALIVE,
    options: { temperature: 0.6, num_ctx: 4096, ...options },
  };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  if (think === false) body.think = false;
  const r = await req(`${BASE}/api/chat`, { method: 'POST', body, timeout: 600000 });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`模型调用失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }
  const j = await r.json();
  const msg = j.message || {};
  return {
    model: j.model || m,
    content: msg.content || '',
    thinking: msg.thinking || '',
    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : [],
    evalCount: j.eval_count || 0,
    evalDuration: j.eval_duration || 0,
  };
}

/*
 * Agent 循环专用的单步流式对话。
 *
 * 为什么不复用 streamToSSE：
 *   streamToSSE 一次调用就把「整个回答」的生命周期占满了（写 meta、写完 [DONE]、关流），
 *   而 Agent 的一步只是循环里的一环——它可能只产出一个 tool_calls 就结束，后面还要继续跑。
 *
 * 这里只负责：把增量回调出去（文字照常实时显示），把这一步累积到的正文 / 思考 / 工具调用返回给调用方。
 * 流的收尾（[DONE]、落库）由上层决定。
 */
async function streamStep({ model, messages, tools, options = {}, think, signal, onDelta }) {
  const m = model || (await pickChatModel());
  if (!m) throw new Error('本机未发现可用的对话模型');
  const body = {
    model: m,
    messages,
    stream: true,
    keep_alive: KEEP_ALIVE,
    /*
     * num_batch: 一次喂给模型多少 token。默认 512，实测调到 1024 后
     * 读上下文的吞吐从 ~46 t/s 提到 ~54 t/s —— CPU 上为数不多的白捡收益。
     * 只在 prompt 较长时起作用，短 prompt 无影响，也没有副作用。
     */
    options: { temperature: 0.6, num_ctx: 4096, num_batch: 1024, ...options },
  };
  if (Array.isArray(tools) && tools.length) body.tools = tools;
  if (think === false) body.think = false;

  const r = await req(`${BASE}/api/chat`, { method: 'POST', body, timeout: 600000, signal });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    const err = new Error(`模型调用失败 HTTP ${r.status} ${t.slice(0, 300)}`);
    err.status = r.status;
    err.detail = t;
    throw err;
  }

  const acc = { content: '', thinking: '', toolCalls: [], model: m, evalCount: 0, tokPerSec: null, stopped: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      if (signal && signal.aborted) {
        acc.stopped = true;
        try { await reader.cancel(); } catch (_) {}
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        const msg = j.message || {};
        if (msg.thinking) {
          acc.thinking += msg.thinking;
          onDelta?.({ thinking: msg.thinking });
        }
        if (msg.content) {
          acc.content += msg.content;
          onDelta?.({ content: msg.content });
        }
        // Ollama 的工具调用常分片流式下发：首片给 function.name，后续片累加
        // function.arguments（同一 index 重复出现）。按 index 合并，避免 push 出
        // 多条残缺记录导致参数解析失败、工具调不起来。
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
          for (const tc of msg.tool_calls) {
            const idx = Number.isInteger(tc.index) ? tc.index : acc.toolCalls.length;
            const slot = acc.toolCalls[idx] || (acc.toolCalls[idx] = { function: { name: '', arguments: '' } });
            if (tc.function) {
              if (tc.function.name) slot.function.name += tc.function.name;
              if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
            }
            // Ollama 分片通常不返回 id；兜底按 index 生成稳定 id，供 assistant/tool
            // 消息回传时 tool_call_id 对应（缺失会导致原生通道 400 或拒收）。
            slot.id = tc.id || slot.id || `call_${idx}`;
          }
        }
        if (j.done) {
          if (j.eval_count) {
            acc.evalCount = j.eval_count;
            acc.tokPerSec = Number((j.eval_count / (j.eval_duration / 1e9 || 1)).toFixed(2));
          }
          // 统一用量字段：prompt_eval_count=输入、eval_count=输出（Ollama 官方统计）。
          // 上层 Agent 会把多步累加，前端据此展示「本轮消耗多少 token」。
          acc.promptTokens = j.prompt_eval_count || 0;
          acc.completionTokens = j.eval_count || 0;
          acc.totalTokens = acc.promptTokens + acc.completionTokens;
        }
      }
    }
  } catch (e) {
    if (signal && signal.aborted) acc.stopped = true;
    else throw e;
  }
  return acc;
}

// 模型是否支持原生工具调用（tools 参数）。
// 不支持还硬传会直接 400，所以先问 /api/show 的 capabilities，结果缓存 10 分钟。
const toolsCache = new Map();
async function supportsTools(name) {
  if (!name) return false;
  const hit = toolsCache.get(name);
  if (hit && Date.now() - hit.at < 600000) return hit.ok;
  let ok = false;
  try {
    const r = await req(`${BASE}/api/show`, { method: 'POST', body: { model: name }, timeout: 5000 });
    if (r.ok) {
      const j = await r.json();
      ok = Array.isArray(j.capabilities) && j.capabilities.includes('tools');
    }
  } catch (_) {
    ok = false;
  }
  toolsCache.set(name, { at: Date.now(), ok });
  return ok;
}

// 模型的上下文窗口上限（不同模型差别很大，Agent 拼上下文时要按它钳制）
const ctxCache = new Map();
async function contextLimit(name) {
  if (!name) return null;
  const hit = ctxCache.get(name);
  if (hit && Date.now() - hit.at < 600000) return hit.n;
  let n = null;
  try {
    const r = await req(`${BASE}/api/show`, { method: 'POST', body: { model: name }, timeout: 5000 });
    if (r.ok) {
      const j = await r.json();
      const info = j.model_info || {};
      const key = Object.keys(info).find((k) => /context_length$/i.test(k));
      const v = key ? Number(info[key]) : 0;
      if (Number.isFinite(v) && v > 0) n = v;
    }
  } catch (_) {
    n = null;
  }
  ctxCache.set(name, { at: Date.now(), n });
  return n;
}

// 流式对话：把 Ollama 的 NDJSON 转成前端已在用的 OpenAI 风格 SSE
// thinking 片段走 choices[0].delta.reasoning_content，正文走 delta.content
async function streamToSSE({ model, messages, options = {}, think, meta, prelude, onDone, signal }, res) {
  const m = model || (await pickChatModel());
  if (!m) throw new Error('本机未发现可用的对话模型');
  const body = {
    model: m,
    messages,
    stream: true,
    keep_alive: KEEP_ALIVE,
    options: { temperature: 0.6, num_ctx: 4096, ...options },
  };
  if (think === false) body.think = false;

  const r = await req(`${BASE}/api/chat`, { method: 'POST', body, timeout: 600000, signal });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`模型调用失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }

  // 客户端可能已经断开（用户点了停止），此时不必再写任何帧
  const alive = () => !res.destroyed && !res.writableEnded;
  // 工具调用等阶段可能已经提前开流并写过帧，此时不能再 setHeader
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }
  // 首帧告知前端实际使用的模型与来源
  if (alive()) res.write(`data: ${JSON.stringify({ type: 'meta', source: 'ollama', model: m, ...(meta || {}) })}\n\n`);
  // 可选的附加首帧（如回答引用来源），必须在正文前送达
  for (const frame of Array.isArray(prelude) ? prelude : prelude ? [prelude] : []) {
    if (alive()) res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const emit = (obj) => {
    if (alive()) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const acc = { content: '', thinking: '', model: m, tokPerSec: null, evalCount: 0 };
  let stopped = false;

  try {
    while (true) {
      // 用户点「停止」：主动掐断上游生成，别让模型继续白跑
      if (signal && signal.aborted) {
        stopped = true;
        try { await reader.cancel(); } catch (_) {}
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        const msg = j.message || {};
        if (msg.thinking) {
          acc.thinking += msg.thinking;
          emit({ choices: [{ delta: { reasoning_content: msg.thinking } }] });
        }
        if (msg.content) {
          acc.content += msg.content;
          emit({ choices: [{ delta: { content: msg.content } }] });
        }
        if (j.error) emit({ error: j.error });
        if (j.done) {
          if (j.eval_count) {
            acc.evalCount = j.eval_count;
            acc.tokPerSec = Number((j.eval_count / (j.eval_duration / 1e9 || 1)).toFixed(2));
            const p = j.prompt_eval_count || 0;
            const c = j.eval_count || 0;
            // 旧链路（非 Agent）也带完整 token 明细，前端统一用 usage 帧渲染
            emit({
              type: 'usage', evalCount: j.eval_count, tokPerSec: acc.tokPerSec,
              promptTokens: p, completionTokens: c, totalTokens: p + c,
            });
          }
        }
      }
    }
  } catch (e) {
    if (signal && signal.aborted) {
      // 正常的中断，不算错误：把已生成的部分交给 onDone 落库
      stopped = true;
    } else {
      emit({ error: '流式中断：' + e.message });
    }
  } finally {
    acc.stopped = stopped;
    try {
      onDone?.(acc);
    } catch (e) {
      console.error('[ollama] onDone 回调失败:', e.message);
    }
    if (alive()) {
      res.write('data: [DONE]\n\n');
      res.end();
    } else {
      try { res.end(); } catch (_) {}
    }
  }
}

// 拉取（下载）本地模型：POST /api/pull，Ollama 以 NDJSON 持续推送进度
// onProgress({ status, total, completed, percent, digest })
// signal 可选：由调用方（退出优雅停机）传入，用于通知 Ollama 停止 pull
async function pull(name, onProgress, signal) {
  if (!name || !String(name).trim()) throw new Error('模型名称不能为空');
  const target = String(name).trim();
  const abortErr = () => {
    const e = new Error('pull aborted');
    e.aborted = true;
    return e;
  };
  if (signal && signal.aborted) throw abortErr();
  let r;
  try {
    // 拉取可能持续数分钟，不能用短超时；signal 用于优雅停机时中止
    r = await fetch(`${BASE}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: target, stream: true }),
      signal,
    });
  } catch (e) {
    if (signal && signal.aborted) throw abortErr();
    throw new Error(`无法连接本机 Ollama（${BASE}）：${e.message}`);
  }
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`拉取失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }
  if (!r.body) throw new Error('拉取失败：未返回进度流');

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let last = null;

  const handle = (line) => {
    const s = line.trim();
    if (!s) return;
    let j;
    try {
      j = JSON.parse(s);
    } catch {
      return;
    }
    if (j.error) throw new Error(j.error);
    last = j;
    const total = j.total || 0;
    const completed = j.completed || 0;
    onProgress?.({
      status: j.status || '',
      total,
      completed,
      percent: total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : null,
      digest: j.digest || '',
    });
  };

  while (true) {
    if (signal && signal.aborted) throw abortErr();
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      handle(line);
    }
  }
  // 末尾可能没有换行符：补处理最后一条，否则进度与结果会漏
  if (buf.trim()) handle(buf);
  // 拉取完成后让模型清单下次强制刷新
  cache = { at: 0, up: cache.up, models: cache.models, error: null };
  return last;
}

// 删除本地模型：DELETE /api/delete
async function removeModel(name) {  if (!name || !String(name).trim()) throw new Error('模型名称不能为空');
  const r = await req(`${BASE}/api/delete`, {
    method: 'DELETE',
    body: { name: String(name).trim() },
    timeout: 30000,
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error(`删除失败 HTTP ${r.status} ${t.slice(0, 200)}`);
  }
  cache = { at: 0, up: cache.up, models: cache.models, error: null };
  return true;
}

module.exports = {
  BASE,
  status,
  listModels,
  pickChatModel,
  pickFastModel,
  pickEmbedModel,
  isEmbedModel,
  EMBED_PREFS,
  hasVision,
  listChatModels: async () => (await listModels()).filter(isChatModel),
  embed,
  chat,
  streamStep,
  supportsTools,
  contextLimit,
  streamToSSE,
  pull,
  removeModel,
};
