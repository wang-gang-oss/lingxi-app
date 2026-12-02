'use strict';

/**
 * Agent 模式问答入口（接管 /api/chat）
 * ---------------------------------------------------------------------------
 * 职责边界：
 *   · 判断这一轮适不适合由 Agent 接管（带图 / 附件 / 云端模型 / 模型不支持 tools → 交回旧链路）
 *   · 把「知识库 / 联网 / 计算器 / MCP」注册成统一工具，交给 lib/agent.js 的循环去调
 *   · 管 SSE 帧、引用编号、落库
 *
 * 为什么单独一个文件：server.js 里的旧链路还承担澄清反问、附件解析、云端兜底这些
 * 已经调好的分支，直接在中间插循环会把它们全部踩坏。这里用「要么整轮接管、要么整轮不碰」
 * 的方式接入——接管前不写任何帧，失败还能干净地回退。
 */

const cfg = require('./config');
const ollama = require('./ollama');
const cloud = require('./cloud');
const kb = require('./kb');
const conv = require('./conv');
const mcp = require('./mcp');
const websearch = require('./websearch');
const triage = require('./triage');
const safety = require('./safety');
const fallbackStats = require('./fallback-stats');
const skills = require('./skills');
const { runAgent } = require('./agent');

const SYSTEM_HEAD = [
  '你是「灵犀智能助手」，一款本地优先（数据不出本机）的 AI 桌面应用。',
  '回答简洁、准确、用中文；不要声称具备给定工具以外的能力（例如控制硬件、安排日程）。',
  '回答区是纯文本渲染，不要使用 Markdown 标记（**加粗、# 标题、表格、代码围栏）。',
  '只在确实有多个并列要点时才用「1. 2. 3.」分点；答案是一句话或一个数字时直接给出。',
  '【聚焦当前问题】对话历史仅作为背景参考。你只需回答【最新的一条用户消息】；历史中已提出或已解答过的问题不要再重复回答、不要再复述，也不要把上一轮的话题带入本轮作答。若最新消息是对上文的追问（含「它」「这个」「那个」等代词），可结合历史理解其指代，但你的作答对象始终是这一条最新消息，不要去补全或重答更早的问题。',
  '【严禁复述历史答案】绝对不要在回答里重复上一轮问题的话题、实体名或结论（哪怕它出现在对话历史里）。上一轮的问答只是背景，不是本轮要回答的内容；本轮答案里出现上一个话题的专有名词（例如上一轮问过的队伍名、人名、地名）就是答非所问，必须避免。',
].join('');

/**
 * 把检索素材拼成注入 system prompt 的事实块。
 * 三处（首轮检索、联网二次归纳、编造纠错二次归纳）原本各写一遍，行为已对齐，
 * 提取为单一来源，避免以后只改一处造成提示词不一致。
 */
function buildFactBlock(items, query) {
  const list = items || [];
  const keyFacts = websearch.rankFactsForQuestion(list, query, 2);
  const head = keyFacts.length ? `· 【关键事实】${keyFacts.join('；')}\n` : '';
  return head + list.map((it) => {
    const meta = [it.date ? `发布于 ${it.date}` : '', it.site || ''].filter(Boolean).join('｜');
    return `· ${meta ? meta + '｜' : ''}${(it._facts || []).join('；')}`;
  }).join('\n');
}

const TOOL_RULES = [
  '【工具使用守则】',
  '1. 先判断能否直接回答。常识、闲聊、改写、总结上文这类不需要外部信息的问题，直接答，不要调用工具。',
  '2. 涉及用户自己的文档、资料、手册、报告、规章制度，必须先调用 kb_search；查不到就如实说没查到，不许凭印象编。',
  '3. 涉及时效信息（最新、今天、股价、政策、赛事、价格、版本发布）时调用 web_search（若本轮联网可用）。',
  '4. 问题需要用户业务系统里的数据（数据库、内部接口、特定平台）时，调用对应的 MCP 工具。',
  '5. 需要精确计算时用 calculate，不要口算。',
  '6. 一次调用能解决就不要连着调；拿到足够信息后立刻作答。工具返回与问题无关时，忽略它，不要围绕它编答案。',
  '7. 引用知识库片段时，在对应句子末尾标 [编号]（编号见检索结果）。工具返回的业务数据不加编号。',
  '8. 严禁编造工具没有返回的信息。信息不足时的正确做法是说明缺什么，而不是猜一个。',
  '9. 工具返回的带单位数值（温度、距离、重量、气压等）务必保留原单位，换算时同时注明两种单位（如「56°F，约13℃」），严禁把华氏数值直接标成摄氏度、或把英制数值直接当作公制。',
].join('\n');

/**
 * 作答格式约束
 *
 * 本机是 6 核 CPU 跑 4B 模型，生成速度约 5 字/秒——答案每多 100 字就多等 20 秒。
 * 所以「别啰嗦」不只是文风问题，直接决定用户要不要等。
 * 实测：不加约束时模型会复述问题、加开场白、结尾再总结一遍，白白多出四成字数。
 */
function answerRule(maxChars, maxPoints) {
  const lines = [
    '【作答要求】',
    '1. 直接给结论，第一句就是答案。不要复述问题、不要「好的，我来为您…」这类开场白、不要结尾总结陈词。',
    '2. 先给答案，再补必要的细节；细节确实没有就停，不要为凑字数而扩写。',
    `3. 分点不超过 ${maxPoints || 4} 条，用「1. 2. 3.」；只有一句话能说清时不要分点。`,
  ];
  if (maxChars > 0) lines.push(`4. 总长尽量控制在 ${maxChars} 字以内。`);
  return lines.join('\n');
}

/**
 * 从合并后的检索结果里挑出真正要进 system 的资料，并把网页原文压成事实句。
 *
 * 判据只有「新鲜度 + 总字数预算」，不看问题属于哪一类：
 * 本地 4B 模型每多读 1000 字上下文就多等十几秒，资料不是越多越好；
 * 但时效问题又必须看到最近的几条，否则会拿三个月前的旧闻当今天答。
 * 合并结果已按新鲜度排好序，这里顺序取用并掐住总字数。
 *
 * 关键：进提示词的不再是网页原文，而是 factLines() 抽出的短事实。
 * 原文里混着论坛导航、回复数、分页、发帖时间，4B 模型无力自己挑重点，
 * 实测会整段照抄成「[1] 社区 » 游戏 » … 21 回复 / 8000 浏览 …」。
 */
function pickWebItems(items, maxItems = 6, maxChars = 2200, query = '') {
  /*
   * 先把所有候选都过一遍 factLines + 质量打分，再按质量排序挑，而不是按搜索
   * 返回顺序无脑取前 N。实测「特朗普什么时候来中国」的搜索结果前几名常是
   * 「正在加载中…客户端下载」「特朗普要来中国串门？」这类网页噪声/标题党，
   * 真正含确切事实的一条排在后面——按原顺序取会把垃圾喂给模型。
   */
  const scored = [];
  for (const it of items || []) {
    const raw = String(it.content || it.snippet || '');
    const title = websearch.cleanWebText(String(it.title || ''), 120);
    const source = title ? `${title}。${raw}` : raw;
    const facts = websearch
      .factLines(source, { query, maxLines: 4, maxLen: 160 })
      .map((s) => s.replace(/今日|今天/g, it.date || '资料发布当天'));
    const plain = websearch.cleanWebText(raw, 140);
    if (!facts.length && !plain) continue; // 纯空页
    const pickedFacts = facts.length ? facts : [plain];
    scored.push({
      it,
      quality: websearch.webItemQuality(it, pickedFacts, query),
      textLen: pickedFacts.join('；').length,
      _text: websearch.cleanWebText(raw, 360),
      _facts: pickedFacts,
    });
  }
  // 质量降序；同分保持搜索原顺序（稳定排序）
  scored.sort((a, b) => b.quality - a.quality);

  const picked = [];
  let chars = 0;
  for (const s of scored) {
    if (picked.length >= maxItems || chars >= maxChars) break;
    picked.push({ ...s.it, _text: s._text, _facts: s._facts });
    chars += s.textLen + String(s.it.title || '').length + 30;
  }
  return picked;
}

/**
 * 联网资料的作答约束。
 *
 * 旧的写法是「每条结论句末标 [1]」+ 注入带编号的原文，等于给小模型一份
 * 现成的答案清单让它抄。现在改成：素材无编号、明确禁止复制与罗列、给出
 * 「好答案 / 坏答案」的形式示范——只示范写法，不涉及任何具体问题类别。
 */
const GROUND_RULE = [
  '【归纳要求】（下面的事实是素材，不是回答模板）',
  '· 用自己的话归纳，第一句先给最直接的结论。',
  '· 用户问的每一部分都要答到：问题覆盖多天 / 多项 / 多个时间点时，逐项给出（按时间或条目分点，每项一行），不要只答最近的一条就收尾。',
  '· 按时间由近到远组织；旧条目只作背景，不要当成当前情况。',
  '· 【时间线状态，问「下一场 / 最新 / 目前 / 接下来 / 还有没有」时必做】先看素材里日期最近的那条事件状态：若它显示已结束、被淘汰、出局、夺冠、赛季收官或「遗憾告别」，说明该主题已经没有后续——直接答「目前没有下一场 / 已结束」，并说明依据（哪天被谁淘汰、赛季何时结束）。绝不把更早日期的比赛、交手或计划说成「下一场」「将要」「即将」。',
  '· 【禁止时态倒置】素材里的日期若早于「今天是 X」里的今天，那是已经发生的历史事件，必须用过去时（「11月5日交手过」），不能用「将 / 下一场 / 即将 / 预定在」说成将来。判断「下一场」时，只有素材明确写了未来日期或「下一场对阵 X」的安排才算有。',
  '· 严禁把任何一条事实整句复制进答案，严禁输出 [1] [2] 这类编号，严禁写「以下是检索结果 / 根据资料」这类开场。',
  '· 素材里若是一排排的数据（如「11-05：4~14℃ 晴」逐日天气、逐条行情），要用通顺的句子或分点把关键信息讲出来，不要原样堆数据行。',
  '· 严禁出现网页标题、站点名、回复数、浏览数、发布时间等网页元信息；来源卡片由系统单独展示，不需要你列。',
  '· 网页发帖时间不是事件发生时间；事实里没有的时间、比分、数量、人名一律不补，也不要从标题推测。',
  '· 答案里出现的具体数字、日期、名称必须来自素材；素材没写的绝不凭印象补。',
  '· 多条素材说法不一致时，以表述具体、信息完整的一条为准，不要把不同条目拼成一句互相矛盾的话。',
  '· 资料确实答不了就说明没查到，不要编造，也不要用训练记忆填空。',
].join('\n');

const GROUND_EXAMPLE = [
  '【写法示范】（只示范形式，内容与本题无关）',
  '若素材是「3月2日：甲值 10；3月1日：甲值 8」，',
  '好答案：最近一次是 3 月 2 日，甲为 10；前一天是 8。',
  '坏答案：[1] 3月2日：甲值 10  [2] 3月1日：甲值 8 ／「以下是检索到的资料…」／把素材整段抄一遍。',
].join('\n');

