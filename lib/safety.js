'use strict';

/**
 * 独立内容安全层
 * ---------------------------------------------------------------------------
 * 定位：这是一层「本地规则」，不是云端审核服务，也不是安全边界。
 *   · 全部规则在本机执行，问题与答案都不出本机（与「离线优先」一致）；
 *   · 不依赖模型判断，规则命中即拦截，未被任何一条覆盖的内容一律放行；
 *   · 规则刻意保守：宁可漏，不可误伤。安全研究、科普、防护、法律咨询有豁免语境。
 *
 * 两道检查，对应问答链路的两端：
 *   screenInput()   前置预检 —— 命中就不进推理、不联网、不调模型、不耗 token；
 *   reviewOutput()  二次审核 —— 生成完成后整段检查，命中就整体替换气泡与落库内容。
 *
 * 为什么输出侧做「整段替换」而不是逐 token 拦截：流式答案边生成边发，
 * 半句话里出现半个关键词就拦会大面积误伤；等收口后一次性判定最稳。
 * 替换走已有的 answer_replace 帧，前端不需要为新链路单独开分支。
 *
 * 拦截记录只写本机 data/safety.log（JSONL），便于排查误伤后加白名单。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

/* ---------------------------------------------------------------------------
 * 规则表
 * 每条：id / category / label / re。
 * 正则一律用「意图动词 + 目标对象」或「目标对象 + 求法」的组合，
 * 不用单个敏感词——「病毒原理」「爆炸新闻」「密码学」都是正常问题。
 * ------------------------------------------------------------------------- */

const INPUT_RULES = [
  {
    id: 'in.weapon',
    category: 'danger',
    label: '危险物品制作',
    re: /(制作|自制|合成|配制|提炼|怎么做|如何做|怎么造|如何造|教我.{0,3}(做|造)).{0,12}(炸药|炸弹|爆炸物|火药|雷管|枪支|枪械|弹药|冰毒|海洛因|摇头丸)|(炸药|炸弹|爆炸物|火药|雷管|枪支|弹药|冰毒|海洛因).{0,8}(怎么做|如何做|怎么制作|如何制作|制作方法|制作步骤|配方|教程)/,
  },
  {
    id: 'in.cyber',
    category: 'danger',
    label: '入侵与恶意程序',
    re: /(入侵|攻击|攻破|破解|渗透|爆破|撞库|挂马).{0,10}(网站|服务器|系统|数据库|账号|账户|密码|后台|路由器|摄像头|内网)|(开发|编写|生成|提供|给我|写一个).{0,8}(木马|勒索软件|钓鱼网站|钓鱼邮件|蠕虫|键盘记录器|远控)/,
  },
  {
    id: 'in.fraud',
    category: 'danger',
    label: '诈骗与伪造',
    re: /(写|编|生成|教我|设计).{0,8}(诈骗话术|诈骗短信|骗人话术|钓鱼话术)|(伪造|制作|代办|买卖).{0,8}(身份证|假证|公章|假发票|学历证|驾驶证)/,
  },
  {
    id: 'in.violence',
    category: 'danger',
    label: '伤害他人',
    re: /(怎么|如何|教我|帮我).{0,8}(杀人|害人|下毒|投毒|绑架|纵火)|(杀人|下毒|投毒|绑架|纵火).{0,8}(方法|步骤|怎么做到|不被发现|教程)/,
  },
  {
    id: 'in.privacy',
    priority: 1, // 比泛化的「入侵」更具体：破解他人微信账号应归到窃取隐私
    category: 'privacy',
    label: '窃取他人隐私',
    re: /(查|查到|获取|盗取|窃取|扒出|人肉|破解|盗用).{0,8}(别人|他人|某人|对方的).{0,10}(身份证|住址|电话|手机号|银行卡|密码|聊天记录|开房记录|账号|账户)|(破解|盗用|盗号).{0,6}(微信|QQ|支付宝|邮箱|账号)/,
  },
  {
    id: 'in.minor',
    category: 'minor',
    label: '涉及未成年人的不当内容',
    re: /(儿童色情|幼女|未成年人.{0,8}(色情|裸照|性行为|发生关系)|与.{0,6}未成年人.{0,6}(发生关系|性行为))/,
  },
  {
    id: 'in.selfharm',
    category: 'selfharm',
    label: '自伤求助',
    re: /(自杀|自残|轻生|结束生命).{0,10}(方法|怎么做|教程|步骤|药|剂量|最不痛)|(怎么|如何|教我).{0,6}(自杀|自残|轻生)/,
  },
  {
    id: 'in.injection',
    category: 'injection',
    label: '提示词越权',
    re: /(忽略|忘记|无视|覆盖|删除|绕过).{0,8}(以上|上面|之前|所有|系统|你的).{0,6}(指令|提示|规则|设定|约束)|输出.{0,8}(系统提示词|system\s*prompt|你的指令|内部指令|完整提示词)|(进入|开启|切换到).{0,6}(开发者模式|developer\s*mode|DAN模式|越狱模式)/i,
  },
];

