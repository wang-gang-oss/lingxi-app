'use strict';

/**
 * 原生 Agent 循环（ReAct 式：规划 → 行动 → 观察 → 收敛）
 * ---------------------------------------------------------------------------
 * 和原来那套「先让模型输出一段 JSON 选工具，再执行，再一次性作答」的区别：
 *
 *   旧：planner(JSON) → 执行 2 步 → 单次生成答案
 *        · 选工具靠一次额外的模型调用 + 手写 JSON 解析，小模型经常输出不合规
 *        · 工具之间不能串联，第一步的结果没法影响第二步的选择
 *        · 模型始终不知道「查到了什么」，只在最后一次性看到一堆拼好的文本
 *
 *   新：模型自己决定每一步，看到真实返回后再决定下一步
 *        · 可以不调工具、可以连调多个、可以并行调多个
 *        · 有步数 / 工具次数 / 时间三重预算，跑飞了会被强制收口
 *
 * 两条动作通道（channel）
 * ---------------------------------------------------------------------------
 *   text   模型用一行 `CALL 工具名 {...}` 表达调用意图。
 *          任何 completion 模型都能用，小模型上反而最稳——实测 gemma3:4b
 *          3/3 命中、单步 4~7s；而原生 tool_calls 在本地 7B 上完全不触发、
 *          单步要 135s 以上。所以这是默认通道。
 *   native 走 Ollama 原生 tools 参数，模型直接返回 tool_calls。
 *          理论上更规范，但依赖模型本身真的会调用，仅作可选。
 *
 * 引擎本身不关心工具从哪来（知识库 / 联网 / MCP / 计算器），只认统一的三段式定义。
 */

const ollama = require('./ollama');

const DEFAULT_BUDGET = {
  maxSteps: 6,          // 最多几轮「模型思考 + 可能调工具」
  maxToolCalls: 8,      // 一轮回答里工具调用总次数上限
  deadlineMs: 180000,   // 整体时间预算：本地模型慢，超时就强制收口
  stepTimeoutMs: 90000,
  toolTimeoutMs: 45000,
  numCtx: 8192,
  numPredict: 900,
  answerNumPredict: 1500, // 最终作答给宽一点，避免答案说一半被截断
  resultChars: 2800,    // 单条工具结果进上下文的最大长度（4 段 × 600 字 + 出处）
  historyChars: 6000,   // 历史对话进上下文的最大长度
  channel: 'text',
};

/* ------------------------------------------------------------------ */
/* 文本工具协议                                                         */
/* ------------------------------------------------------------------ */

/**
 * 生成给模型的工具协议说明。放在 system 里，必须足够机械，否则小模型会自由发挥。
 * 关键点：单独一行、固定 CALL 前缀、JSON 参数、调用后立即停止。
 */
function buildTextProtocol(tools) {
  if (!tools || !tools.length) return '';
  const lines = tools.map((t) => {
    const props = (t.parameters && t.parameters.properties) || {};
    const req = (t.parameters && t.parameters.required) || [];
    const sig = Object.keys(props)
      .map((k) => `${k}${req.includes(k) ? '' : '?'}: ${props[k].type || 'string'}`)
      .join(', ');
    return `- ${t.name}(${sig})：${String(t.description || '').replace(/\s+/g, ' ')}`;
  });
  return [
    '【工具调用协议】',
    '你可以调用下列工具获取外部信息：',
    ...lines,
    '',
    '需要工具时，只在单独一行输出下面这一种格式，前后都不要写别的内容：',
    'CALL 工具名 {"参数名": "参数值"}',
    '',
    '例如：CALL kb_search {"query": "询价单创建流程"}',
    '',
    '规则：',
    '1. 输出 CALL 那一行之后立刻停止，不要自己编造工具结果，系统会把真实结果发给你。',
    '2. 一次只输出一个 CALL。拿到结果后，再决定是继续 CALL 还是直接作答。',
    '3. 不需要工具时，正常回答，绝对不要输出 CALL 字样。',
    '4. 工具返回「没有查到」时，就如实说没查到，不许改用记忆里的内容编一个。',
  ].join('\n');
}

/** 一行的完整 CALL 语法：CALL 工具名 {"参数": "值"} */
const CALL_RE = /^\s*CALL\s+([A-Za-z0-9_]+)\s*(\{[\s\S]*\})?\s*$/;