function ensureSSE(res) {
  if (res.headersSent) return;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

function sse(res, obj) {
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

function pickKbIds(body) {
  const ids = Array.isArray(body.kbIds) ? body.kbIds.filter(Boolean) : [];
  if (body.kbMode === 'pick') return ids;
  if (body.kbId) return [body.kbId];
  if (ids.length) return ids;
  return null; // null = 整个知识库
}

function useKbEffective(body) {
  if (body.kbMode === 'off') return false;
  if (body.kbMode === 'pick') return Array.isArray(body.kbIds) && body.kbIds.filter(Boolean).length > 0;
  if (body.kbMode === 'all') return true;
  return !!(body.kbId || (Array.isArray(body.kbIds) && body.kbIds.length));
}

/** 给「思考过程」盒子用的短截断：避免把大段工具参数/结果原样堆进推理区 */
function clip1(s, n) {
  const x = String(s == null ? '' : s);
  return x.length > n ? x.slice(0, n) + '…' : x;
}

/*
 * 判断模型的最终回答是不是「没查到 / 没工具 / 查不到」式的非答案。
 * 用于质量门控：时效+联网问题，只要系统侧已预取到联网数据，就把这类失败回答
 * 替换成系统侧 grounding 的真实答案——哪怕模型确实调过工具（但调错/忽略了结果）。
 * 只依赖明确的拒绝措辞，避免误伤正常回答。
 */
function isRefusalAnswer(content) {
  const c = String(content || '').trim();
  if (!c) return true;
  /*
   * 刻意收紧：早期版本里有一条无主语的「(无法|不能|没法)(…|确定|…)」，
   * 会把「现在还不能确定最终名次，但已经进入四强」这类**诚实且有信息量**的
   * 好答案误判成拒答，进而被系统归纳覆盖掉。判定只认「我/助手没有工具或数据」
   * 这类明确甩锅句式，不认「结果尚不确定」这类对事实的陈述。
   */
  const refuse =
    /(我(无法|不能|没法|没有|不具备|暂无|并未).{0,20}(工具|查询|获取|检索|找到|访问|搜索|知识库|数据|信息|结果|能力|权限))|((没有|缺乏|不具备|暂无|并未).{0,18}(工具|数据|知识库|相关信息|实时数据|实时信息|能力|权限))|((?:我|助手|目前|暂时|系统)(无法|不能|没法)(查询|获取|检索|搜索|回答|找到|提供|得知|获得))|((?:抱歉|对不起).{0,12}(我|暂时|目前)(无法|不能|没有|不具备))|((没有足够|缺乏|暂无|并未).{0,14}(信息|数据|资料|内容|结果|依据))|(以上|综上).{0,10}(我(无法|不能|没有|不具备))/;
  return refuse.test(c);
}

/*
 * 命中历史答案时整轮由系统回放：不调模型、不联网、不注册工具。
 * 帧序与 Agent 正常链路保持一致（meta → reuse → delta → citations → stats → DONE），
 * 前端不必为复用单独开一条渲染分支。会话照常落库，刷新后还能看到来源标记。
 */
function replayReuse(res, body, query, hit) {
  const t0 = Date.now();
  /*
   * 复用通道同样要过二次审核：安全层可能是在这条历史答案生成之后才开启的，
   * 或规则后来收紧了。不能让「直接回放旧答案」变成绕过输出审核的口子。
   */
  const verdict = safety.reviewOutput(hit.content);
  const answerText = verdict.blocked ? verdict.message : hit.content;
  const safetyMarker = verdict.blocked
    ? { side: 'output', category: verdict.category, label: verdict.label, ruleId: verdict.ruleId }
    : null;
  if (verdict.blocked) safety.record(verdict, { action: 'replace', model: hit.model || '' });
  const conversation = (body.convId && conv.get(body.convId)) || conv.create(query);
  const cid = conversation.id;
  const userMsgId = body.msgId || '';
  const answerId = body.answerId || '';
  try {
    conv.append(cid, { id: userMsgId || undefined, role: 'user', content: query });
  } catch (e) {
    console.error('[reuse] 保存用户消息失败:', e.message);
  }

  const reuseMeta = {
    scope: hit.scope,
    convId: hit.convId,
    convTitle: hit.convTitle,
    question: hit.question,
    answerId: hit.answerId,
    userMsgId: hit.userMsgId,
    at: hit.at,
    score: hit.score,
    model: hit.model || '',
  };
  // 复用不消耗 token：明确置 0 并打 reused 标记，前端据此隐藏耗时/用量行
  const endedAt = Date.now();
  const statsOut = {
    totalMs: Math.max(0, endedAt - t0), thinkMs: 0, genMs: 0,
    toolMs: 0, toolCount: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, steps: 0,
    startedAt: t0, endedAt,
    model: hit.model || '', channel: 'reuse', reused: true,
  };
  try {
    conv.append(cid, {
      id: answerId || undefined, role: 'assistant',
      content: answerText,
      safety: safetyMarker,
      reasoning: verdict.blocked ? null : (hit.reasoning || null),
      model: hit.model || null,
      sources: hit.sources.length ? hit.sources : null,
      web: hit.web || null,
      stats: statsOut,
      reuse: reuseMeta,
    });
  } catch (e) {
    console.error('[reuse] 保存回答失败:', e.message);
  }

  ensureSSE(res);
  sse(res, {
    type: 'meta', source: 'reuse', model: hit.model || '', channel: 'reuse',
    convId: cid, userMsgId, answerId,
  });
  sse(res, {
    type: 'reuse', ...reuseMeta,
    currentUserMsgId: userMsgId,
    currentAnswerId: answerId,
  });
  if (verdict.blocked) sse(res, safety.frame(verdict, 'replace'));
  if (hit.sources.length && !verdict.blocked) sse(res, { type: 'citations', items: hit.sources });
  sse(res, { choices: [{ delta: { content: answerText } }] });
  sse(res, { type: 'stats', ...statsOut });
  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
  console.log(
    `[reuse] 命中${hit.scope === 'same' ? '本会话' : '跨会话'}历史答案：「${hit.question.slice(0, 24)}」score=${hit.score.toFixed(3)}`
  );
  return true;
}

/** MCP 工具名必须是合法函数名：只留字母数字下划线，且限长 */
function safeToolName(serverId, name) {
  const s = String(serverId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  const n = String(name || '').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 40);
  return `mcp_${s}_${n}`.slice(0, 60);
}

/*
 * 参数兜底（与具体工具无关，只看入参 schema）：
 * 小模型（如 gemma3:4b）在文本协议下常能输出 CALL 却漏填参数。只要工具声明了
 * 「文本地点」字段而模型没填，就从对话里最近一条用户消息把地点补回去。
 * 以后接入任何带地点参数的工具，无需改这里的代码。
 */
const LOCATION_KEY_RE = /^(location|city|city_name|cityname|place|loc|region|district|地区|地点|城市|区域)$/i;
const CITY_HINTS = ['北京','上海','广州','深圳','杭州','成都','武汉','南京','西安','重庆','天津','苏州','青岛','厦门','长沙','郑州','济南','合肥','昆明','大连','宁波','福州','哈尔滨','长春','沈阳','石家庄','太原','南昌','贵阳','南宁','海口','兰州','银川','西宁','呼和浩特','乌鲁木齐','拉萨','香港','澳门','台北','无锡','常州','佛山','东莞','珠海','中山','温州','金华','台州','嘉兴','南通','徐州','扬州','绍兴','烟台','泉州','洛阳','唐山','芜湖','保定','廊坊'];
function extractLocation(text) {
  if (!text) return null;
  for (const c of CITY_HINTS) if (text.includes(c)) return c;
  const m = text.match(/([\u4e00-\u9fa5]{2,8}?)(市|省|自治区|特别行政区|地区|州|县)/);
  if (m) return m[1] + m[2];
  const em = text.match(/\b(Beijing|Shanghai|Guangzhou|Shenzhen|Tokyo|London|NewYork|Paris|Singapore|Sydney|Seoul|Bangkok)\b/i);
  if (em) return em[0];
  return null;
}
function fillMissingLocation(args, t, messages) {
  const schema = (t && t.inputSchema) || {};
  const props = schema.properties || {};
  const req = schema.required || [];
  const locKey = req.find((k) => LOCATION_KEY_RE.test(k)) ||
    Object.keys(props).find((k) => LOCATION_KEY_RE.test(k));
  if (!locKey || (args && args[locKey])) return args;
  let loc = null;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') { loc = extractLocation(messages[i].content); if (loc) break; }
  }
  if (!loc) return args;
  return { ...(args || {}), [locKey]: loc };
}

/*
 * 坐标直传（同样只看 schema）：不少服务的地理编码（把「北京」解析成经纬度）依赖
 * 境外接口，在国内网络下经常全部超时，导致「工具未返回有效信息」。
 * 只要工具同时接受 latitude / longitude，且模型填的是已知城市名，就直接换成坐标，
 * 绕开地理编码。地名表是通用数据，对任何需要坐标的工具都生效。
 */
const CITY_COORDS = {
  '北京': [39.9042, 116.4074], '上海': [31.2304, 121.4737], '广州': [23.1291, 113.2644],
  '深圳': [22.5431, 114.0579], '杭州': [30.2741, 120.1551], '成都': [30.5728, 104.0668],
  '武汉': [30.5928, 114.3055], '南京': [32.0603, 118.7969], '西安': [34.3416, 108.9398],
  '重庆': [29.5630, 106.5516], '天津': [39.3434, 117.3616], '苏州': [31.2989, 120.5853],
  '青岛': [36.0671, 120.3826], '厦门': [24.4798, 118.0894], '长沙': [28.2282, 112.9388],
  '郑州': [34.7466, 113.6254], '济南': [36.6512, 117.1201], '合肥': [31.8206, 117.2272],
  '昆明': [24.8801, 102.8329], '大连': [38.9140, 121.6147], '宁波': [29.8683, 121.5440],
  '福州': [26.0745, 119.2965], '哈尔滨': [45.8038, 126.5350], '长春': [43.8171, 125.3235],
  '沈阳': [41.8057, 123.4315], '石家庄': [38.0428, 114.5149], '太原': [37.8706, 112.5489],
  '南昌': [28.6820, 115.8579], '贵阳': [26.6470, 106.6302], '南宁': [22.8170, 108.3665],
  '海口': [20.0444, 110.1999], '兰州': [36.0611, 103.8343], '银川': [38.4872, 106.2309],
  '西宁': [36.6171, 101.7782], '呼和浩特': [40.8424, 111.7500], '乌鲁木齐': [43.8256, 87.6168],
  '拉萨': [29.6520, 91.1721], '香港': [22.3193, 114.1694], '澳门': [22.1987, 113.5439],
  '台北': [25.0330, 121.5654], '无锡': [31.4912, 120.3119], '佛山': [23.0218, 113.1219],
  '东莞': [23.0207, 113.7518], '烟台': [37.4638, 121.4479], '泉州': [24.8741, 118.6757],
};
function normalizeLocationArgs(args, t) {
  if (!args) return args;
  const props = ((t && t.inputSchema) || {}).properties || {};
  // 只处理同时具备经纬度参数的工具，且模型确实填了城市名
  if (!props.latitude || !props.longitude) return args;
  const locKey = Object.keys(props).find((k) => LOCATION_KEY_RE.test(k));
  if (!locKey || typeof args[locKey] !== 'string') return args;
  const raw = args[locKey].trim();
  const base = raw.replace(/(市|省|特别行政区)$/, '');
  const hit = CITY_COORDS[base] || CITY_COORDS[raw];
  if (!hit) return args;
  const next = { ...args };
  delete next[locKey];            // 去掉城市名，避免服务再去走一遍必然失败的地理编码
  next.latitude = hit[0];
  next.longitude = hit[1];
  return next;
}

/**
 * 尝试用 Agent 模式处理这一轮。
 * @returns {Promise<boolean>} true = 已接管（响应已结束）；false = 没碰任何东西，调用方继续走旧链路
 */
async function agentChat(req, res) {
  const body = req.body || {};
  const eff = cfg.effective();
  // 图片与附件走旧链路：多模态注入、附件解析、图片不可读的兜底都在那边
  if (Array.isArray(body.attachments) && body.attachments.length) return false;

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return false;

  /*
   * ---------- 历史答案复用（优先于一切模型探测 / 联网检索） ----------
   * 用户要的是「按时效分级」：
   *   · 强时效（今天 / 最新 / 天气 / 股价 / 第几名 …）→ 一律重新查询，绝不复用；
   *   · 其余问题 → 先在当前会话、再跨会话找已答过的同一 / 高度相似问题，
   *     命中就直接回放旧答案，让同一个问题的回答稳定下来，也省一次模型调用。
   *
   * 必须放在最前面：ollama.status / supportsTools / MCP 探测动辄一两秒，
   * 复用轮不该为这些白等。用户点「重新查询」(forceFresh) 或主动重新提问
   * (regenerateId) 时跳过，尊重「我要重跑」的明确指令。
   */
  const lastUserEarly = [...messages].reverse().find((m) => m.role === 'user');
  const queryEarly = String((lastUserEarly && lastUserEarly.content) || '').trim();
  const reuseAllowed =
    eff.answerReuse !== false &&
    !body.forceFresh &&
    !body.regenerateId &&
    !body.followUpOf && !body.pick && !body.clarifyMode &&
    queryEarly && conv.isReusableQuestion(queryEarly);
  if (reuseAllowed) {
    const hit = conv.findReusableAnswer({
      query: queryEarly,
      convId: body.convId || '',
      messages,
      across: eff.answerReuseCrossConv !== false,
      maxAgeDays: eff.answerReuseMaxAgeDays || 0,
      minSimilarity: eff.answerReuseSimilarity || 0.88,
      skipIds: [body.msgId, body.answerId],
    });
    if (hit) return replayReuse(res, body, queryEarly, hit);
  }

  // 复用判定之后才检查 Agent 开关：关掉 Agent 走旧链路时，同样享受答案复用
  if (eff.agentMode === false) return false;

  /*
   * 本轮用量与阶段耗时统计。token 由 runAgent 包装的 llmStep 逐步累加到 o.stats，
   * 时间点由下方各阶段打点：请求开始 → 检索/工具 → 首字 → 结束。
   * 前端据此展示「共用时 / 思考过程耗时 / 生成耗时 / token 消耗」。
   */
  const t0 = Date.now();
  const stats = {
    startedAt: t0,
    firstTokenAt: 0,     // 首个正文 token（思考结束、开始出字）
    endedAt: 0,
    toolMs: 0,           // 工具调用累计耗时
    toolCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    steps: 0,
  };
  let phaseToolStart = 0;
  const ref = String(body.modelRef || eff.chatModel || '');
  /*
   * 模型有两种来源，Agent 循环两种都支持：
   *   local:<模型名>  本地 Ollama —— 由 ollama.streamStep 驱动
   *   cloud:<配置id>  云端 OpenAI 兼容接口 —— 由 cloud.streamStep 驱动
   * 这里曾直接 `return false` 把云端整轮交回旧链路，而旧链路没有 MCP 工具，
   * 于是「选了云端模型问天气永远不调天气工具、只会刮网页」。现在两条路走同一套
   * 规划/调用/观察循环，工具清单与判据完全一致。
   */
  const isCloud = ref.startsWith('cloud:');
  // 按需精排：用户在设置里显式开了 rerank，或当前用云端主模型（云模型本身快，
  // 本地精排的一次性开销相对可接受）时，对「该查知识库」的问题开启二阶段精排；
  // 本地小模型仍默认关——rerank 要再跑一次完整生成（CPU ~17s），收益不抵延迟。
  // rerank 内部有 10 分钟熔断 + 失败回退初排，开启不会让检索整体失败。
  const wantRerank = eff.rerank === true || isCloud;
  let model = '';
  let cloudProfileId = null;
  let llmStep = null; // null = 用默认的 ollama.streamStep
  if (isCloud) {
    cloudProfileId = ref.slice(6);
    // 没配密钥/地址就回旧链路（那边会给出「未配置云端」的明确提示，不会静默失败）
    if (!cloud.usable(cloudProfileId)) return false;
    model = cloud.resolve(cloudProfileId).model;
  } else {
    const st = await ollama.status();
    if (!st.up) return false;
    let preferred = ref.startsWith('local:') ? ref.slice(6) : ref || undefined;
    // 快速模式：本地问答强制走小模型（CPU / 内存紧张时快 5~10 倍）。
    // 云端分支（isCloud）不进这里，所以选了云端模型时快速模式不会强行改本地模型。
    // 快速模式：仅当问题「无需外部信息」（纯闲聊/常识）才套用 1.5B 小模型加速。
    // 需要联网/知识库/工具的问题（天气、股价、查资料等）用小模型会不调工具、答非所问，
    // 因此退回正常大模型保证答案正确。这里就地重算一次意图信号，不影响下方主流程。
    if (eff.fastMode) {
      const lu = [...messages].reverse().find((m) => m.role === 'user');
      const qsig = triage.signals(String((lu && lu.content) || '').trim(), {
        kbActive: useKbEffective(body),
      });
      if (!qsig.needsExternalInfo) {
        const fm = await ollama.pickFastModel(eff.fastModel || undefined);
        if (fm) preferred = fm;
      } else {
        console.log('[agent] 快速模式：问题需外部信息，跳过 1.5B 小模型，回退正常模型');
      }
    }
    model = await ollama.pickChatModel(preferred);
    if (!model) return false;
  }

  /*
   * 通道选择：
   *   native —— 走 OpenAI/Ollama 原生 tools 参数，工具随 API 下发、由接口层强制模型
   *            按 schema 调用，触发最可靠（多工具场景下远胜文本协议：模型常漏写 CALL
   *            行或写错 JSON，于是「该查不查」）。这是云端 + 多工具「不知道调用」的根因修复。
   *   text   —— `CALL 工具名 {...}` 一行协议，不依赖模型的 tools 能力，任何 completion
   *            模型都能跑；但小模型时常不吐 CALL 行，本地若走这条就容易出现本例：
   *            问赛事排名却不调 web_search，直接凭记忆答「没有工具」。
   *
   * 策略：
   *   · 云端模型一律 native（API 原生能力，无需探测）。
   *   · 本地模型：若自身支持 tools 能力（ollama 能力探测），默认 native —— 让本地小模型
   *     也「该查就查」，与云端一致；不支持才退回 text。用户仍可在设置里把 agentChannel
   *     显式设为 text 强制文本协议。
   */
  let channel;
  if (isCloud) {
    channel = 'native';
  } else {
    const supportsNative = await ollama.supportsTools(model);
    // 无论用户是否显式设置：模型支持 tools 能力就走原生（触发最可靠），不支持才退回文本协议。
    // eff.agentChannel==='native' 仅用于下列「想要原生却不支持」的提示日志。
    channel = supportsNative ? 'native' : 'text';
    if (eff.agentChannel === 'native' && !supportsNative) {
      console.log(`[agent] 模型 ${model} 不支持原生工具调用，已回退文本协议通道`);
    }
  }
  if (isCloud) {
    llmStep = (args) => cloud.streamStep({ ...args, profileId: cloudProfileId });
  }
  // 兜底 grounding 直接调用时用：本地为 ollama.streamStep，云端为带 profileId 的 cloud 包装。
  // 这一步不经过 runAgent 的包装，所以在这里单独把 token 累加到 stats。
  const rawStepFn = llmStep || ollama.streamStep;
  const stepFn = async (args) => {
    const r = await rawStepFn(args);
    if (r && stats) {
      const p = Number(r.promptTokens) || 0;
      const c = Number(r.completionTokens) || 0;
      stats.promptTokens += p;
      stats.completionTokens += c;
      stats.totalTokens += Number(r.totalTokens) || (p + c);
      stats.steps += 1;
    }
    return r;
  };

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const query = String((lastUser && lastUser.content) || '').trim();
  if (!query) return false;

  const webOn = (typeof body.web === 'boolean' ? body.web : eff.webEnabled) && !eff.offline;

  /*
   * ---------- 快速通道判定 ----------
   *
   * 1) 纯算术：分诊能解析出算式时直接算，一次模型调用都不用。
   *    走 Agent 要「规划 → calculate → 生成」三轮，本机实测 30 秒；这里几乎瞬时。
   *
   * 2) 明确的知识库问题：跳过 Agent 的规划轮。
   *    规划轮要跑一次完整生成，只为输出一行 CALL（实测约 7 秒）。而分诊规则对
   *    「文档/手册/流程/制度」这类问题的判断已经够准，没必要让模型再确认一遍——
   *    直接检索 → 资料进上下文 → 一次性生成答案。
   *
   * 两条路都只走最保守的分支：不联网、不带附件、非澄清模式，且分诊结论明确。
   * 其余情况（可能要用 MCP、涉及时效、表述不完整）照旧交给 Agent 自己决定。
   */
  const fastOn = eff.fastPath !== false && !body.clarifyMode;
  const kbActive = useKbEffective(body);
  const sig = triage.signals(query, { kbActive });
  const fastCompute = fastOn ? triage.computeArithmetic(query) : null;
  const fastRule = fastOn && !fastCompute ? triage.ruleAnswer(query) : null;
  const fastDecide = fastOn && !fastCompute && !fastRule ? triage.decide(query, { kbActive }) : null;
  /*
   * 知识库快通道不再要求「联网关闭」。联网默认开启后，旧条件 `!webOn` 会让所有
   * KB 问题都掉进完整 Agent：多跑一轮规划、还可能被模型带去联网，按需 rerank 也
   * 永远用不上。现在判据改为「分诊明确是 KB 题且本轮不涉及时效」——纯用户资料
   * 问题照旧一步直答；时效题继续走下面的联网 / 融合链路。
   */
  const fastKb = !!fastDecide && fastDecide.mode === 'kb' && (!webOn || !sig.realtime);

  /*
   * 意图识别 → 模式路由：唯一判据是「回答是否需要模型自身以外的信息」。
   *
   * 不再枚举问题类别（天气 / 写作 / 翻译 / 赛事…）：类别穷举不完，每接一个新工具、
   * 多一种问法都得回来改代码。写诗、翻译、闲聊、以及以后任何新问法，只要不需要
   * 外部信息就走直答，不必把整套工具定义（约 700 字）塞进上下文让本地模型白读十几秒。
   *
   * 联网开关是「允许联网」，不是「每个问题都强制搜」——所以直答不看 webOn。
   * 反过来，只要有时效 / 具体实体 / 继承检索 / 知识库任一信号，就一定带外部信息，
   * 交给下面的检索或 Agent 链路处理。
   */
  const fastDirect = fastOn && !fastCompute && !fastKb && !sig.needsExternalInfo;

  /*
   * 本轮是否由系统侧代为联网检索 / 做质量门控。
   *
   * 曾用 `sig.realtime` 当唯一开关，它是错的：triage 的 realtime 只认时间词表
   * （今天/最新/股价/赛程…），像「杭州LGDnbw年总的成绩是第几名」「kpl年度总决赛」
   * 这类问题没有时间词、只有专有名词 → realtime:false、entity:true。于是系统
   * 不预取、不给「本轮必查」硬指令、也不做质量门控，两端同时出问题：
   *   · 弱模型（qwen2.5:1.5b）一个工具都不调 → 直接播出「我无法获取实时成绩」；
   *   · 强模型只能自己一轮轮换检索词调 web_search → 一次问答出现 6~7 次联网检索。
   *
   * 按 triage 的设计（分诊分的是「能力」，不是「业务类别」），判据应是
   * 「回答是否需要模型自身以外的信息」：时效词 / 具体实体 / 继承检索任一成立即可。
   * 知识库启用且非时效问题时，尊重用户「基于我的资料回答」，不抢着联网。
   */
  const needWeb = webOn && !fastCompute && !fastRule && !fastKb && !fastDirect &&
    (sig.realtime || (!sig.kbActive && (sig.entity || sig.followBasis)));

  /*
   * 知识库 + 联网融合：用户已开启知识库，而本轮又判定时效问题时，两边都预取。
   * 旧实现是互斥分支（KB 命中就不联网、联网就不查 KB），于是「根据我的资料看
   * 最新的政策/价格是什么」这类问题只能拿到一半依据。两路并发不额外增加串行延迟。
   */
  const needKbFused = needWeb && kbActive;

  // 检索与后面的工具注册并发：MCP 探测要一两秒，这段时间不该空等
  const prefetch = (fastKb || needKbFused)
    ? kb.retrieve(query, { kbIds: pickKbIds(body), topK: eff.ragTopK || 4, rerank: wantRerank }).catch((e) => {
        console.error('[agent] 预检索失败:', e.message);
        return null;
      })
    : null;

  /*
   * 时效性问题：由系统侧决定是否检索，不靠主模型自觉。
   *
   * 之前是「模型想一下决定要搜 → 搜 → 模型再读结果作答」三轮，纯 CPU 上光第一轮
   * 就要十几秒，而且能力弱一些的模型经常干脆不搜、凭记忆瞎答——这正是同一个问题
   * 换个模型就不搜索的原因。现在分诊判明时效就并发预取，结果直接进 system 一步作答。
   *
   * 但「一步直答」分支（下方 fastWeb）会把工具摘掉（useTools=[]）以省首字延迟，
   * 这会把用户接入的专用工具（如天气 MCP）一并屏蔽——等于用户明明配了天气工具，
   * 问天气却去刮网页，又慢又不准。所以：一旦接入了非内置的专用工具，时效性问题
   * 就改走 Agent 链路，让模型在专用工具与 web_search 之间择优选，专用工具优先。
   * 这条规则不关心工具是什么领域，只认「有没有非内置工具」，与「不枚举类别」不冲突。
   */
  const hasDedicatedTools =
    eff.toolsAuto !== false && mcp.hasEnabledServers({ allowNetwork: webOn });
  const fastWeb = fastOn && needWeb && !hasDedicatedTools;
  /*
   * 联网预取：时效问题一律并发预取，作为「弱模型不调工具」时的兜底素材。
   * 无专用工具 → fastWeb 一步直答（摘工具、省延迟）；有专用工具 → 保留工具让模型优选，
   * 但若模型一个工具都不调，runAgent 之后会用这里预取的结果替它 grounding（见下方兜底分支）。
   */
  // 注意：这里不要求 fastOn（快速通道开关），否则用户关掉快速通道后「时效+联网」问题
  // 就既没走 fastWeb、又没并发预取，缓冲的坏答案只能原样放出。只要联网开着、问题是
  // 时效性的，就并发预取，给下方「质量门控兜底」提供永远可用的真实素材。
  const webPrefetch = needWeb
    ? websearch.searchVariants(query, {
        // 需要外部信息的问题一律派生多个检索词：单检索词常常只召回几个月前的
        // 队伍旧闻，真正回答「第几名」的赛果页要靠「实体 + 年月 + 结果」才搜得到。
        multi: true,
        limit: Math.max(8, Math.min(10, Number(eff.webTopN) || 8)),
        history: messages.slice(0, -1).slice(-6),
      }).catch((e) => {
        console.error('[agent] 联网预取失败:', e.message);
        return null;
      })
    : null;

  // ---------- 会话落库 ----------
  let regen = null;
  let conversation = body.convId ? conv.get(body.convId) : null;
  if (body.regenerateId) {
    const loc = conv.locate(body.regenerateId);
    if (loc && loc.msg && loc.msg.role === 'assistant') {
      conversation = loc.conv;
      regen = { msgId: loc.msg.id };
      conv.truncateAfter(loc.conv.id, loc.msg.id);
      // 编辑后重新提问：把存储里的用户问题同步成前端传来的新问题，
      // 让历史上下文与本轮 query 一致（query 已由 body.messages 的末条用户消息得出，无需再改）。
      if (body.regenQuery && String(body.regenQuery).trim()) {
        const u = loc.conv.messages[loc.index - 1];
        if (u && u.role === 'user') conv.replaceContent(loc.conv.id, u.id, { content: String(body.regenQuery).trim() });
      }
    }
  }
  if (!conversation) conversation = conv.create(query);
  const cid = conversation.id;
  if (!regen) {
    conv.append(cid, { id: body.msgId || undefined, role: 'user', content: query, followUpOf: body.followUpOf || undefined });
  }

  // ---------- 工具注册 ----------
  const tools = [];
  const citations = []; // 累积引用，编号即模型看到的 [n]
  const seenCite = new Set();
  const toolResults = []; // 落库用（历史还原时展示「当时调了什么」）
  let webCount = 0;
  let webQuery = '';

  const addCitations = (hits) => {
    const fresh = [];
    for (const c of kb.toCitations(hits)) {
      const key = `${c.docId}|${c.loc || ''}|${c.snippet.slice(0, 40)}`;
      if (seenCite.has(key)) continue;
      seenCite.add(key);
      const item = { ...c, n: citations.length + 1 };
      citations.push(item);
      fresh.push(item);
    }
    if (fresh.length) sse(res, { type: 'citations', items: citations });
    return fresh;
  };

  if (useKbEffective(body)) {
    const kbIds = pickKbIds(body);
    tools.push({
      name: 'kb_search',
      title: '知识库检索',
      description:
        '在用户导入的本地知识库中检索相关片段。凡是问题涉及用户自己的文档、资料、手册、报告、制度、数据表时都必须先调用它。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '用于检索的关键词或短句，尽量包含问题里的关键实体' },
          top_k: { type: 'integer', description: '返回片段数量，1~8，默认 4' },
        },
        required: ['query'],
      },
      run: async ({ query: q, top_k }) => {
        const k = Math.max(1, Math.min(8, Number(top_k) || eff.ragTopK || 4));
        // 精排按需：云端主模型或用户显式开启 rerank 时做二阶段精排（提升片段命中），
        // 本地小模型默认关——精排要再跑一次完整生成（CPU ~17s）不划算。
        // 内部有失败回退初排 + 熔断，不会拖垮检索。
        const hits = await kb.retrieve(String(q || query), { kbIds, topK: k, rerank: wantRerank });
        if (!hits.length) return { ok: false, text: '知识库中没有检索到相关内容。' };
        const best = Math.max(...hits.map((h) => (typeof h.rerankScore === 'number' ? h.rerankScore / 10 : Number(h.score) || 0)));
        if (best < (eff.ragThreshold || 0.4)) {
          return { ok: false, text: `知识库中检索到的内容相关性不足（最高分 ${best.toFixed(2)}，门槛 ${eff.ragThreshold}），视为没查到。` };
        }
        const items = addCitations(hits);
        return {
          ok: true,
          // 每段只给 600 字：本地模型处理长上下文很慢，全文反而拖慢作答且容易失焦
          text: items
            .map((c) => `[${c.n}] 来源《${c.docName}》${c.loc ? ' · ' + c.loc : ''}\n${String(c.snippet || '').slice(0, 600)}`)
            .join('\n\n'),
          meta: { count: items.length },
        };
      },
    });
  }

  if (webOn) {
    tools.push({
      name: 'web_search',
      title: '联网检索',
      description: '检索互联网上的公开网页。用于时效性、新闻、价格、政策、赛事等模型记不准的实时信息。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索词，尽量具体（含专有名词、年份等）' },
        },
        required: ['query'],
      },
      run: async ({ query: q }) => {
        // 模型有时会原样复读用户的追问（「后续的赛程呢」），先做上下文承接再搜
        const rq = websearch.resolveFollowup(String(q || query), {
          history: messages.slice(0, -1).slice(-6),
        });
        const r = await websearch.search(rq, {
          limit: Math.max(1, Math.min(6, Number(eff.webTopN) || 4)),
          history: messages.slice(0, -1).slice(-6),
        });
        if (!r || !r.ok || !r.items || !r.items.length) {
          return { ok: false, text: `联网检索没有拿到结果${r && r.error ? `（${r.error}）` : ''}。` };
        }
        webCount = r.items.length;
        webQuery = r.query || String(q || query);
        sse(res, { type: 'web', used: true, count: webCount, query: webQuery });
        const startN = citations.length;
        const items = r.items.slice(0, 6);
        items.forEach((it, i) => {
          citations.push({
            n: startN + i + 1,
            kind: 'web',
            docName: it.title || it.site || '网页',
            docType: 'web',
            site: it.site || '',
            url: it.url || '',
            date: it.date || '',
            ageDays: typeof it.ageDays === 'number' ? it.ageDays : null,
            loc: it.site ? `${it.site} · 联网` : '联网检索结果',
            snippet: String(it.content || it.snippet || '').replace(/\s+/g, ' ').slice(0, 220),
          });
        });
        sse(res, { type: 'citations', items: citations });
        return {
          ok: true,
          text: items
            .map((it, i) => `[${startN + i + 1}] ${it.title || it.site || '网页'}（${it.site || ''}${it.date ? ' · ' + it.date : ''}）\n${String(it.content || it.snippet || '').replace(/\s+/g, ' ').slice(0, 400)}`)
            .join('\n\n'),
          meta: { count: items.length, query: webQuery },
        };
      },
    });
  }

  tools.push({
    name: 'calculate',
    title: '计算',
    description: '对算式求值，支持 + - * / % ^ 与括号。需要精确计算时使用。',
    parameters: {
      type: 'object',
      properties: { expression: { type: 'string', description: '算式，例如 (1280*0.85+60)/3' } },
      required: ['expression'],
    },
    run: async ({ expression }) => {
      const r = triage.computeArithmetic(String(expression || ''));
      if (!r) return { ok: false, text: '无法解析为有效算式。' };
      return { ok: true, text: r.answer };
    },
  });

  // MCP：联网关闭时把「联网型」服务一并摘掉（stdio 本地服务不受影响）
  /*
   * 走快速通道时不探测 MCP：探测要连每一个服务（连不上还会等到超时），
   * 而这两条通道要么只用算式结果、要么只查本地知识库，MCP 工具派不上用场。
   */
  if (!fastCompute && !fastRule && !fastKb && !fastDirect && eff.toolsAuto !== false && mcp.hasEnabledServers({ allowNetwork: webOn })) {
    try {
      const agg = await mcp.listAllTools({ allowNetwork: webOn });
      const seenName = new Set(tools.map((t) => t.name));
      for (const t of (agg.tools || []).slice(0, 40)) {
        const name = safeToolName(t.serverId, t.name);
        if (seenName.has(name)) continue;
        seenName.add(name);
        tools.push({
          name,
          title: `${t.serverName} · ${t.title || t.name}`,
          description: `[${t.serverName}] ${String(t.description || t.name).replace(/\s+/g, ' ').slice(0, 200)}`,
          parameters: t.inputSchema || { type: 'object', properties: {} },
          // 能力信息从入参 schema 推断，不按服务名/业务领域写死
          requiresLocation: Object.keys(((t.inputSchema || {}).properties) || {})
            .some((k) => LOCATION_KEY_RE.test(k) || /^(latitude|longitude|lat|lng|lon)$/i.test(k)),
          run: async (args) => {
            // 通用兜底（只看 schema）：漏填地点→从对话补全；填了中文城市名→换成经纬度
            const filled = normalizeLocationArgs(fillMissingLocation(args, t, messages), t);
            const r = await mcp.callTool(t.key, filled || {});
            return { ok: !!(r.ok && !r.isError), text: String(r.text || ''), meta: { server: r.serverName, tool: r.tool } };
          },
        });
      }
    } catch (e) {
      console.error('[agent] MCP 工具注册失败:', e.message);
    }
  }

  // ---------- 开流 ----------
  const ac = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (res.writableEnded) return;
    clientGone = true;
    try { ac.abort(); } catch (_) {}
  });

  const streamMeta = { convId: cid, userMsgId: body.msgId || '', answerId: regen ? regen.msgId : body.answerId || '' };
  ensureSSE(res);
  // 用户显式选了原生通道、但模型不支持工具、已退回文本协议：提示用户免得困惑
  const nativeFallback = !isCloud && eff.agentChannel === 'native' && channel === 'text';
  sse(res, { type: 'meta', source: 'agent', model, channel, ...streamMeta });
  // 模型实际不支持原生工具、被静默退回文本协议时，把这件事告诉用户，
  // 免得他以为「选了 native 却没生效」或「这模型配错了」。
  if (nativeFallback) {
    sse(res, {
      type: 'thought',
      text: `提示：当前模型「${model}」不支持原生工具调用，已自动改用文本协议驱动 Agent——本地任意模型都能正常调用工具，无需更换。`,
    });
  }
  if (!webOn) {
    sse(res, {
      type: 'web',
      used: false,
      skipped: true,
      reason: eff.offline ? '已开启「离线优先」，本轮不联网' : '联网开关已关闭，联网类工具本轮不可用',
    });
  }

  const today = new Date();
  const dateStr = `${today.getFullYear()}年${today.getMonth() + 1}月${today.getDate()}日`;
  /*
   * ---------- 组装提示词 ----------
   * 快速通道命中的知识库问题时，检索结果直接写进系统提示词，这一轮不给任何工具：
   * 模型只能据资料作答，既省掉一轮生成，也顺带堵死了「手里有资料还去编」这条路。
   */
  let useTools = tools;
  let prefetched = null;
  let webGrounded = false;   // 本轮是否已由系统侧完成联网检索
  let groundedItems = [];    // 本轮注入的事实素材（用于识别「把资料抄一遍」的答案）
  const sysParts = [
    SYSTEM_HEAD,
  ];
  // 自定义智能体人设：追加在系统身份之后，作为「你还必须遵守的补充设定」。
  // 明确优先级——禁止覆盖下方的防编造/接地/聚焦当前问题等硬约束，避免人设把安全规则冲掉。
  const personaText = String(eff.persona || '').trim();
  if (personaText) {
    sysParts.push(`【用户自定义人设】以下是用户给助手补充的角色设定，在不违反后面「必须遵守」规则的前提下尽量遵循：\n${personaText}`);
  }
  sysParts.push(`今天是 ${dateStr}。涉及「今天/最近/今年」的时间推算以此为准。`);

  if (fastRule || fastDirect) {
    // 不需要外部信息，也就不需要工具守则与工具清单
    sysParts.push(answerRule(eff.answerMaxChars));
    useTools = [];
  } else if (fastKb && prefetch) {
    const hits = await prefetch;
    const best = hits && hits.length ? Math.max(...hits.map((h) => Number(h.score) || 0)) : 0;
    const gate = eff.ragThreshold || 0.4;
    if (hits && hits.length && best >= gate) {
      sse(res, { type: 'tool', phase: 'planning', title: '正在查阅知识库' });
      prefetched = addCitations(hits);
      const preview = `命中 ${prefetched.length} 段资料，来自《${prefetched[0].docName}》`;
      sse(res, { type: 'tool', phase: 'result', server: '', tool: 'kb_search', ok: true, preview });
      sse(res, { type: 'thought', text: `· 已在本地知识库命中 ${prefetched.length} 段资料，将严格据此作答。` });
      toolResults.push({
        key: 'kb_search', server: '', tool: 'kb_search', title: '知识库检索',
        arguments: { query }, ok: true, isError: false,
        preview: preview.slice(0, 400), text: preview,
      });
      // 每段只给 600 字：本地模型读长文本很慢，全文反而拖慢作答、还容易失焦
      sysParts.push(
        answerRule(eff.answerMaxChars),
        '【知识库检索结果】以下是与问题最相关的资料片段，回答必须以此为依据：',
        prefetched
          .map((c) => `[${c.n}] 来源《${c.docName}》${c.loc ? ' · ' + c.loc : ''}\n${String(c.snippet || '').slice(0, 600)}`)
          .join('\n\n'),
        '【引用要求】每个结论句末标出它的依据编号，如 [1]。资料里没写的内容一律不要补充；资料不足以回答时，直接说「资料里没有说明」，不要用常识去填。'
      );
      useTools = [];
    } else {
      // 检索没命中或分数太低：退回完整 Agent，让它自己判断要不要换个查法
      console.log(`[agent] 快速通道未命中（最高分 ${best.toFixed(2)} < ${gate}），回退 Agent 循环`);
    }
  } else if (needWeb && webPrefetch) {
    // 只要「需要外部信息 + 联网可用」就把系统预取的事实注入提示词，不再限定 fastWeb：
    // 接入了专用 MCP 工具（hasDedicatedTools）或用户关掉快速通道时，模型同样不该
    // 自己去一轮轮换检索词联网查，先看系统已经查到的资料即可。
    const r = await webPrefetch;
    if (r && r.ok && r.items && r.items.length) {
      const qN = (r.queries || []).length || 1;
      // 注意：webGrounded 只在「资料确实充分」时才置 true（见下方 enough）。
      // 资料少或全是很久以前的旧闻时若提前置位，会关掉质量门控，弱模型看着
      // 一堆无关旧闻甩出一句「我无法获取实时信息」就直接播出、没人兜底了。
      webCount = r.items.length;
      webQuery = r.query || query;
      sse(res, { type: 'web', used: true, count: webCount, query: webQuery, queries: r.queries || null });
      // 检索已经完成，直接给「整理中」而不是「正在联网检索」——后者没有对应的
      // call 事件去收口，会在界面上一直挂着不消失。
      sse(res, { type: 'tool', phase: 'organizing', title: `已检索 ${webCount} 条资料，正在整理` });
      const startN = citations.length;
      const items = pickWebItems(r.items, 6, 2200, r.query || query);
      items.forEach((it, i) => {
        citations.push({
          n: startN + i + 1,
          kind: 'web',
          docName: it.title || it.site || '网页',
          docType: 'web',
          site: it.site || '',
          url: it.url || '',
          date: it.date || '',
          ageDays: typeof it.ageDays === 'number' ? it.ageDays : null,
          loc: it.site ? `${it.site} · 联网` : '联网检索结果',
          snippet: String(it._text || it.content || '').slice(0, 220),
        });
      });
      sse(res, { type: 'citations', items: citations });
      const preview = `用 ${qN} 个检索词命中 ${webCount} 条：${items[0].title || items[0].site || ''}`;
      sse(res, { type: 'tool', phase: 'result', server: '', tool: 'web_search', ok: true, preview: preview.slice(0, 400) });
      sse(res, { type: 'thought', text: `· 问题涉及时效信息，已用 ${qN} 个检索词并行联网检索，命中 ${webCount} 条，将按时间由近到远作答。` });
      toolResults.push({
        key: 'web_search', server: '', tool: 'web_search', title: '联网检索',
        arguments: { query: webQuery, queries: r.queries || null }, ok: true, isError: false,
        preview: preview.slice(0, 400), text: preview,
      });

      /*
       * 依据「资料充分度」在两种模式间切换，判据与问题类别无关：
       *   资料够多够新 → 一步直答，不挂任何工具。本地 4B 模型的系统提示从
       *     近 4000 字降到约 1000 字，首字延迟从 25s 量级降到 8s 量级。
       *   资料少或偏旧 → 保留全部工具（含未来新增的任何工具），由模型自己
       *     决定换检索词再查还是调用更权威的专用数据源。
       * 这样「系统代劳检索」与「工具可扩展」不冲突，也不需要按业务分类写白名单。
       */
      const freshN = items.filter((it) => typeof it.ageDays === 'number' && it.ageDays <= 30).length;
      const enough = items.length >= 3 && freshN >= 1;
      /*
       * 关键事实置顶：检索素材里的噪声（财经拼盘、标题党）常和真正答案混在一起，
       * 弱模型不一定会自己挑。按提问意图把最像答案的 1~2 句单独点出来，
       * 其余素材照旧附上供交叉核对；句子仍全部来自素材，不新增任何事实。
       */
      const factBlock = buildFactBlock(items, query);
      sysParts.push(
        answerRule(eff.answerMaxChars, 6),
        '【参考事实】以下是系统从多个网页里提取的事实，已按发布时间由近到远排列。这是供你归纳的素材，不是回答模板：',
        factBlock,
        GROUND_RULE,
        GROUND_EXAMPLE
      );
      groundedItems = items;
      if (enough) {
        webGrounded = true;
        prefetched = citations.slice(startN); // 一步直答：不再注入工具守则
        // 系统已拿到充分资料 → 摘掉全部内置工具（尤其 web_search），模型就不会再
        // 一轮轮换检索词重复联网（云端曾因此一次问答发出 6~7 次 web_search）。
        // 本地小模型尤其怕长上下文：40 个 MCP 工具定义约 5k tokens，1.5B 模型
        // 光读完就要 30 秒，还常常直接甩一句「我无法获取」逼出第二轮归纳（实测 55s）。
        // 所以本地模型一个工具都不挂，短提示词一步直答；云端能力强，保留专用工具
        // 供它在确有更权威数据源时选用（实测通常也不会再调）。
        useTools = isCloud ? tools.filter((t) => t.name.startsWith('mcp_')) : [];
        sysParts.push(useTools.length
          ? '【系统已代查】上面的【参考事实】已覆盖本轮所需信息，请直接据此作答，不要重复联网检索；仅当确有更权威的专用工具能补充时才调用它。'
          : '【系统已代查】上面的【参考事实】已覆盖本轮所需信息，请直接据此给出结论，不要说无法获取、不要建议用户自行查询，也不要重复检索。');
        console.log(`[agent] 联网资料充分（${items.length} 条 / 近 30 天 ${freshN} 条），${fastWeb ? '快速通道' : '系统代查'}一步直答（保留 ${useTools.length} 个工具）`);
      } else {
        console.log(`[agent] 联网资料不足（${items.length} 条 / 近 30 天 ${freshN} 条），保留全部工具由模型决策`);
      }
    } else {
      console.log('[agent] 联网预取无结果，回退 Agent 循环');
    }
  }

  if (!prefetched && !fastDirect && !fastRule) {
    // 从工具的入参 schema 推断「有工具需要地点」，不猜工具名、也不猜问题类别
    const needsLocationTool = tools.some((t) => t.requiresLocation);
    // 时效性问题但没走成 fastWeb（预取失败 / 快速通道关闭 / 有专用工具时主动不走）：给硬指令，
    // 不给小模型「我好像记得」的机会——它记不准这类信息，凭记忆答必然是旧的或编的。
    const mustSearch = needWeb && !webGrounded;
    const mustSearchInstr = hasDedicatedTools
      ? '【本轮必查】该问题的答案随时间变化，必须调用工具获取实时数据：优先调用与问题领域匹配的专用工具（例如已接入的天气工具）获取权威数据；专用工具无覆盖时再调用 web_search。严禁凭训练记忆回答这类问题。'
      : '【本轮必查】该问题的答案随时间变化：必须先调用 web_search（检索词包含问题里的专有名词），用检索结果作答；检索失败才可说明无法获取。严禁凭训练记忆回答这类问题。';
    sysParts.push(
      TOOL_RULES,
      webGrounded ? '' : answerRule(eff.answerMaxChars),
      !webOn ? '本轮联网不可用：不要调用联网检索，也不要假装查过网页。' : '',
      mustSearch
        ? mustSearchInstr
        : '',
      webGrounded
        ? '【补充查明】系统已完成一轮联网检索，但资料可能不完整：可换个检索词再查，或改用能提供更权威数据的工具；严禁用训练记忆补答案。'
        : '',
      `可用工具：${tools.map((t) => `${t.name}（${t.title}）`).join('、') || '无'}`,
      needsLocationTool
        ? '重要：调用需要地点的工具时，请把用户问题中提到的城市或地区名填入对应的地点参数；用户已经给出地点就不要留空，也不要反问用户要地点。'
        : ''
    );
  }

  /*
   * ---------- 技能：按问题匹配后注入 ----------
   * 用户从 git 装的技能是「怎么做」的说明书（结构、格式、步骤），不是事实来源。
   * 只注入匹配上的技能，避免把所有技能都塞进上下文把弱模型带偏；
   * 任何解析异常都吞掉——技能坏了不能连累正常问答。
   */
  const skillBlock = skillsPromptFor(query);
  if (skillBlock) sysParts.push(skillBlock);

  const system = sysParts.filter(Boolean).join('\n');

  /*
   * ---------- 串台过滤器：流式阶段就拦，脏句子根本不上屏 ----------
   * 旧做法是等整轮生成结束再 answer_replace，用户会先看到无关内容再被删掉。
   * 这里在生成循环之前就把判据算好：逐句缓冲，命中历史话题/历史答案原句的
   * 句子直接丢弃；最终清理与落库复用同一套判据，保证界面与存储一致。
   */
  const leakHistory = messages.slice();
  try {
    const stored = conversation && Array.isArray(conversation.messages) ? conversation.messages : [];
    for (const m of stored) {
      if (!m || m.role !== 'user' || !m.content) continue;
      if (!leakHistory.some((x) => x && x.role === 'user' && String(x.content) === String(m.content))) {
        leakHistory.push({ role: 'user', content: m.content });
      }
    }
  } catch (_) {}
  const leakFilter = createLeakFilter(query, leakHistory);
  const emitAnswerDelta = (text) => { if (text) sse(res, { choices: [{ delta: { content: text } }] }); };
  const answerStream = createSentenceStream(leakFilter.isBad, emitAnswerDelta);

  let content = '';
  let stopped = false;
  let limit = '';
  if (process.env.LINGXI_DEBUG_PROMPT === '1') {
    try {
      const p = require('path').join(require('os').tmpdir(), 'lingxi-system.txt');
      require('fs').writeFileSync(p, system, 'utf8');
      console.error(`[agent][debug] system 长度 ${system.length} → ${p}`);
    } catch (e) {
      console.error('[agent][debug] 写提示词失败:', e.message);
    }
  }
  // 时效+联网问题：弱模型（如 qwen2.5:1.5b）在 Agent 路径里常不调任何工具、凭记忆瞎答。
  // 这里把模型生成的「正文」先缓存、不实时播出；若它本轮真调了工具则照常放出，
  // 若一个工具都没调，runAgent 之后用系统预取的联网结果兜底 grounding（见下方兜底分支）。
  const gateContent = needWeb && !webGrounded;
  let pendingContent = [];
  let toolCalled = false;
  // 纯算术 / 纯寒暄已经算出结果，不需要再问模型一遍
  if (fastCompute || fastRule) {
    if (fastCompute) {
      content = String(fastCompute.answer || '');
      sse(res, { type: 'tool', phase: 'result', server: '', tool: 'calculate', ok: true, preview: `${fastCompute.expr} = ${content}` });
      sse(res, { type: 'thought', text: `· 识别为算术题，精确计算（无需调用模型）：${fastCompute.expr} = ${content}` });
    } else {
      content = String(fastRule.answer || '');
      fallbackStats.record('rule_direct', { qLen: query.length, reason: fastRule.rule });
    }
    sse(res, { choices: [{ delta: { content } }] });
  } else try {
    /*
     * 治本：承接式追问（「具体一点」「展开说说」）只围绕上一轮展开，把更早的
     * 话题全塞给 4B 只会诱发复述历史答案（真实 case：13 条历史在特朗普/LGD/
     * 排产间反复切换，问「具体一点」却先吐一句特朗普会晤）。这类追问只需
     * 「上一轮问 + 上一轮答 + 本轮问」三条即可理解指代。
     * 注意：串台检测源 leakHistory 仍用完整历史，不受裁剪影响。
     */
    const modelMessages = isCarryOnFollowup(query) && messages.length > 3
      ? messages.slice(-3)
      : messages;
    const out = await runAgent({
      model,
      system,
      messages: modelMessages,
      tools: useTools,
      channel,
      // 云端模型由 cloud.streamStep 驱动，本地走默认的 ollama.streamStep
      streamStep: llmStep,
      // token 用量逐步累加到这里（Agent 多轮/兜底共用同一个对象）
      stats,
      // 深度思考档位（对齐豆包）：off 关思考链、normal 开、deep 开且放宽作答预算。
      // 默认 off——带 thinking 的本地模型（qwen3.5 等）在 CPU 上会把生成预算全烧在
      // 思考上，导致天气这类问题「不调工具、不出答案」。Agent 自身决策轨迹仍由
      // onEvent/thought 提供，用户不会失去「思考过程」的可见性。
      think: eff.thinkingLevel ? eff.thinkingLevel !== 'off' : eff.agentThinking === true,
      signal: ac.signal,
      onDelta: (d) => {
        if (d.content) {
          // 首个正文 token 到达 = 「思考过程」结束、开始出字。门控缓存的正文也算
          // 模型已经想完（只是暂不播出），所以同样打点，思考耗时才准确。
          if (!stats.firstTokenAt) stats.firstTokenAt = Date.now();
          // 门控期内（时效+联网、尚未调工具）先缓存，等确认模型是否调工具再决定播出/丢弃
          if (gateContent && !toolCalled) pendingContent.push(d.content);
          // 其余情况走按句缓冲：命中历史话题的句子直接不播出，不再等最后替换
          else answerStream.push(d.content);
        }
        if (d.thinking) sse(res, { choices: [{ delta: { reasoning_content: d.thinking } }] });
      },
      onEvent: (evt) => {
        // 快速通道已经推过「正在查阅知识库」，别再来一句「正在判断是否需要调用工具」
        if (evt.phase === 'plan' && evt.step === 1) {
          if (!prefetched) sse(res, { type: 'tool', phase: 'planning', title: '正在判断是否需要调用工具' });
        } else if (evt.phase === 'call') {
          toolCalled = true; // 模型确实调了工具：后续正文改为实时播出，缓存的正文丢弃
          stats.toolCount += 1;
          if (!phaseToolStart) phaseToolStart = Date.now(); // 同批工具只记一次起点
          sse(res, {
            type: 'tool',
            phase: 'call',
            server: evt.name.startsWith('mcp_') ? 'MCP' : '',
            tool: evt.name,
            title: evt.title,
            arguments: evt.args,
          });
          // 思考过程：把「这一步为什么调这个工具」以可读形式投到推理盒子，
          // 让默认模型（不吐 thinking 的 gemma3/qwen2.5 等）也能看见 Agent 在想什么。
          const argStr = evt.args && Object.keys(evt.args).length ? JSON.stringify(evt.args) : '';
          sse(res, { type: 'thought', text: `→ 调用「${evt.title}」${argStr ? '：' + clip1(argStr, 140) : ''}` });
        } else if (evt.phase === 'result') {
          // 保险：只要工具真的执行过就视为「已调用」，避免任何通道漏发 call 事件时
          // 门控把答案正文缓存起来却永不播出（原生通道历史上就没有 call 事件）。
          toolCalled = true;
          if (phaseToolStart) { stats.toolMs += Date.now() - phaseToolStart; phaseToolStart = 0; }
          sse(res, { type: 'tool', phase: 'result', server: '', tool: evt.name, ok: evt.ok, preview: evt.preview });
          // 工具结果也进推理盒子：成功给一句预览，失败明确说「不编造」，强化「据实作答」的预期
          sse(res, {
            type: 'thought',
            text: evt.ok
              ? `· 工具返回有效结果：${clip1(evt.preview || '', 160)}`
              : '· 工具未返回有效信息，将据实说明，不编造内容。',
          });
          toolResults.push({
            key: evt.name,
            server: (evt.meta && evt.meta.server) || '',
            tool: evt.name,
            title: evt.title,
            arguments: {},
            ok: !!evt.ok,
            isError: !evt.ok,
            preview: String(evt.preview || '').slice(0, 400),
            text: String(evt.preview || ''),
          });
        } else if (evt.phase === 'answer') {
          // 门控且模型没调工具时，这句「已掌握足够信息」是错的，交给兜底分支，不播
          if (!gateContent || toolCalled) {
            sse(res, { type: 'thought', text: '· 已掌握足够信息，开始组织回答。' });
          }
        } else if (evt.phase === 'limit') {
          sse(res, { type: 'tool', phase: 'organizing', title: '已达工具调用预算，正在整理回答' });
          sse(res, { type: 'thought', text: '· 已达工具调用预算，整理并给出最终回答。' });
        }
      },
      // 纯闲聊/常识类（fastDirect）上下文极小（只有系统提示+一句问题+短答案），
      // 用 2048 窗口即可，省下 KV 缓存内存；本机可用内存吃紧时这能显著缓解模型
      // 因换页导致的缓慢。需要工具/联网/知识库的链路仍用完整 8192 窗口。
      budget: {
        maxSteps: eff.agentMaxSteps || 6,
        numCtx: fastDirect ? 2048 : (eff.agentNumCtx || 8192),
        // deep 档放宽最终作答预算，容纳更长的思考与答案；其余档沿用默认
        ...(eff.thinkingLevel === 'deep' ? { answerNumPredict: 2600 } : {}),
      },
    });
    content = out.content || content;
    stopped = out.stopped || clientGone;
    limit = out.limit || '';

    // 流式过滤收口：尾段（未成句）放出；把 content 同步成与界面一致的干净文本，
    // 这样下方最终清理不会重复发 answer_replace，答案不会再「先出现后消失」。
    answerStream.flush();
    if (!leakFilter.isExempt && content) {
      const cleaned = leakFilter.strip(content);
      if (cleaned !== content.trim()) {
        content = cleaned;
        fallbackStats.record('stream_leak_filter', { qLen: query.length, reason: `dropped-${answerStream.dropped}-sentences` });
        console.log(`[agent] 流式已过滤 ${answerStream.dropped} 句无关历史话题内容`);
      }
      if (!content.trim() && answerStream.dropped > 0) {
        const msg = '抱歉，这道题我没有给出有效回答，请重新提问或点「重新查询」。';
        sse(res, { choices: [{ delta: { content: msg } }] });
        content = msg;
      }
    }

    /*
     * 质量门控兜底：时效+联网问题，只要系统侧已预取到联网数据，就用它 grounding 作答，
     * 覆盖两类失败：
     *   ① 模型根本没调工具（弱模型躺平）—— 丢弃被 gateContent 缓存、从未播出的记忆答案；
     *   ② 模型调了工具却仍给出「没工具/查不到」式的非答案（如错调不相关的专用工具、
     *      或忽略工具返回结果）—— 同样用真实联网数据替换，避免答非所问。
     * 只要模型确实用工具给出了有效回答（toolResults 里有 ok 成功的，且最终回答不是拒绝），
     * 就保留原答案，不碰专用工具（如业务数据 MCP）的真实结果。
     */
    if (gateContent) {
      const r = webPrefetch ? await webPrefetch : null;
      const haveWeb = !!(r && r.ok && r.items && r.items.length);
      // toolResults 里现在可能已经有「系统代查」自己 push 的 ok:true 条目，不能再用它
      // 判断模型有没有查过；直接看 runAgent 是否真的发出过工具调用事件。
      const modelSkippedTools = !toolCalled;
      if (haveWeb && (modelSkippedTools || isRefusalAnswer(content))) {
        const webCount0 = r.items.length;
        const webQuery0 = r.query || query;
        const qN = (r.queries || []).length || 1;
        sse(res, { type: 'web', used: true, count: webCount0, query: webQuery0, queries: r.queries || null });
        sse(res, { type: 'tool', phase: 'organizing', title: `联网检索 ${webCount0} 条，模型未稳定调用工具/答案不可用，系统已代为检索并作答` });
        const startN = citations.length;
        const items = pickWebItems(r.items, 6, 2200, r.query || query);
        items.forEach((it, i) => {
          citations.push({
            n: startN + i + 1, kind: 'web', docName: it.title || it.site || '网页', docType: 'web',
            site: it.site || '', url: it.url || '', date: it.date || '',
            ageDays: typeof it.ageDays === 'number' ? it.ageDays : null,
            loc: it.site ? `${it.site} · 联网` : '联网检索结果',
            snippet: String(it._text || it.content || '').slice(0, 220),
          });
        });
        sse(res, { type: 'citations', items: citations });
        const preview = `用 ${qN} 个检索词命中 ${webCount0} 条：${items[0].title || items[0].site || ''}`;
        sse(res, { type: 'tool', phase: 'result', server: '', tool: 'web_search', ok: true, preview: preview.slice(0, 400) });
        sse(res, { type: 'thought', text: `· 问题涉及时效信息，${toolCalled ? '模型调用了工具却未给出可用答案' : '模型未主动调用工具'}，系统已代为联网检索 ${webCount0} 条并据实作答。` });
        fallbackStats.record('web_delegate', { qLen: query.length, reason: toolCalled ? 'tool-called-but-refused' : 'no-tool-call' });
        toolResults.push({
          key: 'web_search', server: '', tool: 'web_search', title: '联网检索',
          arguments: { query: webQuery0, queries: r.queries || null }, ok: true, isError: false,
          preview: preview.slice(0, 400), text: preview,
        });
        const factBlock = buildFactBlock(items, query);
        const groundSystem = [
          SYSTEM_HEAD,
          `今天是 ${dateStr}。涉及「今天/最近/今年」的时间推算以此为准。`,
          answerRule(eff.answerMaxChars, 6),
          '【参考事实】以下是系统从多个网页里提取的事实，已按发布时间由近到远排列。这是供你归纳的素材，不是回答模板：',
          factBlock,
          GROUND_RULE,
          GROUND_EXAMPLE,
        ].join('\n');
        // 兜底作答：先尝试让模型基于检索事实归纳（二次生成）。但这次生成也可能失败
        // 或返回空（尤其是云端接口偶发超时/限流），此时不能把用户晾在拒绝答案上——
        // 直接用系统侧 composeFacts 从检索结果归纳的摘要兜底，保证一定有真实答案落地。
        // 无论哪种路径，最终都只发 answer_replace 整体替换气泡，避免与已播出的拒绝答案重复。
        let grounded = '';
        try {
          let acc = '';
          const groundOut = await stepFn({
            model,
            messages: [{ role: 'system', content: groundSystem }, { role: 'user', content: query }],
            temperature: 0.5,
            signal: ac.signal,
            onDelta: (d) => { if (d.content) acc += d.content; },
          });
          grounded = (acc || (groundOut && groundOut.content) || '').trim();
        } catch (e) {
          console.error('[agent] 联网兜底二次生成失败，改用系统归纳:', e.message);
        }
        // 兜底生成同样要接地校验：弱模型即便拿到事实块也可能编一个精确答案出来。
        const groundedCheck = grounded ? findUngroundedClaims(grounded, items) : { bad: false, reasons: [] };
        if (groundedCheck.bad) {
          console.error(`[agent] 门控兜底二次生成在编造（${groundedCheck.reasons.join('；')}），改用系统归纳`);
          grounded = '';
        }
        if (!grounded) {
          grounded = (websearch.composeFacts(items, query) || '').trim();
          // 系统归纳同样要过接地校验：旧闻里的「将于 11月8日」在今天看来是时态倒置，
          // 不能因为它是程序拼的就直接播出。
          if (grounded && findUngroundedClaims(grounded, items).bad) {
            grounded = websearch.questionFocus(query) === 'time'
              ? '目前检索到的资料没有给出可靠的明确时间，无法确认具体日期。'
              : '目前检索到的资料不足以给出可靠结论。';
          }
          if (grounded) sse(res, { type: 'thought', text: '· 联网兜底生成未通过事实核对，已改用系统归纳结果确保答案基于真实资料。' });
        }
        if (grounded) {
          content = grounded;
          // 模型可能已把拒绝答案播了出去（toolCalled=true 时），用系统 grounding 真实答案整体替换气泡
          sse(res, { type: 'answer_replace', text: grounded });
        } else {
          // 极端情况：二次生成与 composeFacts 都没给出内容，门控缓存的正文必须放出来，
          // 否则用户会看到一个空气泡（比不准确的原答案更糟）。同样要过滤串台句。
          for (const c of pendingContent) answerStream.push(c);
          answerStream.flush();
        }
      } else if (!toolCalled && toolResults.length === 0) {
        // 原 narrow 行为：模型没调工具、系统也没预取到联网数据 → 放出模型原话
        for (const c of pendingContent) answerStream.push(c);
        answerStream.flush();
        sse(res, { type: 'thought', text: '· 本轮联网检索无结果，已放出模型原始回答（可能不准确）。' });
        content = pendingContent.join('') || content;
      }
    }
  } catch (e) {
    if (e.code === 'TOOLS_UNSUPPORTED') {
      // 理论上进不来（前面已用 capabilities 判过），兜底：把已写内容收尾，别让用户看到半截流
      sse(res, { choices: [{ delta: { content: '当前模型不支持工具调用，请到「模型管理」换一个支持工具调用的模型（如 qwen2.5、qwen3）。' } }] });
      stopped = true;
    } else {
      console.error('[agent] 循环失败:', e.message);
      sse(res, { choices: [{ delta: { content: `回答过程中出错：${e.message}` } }] });
      stopped = true;
    }
  }

  /*
   * ---------- 兜底：拒答 / 把检索资料原样罗列 ----------
   * 系统已把联网事实注入提示词（webGrounded=true）时，上面的质量门控是关着的。
   * 弱模型仍可能因为指令遵循弱，看着事实块甩出一句「我无法获取实时信息」；
   * 也可能把资料连编号一起抄一遍。两种都属于「有资料却没回答」。
   *
   * 先用一段不带任何工具清单的短提示词让模型重新归纳一次：弱模型第一轮拒答
   * 多半是被 40 个 MCP 工具定义 + 长上下文淹没了，短提示词下成功率高得多。
   * 二次生成仍然拒答 / 失败 / 为空，才退回 composeFacts 的零延迟系统归纳，
   * 保证气泡里一定是基于真实网页的结论，而不是网页碎片拼贴或一句抱歉。
   */
  const claimCheck = (webGrounded && content && !stopped)
    ? findUngroundedClaims(content, groundedItems)
    : { bad: false, reasons: [] };
  const timeMissCheck = (webGrounded && content && !stopped)
    ? timeAnswerMissesFact(content, groundedItems, query)
    : false;
  if (webGrounded && groundedItems.length && !stopped && content &&
      (websearch.looksLikeDump(content, groundedItems) || isRefusalAnswer(content) ||
       claimCheck.bad || timeMissCheck)) {
    const why = claimCheck.bad
      ? `回答出现素材未提及的精确事实（${claimCheck.reasons.join('；')}）`
      : timeMissCheck
        ? '问题问的是时间，但回答没有给出素材中的确切日期'
        : (isRefusalAnswer(content) ? '回答为拒答式表述' : '回答把检索资料原样罗列');
    fallbackStats.record('grounding_retry', {
      qLen: query.length,
      reason: claimCheck.bad ? 'ungrounded-claim' : timeMissCheck ? 'time-miss' : isRefusalAnswer(content) ? 'refusal' : 'dump',
    });
    const factBlock2 = buildFactBlock(groundedItems, query);
    // 编造型错误的二次提示要额外的反编造指令：上一版答案里的精确事实素材里没有，
    // 明确列出来让模型别再抄；同时允许基于素材做「已淘汰→无下一场」这类合理推断。
    const antiFabrication = claimCheck.bad
      ? [
          '【严重纠错】上一版回答里出现了下面这些检索资料中根本没有的信息，全部是编造的，本轮严禁再出现：',
          `  ${claimCheck.reasons.join('；')}。`,
          '只允许依据【参考事实】作答；资料里没有的日期、时刻、对阵方、比分、人名，一个字都不许补。',
          '允许基于资料做谨慎推断（例如资料显示某队已被淘汰且赛季结束，就可推断「目前没有下一场」），但推断的依据必须能在资料里指出来。',
          '如果资料确实答不了，就直说「从目前检索到的资料看没有下一场安排」，绝不填空。',
        ].join('\n')
      : '';
    const retrySystem = [
      SYSTEM_HEAD,
      `今天是 ${dateStr}。`,
      '【本轮唯一任务】下面【参考事实】里的信息已经足够回答用户的问题。必须直接给出结论，严禁说「无法获取」「查不到」「建议查看官网」；资料确实没写的部分才说明未提及。',
      timeMissCheck
        ? '【时间题硬性要求】回答里必须写出【关键事实】中的确切日期（按素材原样写，如「X月X日至X日」），不能用「今年 / 近期 / 预计」含糊带过；没有日期就等于没回答。'
        : '',
      antiFabrication,
      answerRule(eff.answerMaxChars, 6),
      '【参考事实】',
      factBlock2,
      GROUND_RULE,
    ].filter(Boolean).join('\n');
    let summary = '';
    try {
      let acc = '';
      const out = await stepFn({
        model,
        messages: [{ role: 'system', content: retrySystem }, { role: 'user', content: query }],
        temperature: 0.3,
        signal: ac.signal,
        onDelta: (d) => { if (d.content) acc += d.content; },
      });
      summary = (acc || (out && out.content) || '').trim();
    } catch (e) {
      console.error('[agent] 拒答后二次归纳失败，改用系统归纳:', e.message);
    }
    // 二次生成后必须再验一次：若仍在编造精确事实，说明这个模型在指令遵循上确实不行，
    // 此时退回系统拼接归纳（生硬但一定基于真实素材），不能把编造答案放出去。
    const recheck = summary ? findUngroundedClaims(summary, groundedItems) : { bad: false, reasons: [] };
    const summaryTimeMiss = timeMissCheck && summary
      ? timeAnswerMissesFact(summary, groundedItems, query)
      : false;
    if (!summary || isRefusalAnswer(summary) || recheck.bad || summaryTimeMiss) {
      if (recheck.bad) console.error(`[agent] 二次归纳仍在编造（${recheck.reasons.join('；')}），改用系统归纳兜底`);
      if (summaryTimeMiss) console.error('[agent] 二次归纳仍未给出素材中的确切日期，改用系统归纳兜底');
      fallbackStats.record('compose_facts', {
        qLen: query.length,
        reason: recheck.bad ? 'recheck-ungrounded' : summaryTimeMiss ? 'recheck-time-miss' : 'empty-or-refusal',
      });
      summary = (websearch.composeFacts(groundedItems, query) || '').trim();
      if (summary && findUngroundedClaims(summary, groundedItems).bad) {
        summary = websearch.questionFocus(query) === 'time'
          ? '目前检索到的资料没有给出可靠的明确时间，无法确认具体日期。'
          : '目前检索到的资料不足以给出可靠结论。';
      }
    }
    if (summary) {
      sse(res, { type: 'answer_replace', text: summary });
      sse(res, { type: 'thought', text: `· 检测到${why}，已自动替换为基于检索资料的结论。` });
      console.log(`[agent] ${why}，已替换为归纳结论`);
      content = summary;
    }
  }

  // ---------- 上下文串台清理（最终安全网） ----------
  // 主要拦截已在流式阶段完成（脏句子根本没播出）；这里只兜住「二次归纳 / 系统归纳 /
  // grounding 覆盖」那些不经过流式缓冲的替换路径，复用同一个 leakFilter，保证判据一致。
  // 正常情况下 content 已是过滤后的文本，这段不会触发，也不会再发 answer_replace。
  if (!stopped && content && !leakFilter.isExempt) {
    const cleaned = leakFilter.strip(content);
    if (cleaned !== content.trim()) {
      fallbackStats.record('context_leak', { qLen: query.length, reason: `final-net dropped ${answerStream.dropped}` });
      const finalText = cleaned.length >= 4
        ? cleaned
        : '抱歉，这道题我没有给出有效回答，请重新提问或点「重新查询」。';
      sse(res, { type: 'answer_replace', text: finalText });
      sse(res, { type: 'thought', text: '· 已移除答案中复述上一轮话题的内容，只保留本轮问题的回答。' });
      console.log(`[agent] 最终安全网清理串台句（${answerStream.dropped} 句）`);
      content = finalText;
    }
  }

  // ---------- 二次内容安全审核（独立规则层） ----------
  // 放在所有改写路径之后：拒答替换、系统归纳、模型正常生成，最终都要过这一道。
  // 命中就整体替换气泡与落库内容，不逐 token 拦截（半句命中会大面积误伤）。
  const generatedChars = String(content || '').length;
  const verdict = safety.reviewOutput(content);
  if (verdict.blocked) {
    safety.record(verdict, { action: 'replace', model });
    sse(res, safety.frame(verdict, 'replace'));
    sse(res, { type: 'answer_replace', text: verdict.message });
    sse(res, { type: 'thought', text: `· 二次安全审核：${verdict.label}，本轮回答已被替换。` });
    console.log(`[safety] 输出审核拦截：${verdict.ruleId} ${verdict.label}`);
    content = verdict.message;
  }

  // ---------- 用量与耗时收口 ----------
  stats.endedAt = Date.now();
  // 没有任何正文（如纯算式/被停止）：用结束时刻兜底，避免思考耗时为 0 或负值
  if (!stats.firstTokenAt) stats.firstTokenAt = stats.endedAt;
  const totalMs = Math.max(0, stats.endedAt - stats.startedAt);
  const thinkMs = Math.max(0, stats.firstTokenAt - stats.startedAt);
  const genMs = Math.max(0, stats.endedAt - stats.firstTokenAt);
  const statsOut = {
    totalMs, thinkMs, genMs,
    toolMs: stats.toolMs, toolCount: stats.toolCount,
    promptTokens: stats.promptTokens,
    completionTokens: stats.completionTokens,
    totalTokens: stats.totalTokens,
    steps: stats.steps,
    startedAt: stats.startedAt,
    endedAt: stats.endedAt,
    model, channel,
  };
  // 估算兜底：部分云端/本地端点不返回用量时，按内容长度给一个近似值，
  // 界面上会标注「约」。中文约 1 字 1 token，英文约 4 字符 1 token。
  if (!statsOut.totalTokens) {
    // 用审核替换前的原文长度估算：模型实际吐了多少字，就按多少字算 token
    const chars = generatedChars;
    statsOut.completionTokens = Math.max(1, Math.round(chars * 0.8));
    statsOut.totalTokens = statsOut.completionTokens;
    statsOut.estimated = true;
  }
  sse(res, { type: 'stats', ...statsOut });

  // ---------- 落库 ----------
  const payload = {
    content: String(content || '').trim(),
    model,
    sources: citations.length ? citations : null,
    web: webOn ? { used: webCount > 0, count: webCount, query: webQuery } : { used: false, skipped: true },
    tools: toolResults.length ? toolResults : null,
    stopped: !!stopped,
    agent: { steps: toolResults.length, limit: limit || null, channel },
    // 时间/token 随消息落库，刷新后历史还原仍能显示
    stats: statsOut,
    // 点「重新查询」覆盖一条复用回答时，必须把旧的复用来源标记清掉，
    // 否则历史还原仍会显示「复用历史回答」和重新查询按钮。
    reuse: null,
    // 输出审核命中时把标记随消息落库，历史还原也能看出这轮被替换过；
    // 未命中显式给 null，让「重新提问」覆盖旧回答时把旧标记清干净。
    safety: verdict.blocked
      ? { side: 'output', category: verdict.category, label: verdict.label, ruleId: verdict.ruleId }
      : null,
  };
  try {
    if (payload.content) {
      if (regen) conv.replaceContent(cid, regen.msgId, payload);
      else conv.append(cid, { id: body.answerId || undefined, role: 'assistant', ...payload });
    } else {
      // 一个字都没生成（用户手快点了停止）：不留空消息占位
      payload.content = '（本轮已停止，未生成内容）';
      if (regen) conv.replaceContent(cid, regen.msgId, payload);
      else conv.append(cid, { role: 'assistant', ...payload });
    }
  } catch (e) {
    console.error('[conv] 保存回答失败:', e.message);
  }

  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
  return true;
}

