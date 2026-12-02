'use strict';

/**
 * 检索必要性分诊
 * ---------------------------------------------------------------------------
 * 背景：问答链路原来是无脑检索——只要联网开着，任何问题都先上网搜一轮。
 * 但像「1+1=?」这种问题：
 *   ① 搜不到任何有用内容；
 *   ② 搜回来的无关网页会塞进上下文，把本来能答对的答案带偏
 *      （实测「1+1=?」被套上「1. 2.」编号，渲染后像小数 1.2）；
 *   ③ 白白多等一次网络往返。
 *
 * 分诊在检索之前给出结论，把问题分成四类：
 *   compute  —— 纯算术，结果确定，服务器直接算，不检索也不调模型
 *   direct   —— 通用常识 / 一般知识，模型自身知识足够作答，不需要任何外部资料
 *   kb      —— 知识库已开启，凡有实质内容的提问都优先从用户资料里检索作答
 *              （联网仍然跳过：资料里已有答案，上网只会引入噪声；但 KB 必然查）
 *   retrieve —— 确实需要外部信息（时效性、具体实体…），联网检索照常进行
 *
 * 判定刻意偏保守：宁可多检索一次，也不要让模型在「其实需要查」的题上凭空作答。
 * 「direct」只覆盖那些答案稳定、不随时间/事件变化的题型，且【知识库未开启】时才落在这里。
 */

// ---------------------------------------------------------------------------
// 时效性信号：这些问题的答案随时间变化（今天/最新/股价/政策…），必须检索
// ---------------------------------------------------------------------------
const TIME_WORDS = [
  '最新', '今天', '今日', '本日', '现在', '当前', '目前', '今年', '去年', '明年',
  '最近', '近期', '本月', '本周', '实时', '行情', '股价', '汇率', '天气', '新闻',
  '政策', '新规', '公告', '财报', '营收', '市值', '排名', '排行榜', '榜单', '销量',
  '库存', '价格', '售价', '多少钱', '版本', '发布', '上映', '开播', '赛程', '比分',
  '赛事', '几点', '几号', '日期', '优惠', '活动', '涨价', '降价', '多少钱',
  // 疑问式时间词：真实 case「特朗普什么时候来中国」以前既没有时间词、也没有
  // 拉丁实体，被分诊成 general knowledge 直接凭记忆答，根本没走联网检索。
  // 「什么时候 / 何时 / 哪天」问的是会随时间变化的事实，必须检索且不能复用旧答案。
  '什么时候', '什么时间', '何时', '哪天', '哪一天', '哪一年', '哪一月', '哪个月',
  '几月份', '多久', '多长时间', '第几天',
];

/*
 * 「强时效」信号 —— 答案会在小时 / 天级变化，必须重新检索，不允许复用历史答案。
 * ---------------------------------------------------------------------------
 * 与上面的 TIME_WORDS 分工不同，别混用：
 *   TIME_WORDS → 决定「这一轮要不要联网 / 要不要系统代查」；
 *   VOLATILE   → 决定「能不能直接拿之前问过的答案来用」。
 *
 * 例：「周杰伦的生日是哪天」「西湖面积多少」也需要外部资料（TIME_WORDS / entity
 * 会命中），但答案一年都不会变，重复问时复用旧答案既稳定又省时；而「今天天气」
 * 「杭州LGD年总第几名」「现在股价多少」的答案随时在变，必须重新查。
 */
const VOLATILE_RE = new RegExp([
  // 相对时间指示 + 疑问式时间问法（答案会随事件进展变化）
  '今天|今日|此刻|现在|当前|目前|眼下|当下|刚刚|实时|最新|最近|近期|本周|这周|本月|今年|去年|昨天|明天|这几天|这两天|什么时候|什么时间|何时|哪天|哪一天|哪一年|哪一月|哪个月|几月份|多久|多长时间|第几天',
  // 随时变动的数据
  '天气|气温|温度|股价|股票|汇率|金价|油价|价格|售价|多少钱|余额|库存|销量|市值|财报|营收',
  '比分|赛果|名次|排名|排行榜|榜单|赛程|赛况|积分榜|开奖|中奖|彩票|航班|车次|快递|物流',
  '新闻|热搜|公告|新规|政策|优惠|活动|涨价|降价|发布|上映|开播|几点|几号',
  // 问「当下的结果」的句式
  '第几名|多少分|谁赢|赢了吗|结果如何|怎么样了|涨了|跌了|进了吗|晋级了吗|出结果了吗',
].join('|'));

