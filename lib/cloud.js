'use strict';
// 通用「OpenAI 兼容」云端模型客户端。
// 优先使用「模型管理 → 云端 API 接入」里保存的配置（data/config.json 的 cloud 字段）；
// 未配置时回退到环境变量 DASHSCOPE_API_KEY（DashScope 兼容模式），保证老环境仍可用。
// 密钥只在服务端使用，任何接口都不会把明文 key 返给前端。

const cfg = require('./config');

const DS_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

function maskKey(k) {
  if (!k) return '';
  const s = String(k);
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 3)}••••${s.slice(-4)}`;
}

// 解析当前生效的云端配置。
// id 省略时用清单第一条（= 主模型），这与改造前「只有一套云端配置」的行为一致，
// 所以所有老调用点（chatStream/chatOnce 不传 profileId）都不用改。
function profiles() {
  try {
    return cfg.load().cloudModels || [];
  } catch (_) {
    return [];
  }
}

function findProfile(id) {
  if (!id) return null;
  return profiles().find((m) => m.id === id) || null;
}

function resolve(profileId) {
  const c = cfg.load().cloud || {};
  // cloud.enabled 是全局总开关：关掉它，清单里任何一条都不该发出请求
  const masterOn = c.enabled !== false;
  const p = profileId ? findProfile(profileId) : profiles()[0] || null;
  if (p) {
    const baseUrl = String(p.baseUrl || '').trim().replace(/\/+$/, '');
    const key = String(p.apiKey || '').trim();
    return {
      id: p.id,
      name: p.name || '',
      baseUrl,
      key,
      model: String(p.model || '').trim() || 'qwen-plus',
      // enabled 同时体现「总开关」与「该条目自己的开关」，调用方只看这一个字段即可
      enabled: masterOn && p.enabled !== false,
      masterOn,
      source: key ? 'config' : 'nokey',
    };
  }

  // 兜底：清单为空但配了环境变量（老部署方式，不改配置也能继续用）
  const envKey = process.env.DASHSCOPE_API_KEY || '';
  const cfgBase = String(c.baseUrl || '').trim().replace(/\/+$/, '');
  const baseUrl = cfgBase || (envKey ? DS_BASE : '');
  return {
    id: '',
    name: '默认云端',
    baseUrl,
    key: envKey,
    model: String(c.model || '').trim() || 'qwen-plus',
    enabled: masterOn && (!!envKey || !!c.apiKey),
    masterOn,
    source: envKey ? 'env' : 'none',
  };
}

function hasKey() {
  return profiles().some((m) => !!String(m.apiKey || '').trim()) || !!process.env.DASHSCOPE_API_KEY;
}

// 是否可真正发起云端调用：已启用 + 有地址 + 有密钥
// 传 profileId 时校验那一条，不传时校验主模型。
function usable(profileId) {
  const r = resolve(profileId);
  return r.enabled && !!r.baseUrl && !!r.key;
}

function authHeaders(key) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${key}`,
  };
}

// Key 清洗：去掉所有空白（含粘贴进来的空格/换行/Tab），这些字符服务端不会报错但会让鉴权失败
function cleanKey(k) {
  return String(k || '').replace(/\s+/g, '');
}

// Base URL 清洗：去首尾空白与结尾斜杠
function cleanBase(b) {
  return String(b || '').trim().replace(/\/+$/, '');
}

// 把上游 HTTP 错误翻译成人话，并带上服务商返回的具体原因（DeepSeek 的 401 会说明 Key 哪里不对）
async function httpError(resp, what) {
  const text = await resp.text().catch(() => '');
  const detail = text.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (resp.status === 401 || resp.status === 403) {
    return `${what}失败（HTTP ${resp.status}）：API Key 无效或已失效${detail ? ` —— 服务商返回：${detail}` : '，请到服务商控制台重新生成 Key，注意复制时不要带上多余字符'}`;
  }
  if (resp.status === 402) {
    return `余额不足（HTTP 402）${detail ? ` —— ${detail}` : '，请到服务商控制台充值'}`;
  }
  if (resp.status === 404) {
    return `接口不存在（HTTP 404）${detail ? ` —— ${detail}` : ''}，请确认 Base URL 是否正确`;
  }
  if (resp.status === 429) {
    return `请求太频繁（HTTP 429）${detail ? ` —— ${detail}` : ''}`;
  }
  return `${what}失败 HTTP ${resp.status}${detail ? `：${detail}` : ''}`;
}