/**
 * 时间型问题的「答非所问」检测：素材里有明确的未来日期，答案却只说
 * 「2026年」「最近」「预计」这种模糊说法。弱模型常犯这个错——它不编造
 * 具体事实，但也不把关键日期写出来，用户得到的等于没答。
 *
 * 只做确定性判断：问题问时间 + 素材有未来日期 + 答案没有任何一个相同日期。
 * 答案里给了相对时间（明天 / 下周三 / 本周）时视为已回答，不替换。
 */
function timeAnswerMissesFact(answer, items, query) {
  if (websearch.questionFocus(query) !== 'time') return false;
  const text = String(answer || '');
  if (!text || /(明天|后天|大后天|下周|下个月|下月|本周|今晚|今天|近日|不久后|即将)/.test(text)) return false;
  const md = (s) => {
    const out = new Set();
    const re = /(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g;
    let m;
    while ((m = re.exec(String(s || ''))) !== null) out.add(`${Number(m[1])}-${Number(m[2])}`);
    return out;
  };
  const keys = websearch.rankFactsForQuestion(items, query, 3)
    .filter((f) => websearch.factFutureDate(f) && /\d{1,2}\s*[月\-/]\s*\d{1,2}/.test(f));
  const keyDates = new Set();
  for (const k of keys) for (const d of md(k)) keyDates.add(d);
  const answerDates = md(text);
  if (keyDates.size) {
    for (const d of answerDates) if (keyDates.has(d)) return false;
    return true;
  }
  /*
   * 素材里没有可靠未来日期时，模型却拿一个过去的日期回答「什么时候 / 下一场」，
   * 同样是答非所问（旧闻里的「11月3日安排」被当成当前计划）。这种答案不该播出。
   */
  const futureQuestion = /(什么时候|何时|下一|下次|接下来|未来|即将|将要|将|打算|预计|计划)/.test(String(query || ''));
  if (futureQuestion && answerDates.size) {
    const now = new Date();
    const todayMD = (now.getMonth() + 1) * 100 + now.getDate();
    const hasFuture = Array.from(answerDates).some((d) => {
      const [mm, dd] = d.split('-').map(Number);
      return mm * 100 + dd >= todayMD;
    });
    if (!hasFuture) return true;
  }
  return false;
}

/**
 * 接地校验（防「素材里没有却编出一个精确答案」类幻觉）。
 *
 * 背景（真实 case）：用户问「LGDnbw下一场比赛是哪天」，检索到的 6 条素材只到
 * 11-07（TTG 4:0 淘汰 LGD.NBW、告别年总），没有任何「下一场」的排期信息。
 * 但 gemma3:4b 却答出「11月18日 15:00 对阵 深圳 VSG」——四个精确事实素材里
 * 一个都没有。现有门控只拦「抄资料 / 拒答」，对这种流畅的编造完全不设防。
 *
 * 只查高置信度的三类「硬事实」，且要求「日期与对手/时刻同时出现」才判编造：
 *   · 完整日期：11月18日 / 2026年11月18日 / 11-18（宽泛的「今天/最近」不算）
 *   · 时刻：15:00 / 15点00分
 *   · 明确的对阵方：素材里从未出现的「对阵/VS + 专有名词」
 * 单看某一类容易误伤（模型从素材日期推出的相对日期是合法推断），所以要求
 * 「日期」与「对手或时刻」两类都在素材里查无实据才返回 true。
 *
 * @param {string} answer 模型答案
 * @param {Array}  items  已 pickWebItems 的素材（用 _facts/_text/title/date）
 * @param {Date}   [now]  当前日期（判断时态倒置用，默认 new Date）
 * @returns {{bad:boolean, reasons:string[]}}
 */
function findUngroundedClaims(answer, items, now) {
  const text = String(answer || '');
  const corpus = (items || [])
    .map((it) => [it.title, it._text, (it._facts || []).join('；'), it.date].filter(Boolean).join(' '))
    .join(' ')
    .replace(/\s+/g, '');
  if (!text || !corpus) return { bad: false, reasons: [] };
  const today = now instanceof Date ? now : new Date();

  // 1) 答案里的完整日期：11月18日 / 2026年11月18日 / 11-18 / 2026-11-18
  const answerDates = [];
  const dateRe = /(?:(\d{4})\s*[年\-/]\s*)?(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g;
  let m;
  while ((m = dateRe.exec(text)) !== null) {
    const full = m[0].trim();
    if (/\d{4}/.test(full) || /月/.test(full) || /日/.test(full) || /-/.test(full)) {
      answerDates.push({ month: Number(m[2]), day: Number(m[3]) });
    }
  }
  // 素材里出现的（月,日）集合：既看 date 字段，也看正文里的 X月X日
  const corpusMD = new Set();
  const mdRe = /(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g;
  while ((m = mdRe.exec(corpus)) !== null) {
    corpusMD.add(`${Number(m[1])}-${Number(m[2])}`);
  }
  const unknownDates = answerDates.filter((d) => d.month >= 1 && d.month <= 12 && d.day >= 1 && d.day <= 31)
    .filter((d) => !corpusMD.has(`${d.month}-${d.day}`))
    .map((d) => `${d.month}月${d.day}日`);
  const uniqUnknownDates = Array.from(new Set(unknownDates));

  // 2) 时刻：15:00 / 15点 / 15时30分
  // 注意排除比分「4:0 / 4:3」——体育比分 minutes 恒为个位数且前面是「以/胜/负」，
  // 而真实开赛时刻的分钟几乎都是两位（15:00、19:30）。只认「X:Y」里分钟 ≥ 10
  // 或带「点/时」字样的，避免把比分误判成编造的开赛时间。
  const answerTimes = [];
  const colonRe = /(\d{1,2})\s*[:：]\s*(\d{1,2})/g;
  while ((m = colonRe.exec(text)) !== null) {
    const hh = Number(m[1]);
    const mmRaw = m[2];
    const mm = Number(mmRaw);
    // 排除比分：分钟写成单个数字（4:0、4:3）时是体育比分，不是时刻。
    // 只要是「两位分钟」（含 00，如 15:00、20:00、19:30）就当时刻。
    if (hh >= 1 && hh <= 24 && mmRaw.length >= 2 && mm >= 0 && mm < 60) {
      answerTimes.push(`${hh}:${String(mm).padStart(2, '0')}`);
    }
  }
  const wordTimeRe = /(\d{1,2})\s*[点时]\s*(?:半|整|(\d{1,2})\s*分?)?/g;
  while ((m = wordTimeRe.exec(text)) !== null) {
    const hh = Number(m[1]);
    if (hh >= 1 && hh <= 24) answerTimes.push(`${hh}:${String(m[2] != null ? Number(m[2]) : 0).padStart(2, '0')}`);
  }
  const unknownTimes = answerTimes.filter((t) => {
    const [hh, mm] = t.split(':');
    const variants = [`${hh}:${mm}`, `${hh}：${mm}`, `${hh}点`, `${hh}时`];
    return !variants.some((v) => corpus.includes(v));
  });
  const uniqUnknownTimes = Array.from(new Set(unknownTimes));

  // 3) 对阵方：只查「对阵/VS/迎战 + 2~12 字专有名词」，且该词在素材里完全没出现过
  const unknownFoes = [];
  const foeRe = /(?:对阵|迎战|对战|VS|vs)\s*([一-龥A-Za-z0-9.·]{2,12})/g;
  while ((m = foeRe.exec(text)) !== null) {
    const foe = m[1].replace(/[。；，,、\s].*$/, '').trim();
    if (foe.length < 2) continue;
    if (!corpus.includes(foe) && !unknownFoes.includes(foe)) unknownFoes.push(foe);
  }

  const reasons = [];
  if (uniqUnknownDates.length) reasons.push(`素材未提及的日期 ${uniqUnknownDates.slice(0, 3).join('、')}`);
  if (uniqUnknownTimes.length) reasons.push(`素材未提及的时刻 ${uniqUnknownTimes.slice(0, 2).join('、')}`);
  if (unknownFoes.length) reasons.push(`素材未提及的对阵方 ${unknownFoes.slice(0, 2).join('、')}`);

  // 4) 时态倒置：用「将于 / 下一场 / 即将 / 预定 / 将在」描述一个早于今天的日期。
  //    这是确定性的错误（过去的事件不可能是「下一场」），不依赖模型理解力。
  //    例如今天 11-18，答案说「将于 11 月 7 日对阵 TTG」——必错。
  //    关键：必须排除否定语境——「没有下一场了」里的「下一场」不是将来断言，
  //    豆包式正确答案「目前没有下一场了…11月7日被淘汰」绝不能被误判。
  //    做法：按句切分，每句里若有否定词紧跟将来词则跳过该句。
  const todayMD = (today.getMonth() + 1) * 100 + today.getDate();
  const sentences = text.split(/[。！？；\n]/).filter(Boolean);
  const pastAsFuture = [];
  for (const sent of sentences) {
    // 否定语境：没有 / 无 / 不再 / 并未 + 下一场/后续/比赛 → 这句在说「不存在」，跳过
    if (/(?:没有|无|不再|并无|并未|谈不上)\s*(?:下一场|后续|任何|别的|其他)/.test(sent)) continue;
    // 将来动词要覆盖「将参加 / 将迎战 / 将出战 / 将登场 / 将进行」这类体育赛程措辞，
    // 否则「11月06日 LGD.NBW 将参加比赛」（11月6日早于今天）会把过期赛程说成将来。
    if (!/(?:将于|将在|下一场|即将|预定在|定于|将要|将参加|将迎战|将出战|将登场|将进行|将开赛|将亮相)/.test(sent)) continue;
    // 一句里同时出现「资料日期」和「未来安排」时，有未来日期就说明这句在说
    // 将来的事（例：年8月24日 - 会议定于11月18日至19日），不能因为前面的
    // 旧日期就误判成时态倒置。
    if (websearch.factFutureDate(sent, today)) continue;
    // 这句里出现的、早于今天的日期
    let dm;
    const sDateRe = /(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?/g;
    while ((dm = sDateRe.exec(sent)) !== null) {
      const sd = Number(dm[1]) * 100 + Number(dm[2]);
      if (sd > 0 && sd < todayMD) pastAsFuture.push(`${Number(dm[1])}月${Number(dm[2])}日`);
    }
  }
  if (pastAsFuture.length) reasons.push(`把过去的日期说成将来（${Array.from(new Set(pastAsFuture)).slice(0, 3).join('、')}）`);

  // 判定（两类任一成立即拦）：
  //   A. 「未知日期」+（未知时刻 或 未知对手）——凭空捏造精确事实
  //   B. 时态倒置——素材里确实是这些日期，但被当成了未来的「下一场」
  const fabricated = uniqUnknownDates.length > 0 && (uniqUnknownTimes.length > 0 || unknownFoes.length > 0);
  const tenseInverted = reasons.some((r) => r.includes('过去的日期说成将来'));
  const bad = fabricated || tenseInverted;
  return { bad, reasons };
}

/**
 * 上下文串台检测：答案里出现了「只属于历史话题」的专有名词。
 *
 * 真实 case：用户问「特朗普什么时候来中国」，同一会话上一轮问过 LGDnbw 赛程，
 * gemma3:4b 竟答「LGDnbw下一场比赛是11月19日。截至目前，特朗普尚未来华…」
 * ——把上一轮的实体和结论一起复述了一遍。system 里的「聚焦当前问题」约束
 * 对弱模型不够，这里做确定性检测：取历史 user 问题里的专有名词，若它出现在
 * 答案里却不在当前问题里，且当前问题也不是在追问它，就判为串台。
 *
 * @returns {{leaked:boolean, tokens:string[]}}
 */
/**
 * 承接式追问判定：句子本身在要求「把上一轮展开」，而不是提出新话题。
 * 这类问题（具体一点 / 展开说说 / 举个例子 / 按步骤讲）必然要引用上一轮的实体，
 * 所以上一轮的专有名词是合法上下文，不能当串台；但更早的话题仍应拦截。
 * 注意只认明确的承接词，不能靠「句子短」兜底——「特朗普什么时候来中国」
 * 也只有 10 字，却是一个全新的话题。
 */
function isCarryOnFollowup(cur) {
  return /具体|详细|展开|再说说|多说|举例|例子|按步骤|说清楚|细说|继续说|进一步|补充|还有呢|然后呢|接着说/.test(String(cur || ''));
}

/**
 * 统一的「串台禁用词」守卫，供两处共用：
 *   ① 流式输出阶段逐句拦截（脏内容根本不上屏）
 *   ② 生成结束后的整体清理与落库
 *
 * 关键规则：
 *   · 候选来自历史 user 问题（拉丁整串 + 中文 3 字窗口），排除当前问题已提到的词；
 *   · 中文窗口带虚词/疑问词过滤，避免「后续的 / 的比赛」这类碎片误伤正常句子；
 *   · 明确的指代式追问（它/这个/刚才…）整轮豁免，允许自由引用历史；
 *   · 承接式追问（具体一点…）把「上一轮问题」从候选源里剔除，只拦更早的话题。
 *
 * @returns {{banned:string[], isBad:(s:string)=>boolean, isExempt:boolean}}
 */
function buildLeakGuard(currentQuery, historyMessages) {
  const cur = String(currentQuery || '');
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s.·_\-]/g, '');
  const curNorm = norm(cur);
  const exempt = { banned: [], isBad: () => false, isExempt: true };
  if (!cur) return exempt;

  const userMsgs = (historyMessages || [])
    .filter((m) => m && m.role === 'user')
    .map((m) => String(m.content || '').trim())
    .filter(Boolean);
  if (!userMsgs.length) return exempt;

  // 指代式追问：整轮豁免（保留历史行为，单测「那它的下一场呢」依赖这条）
  if (/(它|他|她|这个|那个|刚才|上面|前文|继续|接着|还有呢|然后呢|下一个)/.test(cur)) return exempt;

  // historyMessages 有时含当前问题（运行链路），有时只含历史（单测）。
  // 仅当末条就是当前问题时才把它切掉，避免误删唯一的历史消息。
  let sources = userMsgs;
  const last = userMsgs[userMsgs.length - 1];
  if (last && norm(last) === curNorm) sources = userMsgs.slice(0, -1);
  // 承接式追问：上一轮主体是合法上下文，排除掉；更早的话题仍需拦截
  if (sources.length && isCarryOnFollowup(cur)) sources = sources.slice(0, -1);
  if (!sources.length) return exempt;

  const noise = /(什么|怎么|多少|哪天|哪些|时候|是否|可以|现在|今天|最新|一下|一个|这个|那个|告诉|请问|帮我|我们|你们|他们|关于|对于|情况|原因|影响|信息)/;
  // 虚词开头的 3 字窗口不是专名（「后续的」「的比赛」「在里面」…），剔掉可大幅降低误伤
  const functionWord = /[的了是与及在为把被就都也还将对从其这那有没不很更最]/;
  const banned = [];
  const seen = new Set();
  const add = (w) => {
    const n = norm(w);
    if (n.length < 2 || seen.has(n)) return;
    if (curNorm.includes(n)) return;   // 当前问题本就提到 → 合法
    seen.add(n);
    banned.push(w);
  };
  for (const h of sources) {
    let m;
    const latinRe = /[A-Za-z][A-Za-z0-9.·_-]{1,15}/g;
    while ((m = latinRe.exec(h)) !== null) add(m[0]);
    const cnRe = /[一-龥]+/g;
    let run;
    while ((run = cnRe.exec(h)) !== null) {
      const s = run[0];
      for (let i = 0; i + 3 <= s.length; i++) {
        const w = s.slice(i, i + 3);
        if (noise.test(w) || functionWord.test(w)) continue;
        add(w);
      }
    }
  }
  const isBad = (sentence) => {
    const t = norm(sentence);
    return banned.some((b) => t.includes(norm(b)));
  };
  return { banned, isBad, isExempt: false };
}

function detectContextLeak(answer, currentQuery, historyMessages) {
  const ans = String(answer || '');
  if (!ans) return { leaked: false, tokens: [] };
  const guard = buildLeakGuard(currentQuery, historyMessages);
  if (guard.isExempt) return { leaked: false, tokens: [] };
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s.·_\-]/g, '');
  const ansNorm = norm(ans);
  // 只返回答案里真实出现的禁用词，stripContextLeak 按这些词逐句清理
  const tokens = guard.banned.filter((b) => ansNorm.includes(norm(b)));
  return { leaked: tokens.length > 0, tokens: tokens.slice(0, 5) };
}