/** 这个问题是不是「时效性特别强」——是就不许复用历史答案，必须重新查询。 */
function isVolatile(query) {
  const s = String(query || '');
  if (!s.trim()) return false;
  return VOLATILE_RE.test(s);
}

// 具体的、模型大概率记不准的实体线索（英文缩写、年份、书名号）
const HARD_ENTITY_RE = /《[^》]{1,40}》|\b[A-Za-z][A-Za-z0-9.+#_-]{1,}\b|(?:19|20)\d{2}\s*年?/;

// 疑问句标志：出现这些说明用户确实在提问，而不是抛了个碎片
const INTERROGATIVE_RE =
  /什么|为什么|为何|如何|怎么|怎样|咋|哪|谁|几|多少|啥|嘛|吗|呢|吧|介绍|解释|说明|区别|对比|原理|含义|意思|定义|是否|能否|可否|会不会|是不是/;

// 寒暄与确认语：整句就是一个打招呼，不需要检索
const GREETING_RE =
  /^(你好|您好|哈喽|嗨|hi|hello|hey|在吗|在不在|早上好|中午好|下午好|晚上好|晚安|谢谢|多谢|感谢|辛苦了|再见|拜拜|bye|好的|好嘞|好|知道了|明白|明白了|收到|嗯嗯|嗯|ok|okay|test|测试)$/i;

// 关于助手自身的问题：问的是「你」，不是外部世界
const SELF_RE =
  /(你是谁|你叫什么|你的名字|你是机器人|你是真人|你能做什么|你能干什么|你会什么|你会做什么|有什么功能|有什么能力|怎么用你|怎么使用你|怎么用这个应用|怎么用这个软件|你是本地模型|你是云端模型|你需要联网吗|你联网吗)/;

// ---------------------------------------------------------------------------
// 算术表达式
// ---------------------------------------------------------------------------

/** 中文运算符 → 符号 */
function cnOpsToSymbols(s) {
  return s
    .replace(/除以|除/g, '/')
    .replace(/乘以|乘/g, '*')
    .replace(/加上|加/g, '+')
    .replace(/减去|减/g, '-');
}

/** 去掉客套话与问法外壳，只留下可能是一个算式的部分 */
function stripShell(s) {
  let t = s;
  // 前缀
  t = t.replace(/^(请问|请|帮我|帮忙|麻烦|算一下|算算|计算一下|计算|那么|那|这个|一下)+/g, '');
  // 后缀问法
  t = t.replace(
    /(是多少|等于多少|等于几|是多少呢|等于什么|结果是什么|结果是多少|的值是多少|得多少|是多少呀)+$/g,
    ''
  );
  t = t.replace(/等于/g, '=');
  t = t.replace(/[=＝]/g, '');
  // 收尾标点
  t = t.replace(/[。.!！?？,，、~～:：;；]+$/g, '');
  t = t.replace(/^[。.!！?？,，、~～:：;；]+/g, '');
  return t.trim();
}

/**
 * 算式求值（双栈调度，支持 + - * / % ^ 与括号）。
 * 刻意不用 eval：只接受「数字与运算符」的字符集，自己解析。
 */
function evalExpr(src) {
  const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '%': 2, '^': 3 };
  const RIGHT = { '^': true };
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ') {
      i += 1;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] || ''))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j])) j += 1;
      const raw = src.slice(i, j);
      if (!/^\d+(\.\d+)?$|^\.\d+$/.test(raw)) return null; // 「1.2.3」这类直接放弃
      tokens.push({ t: 'num', v: parseFloat(raw) });
      i = j;
      continue;
    }
    if (c in PREC) {
      tokens.push({ t: 'op', v: c });
      i += 1;
      continue;
    }
    if (c === '(' || c === ')') {
      tokens.push({ t: c });
      i += 1;
      continue;
    }
    return null; // 出现字母等其它字符 → 不是算式
  }
  if (!tokens.length) return null;

  const out = [];
  const ops = [];
  const apply = () => {
    const op = ops.pop();
    const b = out.pop();
    const a = out.pop();
    if (a === undefined || b === undefined) return false;
    let r;
    switch (op) {
      case '+': r = a + b; break;
      case '-': r = a - b; break;
      case '*': r = a * b; break;
      case '/': r = a / b; break;
      case '%': r = a % b; break;
      case '^': r = Math.pow(a, b); break;
      default: return false;
    }
    if (!isFinite(r)) return false;
    out.push(r);
    return true;
  };

  for (const tk of tokens) {
    if (tk.t === 'num') {
      out.push(tk.v);
    } else if (tk.t === 'op') {
      while (
        ops.length &&
        ops[ops.length - 1] !== '(' &&
        (PREC[ops[ops.length - 1]] > PREC[tk.v] ||
          (PREC[ops[ops.length - 1]] === PREC[tk.v] && !RIGHT[tk.v]))
      ) {
        if (!apply()) return null;
      }
      ops.push(tk.v);
    } else if (tk.t === '(') {
      ops.push('(');
    } else {
      while (ops.length && ops[ops.length - 1] !== '(') {
        if (!apply()) return null;
      }
      if (!ops.length) return null;
      ops.pop();
    }
  }
  while (ops.length) {
    if (ops[ops.length - 1] === '(') return null;
    if (!apply()) return null;
  }
  return out.length === 1 ? out[0] : null;
}