// 流式对话：返回上游 Response（body 为 SSE），由调用方直接转发
// signal：用户点「停止」时中断上游请求，不要让云端继续计费
async function chatStream({ model, messages, temperature = 0.7, signal, profileId }) {
  const r = resolve(profileId);
  if (!r.baseUrl) throw new Error('未配置云端 Base URL');
  if (!r.key) throw new Error('未配置云端 API Key');
  const resp = await fetch(`${r.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(r.key),
    body: JSON.stringify({
      model: model || r.model,
      messages,
      stream: true,
      temperature,
    }),
    signal,
  });
  if (!resp.ok) {
    throw new Error(await httpError(resp, '云端对话'));
  }
  return resp;
}

// 流式「单步」生成：供 Agent 循环（lib/agent.js）驱动云端模型使用。
// 与 chatStream 的区别：这里自己消费 SSE，累出与 ollama.streamStep 完全一致的
// 返回结构（content / thinking / toolCalls / stopped），Agent 循环因此不必区分
// 本地还是云端，两条链路共用同一套「规划 → 调工具 → 观察 → 收敛」逻辑。
async function streamStep({ model, messages, temperature = 0.6, options, tools, signal, onDelta, profileId, maxTokens = 0 }) {
  const r0 = resolve(profileId);
  if (!r0.baseUrl) throw new Error('未配置云端 Base URL');
  if (!r0.key) throw new Error('未配置云端 API Key');
  const m = model || r0.model;
  // 优先用调用方传来的 options.temperature（Agent 循环按通道给 0.1/0.2），没传才用默认。
  const t = (options && typeof options.temperature === 'number') ? options.temperature : temperature;

  const resp = await fetch(`${r0.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(r0.key),
    body: JSON.stringify({
      model: m,
      messages,
      stream: true,
      temperature: t,
      // 原生 tool_calls 的关键：把工具清单随请求下发，云端模型据此按 schema 调用。
      // 之前缺这一行，云端模型根本看不到工具，自然「不知道调用」。
      ...(tools && Array.isArray(tools) && tools.length ? { tools } : {}),
      // OpenAI 兼容协议：流式最后一帧返回 usage（prompt/completion/total tokens）。
      // 多数国产兼容端点忽略未知字段，不会因它报错；拿到就用于前端 token 展示。
      stream_options: { include_usage: true },
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    }),
    signal,
  });
  if (!resp.ok) throw new Error(await httpError(resp, '云端对话'));

  const acc = { content: '', thinking: '', toolCalls: [], model: m, evalCount: 0, tokPerSec: null, stopped: false, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const reader = resp.body.getReader();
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
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let j;
        try { j = JSON.parse(payload); } catch { continue; }
        // 流式最后一帧（choices 为空的那帧）携带 usage：输入/输出/合计 token。
        // 少数端点把 usage 放在每个 chunk 里，用 Math.max 防止重复累加。
        if (j.usage && typeof j.usage === 'object') {
          const p = Number(j.usage.prompt_tokens) || 0;
          const c = Number(j.usage.completion_tokens) || 0;
          const t = Number(j.usage.total_tokens) || (p + c);
          if (p || c || t) {
            acc.promptTokens = Math.max(acc.promptTokens || 0, p);
            acc.completionTokens = Math.max(acc.completionTokens || 0, c);
            acc.totalTokens = Math.max(acc.totalTokens || 0, t);
            acc.evalCount = acc.completionTokens;
          }
        }
        const ch = (j.choices && j.choices[0]) || {};
        const d = ch.delta || {};
        // 推理模型（deepseek-r1 / qwen-thinking 等）把思考放在 reasoning_content
        if (d.reasoning_content) {
          acc.thinking += d.reasoning_content;
          onDelta?.({ thinking: d.reasoning_content });
        }
        if (d.content) {
          acc.content += d.content;
          onDelta?.({ content: d.content });
        }
        // 原生 tool_calls 分片到达，按 index 累加参数片段。
        // 给每个调用补上 id / type，满足 OpenAI 兼容接口对「assistant 带 tool_calls +
        // 后续 role:tool 消息」的强校验（缺 id 会 400）。本地 Ollama 不依赖 id，无影响。
        if (Array.isArray(d.tool_calls) && d.tool_calls.length) {
          for (const tc of d.tool_calls) {
            const idx = Number.isInteger(tc.index) ? tc.index : acc.toolCalls.length;
            const slot = acc.toolCalls[idx] || (acc.toolCalls[idx] = { id: 'call_' + idx, type: 'function', function: { name: '', arguments: '' } });
            if (tc.function) {
              if (tc.function.name) slot.function.name += tc.function.name;
              if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
            }
          }
        }
      }
    }
  } catch (e) {
    if (signal && signal.aborted) acc.stopped = true;
    else throw e;
  }
  return acc;
}

