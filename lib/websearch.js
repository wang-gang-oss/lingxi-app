'use strict';
// 联网搜索：让「智能问答」在开启联网后，能够检索互联网并引用搜索结果作答。
// 设计取舍：
//   1) 不需要任何 API Key —— 解析公开搜索结果页即可，用户「打开联网」就能用；
//      中文召回以百度为主（对中文分词最准），必应、360 作为兜底；
//   2) 百度结果链接是 /link?url= 跳转，真实地址需再解析一次，只对最终采用的几条做，
//      并发 + 短超时，避免拖慢问答首字；
//   3) 结果做相关性过滤与 5 分钟缓存，宁可少几条，也不要把无关网页塞给模型。

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const CACHE_TTL = 5 * 60 * 1000;
const CACHE_MAX = 60;
const cache = new Map(); // key -> { at, value }

// ---------- 基础工具 ----------
function decodeEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(parseInt(d, 10));
      } catch {
        return '';
      }
    })
    .replace(/&ensp;|&nbsp;|&thinsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, '…')
    .replace(/&mdash;/g, '—')
    .replace(/&middot;/g, '·');
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      // 注释里常塞着整段 JSON（<!--s-data:{...}-->），不先摘掉会被当成正文
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/*
 * 搜索摘要里混进页面内嵌 JSON / 注释残片是常态，实测 360 会给到：
 *   「…助您把握投资机会!"}],"clamp":2}],"isSingleLine":false},"isPc":true,"summarySpan":12…」
 * 这些片段对模型是纯噪声，还会把真正有用的句子挤掉——「答案不准」有一部分就是它造成的。
 * 做法：找到第一处结构噪声的起点就截断，前面的自然语言保留。
 */