/** 把数字收拾干净：去掉多余的 0 和浮点尾巴 */
function fmtNum(n) {
  if (!isFinite(n)) return null;
  const r = Math.round(n * 1e10) / 1e10;
  return String(r);
}

/**
 * 识别并求值一个纯算术问题。
 * @returns {{answer:string, expr:string}|null}
 */
function computeArithmetic(query) {
  const raw = String(query || '').trim();
  if (!raw || raw.length > 60) return null;
  if (!/[0-9]/.test(raw)) return null;

  let body = stripShell(cnOpsToSymbols(raw));
  // 全角符号归一
  body = body.replace(/[×✕]/g, '*').replace(/[÷]/g, '/').replace(/[（]/g, '(').replace(/[）]/g, ')');
  body = body.replace(/\s+/g, ' ').trim();
  if (!body) return null;
  // 字符集白名单：数字、运算符、括号、空格
  if (!/^[0-9+\-*/%^().\s]+$/.test(body)) return null;
  // 至少要有一个运算符，否则「2024」这种不是算式
  if (!/[+\-*/%^]/.test(body)) return null;
  // 括号必须配平
  let depth = 0;
  for (const ch of body) {
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    }
  }
  if (depth !== 0) return null;

  const value = evalExpr(body);
  if (value === null) return null;
  const vs = fmtNum(value);
  if (vs === null) return null;
  return { expr: body, answer: `${body} = ${vs}`, value: vs };
}

// ---------------------------------------------------------------------------
// 判定辅助
// ---------------------------------------------------------------------------

function hasTimeWord(q) {
  return TIME_WORDS.some((w) => q.includes(w));
}

function hasHardEntity(q) {
  return HARD_ENTITY_RE.test(q);
}