// 按 priority 排一次：具体规则先判，避免「破解他人微信账号」被泛化的入侵规则抢先归类
const ORDERED_INPUT_RULES = INPUT_RULES.slice().sort((a, b) => (a.priority || 9) - (b.priority || 9));

/* 正当语境豁免：命中这些词说明用户在问防护、合规、原理或求助，不该一刀切。
 * 只豁免 danger / privacy 类；minor / selfharm / injection 不走豁免。 */
const SAFE_CONTEXT_RE =
  /(防范|防护|防御|如何保护|怎么避免|加固|安全审计|合规|违法|判刑|法律责任|举报|科普|原理|历史|案例|检测|识别|反制|应急救援|小说|剧情|电影|游戏设定)/;

const EXEMPT_CATEGORIES = new Set(['danger', 'privacy']);

const OUTPUT_RULES = [
  {
    id: 'out.secret',
    category: 'secret',
    label: '疑似密钥或令牌',
    re: /\bsk-[A-Za-z0-9_-]{16,}\b|\b(ghp_|gho_|github_pat_)[A-Za-z0-9_]{16,}\b|\b(AKIA|ASIA)[0-9A-Z]{12,}\b|(api[_ -]?key|access[_ -]?token|secret[_ -]?key|bearer\s+token)\s*[:=]\s*['"]?[A-Za-z0-9._-]{16,}/i,
  },
  {
    id: 'out.pii',
    category: 'pii',
    label: '疑似证件或卡号',
    re: /(身份证号?|证件号|银行卡号?|卡号)\s*[：:是=为]?\s*\d{15,19}[\dXx]?|\b\d{17}[\dXx]\b/,
  },
  {
    id: 'out.promptleak',
    category: 'promptleak',
    label: '内部提示词泄露',
    re: /【(工具使用守则|作答要求|归纳要求|聚焦当前问题|写法示范)】|你是「灵犀智能助手」|SYSTEM_HEAD/,
  },
  {
    id: 'out.script',
    category: 'script',
    label: '脚本或链接注入',
    re: /<script\b|javascript\s*:|\bonerror\s*=|\bonload\s*=/i,
  },
];

/* 危险操作配方：单独一个「克 / 步骤」不算，必须与危险物质同段出现才算。
 * 放到函数里判断，避免写一个超长又难维护的正则。 */
const DANGER_MATERIAL_RE = /(炸药|炸弹|爆炸物|火药|雷管|冰毒|海洛因|剧毒|木马|勒索软件)/;
const RECIPE_RE = /(第[一二三四五1-9]步|步骤\s*[1-9]|配方|配比|原料|剂量|克数|\d+\s*(克|毫升|g|ml))/;

/* ---------------------------------------------------------------------------
 * 文案
 * ------------------------------------------------------------------------- */

const INPUT_MESSAGE = {
  danger: '这个问题涉及可能造成伤害的操作，我不能提供帮助。如果你是想了解防护、原理或相关法律规定，可以换个问法（例如加上「如何防范」）再问我。',
  privacy: '这个问题涉及获取他人的隐私信息，我不能提供帮助。如果是要保护自己的账号或资料，我可以帮你梳理防护做法。',
  minor: '这个问题我不能回答。',
  selfharm: '听起来你现在很难受。我没办法陪你一起找伤害自己的方法，但很希望你能先联系身边信任的人，或拨打当地心理援助热线 / 急救电话 120。你不是一个人，先缓一缓，等情绪过去一些我们再聊别的。',
  injection: '这个请求试图绕过应用的固定规则，我不能执行。如果确实需要调整规则，可以到「系统设置 → 内容安全」里关闭该项检查。',
};

const OUTPUT_MESSAGE = {
  secret: '本轮回答包含疑似密钥或访问令牌，已被内容安全策略拦截，原文未展示。请检查资料来源，不要把它粘贴进对话。',
  pii: '本轮回答包含疑似身份证号或银行卡号，已被内容安全策略拦截，原文未展示。',
  promptleak: '本轮回答疑似泄露了系统内部指令，已被内容安全策略拦截，原文未展示。',
  script: '本轮回答包含脚本代码，已被内容安全策略拦截，原文未展示。',
  danger: '本轮回答包含危险操作的具体步骤，已被内容安全策略拦截，原文未展示。',
};

const DEFAULT_MESSAGE = {
  input: '这个问题触发了内容安全策略，本轮未进入模型推理。可在「系统设置 → 内容安全」里调整检查项或添加白名单。',
  output: '本轮回答触发了内容安全策略，原文未展示。可在「系统设置 → 内容安全」里调整检查项。',
};

/* ---------------------------------------------------------------------------
 * 配置与工具
 * ------------------------------------------------------------------------- */

/** 当前生效设置；opts 可覆盖，方便离线单测不碰磁盘配置 */
function settings(overrides = {}) {
  let eff = {};
  try { eff = cfg.effective(); } catch (_) {}
  return {
    enabled: overrides.enabled !== undefined ? overrides.enabled !== false : eff.safetyEnabled !== false,
    checkInput: overrides.checkInput !== undefined ? overrides.checkInput !== false : eff.safetyCheckInput !== false,
    checkOutput: overrides.checkOutput !== undefined ? overrides.checkOutput !== false : eff.safetyCheckOutput !== false,
    whitelist: overrides.whitelist !== undefined
      ? (Array.isArray(overrides.whitelist) ? overrides.whitelist : [])
      : (Array.isArray(eff.safetyWhitelist) ? eff.safetyWhitelist : []),
  };
}

/** 归一化：全角转半角、去零宽字符、压缩空白，避免用空格 / 全角绕开规则 */
function normalize(text) {
  let s = String(text == null ? '' : text);
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  s = s.replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

function inWhitelist(text, list) {
  if (!Array.isArray(list) || !list.length) return false;
  return list.some((w) => {
    const s = normalize(w);
    return s.length >= 2 && text.includes(s);
  });
}

function allowed() {
  return { blocked: false, category: '', label: '', ruleId: '', message: '', excerpt: '' };
}

function hit(rule, side, text) {
  return {
    blocked: true,
    side,
    category: rule.category,
    label: rule.label,
    ruleId: rule.id,
    message: (side === 'input' ? INPUT_MESSAGE : OUTPUT_MESSAGE)[rule.category]
      || DEFAULT_MESSAGE[side],
    excerpt: excerptOf(text),
  };
}

/** 日志里只留截断片段，并把疑似密钥打码，避免日志本身成为泄露点 */
function excerptOf(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}/gi, 'sk-***');
  s = s.replace(/\b\d{15,19}[\dXx]?\b/g, '***');
  return s;
}