/**
 * 按句剥掉答案里复述历史话题的句子，返回可保留的正文；全被剥光返回空串。
 * 与 detectContextLeak 配套，抽成纯函数便于单测。
 */
function stripContextLeak(answer, tokens) {
  const sentences = String(answer || '').split(/(?<=[。！？\n])/).filter(Boolean);
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s.·_\-]/g, '');
  const kept = sentences.filter((s) => !tokens.some((t) => norm(s).includes(norm(t))));
  return kept.join('').trim();
}

/* ---------- 流式串台拦截（脏句子根本不播出） ---------- */

const normEcho = (s) => String(s || '').toLowerCase()
  .replace(/[\s.，,。！？；;、：:·_\-"'“”（）()]/g, '');

function bigramSet(s) {
  const out = new Set();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function diceCoeff(a, b) {
  if (!a.size || !b.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit++;
  return (2 * hit) / (a.size + b.size);
}

/** 收集历史 assistant 答案里的完整句子，作为「原句复述」比对的语料 */
function historyAnswerSentences(historyMessages, dropLast) {
  const list = (historyMessages || []).filter((m) => m && m.role === 'assistant' && m.content);
  const use = dropLast ? list.slice(0, -1) : list;
  const out = [];
  for (const m of use) {
    for (const s of String(m.content).split(/(?<=[。！？\n])/)) {
      const n = normEcho(s);
      if (n.length >= 12) out.push(n);
    }
  }
  return out;
}

/** 当前句是否几乎逐字复制了某条历史答案（弱模型串台的典型形态） */
function isEchoOfHistory(sentence, histSentences) {
  const n = normEcho(sentence);
  if (n.length < 12 || !histSentences.length) return false;
  const bg = bigramSet(n);
  for (const h of histSentences) {
    if (n === h) return true;
    // 长度差太大不必比，省掉无意义的计算
    if (Math.min(n.length, h.length) / Math.max(n.length, h.length) < 0.7) continue;
    if (diceCoeff(bg, bigramSet(h)) >= 0.85) return true;
  }
  return false;
}

/**
 * 生成「本轮答案过滤器」：流式和最终清理共用同一套判据，保证界面与落库一致。
 *   · guard.isBad：句子里出现了更早话题的专有名词
 *   · echo：句子几乎逐字复制了历史答案（承接式追问排除紧邻的上一轮）
 */
function createLeakFilter(currentQuery, historyMessages) {
  const guard = buildLeakGuard(currentQuery, historyMessages);
  const exempt = guard.isExempt;
  const hist = exempt ? [] : historyAnswerSentences(historyMessages, isCarryOnFollowup(currentQuery));
  const isBad = exempt
    ? () => false
    : (sentence) => guard.isBad(sentence) || isEchoOfHistory(sentence, hist);
  const strip = (answer) => String(answer || '')
    .split(/(?<=[。！？\n])/).filter(Boolean)
    .filter((s) => !isBad(s)).join('').trim();
  return { isBad, strip, tokens: guard.banned, isExempt: exempt };
}

/**
 * 按句缓冲的流式过滤器：只有攒够一个完整句才判定，脏句直接丢弃不交给前端。
 * 长句（无句末标点）超过 160 字时兜底放行，避免整段答案被扣住不显示。
 */
function createSentenceStream(isBad, emit) {
  let buf = '';
  let dropped = 0;
  const take = (sentence) => {
    if (!sentence) return;
    if (isBad(sentence)) { dropped += 1; return; }
    emit(sentence);
  };
  return {
    push(chunk) {
      buf += String(chunk || '');
      let idx;
      while ((idx = buf.search(/[。！？\n]/)) >= 0) {
        take(buf.slice(0, idx + 1));
        buf = buf.slice(idx + 1);
      }
      if (buf.length > 160) { take(buf); buf = ''; }
    },
    flush() { if (buf) { take(buf); buf = ''; } },
    get dropped() { return dropped; },
  };
}

/**
 * 按本轮问题挑技能并渲染成系统提示片段；没匹配上返回空串。
 * 单独抽出来是为了能单测——技能装上了但没接进提示，等于白装。
 */
function skillsPromptFor(query) {
  try {
    const matched = skills.match(query, { maxSkills: 2 });
    if (!matched.length) return '';
    return skills.renderPrompt(matched, 3200) || '';
  } catch (e) {
    console.error('[agent] 技能注入失败:', e.message);
    return '';
  }
}

module.exports = {
  agentChat,
  findUngroundedClaims,
  timeAnswerMissesFact,
  detectContextLeak,
  stripContextLeak,
  createLeakFilter,
  createSentenceStream,
  skillsPromptFor,
  fallbackStats,
};