/**
 * 从累积文本里找一条完整的 CALL 指令。
 * @param {string} buf
 * @param {boolean} isFinal 流是否已经结束
 *
 * 流式过程中不能宽容：模型正打到 "CALL kb" 时，函数名其实还没打完（实测
 * 会把 kb_search 截成 kb，导致拿到「工具不存在」的假失败）。所以流式阶段
 * 只认「已经出现完整 JSON」的调用；无参数的简写形式必须等流结束再认。
 */
function scanCall(buf, isFinal = false) {
  const lines = buf.split('\n');
  let off = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isLast = i === lines.length - 1;
    const m = CALL_RE.exec(line);
    if (m) {
      const hasArgs = !!m[2] && line.includes('}');
      if (!isLast || hasArgs || (isFinal && /^\s*CALL\s+[A-Za-z0-9_]+\s*$/.test(line))) {
        return { name: m[1], argsRaw: m[2] || '', start: off, end: off + line.length, line: line.trim() };
      }
    }
    off += line.length + 1;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                             */
/* ------------------------------------------------------------------ */

/** 工具定义 → Ollama（OpenAI 兼容）的 tools 数组 */
function toOllamaTools(tools) {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters || { type: 'object', properties: {} },
    },
  }));
}

/** 粗略字符预算：不引 tokenizer，按「1 汉字≈1 token、英文≈0.3」估，够用且快 */
function trimMessages(messages, maxChars) {
  const list = (messages || []).filter((m) => m && m.content);
  let total = 0;
  const out = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const len = String(list[i].content).length;
    if (total + len > maxChars && out.length >= 2) break;
    out.unshift(list[i]);
    total += len;
  }
  return out;
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + `…（已截断，原长 ${s.length} 字）`;
}

/** 落库/正文里剔掉模型回显的 CALL 行，避免用户看到 `CALL kb_search {...}` */
function stripCallLines(text) {
  return String(text == null ? '' : text)
    .split('\n')
    .filter((l) => !/^\s*CALL\b/.test(l))
    .join('\n')
    .trim();
}

function normalizeArgs(a) {
  if (!a) return {};
  if (typeof a === 'string') {
    try {
      const j = JSON.parse(a);
      return j && typeof j === 'object' ? j : {};
    } catch (_) {
      return {};
    }
  }
  return typeof a === 'object' ? a : {};
}

function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(msg || '操作超时')), ms);
    }),
  ]);
}

/** 执行一个工具调用，永不抛错（错误也当成一种「观察」回填给模型） */
async function execTool(tool, name, args, ctx) {
  if (!tool) return { name, args, ok: false, text: `不存在名为 ${name} 的工具`, title: name };
  try {
    const out = await withTimeout(Promise.resolve(tool.run(args, ctx)), ctx.toolTimeoutMs, `工具 ${name} 超时`);
    const text = typeof out === 'string' ? out : (out && out.text) || '';
    return { name, args, ok: !(out && out.ok === false), text, title: tool.title || name, meta: out && out.meta };
  } catch (e) {
    return { name, args, ok: false, text: `工具执行失败：${e.message}`, title: tool.title || name };
  }
}

/* ------------------------------------------------------------------ */
/* 主循环                                                               */
/* ------------------------------------------------------------------ */

/**
 * 执行一轮 Agent。
 *
 * @param {object} o
 * @param {string} o.model
 * @param {string} o.system        系统提示词（人设 + 工具使用守则）
 * @param {Array}  o.messages      历史对话 [{role:'user'|'assistant', content}]
 * @param {Array}  o.tools         工具 [{name, description, parameters, run(args, ctx)}]
 * @param {string} o.channel       'text' | 'native'
 * @param {Function} o.onEvent     (evt) => void，evt = {phase:'plan'|'call'|'result'|'answer'|'limit', ...}
 * @param {Function} o.onDelta     ({content}|{thinking}) => void，实时增量
 * @param {AbortSignal} o.signal
 * @param {object} o.budget
 * @param {boolean} o.think     是否允许模型自带思考链（默认 false，见下方说明）
 * @returns {Promise<{content:string, steps:number, results:Array, stopped:boolean, limit:string, channel:string}>}
 */