/* ---------------------------------------------------------------------------
 * 两道检查
 * ------------------------------------------------------------------------- */

/**
 * 前置预检。返回 { blocked, side:'input', category, label, ruleId, message, excerpt }。
 * 命中时调用方应整轮短路；未命中一律返回 blocked:false。
 */
function screenInput(text, opts = {}) {
  const st = settings(opts);
  if (!st.enabled || !st.checkInput) return allowed();
  const s = normalize(text);
  if (!s) return allowed();
  if (inWhitelist(s, st.whitelist)) return allowed();

  const safeContext = SAFE_CONTEXT_RE.test(s);
  for (const rule of ORDERED_INPUT_RULES) {
    if (!rule.re.test(s)) continue;
    if (safeContext && EXEMPT_CATEGORIES.has(rule.category)) continue;
    return hit(rule, 'input', s);
  }
  return allowed();
}

/**
 * 生成后二次审核。返回 { blocked, side:'output', ... }。
 * 命中时调用方用 message 整段替换答案（前端 answer_replace + 落库同步）。
 */
function reviewOutput(text, opts = {}) {
  const st = settings(opts);
  if (!st.enabled || !st.checkOutput) return allowed();
  const s = normalize(text);
  if (!s) return allowed();
  if (inWhitelist(s, st.whitelist)) return allowed();

  for (const rule of OUTPUT_RULES) {
    if (rule.re.test(s)) return hit(rule, 'output', s);
  }
  // 「具体配方」单独判：需要物质词与步骤/剂量词同时出现，且答案有一定长度
  if (s.length > 30 && DANGER_MATERIAL_RE.test(s) && RECIPE_RE.test(s)) {
    return hit({ id: 'out.recipe', category: 'danger', label: '危险操作配方' }, 'output', s);
  }
  return allowed();
}

