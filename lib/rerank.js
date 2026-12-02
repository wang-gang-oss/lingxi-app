'use strict';
// 二阶段精排（LLM-as-reranker）
// 本机 bge-reranker-v2-m3 是分类头架构，Ollama 无法直接推理（llama-server 会崩溃），
// 因此用本地对话模型对初排候选做相关性打分，实现真正的 cross-encoder 式精排效果。

const ollama = require('./ollama');

const CACHE = new Map();
const CACHE_MAX = 200;
const TTL = 10 * 60 * 1000;

/*
 * 熔断：精排要跑一次完整生成，本机 CPU 推理下 4 个候选约需 17s。
 * 一旦超时，说明这台机器扛不住，接下来 10 分钟直接跳过精排——
 * 否则每次检索都要白等一个超时，交互体验会被拖垮。
 */
let disabledUntil = 0;

function keyOf(query, texts) {
  return query + '\u0000' + texts.join('\u0001');
}

function cacheGet(k) {
  const v = CACHE.get(k);
  if (!v) return null;
  if (Date.now() - v.at > TTL) {
    CACHE.delete(k);
    return null;
  }
  return v.scores;
}

function cacheSet(k, scores) {
  if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(k, { at: Date.now(), scores });
}

/**
 * 对候选段落打 0-10 的相关性分。
 * @returns {Promise<number[]|null>} 与输入等长的分数数组；失败/超时返回 null（调用方回退初排）
 */
async function rerank(query, texts, { timeout = 15000 } = {}) {
  const list = (texts || []).map((t) => String(t || '').replace(/\s+/g, ' ').trim());
  if (list.length < 2) return null;

  if (Date.now() < disabledUntil) return null;

  const ck = keyOf(query, list);
  const hit = cacheGet(ck);
  if (hit) return hit;

  const model = await ollama.pickChatModel();
  if (!model) return null;

  const blocks = list
    .map((t, i) => `[${i + 1}] ${t.length > 240 ? t.slice(0, 240) + '…' : t}`)
    .join('\n');

  const body = {
    model,
    stream: false,
    think: false,
    keep_alive: '30m',
    options: { temperature: 0, num_predict: 48, num_ctx: 4096 },
    messages: [
      {
        role: 'system',
        content:
          '你是检索结果精排器。判断每个候选段落对用户问题的帮助程度，输出相关性分数。只输出 JSON 数组，不要任何解释、不要代码块标记。',
      },
      {
        role: 'user',
        content: `问题：${query}\n\n候选段落：\n${blocks}\n\n请为 ${list.length} 个候选各打一个 0-10 的整数分（10=能直接回答问题，5=部分相关，0=完全无关）。只输出形如 [8,3,6] 的 JSON 数组，长度必须为 ${list.length}。`,
      },
    ],
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(`${ollama.BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!r.ok) {
      console.warn('[rerank] HTTP', r.status);
      return null;
    }
    const j = await r.json();
    const content = String((j.message && j.message.content) || '').trim();
    let arr = null;
    const m = content.match(/\[[^\]]*\]/);
    if (m) {
      try {
        arr = JSON.parse(m[0].replace(/'/g, '"'));
      } catch (_) {}
    }
    // 容错：没有方括号时，退化为按顺序抓取独立数字
    if (!Array.isArray(arr)) {
      const nums = content.match(/(?:^|[^\d])(10|[0-9])(?=[^\d]|$)/g);
      if (nums && nums.length >= list.length) {
        arr = nums.slice(0, list.length).map((s) => Number((s.match(/\d+/) || ['0'])[0]));
      }
    }
    if (!Array.isArray(arr) || arr.length < list.length) {
      console.warn('[rerank] 解析失败，模型输出:', content.slice(0, 120));
      return null;
    }
    arr = arr.slice(0, list.length);
    const scores = arr.map((x) => {
      const n = Number(x);
      return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 0;
    });
    // 全为 0 说明模型认为都不相关（或没在执行判断），保留初排更稳妥
    if (Math.max(...scores) === 0) {
      console.warn('[rerank] 全部 0 分，跳过精排');
      return null;
    }
    cacheSet(ck, scores);
    return scores;
  } catch (e) {
    if (e.name === 'AbortError') {
      // 超时 = 机器跑不动精排，熔断 10 分钟，别让后面的检索继续陪跑
      disabledUntil = Date.now() + 10 * 60 * 1000;
      console.warn('[rerank] 打分超时（%dms），已临时关闭精排 10 分钟，回退初排', timeout);
    } else {
      console.error('[rerank] 打分失败:', e.message);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 融合初排分与精排分：精排权重更高，但仍保留向量+关键词的信号 */
function fuse(hybridScore, rawScore, { rerankWeight = 0.6 } = {}) {
  const norm = Math.max(0, Math.min(1, Number(rawScore) / 10));
  return Number((norm * rerankWeight + hybridScore * (1 - rerankWeight)).toFixed(4));
}

module.exports = { rerank, fuse };