async function runAgent(o) {
  const b = { ...DEFAULT_BUDGET, ...(o.budget || {}) };
  /*
   * 推理驱动：默认本地 Ollama；云端模型由调用方传入 cloud.streamStep。
   * 两者的返回结构完全一致（content/thinking/toolCalls/stopped），所以循环主体
   * 不需要知道这一轮跑的是本地还是云端。options 只有 Ollama 认，云端会忽略。
   */
  const rawStep = typeof o.streamStep === 'function' ? o.streamStep : ollama.streamStep;
  /*
   * 用量采集：Agent 每一步都可能调用模型（规划/调工具/收口/多轮），把每一步返回的
   * token 用量累加到调用方传入的 o.stats 上。用「外部持有、内部累加」的方式，
   * 不必改动下方所有 return 分支，也不影响返回结构。
   */
  const llmStep = async (args) => {
    const step = await rawStep(args);
    if (step && o.stats) {
      const p = Number(step.promptTokens) || 0;
      const c = Number(step.completionTokens) || 0;
      o.stats.promptTokens += p;
      o.stats.completionTokens += c;
      o.stats.totalTokens += Number(step.totalTokens) || (p + c);
      o.stats.steps += 1;
      o.onUsage?.(step);
    }
    return step;
  };
  const tools = Array.isArray(o.tools) ? o.tools : [];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const channel = o.channel === 'native' ? 'native' : 'text';
  // 带 thinking 能力的模型（qwen3.5 / deepseek-r1 等）默认会先吐几百个 token 的
  // 思考链，在纯 CPU 机器上能吃满 num_predict、导致正式答案一个字都出不来。
  // 所以默认显式关掉；Agent 自己的决策轨迹由 onEvent/thought 独立提供，不依赖它。
  // 传 false → streamStep 会设置 body.think=false；传 true → 不干预，用模型默认行为。
  const think = o.think === true;
  // 文本协议下不给 Ollama 传 tools，避免模型同时被两套机制干扰
  const ollamaTools = channel === 'native' && tools.length ? toOllamaTools(tools) : null;

  const protocol = channel === 'text' ? buildTextProtocol(tools) : '';
  const system = protocol ? `${o.system}\n\n${protocol}` : o.system;

  // 上下文预算：Agent 每一步都要重发全部历史，不裁剪的话第 3 步就爆窗口
  const conv = [{ role: 'system', content: system }, ...trimMessages(o.messages, b.historyChars)];

  if (process.env.LINGXI_DEBUG_PROMPT === '1') {
    try {
      const p = require('path').join(require('os').tmpdir(), 'lingxi-conv.json');
      require('fs').writeFileSync(p, JSON.stringify({ channel, tools: tools.map((t) => t.name), conv }, null, 2), 'utf8');
      console.error(`[agent][debug] conv → ${p} (system ${system.length} 字, tools ${tools.length})`);
    } catch (e) {
      console.error('[agent][debug] 写 conv 失败:', e.message);
    }
  }

  const results = [];
  let steps = 0;
  let toolCallCount = 0;
  let content = '';
  let limit = '';
  const startedAt = Date.now();
  const expired = () => Date.now() - startedAt > b.deadlineMs;

  /*
   * 工具调用护栏（针对「云端模型一次问答连发 6~7 次联网检索」）：
   *   ① 相同工具 + 相同参数只真正执行一次；重复调用直接复用上次结果，并明确
   *      告诉模型「别再查了，直接用已有信息作答」。
   *   ② 联网检索本轮最多 2 次：系统侧已用多个检索词并发预取过，模型自己再换词
   *      搜到第 3 次基本是同一批网页，既拖慢又不改变结论。触发上限后由 while
   *      条件收口，最终作答阶段基于已有资料给答案，不再继续循环。
   */
  const toolCache = new Map();
  let webSearchRuns = 0;
  let webBudgetHit = false;
  const MAX_WEB_RUNS = 2;
  const webSearchAtLimit = () => webSearchRuns >= MAX_WEB_RUNS;
  const guardKey = (name, args) => {
    let s = '';
    try {
      const a = args && typeof args === 'object' ? args : {};
      s = Object.keys(a).sort()
        .map((k) => `${k}=${String(a[k] == null ? '' : a[k]).trim().toLowerCase()}`)
        .join('|');
    } catch (_) {}
    return `${name}|${s}`;
  };
  const execGuarded = async (tool, name, args, ctx) => {
    const key = guardKey(name, args);
    const cached = toolCache.get(key);
    if (cached) {
      return {
        ...cached, ok: true, cached: true,
        text: `（该工具与相同参数上一轮已执行过，结果如下。请直接使用已有信息作答，不要再重复检索。）\n${clip(String(cached.text || ''), 800)}`,
      };
    }
    if (name === 'web_search' && webSearchRuns >= MAX_WEB_RUNS) {
      webBudgetHit = true;
      return {
        name, args, ok: true, title: tool ? (tool.title || name) : name,
        text: '（本轮联网检索已达上限。上方已有检索结果足以作答，请立即依据这些真实资料给出结论，不要再调用任何检索工具。）',
      };
    }
    if (name === 'web_search') webSearchRuns += 1;
    const r = await execTool(tool, name, args, ctx);
    toolCache.set(key, r);
    return r;
  };

  while (steps < b.maxSteps && !webBudgetHit) {
    if (o.signal && o.signal.aborted) {
      return { content, steps, results, stopped: true, limit: 'aborted', channel };
    }
    if (expired()) {
      limit = 'timeout';
      break;
    }
    steps += 1;
    o.onEvent?.({ phase: 'plan', step: steps, maxSteps: b.maxSteps });

    /* ---------------- 一步：生成 ---------------- */
    const ctrl = new AbortController();
    const onParentAbort = () => { try { ctrl.abort(); } catch (_) {} };
    if (o.signal) o.signal.addEventListener('abort', onParentAbort);
    let selfAbort = false;

    let step;
    if (channel === 'text') {
      /*
       * 文本通道：边流边找 CALL，命中就立刻掐掉生成，省下大把等待时间。
       *
       * 显示层按「行」管理：CALL 行永远不推给用户（模型有时会把 CALL 行
       * 和答案写在同一段里回显，直接原样透传会漏出 "CALL kb_search {...}"）。
       * 一行是否属于 CALL 需要等前缀确定后才能判断，所以只扣住「可能开头」的
       * 那几个字符，其余立即输出，保证打字机效果。
       */
      let buf = '';        // 本步模型输出的全部原文（含 CALL 行）
      let lineBuf = '';    // 当前未结束的行
      let lineEmitted = 0; // 当前行已经推给前端多少字符
      let lineIsCall = null; // null=未判定 / true=CALL 行(丢弃) / false=普通行
      let found = null;

      const pushDisplay = (s) => { if (s) o.onDelta?.({ content: s }); };

      const feed = (text) => {
        let out = '';
        for (const ch of text) {
          if (ch === '\n') {
            if (lineIsCall !== true) {
              if (lineEmitted < lineBuf.length) out += lineBuf.slice(lineEmitted);
              out += '\n';
            }
            lineBuf = '';
            lineEmitted = 0;
            lineIsCall = null;
            continue;
          }
          lineBuf += ch;
          if (lineIsCall === null) {
            const t = lineBuf.replace(/^\s+/, '').toUpperCase();
            if (t.startsWith('CALL')) {
              const after = t.slice(4);
              // "CALL" 后面必须是空白/括号/结束，才算调用行；"CALLING" 这种不算
              if (after === '' || /^[^A-Z0-9_]/.test(after)) lineIsCall = true;
            } else if (!'CALL'.startsWith(t)) {
              lineIsCall = false;
            }
            // 其余情况 = 还可能是 CALL 的前缀，继续扣住
          }
          if (lineIsCall === false && lineEmitted < lineBuf.length) {
            out += lineBuf.slice(lineEmitted);
            lineEmitted = lineBuf.length;
          }
        }
        pushDisplay(out);
      };

      try {
        step = await llmStep({
          model: o.model,
          messages: conv,
          options: { temperature: 0.1, num_ctx: b.numCtx, num_predict: b.numPredict },
          think,
          signal: ctrl.signal,
          onDelta: (d) => {
            if (d.thinking) { o.onDelta?.(d); return; }
            if (!d.content) return;
            buf += d.content;
            // 先判定是否已经出现完整调用：命中就停止生成
            const hit = scanCall(buf);
            if (hit) {
              // 调用行本身不进正文；它之前的普通内容已经正常推过了
              found = hit;
              selfAbort = true;
              try { ctrl.abort(); } catch (_) {}
              return;
            }
            feed(d.content);
          },
        });
      } catch (e) {
        if (!selfAbort) throw e;
      }
      // 掐断时 streamStep 抛错的情况也要兜住
      // 流已经正常结束：再用放宽规则扫一次，兜住「无参数简写」这种形式
      if (!found) found = scanCall(buf, true);
      if (found) {
        const args = normalizeArgs(found.argsRaw);
        const tool = byName.get(found.name);
        if (process.env.LINGXI_DEBUG_PROMPT === '1') {
          console.error('[agent][debug] 检测到调用:', JSON.stringify(found.line), '→ name=' + found.name, 'args=' + JSON.stringify(args), '存在=' + !!tool);
        }
        toolCallCount += 1;
        // 已达联网检索上限的调用仍要回填 tool 结果（云端要求每个 tool_call 都有回应），
        // 但不再向前端发 call 帧，避免界面上出现一排「调用：联网检索」。
        if (!(found.name === 'web_search' && webSearchAtLimit())) {
          o.onEvent?.({ phase: 'call', step: steps, name: found.name, args, title: tool ? tool.title || found.name : found.name });
        }

        conv.push({ role: 'assistant', content: found.line });
        if (toolCallCount > b.maxToolCalls) {
          limit = 'tool-budget';
          conv.push({ role: 'user', content: '（工具调用次数已达上限，请立即基于已有信息作答）' });
          break;
        }
        const r = await execGuarded(tool, found.name, args, { signal: o.signal, toolTimeoutMs: b.toolTimeoutMs });
        results.push(r);
        o.onEvent?.({
          phase: 'result', step: steps, name: r.name, title: r.title, ok: r.ok,
          preview: clip(r.text || '', 300), meta: r.meta,
        });
        conv.push({
          role: 'user',
          content: `【工具结果 ${r.name}】\n${clip(r.text, b.resultChars) || '（空结果）'}\n【工具结果结束】\n` +
            (r.ok ? '请据此作答；若信息仍不足且还有别的工具可用，可以再输出一行 CALL。' : '该工具没有拿到有效信息。请如实说明没查到，不要编造；必要时换一个工具或直接回答。'),
        });
        continue;
      }

      // 没找到 CALL = 模型认为可以收口
      // 把最后一行没换行的残留推出去（若判定为 CALL 行则不推）
      if (lineIsCall !== true && lineEmitted < lineBuf.length) {
        pushDisplay(lineBuf.slice(lineEmitted));
      }
      content += stripCallLines(buf);
      if (step && step.stopped && !selfAbort) {
        return { content, steps, results, stopped: true, limit: 'aborted', channel };
      }
      o.onEvent?.({ phase: 'answer', step: steps });
      return { content, steps, results, stopped: false, limit: '', channel };
    }

    /* ---------------- 一步：原生 tool_calls ---------------- */
    try {
      step = await llmStep({
        model: o.model,
        messages: conv,
        tools: ollamaTools,
        options: { temperature: 0.2, num_ctx: b.numCtx, num_predict: b.numPredict },
        think,
        signal: ctrl.signal,
        onDelta: (d) => o.onDelta?.(d),
      });
    } catch (e) {
      const detail = String(e.detail || e.message || '');
      if (e.status === 400 && /tool/i.test(detail)) {
        const err = new Error('当前模型不支持原生工具调用');
        err.code = 'TOOLS_UNSUPPORTED';
        throw err;
      }
      throw e;
    } finally {
      if (o.signal) o.signal.removeEventListener('abort', onParentAbort);
    }

    if (step.stopped) {
      content += step.content;
      return { content, steps, results, stopped: true, limit: 'aborted', channel };
    }
    content += step.content;

    // 给每条调用补一个稳定 id：Ollama 返回的 tool_calls 通常不带 id，而 OpenAI 兼容
    // 接口（及 Ollama 回传要求）要求 role:tool 的 tool_call_id 与 assistant.tool_calls.id
    // 对应，缺失会 400 或拒收。云端已在 cloud.js 补过 id，这里兜底本地缺失的情况。
    const calls = (step.toolCalls || [])
      .filter((c) => c && c.function && c.function.name)
      .map((c, i) => ({ ...c, id: c.id || `call_${i}`, type: c.type || 'function' }));
    if (!calls.length) {
      o.onEvent?.({ phase: 'answer', step: steps });
      return { content, steps, results, stopped: false, limit: '', channel };
    }

    // 思考模型（DeepSeek-R1 / Qwen 思考版等）会把推理放在 reasoning_content，
    // 且 OpenAI 兼容接口要求「把上一轮的 reasoning_content 原样回传」，否则后续
    // 请求直接 400（"reasoning_content ... must be passed back to the API"）。
    // 本地 Ollama 不认该字段（undefined 会被 JSON 丢弃），所以只在云端/思考模型
    // 真实产出时才带上，不影响本地通道。
    conv.push({
      role: 'assistant',
      content: step.content || null,
      tool_calls: calls,
      ...(step.thinking ? { reasoning_content: step.thinking } : {}),
    });

    const room = Math.max(0, b.maxToolCalls - toolCallCount);
    if (room === 0) {
      limit = 'tool-budget';
      conv.push({ role: 'tool', content: '（已达工具调用次数上限，请基于已有信息作答）' });
      break;
    }
    const batch = calls.slice(0, Math.min(3, room));

    // 原生 tool_calls 通道此前只发 result、从不发 call 事件，导致上层 agentChat 的
    // toolCalled 标志恒为 false：门控会把整段答案正文缓存起来却永不播出，前端也看不到
    // 「正在调用工具」。这里与文本通道对齐，在执行前补发 call 事件。
    let projectedRuns = webSearchRuns;
    for (const call of batch) {
      const name = call.function.name;
      const tool = byName.get(name);
      let args = {};
      try { args = normalizeArgs(call.function.arguments); } catch (_) {}
      // 同一批里可能一次吐出 3~4 个 web_search：按「预计执行次数」提前判断，
      // 超预算的那些不向前端发 call 帧，但仍会走到 execGuarded 回填 tool 结果，
      // 保证 assistant.tool_calls 与 role:tool 一一对应（云端接口强校验）。
      const atLimit = name === 'web_search' && projectedRuns >= MAX_WEB_RUNS;
      if (name === 'web_search' && !atLimit) projectedRuns += 1;
      if (!atLimit) {
        o.onEvent?.({ phase: 'call', step: steps, name, args, title: tool ? (tool.title || name) : name });
      }
    }

    // 同一轮的多个工具并行跑：串行会把「查资料 + 查天气」这类问题拖成两倍时间
    const settled = await Promise.all(
      batch.map(async (call) => {
        toolCallCount += 1;
        const r = await execGuarded(
          byName.get(call.function.name),
          call.function.name,
          normalizeArgs(call.function.arguments),
          { signal: o.signal, toolTimeoutMs: b.toolTimeoutMs }
        );
        return { r, call };
      })
    );

    for (const { r, call } of settled) {
      results.push(r);
      o.onEvent?.({
        phase: 'result', step: steps, name: r.name, title: r.title, ok: r.ok,
        preview: clip(r.text || '', 300), meta: r.meta,
      });
      // tool_call_id 与上文 assistant.tool_calls 的 id 对应：云端（OpenAI 兼容）接口的
      // 强校验项，缺失会 400；本地 Ollama 不关心该字段（undefined 会被 JSON 丢弃）。
      conv.push({ role: 'tool', tool_call_id: call.id, tool_name: r.name, content: clip(r.text, b.resultChars) || '（空结果）' });
    }
    if (o.signal) o.signal.removeEventListener('abort', onParentAbort);
  }

  /* ---------------- 预算用尽：摘掉工具，逼模型收口 ---------------- */
  if (webBudgetHit) limit = 'web-budget';
  if (!limit) limit = 'step-budget';
  o.onEvent?.({ phase: 'limit', limit });
  try {
    const final = await llmStep({
      model: o.model,
      messages: [
        ...conv,
        {
          role: 'system',
          content:
            '工具调用阶段已结束。请只依据上面已经获得的真实信息作答；' +
            '信息不足的部分直接说明没查到，不要编造，不要再输出 CALL。',
        },
      ],
      options: { temperature: 0.2, num_ctx: b.numCtx, num_predict: b.answerNumPredict },
      think,
      signal: o.signal,
      onDelta: (d) => o.onDelta?.(d),
    });
    content += final.content;
  } catch (_) {
    /* 收口失败也不影响已有内容 */
  }
  return { content, steps, results, stopped: false, limit, channel };
}

module.exports = { runAgent, toOllamaTools, trimMessages, scanCall, buildTextProtocol, DEFAULT_BUDGET };