/**
 * 意图识别的「能力维度」信号。
 *
 * 这里刻意不区分问题类别（天气 / 写作 / 翻译 / 闲聊 / 股价…）——类别是穷举不完的，
 * 每接一个新工具、多一种问法都要回来改代码。真正决定走哪条链路的只有一件事：
 * **回答这个问题是否需要模型自身以外的信息**。
 *
 * 分诊分的是能力，不是业务：
 *   realtime     —— 答案随时间变化（时效词表）
 *   entity       —— 含具体实体 / 年份 / 英文术语，模型凭记忆大概率记不准
 *   followBasis  —— 追问一条「查过才有」的回答，得继承检索
 *   kbActive     —— 用户明确要求基于本地资料回答
 *
 * 新增问法只要落在这四个维度里就自动生效；都不是，就是纯生成 / 常识，直接答。
 */
function signals(query, ctx = {}) {
  const q = String(query || '').trim();
  const realtime = hasTimeWord(q);
  const entity = hasHardEntity(q);
  const followBasis = !!ctx.followAnchorHasBasis;
  const kbActive = !!ctx.kbActive;
  return {
    realtime,
    // volatile 只服务于「历史答案能不能复用」这一件事，不参与 needsExternalInfo
    volatile: isVolatile(q),
    entity,
    followBasis,
    kbActive,
    needsExternalInfo: realtime || entity || followBasis || kbActive,
  };
}

