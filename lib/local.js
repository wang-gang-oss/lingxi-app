'use strict';
// 本地检索式回答（无生成式大模型时的降级方案）
// 基于知识库检索到的片段组织答案，并标注来源；通过 SSE 流式输出以复用前端流式 UI。

function tokenize(text) {
  const t = String(text || '').toLowerCase();
  return (t.match(/[a-z0-9]+/g) || []).concat(t.match(/[一-鿿]/g) || []);
}

function extractRelevant(text, queryTokens, k = 3) {
  const sents = String(text || '')
    .split(/(?<=[。！？\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 2);
  const scored = sents
    .map((s) => ({ s, overlap: tokenize(s).filter((t) => queryTokens.includes(t)).length }))
    .filter((x) => x.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap);
  return scored.slice(0, k).map((x) => x.s);
}

function composeAnswer(query, retrieved) {
  const qTokens = tokenize(query);
  if (retrieved.length) {
    const top = retrieved[0];
    let ans = extractRelevant(top.text, qTokens, 3).join('');
    if (!ans) ans = top.text.slice(0, 160);
    const src = retrieved.map((r, i) => `${r.web ? '网页' : r.attach ? '附件' : '资料'}${i + 1}《${r.docName}》`).join('、');
    const hasWeb = retrieved.some((r) => r.web);
    const hasAttach = retrieved.some((r) => r.attach);
    const origin = hasWeb && hasAttach ? '本地知识库、附件与联网检索结果' : hasWeb ? '本地知识库与联网检索结果' : hasAttach ? '本地知识库与附件' : '本地知识库';
    return (
      `${ans}\n\n（以上基于${origin}整理，来源：${src}。当前未检测到可用的本地大模型，回答为检索片段摘录；启动 Ollama 后将自动切换为本地模型实时生成。）`
    );
  }
  return (
    '当前未检测到可用的本地大模型（Ollama）服务，因此暂无法生成自由回答。\n\n' +
    '知识库检索已就绪：你可以在「知识库管理」上传文档（txt / md / csv / json / log），之后我就能基于检索到的资料片段来回答你的问题。\n\n' +
    '（提示：启动 Ollama 并确保已 pull 任一对话模型后，智能问答会自动切换为本地模型实时生成。）'
  );
}

// 免检索场景的兜底：没有模型可用时，也别把常识问题说成「答不了」
function composeDirectAnswer(query) {
  const q = String(query || '').trim();
  return (
    `当前未检测到可用的本地大模型（Ollama）服务，我暂时没法生成完整的回答。\n\n` +
    `你问的是：${q}\n\n` +
    '这类问题通常不需要联网检索，启动 Ollama 后我就能直接作答。' +
    '（在「模型管理」里查看本机已安装的模型，或先 pull 一个对话模型即可。）'
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 以 OpenAI 兼容的 SSE 增量格式流式输出（与 DashScope 格式一致，前端无需区分）
async function streamAnswer(res, { query, retrieved, ragUsed, meta, citations, prelude, onDone, noteText, signal, direct }) {
  const answer = direct ? composeDirectAnswer(query) : composeAnswer(query, retrieved);
  const alive = () => !res.destroyed && !res.writableEnded;
  // 工具调用等阶段可能已经提前开流，此处只补设一次头
  if (!res.headersSent) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
  }
  if (alive()) {
    res.write(`data: ${JSON.stringify({ type: 'meta', source: direct ? 'local-direct' : ragUsed ? 'local-retrieval' : 'local-offline', ...(meta || {}) })}\n\n`);
    for (const frame of Array.isArray(prelude) ? prelude : prelude ? [prelude] : []) {
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    }
    if (citations && citations.length) {
      res.write(`data: ${JSON.stringify({ type: 'citations', items: citations })}\n\n`);
    }
  }
  const note = noteText || (ragUsed ? '[本地检索模式] ' : '[离线模式] ');
  // 按句/小段切片，模拟流式
  const segs = answer.match(/[^。！？\n]*[。！？\n]?|[\s\S]/g) || [answer];
  let first = true;
  let stopped = false;
  for (const seg of segs) {
    if (signal && signal.aborted) { stopped = true; break; }
    if (!alive()) { stopped = true; break; }
    const content = first ? note + seg : seg;
    first = false;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    await sleep(18);
  }
  try {
    onDone?.({ content: note + answer, model: null, tokPerSec: null, sources: retrieved.map((r) => r.docName), stopped });
  } catch (e) {
    console.error('[local] onDone 失败:', e.message);
  }
  if (alive()) {
    res.write('data: [DONE]\n\n');
    res.end();
  } else {
    try { res.end(); } catch (_) {}
  }
}

module.exports = { composeAnswer, composeDirectAnswer, streamAnswer };