// 非流式补全：文档生成这类「要完整结果再统一排版落盘」的场景用。
// 与 chatStream 的分工：问答是边说边看（流式），文档是写完全篇才排版（一次拿全）。
async function chatOnce({ model, messages, temperature = 0.7, maxTokens = 0, signal, timeout = 90000, profileId }) {
  const r = resolve(profileId);
  if (!r.baseUrl) throw new Error('未配置云端 Base URL');
  if (!r.key) throw new Error('未配置云端 API Key');

  // 同一份超时 + 用户中断，都要能真正掐掉请求，避免后台继续计费
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) signal.addEventListener('abort', onAbort);
  const timer = setTimeout(() => ac.abort(), timeout);

  try {
    const resp = await fetch(`${r.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(r.key),
      body: JSON.stringify({
        model: model || r.model,
        messages,
        temperature,
        stream: false,
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
      }),
      signal: ac.signal,
    });
    if (!resp.ok) {
      throw new Error(await httpError(resp, '云端对话'));
    }
    const j = await resp.json();
    const msg = (j.choices && j.choices[0] && j.choices[0].message) || {};
    // 部分推理模型把正文放在 reasoning_content，content 为空时兜底取它
    const content = String(msg.content || msg.reasoning_content || '').trim();
    if (!content) throw new Error('云端未返回内容');
    return { content, model: model || r.model };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// 连通性测试：先拉 /models（便宜），失败再试一次极短对话
// override.id 表示「测清单里的这一条」：前端可能只改了模型名，key 留空沿用已存的
async function test(override) {
  // 只有明确带了 id 且命中清单，才允许「留空 = 沿用已存值」。
  // 新增场景（没有 id）绝不能回落到清单第一条，否则空表单点测试也会「成功」——
  // 借的是别人那条的地址和密钥，用户会以为自己填的东西通了。
  const saved = override && override.id ? findProfile(override.id) : null;
  const base = cleanBase(override?.baseUrl) || (saved && saved.baseUrl) || '';
  const key = cleanKey(override?.apiKey) || (saved && saved.apiKey) || '';
  const model = String(override?.model || '').trim() || (saved && saved.model) || '';
  if (!base) return { ok: false, error: '请先填写 Base URL' };
  if (!key) return { ok: false, error: '请先填写 API Key' };

  const started = Date.now();
  // 1) 模型清单
  try {
    const r = await fetch(`${base}/models`, {
      headers: authHeaders(key),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      const models = (j.data || j.models || [])
        .map((m) => m.id || m.name)
        .filter(Boolean)
        .slice(0, 40);
      return {
        ok: true,
        via: 'models',
        ms: Date.now() - started,
        baseUrl: base,
        model,
        models,
      };
    }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, error: await httpError(r, '鉴权') };
    }
  } catch (_) {
    /* 有些服务不开放 /models，继续走对话探测 */
  }

  // 走到这里说明 /models 不通，只能靠对话探测；对话探测必须有模型名，否则必然 400
  if (!model) {
    return { ok: false, error: '该地址不提供模型列表，请填写模型名称后再测试' };
  }

  // 2) 极短对话探测
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: authHeaders(key),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (r.ok) return { ok: true, via: 'chat', ms: Date.now() - started, baseUrl: base, model };
    if (r.status === 401 || r.status === 403) {
      return { ok: false, error: await httpError(r, '鉴权') };
    }
    if (r.status === 404) {
      return { ok: false, error: `接口不存在（HTTP 404），请确认 Base URL 应以 /v1 结尾：${base}` };
    }
    const t = await r.text().catch(() => '');
    return { ok: false, error: `HTTP ${r.status} ${t.slice(0, 160)}` };
  } catch (e) {
    return { ok: false, error: `连接失败：${e.message}` };
  }
}

// 供前端展示：绝不返回明文 key
// models 是完整清单（每条的 key 都被打码），前端据此渲染「云端模型」列表与下拉。
function listPublic() {
  const masterOn = (cfg.load().cloud || {}).enabled !== false;
  return profiles().map((p) => {
    const key = String(p.apiKey || '').trim();
    return {
      id: p.id,
      name: p.name || '',
      baseUrl: p.baseUrl || '',
      model: p.model || '',
      enabled: p.enabled !== false,
      masterOn,
      hasKey: !!key,
      keyMask: maskKey(key),
      // 能不能真的用：总开关 + 条目开关 + 地址 + 密钥，四项全过
      usable: masterOn && p.enabled !== false && !!p.baseUrl && !!key,
    };
  });
}

function publicView() {
  const r = resolve();
  const list = listPublic();
  return {
    // 主模型视角（保持老字段，设置页与自检仍在用）
    id: r.id,
    baseUrl: r.baseUrl,
    model: r.model,
    enabled: r.enabled,
    hasKey: !!r.key,
    keyMask: maskKey(r.key),
    source: r.source,
    usable: usable(),
    masterOn: r.masterOn,
    // 清单视角
    models: list,
    count: list.length,
    anyUsable: list.some((m) => m.usable),
  };
}

module.exports = {
  resolve, hasKey, usable, chatStream, streamStep, chatOnce, test, publicView, listPublic, profiles, findProfile, maskKey, DS_BASE,
};