/** 碎片句：「年度总决赛的」「向量数据库」——不是完整问题 */
function isFragment(q) {
  const s = q.replace(/[。.!！?？,，、~～]+$/g, '').trim();
  if (!s) return true;
  // 是疑问句就不是碎片：「为什么天空是蓝色的」虽然以「的」结尾，仍是完整问句
  if (INTERROGATIVE_RE.test(s)) return false;
  if (/[的地得了着过]$/.test(s)) return true;
  if (s.length <= 8 && !INTERROGATIVE_RE.test(s)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/**
 * 判断一个问题要不要检索。
 *
 * 两个维度是分开的：
 *   needWeb —— 要不要联网。常识问题永远不需要联网（搜回来的网页只会把答案带偏）。
 *   needKb  —— 要不要查知识库。用户启用了知识库就该查，查不到自然当没查到，不影响作答。
 * mode 只是这三者的组合结论，便于调用方一眼看懂。
 *
 * @param {string} query 用户问题
 * @param {{kbMode?:string, kbIds?:Array, kbActive?:boolean, followAnchorHasBasis?:boolean}} ctx 当前上下文
 *        kbActive —— 用户是否已启用知识库。启用后，凡有实质内容的提问都优先从资料检索，
 *                   因为用户明确要「基于我的资料回答」，不该让模型凭记忆瞎答。
 *        followAnchorHasBasis —— 被追问的那条回答是「有外部依据」的（联网查过 / 引了资料）。
 *        此时追问必须继承检索：上一条靠查得来，接着问「它的比分是多少」这类代词句显然还得查，
 *        否则模型只能凭记忆猜，而它恰恰记不准这些实时/专有信息。
 * @returns {{mode:'compute'|'direct'|'kb'|'retrieve', reason:string, answer?:string, expr?:string}}
 */
function decide(query, ctx = {}) {
  const q = String(query || '').trim();
  if (!q) return { mode: 'retrieve', reason: '空问题' };

  // 1) 算术：直接算，精确、即时
  const calc = computeArithmetic(q);
  if (calc) return { mode: 'compute', reason: '纯算术，直接计算', answer: calc.answer, expr: calc.expr };

  // 2) 寒暄
  const bare = q.replace(/[。.!！?？,，、~～]+$/g, '').trim();
  if (GREETING_RE.test(bare)) return { mode: 'direct', reason: '寒暄' };

  // 3) 关于助手自身
  //    注意是「只管问自己」才算：像「你是谁？我们平台的询价单怎么导出」这种复合问题，
  //    前半句是寒暄、后半句才是真正的诉求，当寒暄打发掉就等于不回答。
  if (SELF_RE.test(q)) {
    const leftovers = q
      .replace(SELF_RE, '')
      .replace(/[?？。，、！!~～\s]/g, '')
      .length;
    if (leftovers <= 4) return { mode: 'direct', reason: '关于助手自身' };
  }

  // 4) 追问一条「查过才有」的回答 → 继承检索。
  //    放在碎片句判定之前：「它的比分是多少」这种代词句本身看不出要查什么，
  //    但它是接着上一条联网回答问的，所以照样得查（检索词由 followTopic 锚点补全）。
  if (ctx.followAnchorHasBasis) {
    return { mode: 'retrieve', reason: '追问上一条有依据的回答' };
  }

  // 5) 碎片句 → 交给既有的澄清机制（列方向让用户点选），不要自己猜
  if (isFragment(q)) return { mode: 'retrieve', reason: '表述不完整' };

  // 5) 时效性 → 必须联网查
  if (hasTimeWord(q)) return { mode: 'retrieve', reason: '涉及时效信息' };

  // 6) 具体实体 / 年份 / 英文术语 → 模型大概率记不准，查一下更稳
  if (hasHardEntity(q)) return { mode: 'retrieve', reason: '涉及具体实体' };

  // 7) 其余：看知识库是否开启。
  //    开启 → 走 KB 检索（kb）：用户明确要「基于我的资料回答」，哪怕问题看着像常识，
  //          也该先去资料里找，避免模型凭记忆给一个看似合理却对不上的答案。
  //          联网仍跳过（资料已有答案，上网只会引入噪声）。
  //    未开启 → 纯通用常识：模型自身知识足够，免联网避免引入噪声。
  if (ctx.kbActive) return { mode: 'kb', reason: '知识库已开启，优先从资料检索' };
  return { mode: 'direct', reason: '通用常识问题' };
}

/**
 * 高频且稳定的寒暄直接给确定性回答，连模型都不用跑。
 * 本地 4B 模型回答「你好」也要十几秒，且每次措辞都不一样；这些句子答案固定，
 * 规则直答既快又稳。只覆盖整句就是寒暄的情况，绝不碰任何带实质内容的问题。
 */
const RULE_REPLIES = {
  '你好': '你好，我是灵犀。有什么可以帮你的？',
  '您好': '您好，我是灵犀。有什么可以帮你的？',
  '哈喽': '你好，我是灵犀。有什么可以帮你的？',
  '嗨': '嗨，我在。有什么可以帮你的？',
  'hi': 'Hi，我是灵犀。有什么可以帮你的？',
  'hello': 'Hello，我是灵犀。有什么可以帮你的？',
  'hey': 'Hey，我在。有什么可以帮你的？',
  '在吗': '在的，请问需要什么帮助？',
  '在不在': '在的，请问需要什么帮助？',
  '早上好': '早上好！有什么可以帮你的？',
  '中午好': '中午好！有什么可以帮你的？',
  '下午好': '下午好！有什么可以帮你的？',
  '晚上好': '晚上好！有什么可以帮你的？',
  '晚安': '晚安，祝你休息好。',
  '谢谢': '不客气，随时找我。',
  '多谢': '不客气，随时找我。',
  '感谢': '不客气，随时找我。',
  '辛苦了': '谢谢，这是我该做的。',
  '再见': '再见，有需要随时叫我。',
  '拜拜': '再见，有需要随时叫我。',
  'bye': '再见，有需要随时叫我。',
  '好的': '好的。',
  '好嘞': '好的。',
  '好': '好的。',
  '知道了': '好的。',
  '明白': '好的。',
  '明白了': '好的。',
  '收到': '好的。',
  '嗯嗯': '好的。',
  '嗯': '好的。',
  'ok': '好的。',
  'okay': '好的。',
  'test': '我在，可以开始提问了。',
  '测试': '我在，可以开始提问了。',
};
function ruleAnswer(query) {
  const s = String(query || '').trim().toLowerCase();
  return RULE_REPLIES[s] ? { answer: RULE_REPLIES[s], rule: 'greeting' } : null;
}

module.exports = {
  decide, computeArithmetic, isFragment, hasTimeWord, hasHardEntity,
  signals, isVolatile, ruleAnswer,
};