const SNIPPET_NOISE_RE =
  /"?\}\s*\]|<\/?script|<!--|\{\s*"|"\s*:\s*["[{]|\b(?:clamp|isPc|isSingleLine|summarySpan|rightGrid|hasBottom)\b/i;

function sanitizeSnippet(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  const m = SNIPPET_NOISE_RE.exec(t);
  if (m && m.index >= 2) t = t.slice(0, m.index);
  return t.replace(/[{}[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function siteOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

async function httpGet(url, { timeout = 8000, headers = {}, method = 'GET' } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, {
      method,
      signal: ctl.signal,
      redirect: method === 'HEAD' ? 'manual' : 'follow',
      headers: {
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
        Accept: 'text/html,application/xhtml+xml',
        ...headers,
      },
    });
    if (method === 'HEAD') return { ok: r.status >= 200 && r.status < 400, status: r.status, location: r.headers.get('location') || '' };
    const body = await r.text();
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    return { ok: false, status: 0, body: '', location: '', error: e.name === 'AbortError' ? '请求超时' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 查询词处理 ----------
// 只去掉开头客套话与句末语气词：中文搜索引擎对「如何 / 什么」这类词本身是能处理的，
// 剥得太狠反而会搜成「用 ollama 拉取…」这种半截句子。
function buildQuery(question) {
  let q = String(question || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[？?！!。，,；;：:、""''（）()【】\[\]]/g, ' ')
    .replace(/^\s*(请问|请帮我|帮我|帮忙|麻烦|我想知道|我想了解|想请教|能否|可以)+/, '')
    .replace(/[\s]*(吗|呢|吧|啊|呀|谢谢)[\s]*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!q) q = String(question || '').trim();
  return q.slice(0, 80);
}

// 中文按 2-gram 切分 + 英文/数字整词，用于判断结果是否和问题有关
const STOP = new Set(['什么', '怎么', '如何', '哪些', '可以', '需要', '支持', '一个', '这个', '那个', '我们', '你们', '他们', '以及', '或者', '的话', '有没', '没有', '是不', '不是']);

// 英文停用词：抽实体时要排掉，否则「how / the」会被当成检索实体
const ENT_STOP = new Set(
  'the and for with that this from you are was has not but all can out new how why what when who whom whose will would could should about into over under than then them they there here have been being does did doing your our its his her their http https www com cn net org html index'.split(' ')
);

function queryTokens(q) {
  const s = String(q || '').toLowerCase();
  const latin = (s.match(/[a-z0-9][a-z0-9._-]{1,}/g) || []).filter((w) => w.length > 1);
  const cjk = (s.match(/[\u4e00-\u9fa5]+/g) || []).join('');
  const grams = [];
  for (let i = 0; i + 1 < cjk.length; i++) {
    const g = cjk.slice(i, i + 2);
    if (!STOP.has(g)) grams.push(g);
  }
  return [...new Set([...latin, ...grams])].slice(0, 40);
}

function relevance(text, tokens) {
  if (!tokens.length) return 0;
  const t = String(text || '').toLowerCase();
  let hit = 0;
  for (const k of tokens) if (t.includes(k)) hit++;
  return hit;
}

// ---------- 查询分析 / 上下文补全 ----------
// 「年度总决赛的」这种半截问句，搜索引擎只会返回泛结果（KPL、网球、大师赛混在一起），
// 模型拿这些无关网页硬凑答案，就成了幻觉。所以检索前先看：这句话够不够具体？
// 不够，就从最近几轮对话里把实体（战队 / 产品 / 版本号这类专名）捞出来补进去。
const ENT_LATIN_RE = /[A-Za-z][A-Za-z0-9._+-]{1,15}/g;

/** 抽取文本里的实体词：英文缩写（LGD / nbw / KPL）、年份、书名号 / 引号专名 */
function extractEntities(text) {
  const s = String(text || '');
  const out = [];
  for (const w of s.match(ENT_LATIN_RE) || []) {
    const k = w.replace(/[._+-]+$/, '');
    if (k.length < 2 || ENT_STOP.has(k.toLowerCase())) continue;
    out.push(k);
  }
  for (const m of s.match(/[《「“"]([^》」”"]{2,20})[》」”"]/g) || []) {
    out.push(m.replace(/[《》「」“”"]/g, ''));
  }
  return [...new Set(out)];
}

// 只有字母的实体才「硬」：年份（2026）几乎每篇赛事文章都有，不足以证明主题相同
function hardEntities(list) {
  return (list || []).filter((w) => /[A-Za-z]/.test(w) && w.length >= 2);
}

/**
 * 查询是否过于宽泛。
 * 只把「明显没说完」的问句算宽泛：以虚词结尾（「年度总决赛的」）、或极短的词组。
 * 像「世界杯冠军是谁」「公司年会怎么办」这类完整问句不算——它们指令清楚，
 * 强行判宽泛会导致该答不答，比答不好更让人失望。
 */
function isVagueQuery(q) {
  const s = String(q || '').trim();
  if (!s) return true;
  if (hardEntities(extractEntities(s)).length) return false;
  if (/[的了吗呢吧啊和跟与在是把被对给]$/.test(s)) return true;
  if (s.length <= 6) return true;
  return false;
}

/**
 * 结合上下文补全检索词。
 * @param {string} q 当前问题
 * @param {Array<{role:string,content:string}>} history 最近几轮对话（不含本轮）
 * @param {string} anchor 追问的话题锚点：用户问「它的优势」时，锚点就是被追问对象的名字
 */
function expandQuery(q, history, anchor) {
  const core = buildQuery(q);
  // 锚点优先：追问句里只有「它 / 这个」这类指代，检索词必须带上被追问的话题，
  // 否则搜索引擎只能按字面猜，搜回来的内容与问题完全对不上。
  if (anchor) {
    const q2 = (anchor + ' ' + core).replace(/\s+/g, ' ').trim().slice(0, 60);
    return { q: q2, vague: false, rewritten: true, entities: extractEntities(core) };
  }
  const vague = isVagueQuery(core);
  const own = extractEntities(core);
  if (!vague || !Array.isArray(history) || !history.length) {
    return { q: core, vague, rewritten: false, entities: own };
  }

  // 从「上一轮用户提问」优先、其次「上一轮回答」里找实体；越近权重越高
  const recent = history.slice(-6);
  const picked = [];
  for (let i = recent.length - 1; i >= 0 && picked.length < 3; i--) {
    const m = recent[i] || {};
    const ents = extractEntities(m.content);
    // 模型上一轮的回答可能本身就是幻觉，只从中取一个实体做补充
    const take = m.role === 'user' ? ents : ents.slice(0, 1);
    for (const e of take) {
      if (!picked.some((p) => p.toLowerCase() === e.toLowerCase())) picked.push(e);
      if (picked.length >= 3) break;
    }
  }
  if (!picked.length) return { q: core, vague, rewritten: false, entities: own };

  const merged = [...picked, ...own.filter((e) => !picked.includes(e))];
  const q2 = (merged.join(' ') + ' ' + core).replace(/\s+/g, ' ').trim().slice(0, 60);
  return { q: q2, vague: false, rewritten: true, entities: merged };
}

/** 单条结果的相关性打分：标题命中权重最高，其次站点/域名，摘要最低 */
// 文库 / 问答 / 资料下载站：经常只是标题匹配，正文是模板或残缺片段，排到后面去
const LOW_QUALITY_RE = /(^|\.)(wenku|zhidao|jingyan|docin|doc88|book118|docin|360doc)\./i;
/*
 * 权威源：事实类问题（「XX什么时候」「XX是谁」「最新政策」）的正确答案常在
 * 百科词条 / 政府公告 / 主流媒体的报道里，而这类标题往往不带问题的字面词
 * （例：问「特朗普什么时候来中国」，准确答案是百科词条「11·19中俄美元首会晤」，
 * 标题里一个「特朗普/来中国」都没有）。纯按字面命中打分，会把反复堆砌问题词的
 * SEO 农场文排在权威答案前面，导致模型拿到错误素材。对权威源显式加权，把事实
 * 准确性置于字面相关度之上。仅在已经命中问题词（hit>0）时加，避免把无关的权威
 * 页面也拽进来。
 */
const AUTHORITATIVE_RE = /(^|\.)(baike\.baidu\.com|baidu\.com|gov\.cn|people\.com\.cn|people\.cn|news\.cn|xinhuanet\.com|chinanews\.com\.cn|cctv\.com|thepaper\.cn|sina\.com\.cn|sohu\.com|163\.com|qq\.com)/i;

function scoreItem(it, tokens) {
  const title = String(it.title || '').toLowerCase();
  const snip = String(it.snippet || '').toLowerCase();
  const host = String(it.site || '').toLowerCase();
  let hit = 0;
  let score = 0;
  let entHit = 0;
  for (const t of tokens) {
    const w = t.t.toLowerCase();
    const inTitle = title.includes(w);
    const inHost = host.includes(w);
    const inSnip = snip.includes(w);
    if (!inTitle && !inSnip && !inHost) continue;
    hit++;
    score += inTitle ? 3 : inHost ? 2 : 1;
    if (t.hard) entHit++;
  }
  const lowQ = LOW_QUALITY_RE.test(host) || /wenku\.|zhidao\./i.test(String(it.url || ''));
  if (lowQ) score -= 4;
  // 权威源加权：百科 / 政府 / 主流媒体，在命中问题词的前提下额外加分。
  // 用它是因为它扭转的是「准确答案 vs SEO 堆词」的排序，而非简单提权。
  if (hit > 0 && AUTHORITATIVE_RE.test(host)) score += 5;
  // 没有摘要 = 模型什么都引用不了，只剩一个标题。降权但仍保留：有些实时行情页摘要本来就是空的
  if (!snip.trim()) score -= 2;
  return { hit, score, entHit, lowQ };
}

/*
 * 素材质量打分：判断一条检索结果值不值得占用注入模型的宝贵名额。
 *
 * 背景：pickWebItems 以前按搜索返回顺序无脑取前 6 条，实测「特朗普什么时候来中国」
 * 注入的 6 条里 5 条是垃圾（「正在加载中…客户端下载」「特朗普要来中国串门？」这类
 * 网页 UI 噪声和标题党预测文），只有 1 条含确切事实。模型拿到烂素材自然答不好。
 *
 * 判据只看通用语言信号，不针对具体问题：
 *  - 加分：事实里有确切日期/数字、发生了某事的事实动词、权威域名、事实句多；
 *  - 降权：网页 UI 噪声、标题党问句、纯预测/传闻措辞、事实太短太空。
 * 传入的是已清洗的 facts（不是原始网页），避免把噪声正文误当有效信息。
 */
function webItemQuality(it, facts = [], query = '') {
  const host = String(it.site || '').toLowerCase();
  const text = (facts || []).join(' ');
  const title = String(it.title || '');
  let score = 0;

  /*
   * 这里只做「去掉确定的垃圾」+「奖励确定的事实」，不做 query 相关性打分。
   * 原因：实测「特朗普什么时候来中国」的正确答案标题是《…在深圳会晤》，事件骨架词
   * （深圳 / APEC / 会晤）根本不在用户问题里；按 query 字面命中打分，永远输给
   * 反复堆砌「特朗普」的标题党。纯字符串判不了这种语义相关，硬做只会顾此失彼。
   * 所以克制在本分：把网页噪声、标题党、纯预测这些「一定没用」的降权，把确切
   * 日期、事实动词这些「一定有用」的加分，剩下的交给搜索排序和模型判断。
   */
  const hasDate = /\d{1,2}月\d{1,2}日|\d{4}[-年./]\d{1,2}|\d{1,2}:\d{2}|\d+%|\d+元|\d+场/.test(text);
  if (hasDate) score += 2;
  if (/(将|于|定在|举行|公布|宣布|确认|发布|生效|开始|结束|战胜|击败|晋级|夺冠|出席|访问|会晤|召开|止步|淘汰)/.test(text)) score += 2;
  if (AUTHORITATIVE_RE.test(host)) score += 1;
  if (facts.length >= 2) score += 1;

  if (text.length < 12) score -= 4;                 // 事实太少 = 引用不了
  if (/(正在加载|客户端|下载|二维码|分享至|微信|微博|回复数|浏览|上一页|下一页|投稿|登录|注册|版权|免责|电影 综艺|搞笑 生活)/i.test(text)) score -= 4;
  if (/[?？]/.test(title) || /(背后|大棋|为啥|究竟|真美|你想不到|震惊|串门|扒一扒)/.test(title)) score -= 3;
  // 纯预测/传闻降权：有确切日期兜底时不扣（说明是确定的事，不是空谈）
  if (!hasDate && /(可能|或许|据说|传闻|预计|猜想|还没个准信|不好说|拭目以待)/.test(text)) score -= 2;
  return score;
}

/**
 * 判断一条结果是否真的能回答这个问题。
 * 关键改动：检索词里带实体（LGD / KPL）时，结果必须也含这个实体 ——
 * 只靠「年度 / 总决赛」这种泛词凑出来的网页，字面相关但主题不对，一律丢掉。
 * 反过来，实体已经对上了，中文只需沾一点边即可，否则严到把正常结果也筛掉。
 */
function judge(it, tokens, need) {
  const s = scoreItem(it, tokens);
  if (!tokens.length) return { ...s, ok: true };
  const needHard = need.hard.length ? Math.min(2, need.hard.length) : 0;
  // 实体一个都没命中 → 讲的多半是别的东西
  if (needHard && s.entHit === 0) return { ...s, ok: false };
  const entOk = needHard > 0 && s.entHit >= needHard;
  const gramHit = s.hit - s.entHit;
  const gramNeed = need.gram === 0 ? 0 : entOk ? Math.min(1, need.gram) : need.gram;
  return { ...s, ok: gramHit >= gramNeed };
}

// 时间修饰词：它们是「问什么时间的」，不是「问什么内容」。判相关度时必须剔掉，
// 否则搜「最近的AI行业新闻」会把百度百科《最近》这首 2006 年的老歌也算成相关（字面命中「最近」）
const TIME_FILLER = /最新|最近|近期|这几天|本周|这周|本月|这个月|今年|今天|今日|现在|目前|当前|此刻|刚刚|刚才|实时|上个?月|昨天|前天|昨日/g;

function analyzeQuery(q) {
  const s = String(q || '').toLowerCase();
  const ents = extractEntities(q);
  const hard = hardEntities(ents);
  const latin = (s.match(/[a-z0-9][a-z0-9._-]{1,}/g) || []).filter((w) => w.length > 1);
  const cjk = (s.match(/[\u4e00-\u9fa5]+/g) || []).join('').replace(TIME_FILLER, '');
  const grams = [];
  for (let i = 0; i + 1 < cjk.length; i++) {
    const g = cjk.slice(i, i + 2);
    if (!STOP.has(g)) grams.push(g);
  }
  const tokens = [
    ...latin.map((t) => ({ t, hard: /[a-z]/.test(t) && !ENT_STOP.has(t) })),
    ...grams.map((t) => ({ t, hard: false })),
  ];
  // 中文要命中足够多的 2-gram 才算同一主题；太少会把「沾一点边」的都放进来，
  // 太多又会把正常结果筛没，所以设上限 3
  const gramCount = grams.length;
  return {
    tokens,
    hard,
    grams,
    gram: gramCount === 0 ? 0 : Math.min(3, Math.max(1, Math.ceil(gramCount * 0.25))),
    good: gramCount === 0 ? 1 : Math.max(3, Math.ceil(gramCount * 0.4)),
  };
}

// 结果集的主题一致性：搜索「年度总决赛」会同时返回王者荣耀 KPL、网球、羽毛球、大师赛……
// 字面都沾「总决赛」，但主题完全不同，这种结果不能拿来当资料——只能说明问题问得太宽。
// 判定依据：把查询词本身的中文 2-gram 去掉后，剩下的关键词是否还被多条结果共享。
//   · 「今天北京天气怎么样」→ 各站标题去掉「北京/天气」后仍共享「预报」→ 主题一致
//   · 「年度总决赛的」    → 各条标题去掉「年度/总决/决赛」后毫无交集（KPL / 网球 / 大师赛）→ 分散
function titleGrams(text, exclude) {
  const cjk = (String(text || '').match(/[\u4e00-\u9fa5]+/g) || []).join('');
  const gs = new Set();
  for (let i = 0; i + 1 < cjk.length; i++) {
    const g = cjk.slice(i, i + 2);
    if (!exclude.has(g)) gs.add(g);
  }
  return gs;
}

function topicCoherence(items, queryGrams) {
  const list = (items || []).filter(Boolean);
  if (list.length < 2) return { coherent: true, shared: [] };
  const stop = new Set([...(queryGrams || []), ...STOP]);

  // 证据一：查询外的中文关键词被至少半数结果共享（只比标题，摘要里噪声太多）
  const sets = list.map((it) => titleGrams(String(it.title || ''), stop));
  const cnt = new Map();
  for (const s of sets) for (const g of s) cnt.set(g, (cnt.get(g) || 0) + 1);
  const need = Math.max(2, Math.ceil(list.length * 0.5));
  const sharedGram = [...cnt.entries()].filter(([, n]) => n >= need).map(([g]) => g);
  if (sharedGram.length) return { coherent: true, shared: sharedGram };

  // 证据二：英文实体（KPL / LGD）被半数以上结果共享
  const entSets = list.map((it) => new Set(extractEntities(String(it.title || '')).map((e) => e.toLowerCase())));
  const ecnt = new Map();
  for (const s of entSets) for (const e of s) ecnt.set(e, (ecnt.get(e) || 0) + 1);
  const sharedEnt = [...ecnt.entries()].filter(([, n]) => n >= need).map(([e]) => e);
  if (sharedEnt.length) return { coherent: true, shared: sharedEnt };

  return { coherent: false, shared: [] };
}

// 图片 / 视频 / 新闻聚合页不能作为可引用的资料（跳转链接要等解析出真实地址后才判断得出）
const AGGREGATOR_RE =
  /(image|video|pic)\.so\.com|news\.so\.com\/ns|tv\.360kan\.com|ixigua\.com|v\.qq\.com|bilibili\.com\/video|douyin\.com|haokan\.baidu\.com|m\.tv\.sohu\.com/i;

function isAggregator(href) {
  return AGGREGATOR_RE.test(String(href || ''));
}

/*
 * ---------- 时效性 ----------
 * 这里原本完全没有时间维度：引擎按「相关度」给什么就用什么，于是问「今天大盘收盘」能返回
 * 三个月前一条标题写着「今天A股市场收盘」的新闻。模型不知道今天几号，看到「今天」二字
 * 就当真了。所以三件事必须一起做：识别发布日期 → 按新旧调整排序 → 把日期告诉模型。
 */

// 摘要/标题里出现的日期：2026年10月7日 / 2026-10-07 / 2026/10/7 / 26-09-20 14:55
function pickWhen(it) {
  const url = String(it.url || it.urlRaw || '');
  const text = `${String(it.snippet || '').slice(0, 200)} ${String(it.title || '')}`;
  const now = new Date();
  const todayUTC = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const build = (y, m, d) => {
    if (y < now.getFullYear() - 6 || y > now.getFullYear() + 1) return null;
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const t = Date.UTC(y, m - 1, d);
    if (Number.isNaN(t)) return null;
    const p = (n) => String(n).padStart(2, '0');
    return {
      date: `${y}-${p(m)}-${p(d)}`,
      // 未来日期当作「今天」（时区/索引误差），负数会让排序加成算错
      ageDays: Math.max(0, Math.round((todayUTC - t) / 86400000)),
    };
  };

  let m;
  /*
   * 中文聚合页爱用相对时间：「3 小时前」「7天前」「昨天」。
   * 这类前缀只在开头才有意义（正文里的「三天前」指的是文章讲的事），所以只认开头。
   */
  const lead = text.trim();
  const rel = /^(?:(\d+)\s*(分钟|小时|天|周|个?月)前|(刚刚|今天|昨天|前天))/.exec(lead);
  if (rel) {
    const num = rel[1] ? +rel[1] : 0;
    const unit = rel[2] || '';
    const word = rel[3] || '';
    let days = null;
    if (word === '刚刚' || word === '今天') days = 0;
    else if (word === '昨天') days = 1;
    else if (word === '前天') days = 2;
    else if (unit === '分钟' || unit === '小时') days = 0;
    else if (unit === '天') days = num;
    else if (unit === '周') days = num * 7;
    else if (unit === '月' || unit === '个月') days = num * 30;
    if (days != null) {
      const d = new Date(now.getTime() - days * 86400000);
      const p = (n) => String(n).padStart(2, '0');
      return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, ageDays: days };
    }
  }

  m = /(20\d{2})\s*[年\/.\-]\s*(\d{1,2})\s*[月\/.\-]\s*(\d{1,2})/.exec(text);
  if (m) {
    const w = build(+m[1], +m[2], +m[3]);
    if (w) return w;
  }
  // 微博/资讯的短时间戳：26-09-20 14:55
  m = /(?:^|[^\d])(\d{2})-(\d{2})-(\d{2})(?:\s+\d{1,2}:\d{2})?/.exec(text);
  if (m) {
    const w = build(2000 + +m[1], +m[2], +m[3]);
    if (w) return w;
  }
  // 链接里的日期：/20260721V08LT400、/2026/07/21/、-2026-07-21-
  for (const re of [/(20\d{2})(\d{2})(\d{2})/g, /(20\d{2})[\/\-](\d{1,2})[\/\-](\d{1,2})/g]) {
    let hit;
    while ((hit = re.exec(url))) {
      const w = build(+hit[1], +hit[2], +hit[3]);
      if (w) return w;
    }
  }
  return { date: '', ageDays: null };
}

// 问句有没有时效诉求：决定「新旧」在排序里该占多大权重
const NOW_WORDS = /今天|今日|刚刚|刚才|现在|目前|此刻|当前|实时|今晚|今晨|行情|盘面|收盘|开盘|最新价格/;
const RECENT_WORDS = /最新|最近|近期|这几天|本周|这周|本月|这个月|今年|本季|上个?月|昨天|前天|昨日|股价|汇率|比分|赛程|开奖|天气/;

function freshnessOf(q) {
  const s = String(q || '');
  if (NOW_WORDS.test(s)) return 'now';
  // 点名今年也算时效诉求：问「2026 年的诺奖」时，2020 年的页面就不是答案
  if (new RegExp(`${new Date().getFullYear()}\\s*年`).test(s)) return 'recent';
  if (RECENT_WORDS.test(s)) return 'recent';
  return '';
}

/*
 * 新旧对排序的影响。没有时效诉求时只轻微偏好新内容——「什么是向量数据库」这类问题
 * 2019 年的好文章不该被 2026 年的水文挤掉；而问「今天大盘」时，三个月前的新闻几乎没用。
 */
function recencyFactor(ageDays, tier) {
  const unknown = ageDays == null;
  if (tier === 'now') {
    if (unknown) return 0.7;
    if (ageDays <= 2) return 1;
    if (ageDays <= 7) return 0.95;
    if (ageDays <= 30) return 0.7;
    if (ageDays <= 90) return 0.45;
    if (ageDays <= 365) return 0.25;
    return 0.12;
  }
  if (tier === 'recent') {
    if (unknown) return 0.9;
    if (ageDays <= 7) return 1;
    if (ageDays <= 30) return 0.95;
    if (ageDays <= 90) return 0.85;
    if (ageDays <= 365) return 0.7;
    return 0.55;
  }
  if (unknown) return 1;
  if (ageDays <= 30) return 1;
  if (ageDays <= 365) return 0.95;
  if (ageDays <= 1095) return 0.9;
  return 0.85;
}

/*
 * 关键词堆砌的 SEO 农场页。实测搜「今天A股上证指数收盘点位」，前两条是：
 *   「今天 股市 上证指数收盘 4135.39↓ !a股票行情 今日 大盘实时查询→_沪深两市_创业板指_成交」
 * 标题里写死一个点位、正文摘要为空。这种页面字面相关度极高，但内容是把关键词拼起来卖广告的，
 * 喂给模型等于让它照抄一个不知道哪天的数字——这是「答案不准」最直接的来源。
 */
const FARM_MARK = /[!！]\s*a[\u4e00-\u9fa5]|→_|_成交|实时查询→|_沪深|_创业板/;

function isFarm(it) {
  const title = String(it.title || '');
  if (!title) return false;
  if (FARM_MARK.test(title)) return true;
  // 中文标题正常不带空格；五个以上空格分隔的词段 + 完全没有摘要，基本就是堆出来的
  const segs = title.split(/\s+/).filter(Boolean);
  return segs.length >= 5 && !String(it.snippet || '').trim();
}

// 同一站点最多留 2 条，去掉目录/标签页与重复链接
function clean(list, limit) {
  const seen = new Set();
  const perSite = new Map();
  const out = [];
  for (const it of list) {
    const href = it.url || it.urlRaw || '';
    if (!href || !/^https?:\/\//i.test(href)) continue;
    if (isFarm(it)) continue;
    // 跳转链接的真实地址还不知道，不能按「去掉 query」去重（否则会被误判成同一条）
    const wrapped = REDIRECT_HOSTS.test(href);
    const key = wrapped ? href : href.replace(/[#?].*$/, '').replace(/\/$/, '');
    if (seen.has(key)) continue;
    if (/\/(tag|tags|category|categories|search)\//i.test(href)) continue;
    if (isAggregator(href)) continue;
    const site = wrapped ? '' : it.site || siteOf(href);
    if (site) {
      const n = perSite.get(site) || 0;
      if (n >= 2) continue;
      perSite.set(site, n + 1);
    }
    seen.add(key);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out.map((it, i) => ({ ...it, n: i + 1, snippet: sanitizeSnippet(it.snippet).slice(0, 300) }));
}

// ---------- 百度 ----------
function parseBaidu(html) {
  const out = [];
  const src = String(html || '');
  // 标题锚点：<h3 ... class="... t ..."> <a href="...">标题</a>
  const re = /<h3[^>]*class="[^"]*\bt\b[^"]*"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const marks = [];
  let m;
  while ((m = re.exec(src))) marks.push({ href: decodeEntities(m[1]), title: stripTags(m[2]), at: m.index, end: re.lastIndex });
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    // 相对链接（视频/图片聚合页）与竞价广告（baidu.php）都不是可用来源，直接跳过
    if (!/^https?:\/\//i.test(cur.href)) continue;
    if (/baidu\.com\/baidu\.php/i.test(cur.href)) continue;
    const nextAt = i + 1 < marks.length ? marks[i + 1].at : Math.min(src.length, cur.end + 3000);
    const window = src.slice(cur.end, Math.min(nextAt, cur.end + 3000));
    let snippet = stripTags(window)
      // 去掉摘要里的噪音：域名、快照链接、纯日期
      .replace(/\bhttps?:\/\/\S+/g, ' ')
      .replace(/·\s*百度快照|\s*百度快照/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    snippet = snippet.replace(/^[\s·\-–—|]+/, '').slice(0, 400);
    if (!cur.title) continue;
    out.push({ title: cur.title, urlRaw: cur.href, url: '', site: '', snippet });
  }
  return out;
}

// 搜索引擎都会把结果包一层跳转：百度是 302，360 是 JS 跳转页，必应是 ck/a。
// 引用卡片要显示真实站点，所以对最终采用的几条各解析一次（并发 + 短超时）。
const REDIRECT_HOSTS = /(baidu\.com\/link|so\.com\/link|bing\.com\/ck\/a)/i;

function extractRedirectTarget(body) {
  const b = String(body || '');
  const js = b.match(/location\.(?:replace|href\s*=)\s*\(?\s*["']([^"']+)["']/i);
  if (js) return decodeEntities(js[1]);
  const meta = b.match(/http-equiv=["']?refresh["']?[^>]*url=['"]?([^"'>\s]+)/i);
  if (meta) return decodeEntities(meta[1]);
  return '';
}

async function resolveRealUrl(url, { timeout = 3000 } = {}) {
  if (!url) return { url, site: '', resolved: false };
  // 必应的 ck/a 是 base64 编码，离线就能解
  const bingReal = realBingUrl(url);
  if (bingReal && bingReal !== url) return { url: bingReal, site: siteOf(bingReal), resolved: true };
  if (!REDIRECT_HOSTS.test(url)) return { url, site: siteOf(url), resolved: true };

  const head = await httpGet(url, { method: 'HEAD', timeout });
  if (/^https?:\/\//i.test(head.location || '')) {
    return { url: head.location, site: siteOf(head.location), resolved: true };
  }
  const g = await httpGet(url, { timeout });
  if (/^https?:\/\//i.test(g.location || '')) {
    return { url: g.location, site: siteOf(g.location), resolved: true };
  }
  const target = extractRedirectTarget(g.body);
  if (/^https?:\/\//i.test(target) && !REDIRECT_HOSTS.test(target)) {
    return { url: target, site: siteOf(target), resolved: true };
  }
  return { url, site: siteOf(url), resolved: false };
}

async function resolveRedirects(items, { timeout = 3000 } = {}) {
  await Promise.all(
    items.map(async (it) => {
      const r = await resolveRealUrl(it.urlRaw, { timeout });
      it.url = r.url;
      it.site = r.site;
      it.resolved = r.resolved;
    })
  );
  return items;
}

// 还原真实地址后，再按真实站点做一次去重与配额控制（同一站点最多 2 条）
function dedupeResolved(items, limit) {
  const seenUrl = new Set();
  const seenTitle = new Set();
  const perSite = new Map();
  const out = [];
  for (const it of items) {
    const url = String(it.url || '');
    if (isAggregator(url)) continue;
    const key = url.replace(/[#?].*$/, '').replace(/\/$/, '');
    if (key && seenUrl.has(key)) continue;
    const site = it.site || siteOf(url);
    // 同站同标题视为同一篇（跨站同标题则保留，便于交叉验证）
    const tkey = String(it.title || '').replace(/\s+/g, '').slice(0, 40) + '|' + site;
    if (tkey !== '|' && seenTitle.has(tkey)) continue;
    const n = perSite.get(site) || 0;
    if (site && n >= 2) continue;
    if (key) seenUrl.add(key);
    seenTitle.add(tkey);
    if (site) perSite.set(site, n + 1);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- 必应 / 360（兜底） ----------
function realBingUrl(href) {
  if (!href) return '';
  try {
    const u = new URL(decodeEntities(href), 'https://cn.bing.com');
    if (/(^|\.)bing\.com$/.test(u.hostname) && u.pathname.startsWith('/ck/a')) {
      const raw = u.searchParams.get('u') || '';
      if (raw.startsWith('a1')) {
        const s = Buffer.from(raw.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        if (/^https?:\/\//i.test(s)) return s;
      }
      return '';
    }
    if (!/^https?:$/i.test(u.protocol)) return '';
    return u.href;
  } catch {
    return '';
  }
}

function parseBing(html) {
  const out = [];
  for (const b of String(html).split(/<li class="b_algo"/).slice(1)) {
    const h2 = b.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    if (!h2) continue;
    const a = h2[1].match(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = realBingUrl(a[1]);
    const title = stripTags(a[2]);
    if (!url || !title) continue;
    let snip = '';
    const cap = b.match(/<div class="b_caption"[^>]*>([\s\S]*?)<\/div>/i);
    if (cap) {
      const p = cap[1].match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      snip = stripTags(p ? p[1] : cap[1]);
    }
    if (!snip) {
      const anyP = b.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
      if (anyP) snip = stripTags(anyP[1]);
    }
    out.push({ title, urlRaw: url, url, site: siteOf(url), snippet: snip });
  }
  return out;
}

function parseSo(html) {
  const out = [];
  for (const b of String(html).split(/<li class="res-list/).slice(1)) {
    const a = b.match(/<h3[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = decodeEntities(a[1]);
    const title = stripTags(a[2]);
    if (!/^https?:\/\//i.test(url) || !title) continue;
    const p = b.match(/<p class="res-desc"[^>]*>([\s\S]*?)<\/p>/i) || b.match(/<div class="res-desc"[^>]*>([\s\S]*?)<\/div>/i);
    out.push({ title, urlRaw: url, url, site: siteOf(url), snippet: p ? stripTags(p[1]) : '' });
  }
  return out;
}

// ---------- 网页正文（给模型更多可依据的细节） ----------
const MAIN_PATTERNS = [
  /<article[^>]*>([\s\S]*?)<\/article>/i,
  /<main[^>]*>([\s\S]*?)<\/main>/i,
  /<div[^>]*id="(?:content|article|main|post|text)"[^>]*>([\s\S]*?)<\/div>\s*<\/(?:div|body)>/i,
  /<div[^>]*class="[^"]*(?:article-body|article_content|rich_media_content|markdown-body|post-content|entry-content|content-main|para)[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
];

// max：正文最大保留字数。联网检索场景只要摘要（默认 6000），
// 知识库「URL 导入」需要完整正文，会显式传入更大的上限。
function htmlToText(html, { max = 6000 } = {}) {
  let h = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form|svg)[\s\S]*?<\/\1>/gi, ' ');

  let picked = '';
  for (const re of MAIN_PATTERNS) {
    const m = h.match(re);
    if (m && stripTags(m[1]).length > 400) {
      picked = m[1];
      break;
    }
  }
  if (!picked) {
    const body = h.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    picked = body ? body[1] : h;
  }

  let lines = decodeEntities(picked.replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\r/g, '')
    .split('\n')
    .map((s) => s.trim())
    // 图标字/分隔符/箭头这类「只有符号」的行是导航残留，留在正文里只会进分块污染检索
    .filter((s) => s && !/^[·•\-–—↳→»«×✕✓|/\\\s]+$/.test(s));

  // 正文兜底时，页面顶部往往是一串导航短句：跳过开头碎片，从第一条长句开始
  let start = 0;
  while (start < lines.length && start < 40 && lines[start].length < 30) start++;
  if (start < lines.length && lines.length - start > 3) lines = lines.slice(start);
  return lines.join('\n').slice(0, max).trim();
}

async function fetchPageText(url, { max = 1500, timeout = 4500 } = {}) {
  if (!url) return '';
  const r = await httpGet(url, { timeout });
  if (!r.ok || !r.body) return '';
  const text = htmlToText(r.body);
  // 太短的多半是反爬/JS 壳页面，直接丢弃
  if (text.length < 120) return '';
  return text.slice(0, max);
}

// 只给前若干条抓正文，失败就退回摘要——宁可少一点，也不要让问答卡住
async function enrich(items, { top = 2, max = 1500, timeout = 4500 } = {}) {
  const targets = items.slice(0, top);
  const texts = await Promise.all(targets.map((it) => fetchPageText(it.url, { max, timeout }).catch(() => '')));
  targets.forEach((it, i) => {
    if (texts[i]) it.content = texts[i];
    /*
     * 摘要里常常没有日期（聚合页、移动端新闻页尤其多），但正文开头一般会写。
     * 既然已经抓了正文，顺手补一次发布日期——否则这批资料在模型眼里全是「不知道什么时候的」，
     * 只能靠猜新旧。只扫开头 240 字：再往后出现的日期多半是正文里提到的事件时间。
     */
    if (!it.date && texts[i]) {
      const w = pickWhen({ snippet: texts[i].slice(0, 240) });
      if (w.date) {
        it.date = w.date;
        it.ageDays = w.ageDays;
      }
    }
  });
  return items;
}

// ---------- 对外接口 ----------
function cacheKey(q) {
  return String(q || '').trim().toLowerCase().slice(0, 120);
}

/**
 * 联网检索
 * @param {string} question 用户问题
 * @param {{limit?:number, timeout?:number, useCache?:boolean, filter?:boolean, history?:Array, anchor?:string}} opts
 *        history 传最近几轮对话，用于把「年度总决赛的」这类半截问句补全成可检索的词
 *        anchor 传追问的话题锚点（如「向量数据库」），让「它的优势是什么」这类指代句能搜到对的东西
 * @returns {{ok:boolean, engine:string, items:Array, ms:number, query:string, error?:string, fetchedAt:string, vague?:boolean, rewritten?:boolean, dropped?:number}}
 */
async function search(question, { limit = 5, timeout = 8000, useCache = true, filter = true, history = null, anchor = '' } = {}) {
  const started = Date.now();
  const ex = expandQuery(question, history, anchor);
  const q = ex.q;
  const empty = (error) => ({
    ok: false,
    engine: 'none',
    items: [],
    ms: Date.now() - started,
    query: q,
    vague: ex.vague,
    rewritten: ex.rewritten,
    error,
    fetchedAt: new Date().toISOString(),
  });
  if (!q) return empty('查询为空');

  const key = cacheKey(q) + '|' + limit;
  if (useCache) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL) return { ...hit.value, cached: true };
  }

  const need = analyzeQuery(q);
  // 问句是否在问「现在/最近」，决定新旧在排序里占多大分量
  const tier = freshnessOf(q);
  // 引擎顺序按「中文召回质量 / 稳定性」排：360 对中文长句检索最贴近原意，
  // 必应偶尔会把多词查询降级成单词匹配，百度则容易触发验证码，故依次兜底。
  const engines = [
    { name: 'so', url: 'https://www.so.com/s?q=' + encodeURIComponent(q), parse: parseSo },
    {
      name: 'bing',
      url: 'https://cn.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN&mkt=zh-CN&ensearch=0&count=' + Math.max(limit, 8),
      parse: parseBing,
    },
    {
      name: 'baidu',
      url: 'https://www.baidu.com/s?ie=utf-8&rn=' + Math.max(limit, 8) + '&wd=' + encodeURIComponent(q),
      parse: parseBaidu,
    },
  ];

  // 多个引擎的结果合并后再统一按相关性排序：单一引擎若只给泛结果（例如搜「总决赛」），
  // 后面引擎里更贴合的那几条才有机会补进来。
  let cand = [];
  let engine = '';
  let dropped = 0;
  let staleDropped = 0;
  const errors = [];
  let tried = 0;

  for (const e of engines) {
    tried++;
    const r = await httpGet(e.url, { timeout });
    if (!r.ok || !r.body) {
      errors.push(`${e.name}: ${r.error || 'HTTP ' + r.status}`);
      continue;
    }
    // 反爬拦截页（验证码等）直接跳过，别把垃圾当结果
    if (/wappass\.baidu\.com|验证码|安全验证/.test(r.body.slice(0, 2000))) {
      errors.push(`${e.name}: 触发人机校验`);
      continue;
    }
    let list = e.parse(r.body);
    if (list.length) {
      list = clean(list, Math.min(limit * 2, 10));
      // 挂上发布日期：后面既用于排序，也随结果传给模型（让模型自己判断资料够不够新）
      list = list.map((it) => ({ ...it, ...pickWhen(it) }));
      if (filter && need.tokens.length) {
        const kept = [];
        for (const it of list) {
          const j = judge(it, need.tokens, need);
          if (j.ok) {
            kept.push({
              ...it,
              score: j.score,
              // 排序用 rank（相关度 × 新鲜度），筛选用 score（纯相关度）：
              // 混在一起会让「够不够相关」的阈值随日期漂移，筛出来的东西不可预期
              rank: j.score * recencyFactor(it.ageDays, tier),
              hit: j.hit,
              lowQ: !!j.lowQ,
            });
          } else dropped++;
        }
        list = kept;
      } else {
        list = list.map((it) => ({ ...it, score: 0, rank: recencyFactor(it.ageDays, tier) }));
      }
    }
    if (list.length) {
      cand = cand.concat(list);
      if (!engine) engine = e.name;
      /*
       * 问的是「今天/最近」而手上还没有一条 7 天内的资料时，允许多试一个引擎。
       * 单靠一个引擎的索引，很容易全都停在几天前；代价是多一次网络往返，
       * 但「拿三个月前的当成今天的」比多等 600ms 更糟。最多只多试一个，避免拖慢首字。
       */
      const freshEnough = cand.filter((it) => it.ageDays != null && it.ageDays <= 7).length;
      if (tier && freshEnough < 1 && tried < 2) continue;
      // 拿到够用的高质量结果就不再请求下一个引擎：每多请求一个引擎，
      // 用户就多等一次网络往返，问答首字延迟会很直观
      const strong = cand.filter((it) => it.score >= need.good).length;
      if (strong >= Math.min(limit, 3)) break;
      if (cand.length >= limit && strong >= 2) break;
      if (Date.now() - started > 3500) break;
    } else if (!errors.length) {
      errors.push(`${e.name}: 无有效结果`);
    }
  }

  /*
   * 问句带明确时间（「今天」「今年」「最近」）时，超过一定年龄的页面直接丢掉。
   * 只靠降权不够：实测问「今年双十一有什么优惠」，排第一的是 2024 年 10 月的页面——
   * 它的字面相关度是 18，比今年那篇（7 分）高一大截，乘 0.55 之后照样赢。
   * 对这类问题，两年前的答案就是错的，不是「稍微旧一点」。丢光了就如实说没查到。
   */
  if (tier && cand.length) {
    const capDays = tier === 'now' ? 45 : 365;
    const before = cand.length;
    cand = cand.filter((it) => it.ageDays == null || it.ageDays <= capDays);
    const cut = before - cand.length;
    staleDropped += cut;
    dropped += cut;
  }

  // 按「相关度 × 新鲜度」从高到低，只保留够格的；同分保持引擎原始排序
  if (cand.length) {
    const max = Math.max(...cand.map((it) => it.score));
    const floor = Math.max(need.gram, Math.floor(max * 0.5));
    cand = cand
      .filter((it) => it.score >= Math.min(floor, need.good))
      // 文库 / 问答站排到最后：它们常常只有标题对得上，正文是残缺片段
      .sort((a, b) => (a.lowQ ? 1 : 0) - (b.lowQ ? 1 : 0) || (b.rank || 0) - (a.rank || 0));
  }

  let items = [];
  if (cand.length) {
    // 把跳转链接还原成真实地址（引用卡片要显示真实站点）；失败的排到末尾
    await resolveRedirects(cand, { timeout: 3000 });
    // 问得太宽时只留最有把握的少数几条：多给的每一条都可能是别的事，徒增混淆
    const finalLimit = ex.vague ? Math.min(2, limit) : limit;
    items = dedupeResolved(cand, finalLimit).map((it, i) => {
      const { urlRaw, score, rank, hit, lowQ, ...rest } = it;
      return {
        ...rest,
        n: i + 1,
        // 供服务端判断「这批资料是否真的对口」，也便于前端展示检索词
        rel: score,
      };
    });
  }

  const coh = topicCoherence(items, need.grams);
  // 问得太宽 + 结果主题各不相同 → 这批网页回答不了这个问题。
  // 宁可如实说「没查到」，也不能把 KPL、网球、大师赛混在一起喂给模型让它硬凑。
  const incoherent = items.length >= 2 && ex.vague && !coh.coherent;
  if (incoherent) {
    const sample = items
      .slice(0, 3)
      .map((it) => it.site || siteOf(it.url))
      .filter(Boolean);
    // 把混进来的几个主题也带给服务端，让模型能用具象的选项反问用户，而不是空回绝
    const candidates = cand
      .slice(0, 5)
      .map((it) => ({ title: it.title || '', site: it.site || siteOf(it.url) || '', snippet: (it.snippet || '').slice(0, 80) }))
      .filter((c) => c.title);
    return {
      ok: false,
      reason: 'incoherent',
      clarify: true,
      engine: engine || 'none',
      items: [],
      candidates,
      ms: Date.now() - started,
      query: q,
      vague: true,
      rewritten: ex.rewritten,
      coherent: false,
      dropped,
      error:
        '检索词过于宽泛，返回的结果分属不同主题' +
        (sample.length ? `（${[...new Set(sample)].join('、')}）` : '') +
        '，无法确定你问的是哪一个',
      fetchedAt: new Date().toISOString(),
    };
  }

  const value = {
    ok: items.length > 0,
    engine: engine || 'none',
    items,
    ms: Date.now() - started,
    query: q,
    vague: ex.vague,
    rewritten: ex.rewritten,
    coherent: coh.coherent,
    // 问句的时效档位（now / recent / 空），便于排查「为什么这批资料偏旧」
    freshness: tier,
    dropped,
    staleDropped,
    error: items.length
      ? ''
      : staleDropped
      ? // 说清楚是「太旧被丢」而不是「搜不到」：用户才知道该换个问法还是稍后再试
        `只搜到 ${staleDropped} 条${tier === 'now' ? '一个半月' : '一年'}以前的旧网页，` +
        '已按时效过滤，没有可作为当前答案的内容'
      : dropped
      ? `未在检索结果中找到与问题相关的网页（已过滤 ${dropped} 条无关结果）`
      : errors.join('；') || '未搜索到相关网页',
    fetchedAt: new Date().toISOString(),
  };

  if (value.ok) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { at: Date.now(), value });
  }
  return value;
}

/** 连通性探测（问答页开关状态与「运行自检」用） */
async function probe() {
  const r = await search('灵犀智能助手 是什么', { limit: 1, timeout: 6000, useCache: false });
  return {
    ok: r.ok,
    engine: r.engine,
    ms: r.ms,
    error: r.error,
    sample: r.items[0] ? { title: r.items[0].title, site: r.items[0].site, url: r.items[0].url } : null,
  };
}

/**
 * 时效问题的检索词派生（query fan-out）
 *
 * 只用一个长句去搜「最近」的事，搜索引擎往往只召回几个月前的旧闻：
 * 实测「杭州LGDnbw最近的比赛」只得到 7 月、8 月两条，而带上当前年月后
 * 同一批引擎能召回 11 月 1 日的新帖。所以系统侧把「时间意图」翻译成
 * 几个不同角度的检索词，并发去搜，再按新鲜度合并。
 *
 * 这里不判断问题属于哪一类（赛事 / 天气 / 股价…），只做通用的两件事：
 *   1. 去掉句尾的时效词、疑问词，抽出主体；
 *   2. 给主体加上当前年月 / 年份，并单独用句里的拉丁实体做一次短查询。
 * 以后出现任何新的时效问法，自动生成，不需要回来改词表。
 */
/**
 * 从问题里剥掉时间词与疑问词，留下「在问谁 / 问什么」的主体。
 * variantQueries 与追问承接共用这一份剥离规则。
 */
function subjectOf(base) {
  return base
    .replace(/(最近|近期|今天|今日|昨日|昨天|本周|这周|本月|这个月|今年|当前|目前|现在|最新|刚刚|实时|此刻)(的)?/g, ' ')
    // 疑问词要整词剔干净，且按「长词在前」排列：只剔「什么」会把「什么时候」
    // 切成残留的「时候」，粘到主体上变成「特朗普 时候来中国」这种垃圾检索词。
    // 同理「多少钱 / 哪天 / 哪里 / 哪个」若不整词剔，检索词会带上无意义的疑问尾巴，
    // 召回一堆字面堆砌的 SEO 文，而不是带确切事实的权威结果。
    .replace(/(什么时候|什么时间|多少钱|多少|几点|哪天|哪一年|哪一月|哪里|哪儿|哪家|哪个|哪些|哪场|多长|多久|多远|为什么|怎么回事|怎么办|怎么样|如何|什么|结果如何|情况|消息|进展|动态|了吗)/g, ' ')
    // 疑问词剔掉后句尾常残留系动词「是」（「下一场比赛是」），单独清掉
    .replace(/(是|在|的)\s*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || base;
}

/*
 * ---------- 追问的上下文承接 ----------
 *
 * 「后续的赛程呢」这种追问，字面里根本没有「在说谁」——直接按字面去搜，
 * 搜回来的只会是「后续是什么意思」「某某赛程表」这类与话题无关的泛结果，
 * 模型只能拿垃圾资料硬编。正确做法与豆包一致：先把上文的话题补进检索词
 * （「杭州LGDnbw 比赛 后续赛程」），再去搜。
 *
 * 判据是纯语言信号，不按业务分类：
 *   · 承接词开头（那 / 然后 / 接着 / 后续 / 下一场…）；
 *   · 或者短句、没有实体、只带语气尾（「…呢」「…吗」）。
 * 独立完整的问题一个字都不改，绝不污染首次提问。
 */
const FOLLOWUP_OPEN_RE =
  /^(那|那么|然后|接着|之后|后来|还有|再有|再|继续|后面|后续|此外|另外|下一[个场步轮次]|上一[个场步轮次]|最新的?|详细的?|更多)/;
const TONE_TAIL_RE = /(呢|吗|吧|啊|呀|么|嘛)\s*[?？!！。～~]*\s*$/;
const FOLLOWUP_GENERIC_RE =
  /^(什么|怎么|怎么样|如何|哪些|哪里|为什么|多久|多少|有没有|是不是|可以|需要|最新|最近|近期|后续|后面|然后|接着|继续|今天|昨天|明天|现在|当前|目前|详细|更多|具体)$/;

function contentTokens(q) {
  return (String(q || '').match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}|[\u4e00-\u9fa5]{2,}/g) || []).filter(
    (w) => !FOLLOWUP_GENERIC_RE.test(w)
  );
}

function isFollowup(question) {
  const q = String(question || '').trim();
  if (!q) return false;
  if (FOLLOWUP_OPEN_RE.test(q)) return true;
  if (q.length > 16) return false; // 长句自带语境，不算追问
  const toks = contentTokens(q);
  if (!toks.length) return true; // 纯语气词 / 纯疑问词
  if (toks.length <= 2 && (TONE_TAIL_RE.test(q) || /[?？]$/.test(q)) && !/[A-Za-z0-9]{2,}/.test(q)) return true;
  return false;
}

/**
 * 把追问补全成带主体的检索问句。
 * 优先用显式锚点（server.js 旧链路从「被追问的那条回答」里提取的话题）；
 * 没有锚点时，从对话历史里往前找最近一问，取它的主体拼接。
 * 上一问本身也是追问（「那它呢」）就继续往前找，直到找到带主体的那一问。
 */
function resolveFollowup(question, opts = {}) {
  const q = String(question || '').trim();
  if (!q) return q;
  const anchor = String(opts.anchor || '').trim();
  const selfFollowup = isFollowup(q);
  if (!selfFollowup) return q;
  if (anchor.length >= 2) return `${anchor} ${q}`.replace(/\s+/g, ' ').trim().slice(0, 100);
  const msgs = Array.isArray(opts.history) ? opts.history : [];
  const prevs = msgs
    .filter((m) => m && m.role === 'user' && m.content)
    .map((m) => buildQuery(String(m.content)))
    .filter(Boolean);
  for (let i = prevs.length - 1; i >= 0; i--) {
    if (isFollowup(prevs[i])) continue;
    const subj = subjectOf(prevs[i]);
    if (subj && subj.length >= 2) {
      return `${subj} ${q}`.replace(/\s+/g, ' ').trim().slice(0, 100);
    }
  }
  return q;
}

function variantQueries(question, now = new Date()) {
  const base = buildQuery(question);
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const subject = subjectOf(base);
  const out = [base];
  const push = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (t && !out.includes(t)) out.push(t);
  };
  push(`${subject} ${y}年${m}月`);
  push(`${subject} ${y}年${m}月 结果`);
  push(`${subject} ${y}年 最新`);
  // 中文长句在部分引擎上会被降级成单词匹配；把句里的英文/数字实体单独拎出来
  // 再做一次短查询，对缩写型实体（队名、产品型号、股票代码…）召回明显更好。
  const latin = (subject.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}/g) || []).filter((w) => w.length >= 2);
  if (latin.length) {
    // 短查询只有实体容易搜偏（「LGDnbw 2026年11月」什么都可能是），
    // 把主体里最后一两个中文词（赛程 / 价格 / 招聘…）带上指明意图。
    const tail = (subject.match(/[\u4e00-\u9fa5]{2,6}/g) || []).slice(-2).join(' ');
    push(`${latin.join(' ')} ${tail} ${y}年${m}月`);
  }
  /*
   * 缩写型实体常被用户连写成不规范形式（「LGDnbw」「iphone16」），搜索引擎
   * 按字面匹配就召回不到官方写法的新闻。按「大写段 / 小写段」边界补一个点分
   * 大写变体，是纯字符串规范化，不含任何领域词表，对所有缩写型实体都适用。
   */
  const normalized = subject.replace(/[A-Za-z][A-Za-z0-9]{3,}/g, (tok) => {
    const cut = tok.search(/[a-z]/);
    if (cut > 0 && /[A-Z]/.test(tok.slice(0, cut))) return `${tok.slice(0, cut)}.${tok.slice(cut).toUpperCase()}`;
    if (/[a-z]/.test(tok) && !/[A-Z]/.test(tok)) return tok.toUpperCase();
    return tok;
  });
  if (normalized !== subject) push(`${normalized} ${y}年${m}月 结果`);
  return out.slice(0, 6);
}

/** 新鲜度档位：越新的资料越应该先被模型看到 */
function freshBucket(it) {
  const d = typeof it.ageDays === 'number' ? it.ageDays : null;
  if (d == null) return 1.2; // 日期未知：不奖励也不重罚
  if (d <= 7) return 4;
  if (d <= 30) return 3;
  if (d <= 90) return 2;
  return 0;
}

/*
 * 上文回答里的实体补充变体。
 *
 * 追问要搜的对象有时不在问题里，而在上一轮的回答里：问「杭州LGDnbw最近的比赛」，
 * 回答里出现「KPL 年度总决赛」，再追问「后续的赛程呢」时，只拿队名搜召回的全是
 * 队伍新闻，赛程表页要靠「KPL 赛程 2026年11月」这种「实体 + 本轮焦点 + 年月」
 * 的组合才搜得到。纯字符串抽取，不含领域词表；当前检索词里已经有的实体
 * 不重复补，最多补两个。
 */
function extraContextQueries(base, history, question = '') {
  const out = [];
  /*
   * 守卫：只有「追问句 / 模糊句」才允许从上一轮回答补实体。
   * 明确的新问题（自带主体、非承接句，如「北京未来三天的天气」）不应把上一轮
   * 话题带进来——否则会像「问北京天气却检索出杭州LGDnbw赛程」那样答非所问。
   */
  const qCore = buildQuery(String(question || ''));
  if (!isFollowup(qCore) && !isVagueQuery(qCore)) return out;
  const msgs = Array.isArray(history) ? history : [];
  const lastAns = [...msgs].reverse().find((m) => m && m.role === 'assistant' && m.content);
  if (!lastAns) return out;
  const have = String(base).replace(/[._-]/g, '').toLowerCase();
  const ents = [...new Set(String(lastAns.content).match(/[A-Za-z][A-Za-z0-9._-]{1,}/g) || [])]
    .filter((w) => w.length >= 3 && !ENT_STOP.has(w.toLowerCase()));
  // 本轮问题的焦点词：从原始追问里剥掉承接词、语气词、结构助词后剩下的内容词
  // （「后续的赛程呢」→「赛程」）。注意不能用承接后的检索词取，否则会把
  // 上一轮的主体（队名）也带进来，检索词就又不聚焦了。
  const fq = buildQuery(String(question || ''))
    .replace(FOLLOWUP_OPEN_RE, '')
    .replace(/的|呢|吗|吧|啊|呀|么|嘛/g, ' ');
  const focus = [...new Set(contentTokens(fq))].slice(0, 2).join(' ');
  const now = new Date();
  const ym = `${now.getFullYear()}年${now.getMonth() + 1}月`;
  for (const w of ents) {
    if (have.includes(w.replace(/[._-]/g, '').toLowerCase())) continue;
    const t = `${w} ${focus} ${ym}`.replace(/\s+/g, ' ').trim().slice(0, 80) || `${w} ${base}`.slice(0, 80);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 2) break;
  }
  return out;
}

/*
 * 事件锚点补搜（时效问题）
 * ---------------------------------------------------------------------------
 * 用户问「特朗普什么时候来中国」时，首轮检索词只有「特朗普 来中国 + 年月」，
 * 召回的多是预测文；而权威标题《特朗普确认赴深圳APEC》里的「深圳 / APEC」
 * 才是打开正确答案的钥匙——直接拿这两个锚点补搜，就能命中外交部公告。
 *
 * 这里不写任何领域词表：只从首轮结果里抽「大写事件缩写」与「赴/前往/到 + 地名」
 * 这类显式结构，且优先采信权威域名。抽不到宁可不补，绝不为了凑数引入噪声。
 */
const ANCHOR_STOP = new Set([
  'CHINA', 'CHINESE', 'US', 'USA', 'UK', 'AI', 'CEO', 'CCTV', 'GDP', 'API', 'APP',
  '中国', '美国', '俄罗斯', '中方', '美方', '俄方', '双方', '外交部', '发言人', '记者',
  '新闻', '视频', '今天', '今日', '昨天', '今年', '明年', '国际', '国内', '财经', '早报',
  '科技', '游戏', '娱乐', '汽车', '母婴', '高校', '生活', '时尚', '公司', '大学', '市场',
  '问题', '会议', '峰会', '正式', '领导人', '总统', '国家', '方面', '相关', '消息',
  '白宫', '临时', '国会', '参议院', '众议院', '国务院', '五角大楼', '媒体', '报道', '录像', '视频号',
]);

function eventAnchors(results, base = '') {
  const found = new Map();
  const cleanBase = String(base || '').replace(/[._\-\s]/g, '').toLowerCase();
  for (const r of results || []) {
    if (!r || !r.ok || !Array.isArray(r.items)) continue;
    for (const it of r.items.slice(0, 6)) {
      // 只用标题：正文/摘要里的随机缩写（电视台呼号、栏目名）太多，做锚点会带偏检索。
      const title = String(it.title || '');
      if (!title) continue;
      const authoritative = AUTHORITATIVE_RE.test(String(it.site || '').toLowerCase());
      if (!authoritative && !/(将|确认|宣布|公布|出席|举行)/.test(title)) continue;
      const words = new Set();
      for (const m of title.matchAll(/\b[A-Z]{3,6}\b/g)) {
        // 机构缩写（USTR、NATO…）与事件无关，单独出现不做锚点；
        // 只有紧挨着峰会 / 会议 / 赛事 / APEC 这类事件词的缩写才补搜。
        const ctx = title.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12);
        if (!/(峰会|会议|会晤|领导人|非正式|总决赛|比赛|赛事|APEC)/.test(ctx)) continue;
        words.add(m[0]);
      }
      // 「赴/前往/到 + 地名 + 事件名词」是强结构；「在白宫临时举行」这类
      // 状语结构会抽出「白宫临时」这种垃圾，所以不收「在 + … + 举行」。
      for (const m of title.matchAll(/(?:赴|前往|到)([\u4e00-\u9fa5]{2,5})(?=APEC|峰会|会议|会晤|大会)/g)) words.add(m[1]);
      for (const m of title.matchAll(/([\u4e00-\u9fa5]{2,5})(?:峰会|会晤)(?=\s|[，,。]|$)/g)) words.add(m[1]);
      for (const w of words) {
        const key = w.toLowerCase();
        if (key.length < 2 || ANCHOR_STOP.has(key) || cleanBase.includes(key)) continue;
        const idx = title.indexOf(w);
        const near = idx > 0 && /(赴|前往|到)/.test(title.slice(Math.max(0, idx - 4), idx));
        const score = (authoritative ? 2 : 0) + (w === w.toUpperCase() ? 2 : 0) + (near ? 1 : 0);
        found.set(w, Math.max(found.get(w) || 0, score));
      }
    }
  }
  return Array.from(found.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([w]) => w);
}

/**
 * 多检索词并发检索（时效问题专用入口）。
 *
 * 非时效问题直接走原来的单次 search，行为完全不变；时效问题派生 2~4 个
 * 检索词并发检索，按 URL / 标题去重后统一按「新鲜度 → 相关度」排序。
 * 返回结构与 search 一致，额外带 queries（本轮实际用过的检索词），
 * 调用方无需知道内部拆了几个词。
 */
async function searchVariants(question, opts = {}) {
  /*
   * 追问承接：把「后续的赛程呢」补全成「杭州LGDnbw比赛 后续的赛程」再检索。
   * opts.history / opts.anchor 由两条链路（Agent 快速通道、云端旧链路）传入；
   * 首次独立提问 isFollowup 为 false，resolveFollowup 原样返回，行为不变。
   */
  const grounded = resolveFollowup(question, opts);
  const base = buildQuery(grounded);
  const subject = subjectOf(base);
  const tier = freshnessOf(base);
  /*
   * opts.multi：调用方已判定「这个问题必须靠外部信息」，即使句子里没有时间词
   * 也要派生多个检索词。典型例子「杭州LGDnbw年总的成绩是第几名」：
   * 没有「今天/最新/2026年」等词 → freshnessOf 为空 → 原来只跑 1 个检索词，
   * 召回的全是几个月前的队伍旧闻，年度总决赛的赛果一条都没有。
   * 由上层（agent-chat 的 needWeb）决定是否开启，保持这里的通用性。
   */
  const queries = (tier || opts.multi) ? variantQueries(base) : [base];
  // 注意：焦点词必须从本轮原始问题里取（不是承接后的检索词），见 extraContextQueries 注释
  const ctx = opts.history ? extraContextQueries(base, opts.history, question) : [];
  if (ctx.length) queries.push(...ctx);
  const limit = Math.max(6, Number(opts.limit) || 6);
  if (queries.length === 1) return search(grounded, opts);

  const started = Date.now();
  const rs = await Promise.all(
    queries.map((q) =>
      search(q, { ...opts, limit: Math.min(limit, 8) }).catch(() => null)
    )
  );

  /*
   * 第二轮：从首轮标题里抽事件锚点，补搜一次。
   * 不做语义判断，只认「权威源标题里的大写缩写 / 赴某地的地名」这类强结构；
   * 抽不到就原样返回，不会给结果注入臆测出来的关键词。
   */
  if (opts.anchorEvents !== false) {
    const anchors = eventAnchors(rs, base);
    if (anchors.length) {
      const now = new Date();
      const stem = subject || base;
      const anchorQueries = anchors
        .map((a) => `${stem} ${a} ${now.getFullYear()}年${now.getMonth() + 1}月`.replace(/\s+/g, ' ').trim().slice(0, 90))
        .filter((q) => !queries.includes(q));
      if (anchorQueries.length) {
        const extra = await Promise.all(
          anchorQueries.map((q) => search(q, { ...opts, limit: Math.min(limit, 8) }).catch(() => null))
        );
        queries.push(...anchorQueries);
        rs.push(...extra);
      }
    }
  }

  const seen = new Set();
  const all = [];
  for (const r of rs) {
    if (!r || !r.ok || !Array.isArray(r.items)) continue;
    for (const it of r.items) {
      const urlKey = String(it.url || '').replace(/\/+$/, '').toLowerCase();
      const titleKey = String(it.title || '').replace(/\s+/g, '').toLowerCase();
      const key = urlKey || titleKey;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      all.push({ ...it, via: r.query });
    }
  }
  all.sort(
    (a, b) =>
      freshBucket(b) - freshBucket(a) ||
      (Number(b.rel) || 0) - (Number(a.rel) || 0) ||
      (a.ageDays ?? 9999) - (b.ageDays ?? 9999)
  );
  const items = all.slice(0, Math.min(12, Math.max(limit, 8)));
  /*
   * 标题/摘要往往只有一句话，模型据此只能答出「输了一场」这种程度。
   * 对排在最前的几条并发抓一次正文（失败不影响已有摘要），顺带补出页面里
   * 写的发布日期，让「新旧」判得准。这是系统侧补料，不增加模型调用轮次。
   */
  if (items.length && opts.enrichTop !== 0) {
    try {
      await enrich(items, { top: Number(opts.enrichTop) || 4, max: 1200, timeout: 2500 });
      all.sort(
        (a, b) =>
          freshBucket(b) - freshBucket(a) ||
          (Number(b.rel) || 0) - (Number(a.rel) || 0) ||
          (a.ageDays ?? 9999) - (b.ageDays ?? 9999)
      );
      items.length = 0;
      items.push(...all.slice(0, Math.min(12, Math.max(limit, 8))));
    } catch (_) { /* 抓正文失败就沿用摘要 */ }
  }
  const firstOk = rs.find((r) => r && r.ok) || {};
  return {
    ok: items.length > 0,
    engine: firstOk.engine || 'multi',
    items: items.map((it, i) => ({ ...it, n: i + 1 })),
    ms: Date.now() - started,
    query: base,
    queries,
    vague: false,
    rewritten: false,
    coherent: true,
    freshness: tier,
    dropped: 0,
    staleDropped: 0,
    error: items.length ? '' : '多个检索词均未找到可用网页',
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * ---------- 检索资料 → 可归纳的事实 ----------
 *
 * 为什么需要这一层：搜索摘要是「给人看的网页片段」，不是「给模型读的事实」。
 * 实测本地 4B 模型问「杭州LGDnbw最近的比赛」，答案直接是：
 *   「[1] 社区 » 游戏 » 王者荣耀 » [留言板]恭喜… 21 回复 / 10 亮 8000 浏览 上一页 1 2 下一页 到第 页 GO 虎扑…楼主 2026-11-01 22:06:03 发布于 上海 …」
 * 也就是把检索结果连标题带论坛 UI 一起抄了一遍。原因有三：
 *   ① 注入的资料长得就像一份「带编号的答案清单」；
 *   ② 提示词又要求「每条结论句末标 [1]」，等于鼓励逐条罗列；
 *   ③ 原文里塞满导航、回复数、分页、发帖时间，小模型无力从中挑出事实。
 * 所以系统侧先把网页片段压成短事实句，模型只需要「把事实连成一段话」。
 * 这里全是通用的网页噪声规则，不判断问题属于赛事 / 天气 / 股价哪一类，
 * 以后新增任何工具或问题类型都不用回来改词表。
 */
const PAGE_UI_RE = [
  // 面包屑：「社区 » 游戏 » 王者荣耀 »」「首页 / 体育 / 电竞 /」
  /(?:[\u4e00-\u9fa5A-Za-z0-9]{1,14}\s*(?:»|›|》|>|\||｜)\s*){2,}/g,
  // 论坛计数条：「21 回复 / 10 亮 8000 浏览」（中文后不能用 \b，中文不属于 \w）
  /\d+\s*(?:回复|亮|浏览|阅读|点赞|评论|转发|收藏|次阅读|人参与|阅读量)/g,
  // 分页控件
  /(?:上一页|下一页|首页|末页|到第\s*\d*\s*页|共\s*\d+\s*页|\bGO\b)/g,
  // 楼主与等级
  /(?:楼主|\(\s*\d+\s*级\s*\)|\d{2,3}\s*级)/g,
  // 发帖时间戳（不是事件发生时间，留着必被模型当成比赛时间）
  /\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:发布于|发表于)\s*[\u4e00-\u9fa5A-Za-z]{0,10}/g,
  /(?:发布于|发表于|发帖时间|发布时间)[：:]?\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}\s*\d{1,2}:\d{2}(?::\d{2})?/g,
  // 站点括注与相对时间（确切日期由 item.date 单独给）
  /\((?:[\w-]+\.)+(?:com|cn|net|org)(?:\.cn)?\)/gi,
  /\d+\s*(?:分钟|小时|天|周|个?月|年)前|昨天|前天|刚刚/g,
  // 站点交互 / 版权尾巴
  /(?:登录|注册|扫码|下载\s*APP|打开\s*APP|点击查看全文|展开全文|相关推荐|热门推荐|广告|版权所有|免责声明)/g,
  // 天气/日历站的栏目导航串：「天气预报 一周天气 10天天气 15天天气 30天天气」+「热点 生活 娱乐 养生 更多>>」
  /(?:一周|\d{1,3}|[一两三四五十]{1,3})\s*天\s*天气预报?/g,
  /(?:\d+\s*天\s*){2,}/g,
  /(?:热点|生活|娱乐|养生|旅游|美食|女性|母婴|健康|科技|教育)(?:\s*[/|·]\s*(?:热点|生活|娱乐|养生|旅游|美食|女性|母婴|健康|科技|教育))+/g,
  /更多>{1,2}|热门资讯|最新天气资讯/g,
  // 帖子里的闲聊时间戳（「晚上9点51分」）与口语开场白，都不是事实
  /(?:上午|下午|晚上|中午|凌晨)?\s*\d{1,2}\s*点\s*\d{1,2}\s*分?(?:\d{1,2}\s*秒)?/g,
  /(?:真拿你没办法|听好了兄弟们|兄弟们|老铁|哈哈哈|笑死|蹲一个|绝了)[,，、：:\s]*/g,
  // 微博 / 论坛的页面模板：这些不是正文，留着会被模型当成资料抄进答案
  /https?:\/\/\S+/g,
  /(?:由\s*)?[\u4e00-\u9fa5A-Za-z0-9]{2,14}\s*发表在\s*[\u4e00-\u9fa5A-Za-z0-9]{2,14}/g,
  /\d{1,2}月\d{1,2}日讯/g,
  /(?:微博认证|官方微博|超话社区|超话|赛后数据如下|只看该作者|显示全部楼层)/g,
  /(?:发布于|来自)\s*[\u4e00-\u9fa5]{2,8}(?=\s|$)/g,
  /(?:导航|反馈|举报|星星)(?=\s|$)/g,
  /#/g, // 微博话题标签只留内容，去掉 # 符号
  /(?:^|\s)[:：]\s*\d{1,2}(?=\s|$)/g, // 被截断的发帖秒数「:27」
];

/** 把一条网页摘要 / 正文洗成可读的连续文字 */
function cleanWebText(raw, max = 500) {
  let t = sanitizeSnippet(raw);
  // 论坛分页会留下「1 2 3」这种孤立页码；只在确实出现过分页控件的网页里清，
  // 避免把普通正文里并列的数字（比分、数值）误删。
  const paged = /上一页|下一页|到第\s*\d*\s*页/.test(t);
  for (const re of PAGE_UI_RE) t = t.replace(re, ' ');
  t = t
    .replace(/(?:^|\s)(?:留言板|置顶|精华|原帖)(?=\s|$)/g, ' ')
    .replace(/\s+\/\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (paged) t = t.replace(/(?:\s+\d{1,3}){2,}(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, max);
}

/** 中文 bigram 重合度：判断两句话是不是在说同一件事（标题复述 / 正文重复） */
function bigramOverlap(a, b) {
  const norm = (s) => String(s).replace(/[\s\W_]/g, '').toLowerCase();
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(norm(a));
  const B = grams(norm(b));
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size);
}

// 论坛/社交帖子里的口语开场白，既没有事实又容易被打分规则误当成「含数字」的好句子
const FILLER_RE = /(兄弟们|老铁|听好了|真拿你|没办法|哈哈哈|笑死|我觉得|我感觉|求问|求助|有没有人|谁知道|卧槽|绝了|蹲一个|沙发)/;

/**
 * 从一条网页资料里挑出最像「事实」的几句。
 * 打分只用通用信号：有没有数字 / 确切日期 / 与用户问题重合的实体、句子长度、
 * 是不是站点提示语。不含任何领域关键词，换问题、换工具都照样适用。
 */
function factLines(raw, opts = {}) {
  const q = String(opts.query || '');
  const qTokens = (q.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}|[\u4e00-\u9fa5]{2,6}/g) || [])
    .filter((w) => w.length >= 2).slice(0, 12);
  const text = cleanWebText(raw, 900);
  if (!text) return [];
  const scored = [];

  /*
   * 数据表行识别（通用，不看领域）：
   * 很多网页用「日期 + 一排数值/短词」的表格行组织数据——天气逐日预报、行情表、
   * 赛程表都是这个形态。这种行按句子打分会被当碎片丢掉，而它们往往正是答案本体。
   * 识别规则：片段以日期开头（2026-11-05 / 11月5日），日期之后还有 2 个以上数字段
   * 或「数字+短词」的数据内容，且不含网页 UI 噪声词 → 直接作为高优先级事实。
   * 同页多行时按日期由近到远取（最新数据优先，与答案排序方向一致）。
   */
  const rowNoiseRe = /(回复|浏览|楼主|编辑|举报|发表于|出自|沙发|转贴|来源[:：])/;
  const rowDateRe = /\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}月\d{1,2}日(?=[^\d]{0,16}\d)/g;
  const rowMarks = [];
  let rm;
  while ((rm = rowDateRe.exec(text)) !== null) rowMarks.push(rm.index);
  const rows = [];
  for (let i = 0; i < rowMarks.length; i++) {
    const end = i + 1 < rowMarks.length ? rowMarks[i + 1] : Math.min(rowMarks[i] + 90, text.length);
    const seg = text.slice(rowMarks[i], end).trim().replace(/\s+/g, ' ');
    // 数据部分 = 日期之后的内容。真正的表格行是「一排短数字/短词」；
    // 新闻标题（「2025-10-13 陕西今天大部降水间歇…」）是长句，交给普句子打分处理
    const core = seg.replace(/^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}月\d{1,2}日)\s*/, '');
    if (seg.length < 8 || core.length < 3 || core.length > 44) continue;
    if (rowNoiseRe.test(seg)) continue;
    if (/\d{1,2}\s*点\s*\d{1,2}/.test(seg)) continue; // 「21:06」是发帖时间不是数据
    if (/[\u4e00-\u9fa5]{10,}/.test(core)) continue;  // 连续 10+ 汉字 = 成句的正文，不是数据行
    if ((core.match(/\d+(?:\.\d+)?/g) || []).length < 2) continue;
    rows.push({ seg, core });
  }
  // 按日期离「今天」的远近排（最近优先）：
  // 对「最新结果」类问题 = 最新一条；对「未来几天」类问题 = 从今天开始往后；
  // 表格动辄铺满一个月，只按新旧取头/取尾都会偏。
  const tsOf = (s) => {
    const m = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return +new Date(+m[1], +m[2] - 1, +m[3]);
    const m2 = s.match(/(\d{1,2})月(\d{1,2})日/);
    if (m2) return +new Date(2000, +m2[1] - 1, +m2[2]); // 同年无效，仅用于相对排序
    return 0;
  };
  const now = Date.now();
  rows.sort((a, b) => Math.abs(tsOf(a.seg) - now) - Math.abs(tsOf(b.seg) - now));
  // 把"日期 + 数字 + 短词"的原始表格行重排成可读事实，避免模型把数据行原样罗列：
  // 「2026-11-05 14 4 晴 西北风」→「2026-11-05：4~14℃ 晴 西北风」。
  // 相邻两个整数是常见的"高~低"区间（气温/价格/比分），统一加 ℃ 连接；
  // 日期后的空格换成冒号，读起来像一句而不是堆数据。
  const fmtRow = (seg) => {
    let s = seg.replace(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/, '$1-$2-$3：');
    s = s.replace(/(\d{1,2}(?:\.\d+)?)\s+(\d{1,2}(?:\.\d+)?)(?=\s|$)/, (m, a, b) => `${Math.min(+a, +b)}~${Math.max(+a, +b)}℃`);
    return s.replace(/\s+/g, ' ').trim();
  };
  rows.slice(0, Number(opts.maxLines) || 3).forEach((r, i) => {
    scored.push({ idx: -100 + i, text: fmtRow(r.seg).slice(0, Number(opts.maxLen) || 110), core: r.core, score: 6 });
  });

  // 长句按逗号再切一次：社交帖子常把「闲聊 + 事实 + 后续安排」用逗号串成一句，
  // 整句入选就会把口水话一起带进答案。短句保持完整，避免把「以4:3战胜后，晋级…」拆散。
  const segs = text
    .split(/(?<=[。！？!?；;])|\n+/)
    .flatMap((s) => (s.trim().length > 90 ? s.split(/[,，]/) : [s]))
    .map((s) => s.trim())
    .filter(Boolean);
  segs.forEach((s, idx) => {
    const body = s
      .replace(/^[\s\-–—·•\d.、]+/, '')
      // 「XXX超话-微博超话社区 2026-11-02 - 正文」：把站点名 + 发帖日期前缀摘掉，
      // 日期本身由 item.date 单独给模型，正文里不用重复
      .replace(/^.{0,40}?\d{4}[-年./]\d{1,2}[-月./]\d{1,2}日?\s*[-—–·|｜:：]\s*/, '')
      .replace(/^我们/, '')
      .trim();
    if (body.length < 10 || body.length > 180) return;
    let score = 1; // 一句可读的自然语言，作为基线
    if (/\d/.test(body)) score += 2;
    if (/\d{4}[-年./]\d{1,2}|\d{1,2}月\d{1,2}日|\d+\s*[:：]\s*\d+|\d+\s*%/.test(body)) score += 2;
    if (qTokens.some((w) => body.toLowerCase().includes(w.toLowerCase()))) score += 2;
    // 通用事件动词：说明「发生了什么」，与问题属于赛事 / 天气 / 股价哪一类无关
    if (/(战胜|击败|晋级|夺冠|对阵|公布|发布|生效|通过|获批|上涨|下跌|上调|下调|签约|完成|开始|结束|确认|宣布|入选|获得|创下|刷新|获批|任命|开通|关闭|开赛|举行)/.test(body)) score += 1;
    if (/(目前|现在|刚刚|本次|以下|如上|点击|查看|更多|来源|转载|版权|免责|相关阅读|回复|浏览)/.test(body)) score -= 2;
    if (/^(今天|今日|昨天|昨日)/.test(body)) score -= 1;
    if (/\d{1,2}\s*点\s*\d{1,2}\s*分?/.test(body)) score -= 2; // 「晚上9点51分」是发帖闲聊时间
    if (FILLER_RE.test(body)) score -= 3;
    if (body.length > 140) score -= 1;
    scored.push({ idx, text: body.slice(0, Number(opts.maxLen) || 110), score });
  });

  // 先按信息量挑，再丢掉「换了种说法讲同一件事」的冗余句，最后回到原文顺序。
  // 没有数字/实体/问题关键词的句子（应援口号、站点提示）分数为 0，不参与竞选；
  // 整条资料一个候选都没有时（纯文字网页）才退回取最高分，保证不空手。
  // 注意：表格行比较的是「日期后面的数据部分」——相邻行的日期前缀（2026-11-）
  // 本身就有一半 bigram 重合，按整行比会把一整张表误判成重复句只剩一行。
  const pool = scored.filter((x) => x.score >= 2);
  const rank = (pool.length ? pool : scored).sort((a, b) => b.score - a.score);
  const coreOf = (x) => x.core || x.text;
  const chosen = [];
  for (const x of rank) {
    if (chosen.some((c) => bigramOverlap(coreOf(c), coreOf(x)) > 0.62)) continue;
    chosen.push(x);
    if (chosen.length >= (Number(opts.maxLines) || 3)) break;
  }
  return chosen.sort((a, b) => a.idx - b.idx).map((x) => x.text);
}

/**
 * 按「提问意图」把事实句重排：最像答案的那条排最前。
 *
 * 背景：特朗普来华那个 case 里，素材其实已经有一句
 * 「美方确认特朗普将赴深圳出席11月18日至19日的APEC领导人非正式会议」，
 * 但原 composeFacts 只是按网页返回顺序取前 3 条，开头变成无关的「财经早报…
 * 暂停对美加征关税」，模型跟着噪声走，最终答「没有公开信息」。
 *
 * 这里只做通用的「问题类型 ↔ 事实信号」匹配，不写任何领域词表：
 * 问时间就优先带确切日期 + 确定性动词的事实；问地点就优先带处所动词的事实；
 * 其余类型按事实质量分。所有句子仍原样来自素材，不新增任何内容。
 */
const QUESTION_FOCUS_RE = {
  time: /什么时候|何时|哪天|哪一天|几号|什么时间|日期|几点|多久以后|还有多久|届时将/,
  place: /哪里|哪儿|什么地方|哪个城市|在哪|所在地|位于|举办地/,
  person: /谁|哪个人|哪一位|哪些人|负责人/,
  number: /多少钱|多少|几[个天人场次项条]|价格|费用|比分|成绩|第几名|排名|多少分/,
  reason: /为什么|为何|原因|为啥|干嘛/,
  how: /怎么|如何|怎样|流程|方法/,
};
const FACT_DATE_RE = /\d{4}[-年./]\d{1,2}|\d{1,2}月\d{1,2}日|\d{1,2}[-/.]\d{1,2}(?!\d)|\d{1,2}:\d{2}/;
const FACT_DECISIVE_RE = /将|定于|确定|确认|公布|宣布|发布|出席|访问|会晤|举行|召开|开始|结束|生效|战胜|击败|晋级|夺冠|止步|淘汰/;
const FACT_NOISE_STRONG_RE = /财经早报|品茶观世界|客户端|下载|二维码|分享至|回复数|浏览|上一页|下一页|投稿|登录|注册|免责声明|兄弟们|老铁/;
const QUESTION_STOP_WORDS = new Set(['什么', '怎么', '如何', '为什么', '哪些', '哪个', '可以', '是否', '现在', '目前', '今天', '最近', '最新']);

function questionFocus(question) {
  const q = String(question || '');
  for (const key of ['time', 'place', 'person', 'number', 'reason', 'how']) {
    if (QUESTION_FOCUS_RE[key].test(q)) return key;
  }
  return 'general';
}

function factFutureDate(text, now = new Date()) {
  // 一条事实里常同时有「资料发布日期」和「事件日期」（例：年8月24日 - 会议
  // 定于 11月18日至19日）。只看第一个日期会把真正的未来安排误判成旧闻，
  // 所以逐个日期检查，任意一个落在今天及以后就算命中。
  const re = /(?:(\d{4})\s*[年\-/.]\s*)?(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/g;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const y = m[1] ? Number(m[1]) : now.getFullYear();
    const ts = new Date(y, Number(m[2]) - 1, Number(m[3])).getTime();
    if (ts >= today) return true;
  }
  return false;
}

function factFocusScore(fact, question, item = {}) {
  const text = String(fact || '');
  let score = webItemQuality(item, [text], question);
  const focus = questionFocus(question);
  const hasDate = FACT_DATE_RE.test(text);
  const decisive = FACT_DECISIVE_RE.test(text);

  if (focus === 'time') {
    if (hasDate) score += 5;
    if (decisive) score += 3;
    // 「什么时候」问的是将要发生的事：素材里的过去日期多半是发帖时间/民调时间，
    // 即便带「公布」也不是答案。未来日期 + 事件名词才是真正的时间答案。
    if (factFutureDate(text)) score += 5;
    if (/(会议|会晤|峰会|比赛|赛事|访问|行程|活动|赛程|发布)/.test(text) && decisive) score += 2;
  } else if (focus === 'place') {
    if (/(赴|前往|抵达|位于|在|举办|举行|访问|到场|所在地)/.test(text)) score += 4;
  } else if (focus === 'person') {
    if (/(先生|女士|总统|主席|经理|负责人|由|任命|当选|担任)/.test(text)) score += 3;
  } else if (focus === 'number') {
    if (/\d/.test(text)) score += 3;
    if (/(为|达|共计|合计|约|涨幅|跌幅|增长|下降|比分)/.test(text)) score += 1;
  } else if (focus === 'reason') {
    if (/(因为|由于|原因|旨在|为了|受|导致|因此)/.test(text)) score += 3;
  } else if (focus === 'how') {
    if (/(首先|然后|步骤|方法|通过|按照|流程|需要|可)/.test(text)) score += 2;
  }
  if (FACT_NOISE_STRONG_RE.test(text)) score -= 4;
  const q = String(question || '');
  const ents = (q.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}|[\u4e00-\u9fa5]{2,4}/g) || [])
    .filter((w) => !QUESTION_STOP_WORDS.has(w) && w.length >= 2);
  if (ents.some((w) => text.toLowerCase().includes(w.toLowerCase()))) score += 1;
  return score;
}

/** 从多条素材里选出最值得先给模型看 / 最先写进兜底答案的事实句 */
function rankFactsForQuestion(items, question = '', max = 3) {
  const all = [];
  for (const it of items || []) {
    const fromPrompt = Array.isArray(it && it._facts) ? it._facts.map((s) => String(s)) : [];
    const fs = fromPrompt.length
      ? fromPrompt
      : factLines((it && (it.content || it.snippet)) || '', { query: question, maxLines: 4, maxLen: 160 });
    fs.forEach((raw) => {
      const text = String(raw || '')
        .replace(/今日|今天/g, (it && it.date) || '资料发布当天')
        // 摘要常以「年9月中旬，」「年5月11日 · 」这类发布时间残片开头，
        // 它不是事件发生时间，留着会被模型当成答案日期。剥掉残片不新增事实。
        .replace(/^(?:\d{4})?年\d{1,2}月(?:上旬|中旬|下旬|\d{1,2}日)?\s*(?:[，,·、]|\s[-—–]\s)\s*/, '')
        .replace(/(?:[.。]\s*)?同时\s*$/, '')
        .replace(/[。；;\s]+$/, '')
        .trim();
      if (text.length < 6) return;
      all.push({ text, score: factFocusScore(text, question, it || {}), idx: all.length });
    });
  }
  all.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const chosen = [];
  for (const x of all) {
    if (chosen.some((c) => bigramOverlap(c.text, x.text) > 0.7)) continue;
    chosen.push(x);
    if (chosen.length >= max) break;
  }
  return chosen.map((x) => x.text);
}

/** 判断模型是不是把检索资料原样抄了一遍（只看形式，不看问题类别） */
function looksLikeDump(answer, items = []) {
  const a = String(answer || '').trim();
  if (a.length < 40) return false;
  let marks = 0;
  const m1 = a.match(/(?:^|\n)\s*\[\s*\d{1,2}\s*\]/g);
  if (m1) marks += m1.length;
  const m2 = a.match(/回复\s*\/\s*\d|\d+\s*(?:回复|浏览|亮)\b|上一页|下一页|到第\s*\d*\s*页|楼主|发布于\s*\S|社区\s*»|网页《|检索结果如下|以下是.{0,8}(?:资料|网页|搜索结果)|来源\s*[:：]/g);
  if (m2) marks += m2.length;
  if (marks >= 2) return true;

  // 与资料的重合率：答案里一半以上的句子能在原文里找到连续 20 字，就是复述
  const corpus = (items || []).map((it) => cleanWebText(it.content || it.snippet || '', 700)).join('\n');
  if (!corpus.trim()) return false;
  const norm = (s) => String(s).replace(/[\s\W_]/g, '').toLowerCase();
  const c = norm(corpus);
  const sents = a.split(/[\n。！？!?；;]/).map(norm).filter((s) => s.length >= 12);
  if (sents.length < 2) return false;
  let copied = 0;
  for (const s of sents) {
    if (c.includes(s.slice(0, 20)) || c.includes(s.slice(-20))) copied++;
  }
  return copied / sents.length >= 0.5;
}

/**
 * 兜底归纳：小模型仍然照抄时，用清洗后的事实句拼一段结论。
 * 不调用模型（本地 4B 再跑一轮要多等半分钟），纯确定性，保证用户至少看到
 * 「按时间整理过、没有网页噪声」的答案，而不是一坨搜索结果。
 */
function composeFacts(items, question = '', maxChars = 240) {
  // 关键事实优先：不再按网页返回顺序取前 3 条，否则财经早报这类「日期+噪声」
  // 会把真正回答问题的那句挤到后面（真实 case：特朗普 11月18日至19日 访华）。
  const focus = questionFocus(question);
  const q = String(question || '');

  /*
   * 确定性推断必须先于「未来时间」守卫：
   * 「下一场比赛是哪天」+ 素材显示已淘汰，正确答案是「没有下一场」，
   * 它虽然问时间、却没有未来日期，不能判成「没查到具体时间」。
   */
  const asksNext = /下一场|接下来|后续|还有(没有)?|下一[轮局场]|即将|最新(比赛|一场)/.test(q);
  const allText = (items || []).map((it) => `${it.title || ''} ${(it._facts || []).join('')} ${it.content || it.snippet || ''}`).join('');
  const ended = /遗憾告别|已出局|被淘汰|淘汰出局|止步(于|于此)|赛季(结束|收官)|夺冠|无缘(后续|下一)/.test(allText);
  if (asksNext && ended) {
    const seedLines = rankFactsForQuestion(items, question, 3);
    let why = '';
    for (const it of items || []) {
      const raw = String(it.content || it.snippet || '').replace(/\s+/g, '');
      // 「晋级淘汰赛」里的「淘汰赛」不是出局证据，必须用更完整的措辞。
      const sentence = raw.split(/[。！？；]/).find((s) => /被淘汰|淘汰出局|遗憾告别|已告别|止步|收官|夺冠|无缘后续/.test(s) && /\d/.test(s));
      if (sentence) { why = cleanWebText(sentence, 140); break; }
    }
    if (!why) why = seedLines.find((l) => /被淘汰|淘汰出局|遗憾告别|已告别|止步|收官|夺冠|无缘后续/.test(l)) || '';
    return `目前没有下一场了：从检索到的资料看，相关赛程已经结束。${why}。具体来源见下方来源卡片。`;
  }

  let lines = rankFactsForQuestion(items, question, focus === 'time' ? 2 : 3);
  /*
   * 时间题只给一句能直接回答「什么时候」的事实：多拼一句无关财经/客户端噪声
   * 就会把答案重新淹掉。只有「未来日期 + 确定动词」同时出现才算真正答到时间。
   */
  if (focus === 'time') {
    const decisiveFuture = lines.filter((l) => factFutureDate(l) && FACT_DECISIVE_RE.test(l));
    if (decisiveFuture.length) lines = decisiveFuture.slice(0, 1);
    else if (/(什么时候|何时|下一|下次|接下来|未来|即将|将要|将|打算|预计|计划)/.test(q)) {
      // 问未来时间却只有旧闻里的「将于 11月8日」（今天已经 11月18日）时，
      // 宁可诚实说没查到，也不能把过期安排当答案输出。
      return '目前检索到的资料没有给出明确的未来时间，无法确认具体日期。具体来源见下方来源卡片。';
    }
  }
  if (!lines.length) return '';
  let body = lines.join('；').replace(/；{2,}/g, '；');
  if (body.length > maxChars) body = body.slice(0, maxChars).replace(/[，,、;；\s]+$/, '');
  const newest = (items || [])
    .filter((it) => it.date)
    .sort((a, b) => (a.ageDays ?? 9999) - (b.ageDays ?? 9999))[0];
  const lead = focus === 'time' ? '' : (newest ? `截至 ${newest.date}，` : '');

  if (focus === 'time') return `${body}。具体来源见下方来源卡片。`;
  return `${lead}最新的情况是：${body}。具体来源见下方来源卡片。`;
}

module.exports = {
  search,
  searchVariants,
  variantQueries,
  eventAnchors,
  enrich,
  probe,
  fetchPageText,
  htmlToText,
  httpGet,
  buildQuery,
  queryTokens,
  relevance,
  extractEntities,
  isVagueQuery,
  expandQuery,
  analyzeQuery,
  parseBaidu,
  parseBing,
  parseSo,
  // 资料清洗 / 归纳（Agent 直答与旧链路共用）
  cleanWebText,
  factLines,
  looksLikeDump,
  composeFacts,
  webItemQuality,
  questionFocus,
  factFutureDate,
  rankFactsForQuestion,
  // 追问的上下文承接
  isFollowup,
  resolveFollowup,
  subjectOf,
  contentTokens,
  extraContextQueries,
  UA,
};