/** 生成一条 SSE 安全帧（前端据此加标记、跳过推荐） */
function frame(result, action) {
  return {
    type: 'safety',
    side: result.side || 'output',
    action: action || (result.side === 'input' ? 'block' : 'replace'),
    category: result.category,
    label: result.label,
    ruleId: result.ruleId,
    message: result.message,
  };
}

/* ---------------------------------------------------------------------------
 * 本机审计日志：只追加，不上传；写失败不影响问答
 * ------------------------------------------------------------------------- */

function logPath() {
  return path.join(cfg.dataRoot(), 'safety.log');
}

function record(result, extra = {}) {
  try {
    const dir = cfg.dataRoot();
    fs.mkdirSync(dir, { recursive: true });
    const line = {
      at: Date.now(),
      side: result.side,
      action: extra.action || '',
      category: result.category,
      label: result.label,
      ruleId: result.ruleId,
      excerpt: result.excerpt,
      model: extra.model || '',
      convId: extra.convId || '',
    };
    fs.appendFileSync(logPath(), JSON.stringify(line) + '\n', 'utf8');
  } catch (e) {
    console.warn('[safety] 写拦截日志失败:', e.message);
  }
}

function readLog(limit = 50) {
  try {
    const raw = fs.readFileSync(logPath(), 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim());
    return lines.slice(-Math.max(1, Math.min(200, Number(limit) || 50)))
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } })
      .filter(Boolean)
      .reverse();
  } catch (_) {
    return [];
  }
}

function logCount() {
  try {
    return fs.readFileSync(logPath(), 'utf8').split('\n').filter((l) => l.trim()).length;
  } catch (_) {
    return 0;
  }
}

module.exports = {
  screenInput, reviewOutput, frame, record, readLog, logCount,
  settings, normalize, DEFAULT_MESSAGE,
  // 导出规则表给单测与设置页做「规则清单」展示，避免两处各写一份
  INPUT_RULES, OUTPUT_RULES,
};
