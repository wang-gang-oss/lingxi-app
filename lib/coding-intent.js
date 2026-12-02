'use strict';
/**
 * 需求澄清层（批次 5 · 串闭环）
 * ---------------------------------------------------------------------------
 * 工作档位下把用户自然语言识别成结构化任务单（taskSpec），供能力预检 / 规划 / 编排使用。
 *
 * 职责（设计 4.1）：
 *   · detect(text, mode) 判路径：create（造新的）/ modify（改旧的）；
 *   · 信息不足时合并追问 2–3 问（不连环追问）；
 *   · 产任务单：{op, target, goal, stack, shape, acceptance, constraints, complexity, packages}。
 *
 * 设计要点：
 *   · 纯规则 + 正则启发式，不调用模型（本地 4B 不稳定，意图判定要确定性、可测）；
 *   · complexity 粗评「宁可偏高」——判不清就往高报，宁可提示换模型也不硬上；
 *   · create 的 target 为空；modify 尽可能带 target 名称/id/source；
 *   · 全部依赖注入（opts.now 等），单测不碰真实时钟/文件。
 */

// 路径判定关键词
const CREATE_WORDS = /(?:做|写|实现|搭(?:建|个)?|生成|新建|创建|开发|来(?:一|个)|弄(?:一|个)?|做一个|写个)/;
const MODIFY_WORDS = /(?:打开|加载|继续上次|继续那个|继续做|导入|给\s*\S+\s*加|修(?:复|一下|改)?|把\s*\S+\s*改|改一下|修改|优化|重构|在.*基础(?:上|下)|加个|加上|添加)/;
// 产物名词（命中才算「明确编码需求」，避免把普通问答误判成编码）
// 扩展：html/网页文件/可视化/图表/动画/小游戏 等「能落成一个文件」的产物都算，
// 否则「用 tree.js 做一个鹅骑骑自行车 html」这类真实需求会被当成普通问答。
// 「场景/画面/演示/互动效果」也算产物：配合技术栈名（如 Tree.js/three.js）+ 编码动作词
// （做/写/生成）时是明确的编码需求，例如「使用 Tree.js 生成动态的骑行画面」。
// 单说「场景/画面」不会误判——detect() 仍要求同时命中 CREATE_WORDS 动作词。
const ARTIFACT_WORDS = /(?:小?工具|cli|命令行|脚本|服务|网站|网页|应用|程序|项目|模块|库|工具箱|api|命令行工具|小?程序|页面|组件|html|htm|前端|可视化|图表|看板|大屏|树图|思维导图|动画|小游戏|demo|示例|单页|web|svg|canvas|场景|画面|演示|互动效果)/i;
// 技术栈关键词
const STACK_HINTS = [
  { stack: 'go', re: /\bgo(?:lang)?\b|golang|高并发|高并发服务/i },
  { stack: 'rust', re: /\brust\b|\bcargo\b/i },
  { stack: 'python', re: /python|py\b|flask|django|fastapi|requests|pytest/i },
  // tree.js / d3 / echarts / 可视化 都归到 static-web（纯前端可直接打开）
  { stack: 'static-web', re: /静态网页|html|htm|前端页面|vue|react|static.?web|纯静态|tree\.?js|d3\.?js|echarts|可视化|图表|svg|canvas/i },
  { stack: 'node', re: /node(?:\.js)?|javascript|\bjs\b|express|koa|npm|cli|命令行/i },
];
// 产物形态
const SHAPE_HINTS = [
  { shape: 'cli', re: /cli|命令行|终端|console/i },
  { shape: 'web', re: /网站|网页|web|页面|前端|界面|html|htm|可视化|图表|看板|大屏|动画|svg|canvas|场景|画面|演示|互动效果|tree\.?js/i },
  { shape: 'api', re: /api|服务|接口|server|后端/i },
  { shape: 'script', re: /脚本|script/i },
];
// 复杂度抬升信号
const COMPLEX_HINTS = [
  { re: /并发|线程|协程|锁|race|high.?concurrency/i, add: 2 },
  { re: /数据库|db\b|sql|mongo|redis|存储|持久化/i, add: 1 },
  { re: /缓存|cache|分布式|消息队列|mq\b|kafka|集群/i, add: 1 },
  { re: /框架|framework|微服务|鉴权|oauth|登录|支付|websocket|实时/i, add: 1 },
  { re: /爬虫|crawler|抓取|渲染|图像|视频|音视频|ai\b|模型|ocr/i, add: 1 },
];
// 可执行包名（供能力预检 / 环境安装）
const PKG_HINTS = [
  { name: 'express', re: /express/i }, { name: 'axios', re: /axios/i },
  { name: 'requests', re: /requests/i }, { name: 'flask', re: /flask/i },
  { name: 'koa', re: /\bkoa\b/i }, { name: 'got', re: /\bgot\b/i },
];

function norm(text) { return String(text == null ? '' : text).trim(); }

/** 识别技术栈：命中第一个即返回；默认 node（CLI 场景最常见）。 */
function detectStack(text) {
  for (const h of STACK_HINTS) if (h.re.test(text)) return h.stack;
  return 'node';
}

function detectShape(text) {
  for (const h of SHAPE_HINTS) if (h.re.test(text)) return h.shape;
  return 'cli';
}

function detectPackages(text) {
  const out = [];
  for (const p of PKG_HINTS) if (p.re.test(text)) out.push(p.name);
  return [...new Set(out)];
}

/**
 * 复杂度粗评（1–5）：基础 1 + 信号加成，modify 额外计入（目标规模未知时按偏高 3 起）。
 * 原则：判不清偏高，宁可提示换模型。
 */
function estimateComplexity(text, op, opts = {}) {
  let c = op === 'modify' ? 2 : 1;
  for (const h of COMPLEX_HINTS) if (h.re.test(text)) c += h.add;
  // 多文件 / 多目标抬升
  const targetCount = (opts.targets || []).length;
  if (targetCount >= 4) c += 2;
  else if (targetCount >= 2) c += 1;
  // 需求文本很长（多约束）也抬升
  if (text.length > 160) c += 1;
  return Math.max(1, Math.min(5, c));
}

/** 从文本里抽「模块名 / 文件名」作为 modify 的目标提示。 */
function extractTargets(text) {
  const out = new Set();
  const fileRe = /[\w./-]+\.(?:js|ts|py|go|rs|vue|jsx|tsx|json)\b/gi;
  let m;
  while ((m = fileRe.exec(text))) out.add(m[0]);
  // 引号里的名字：给 X 加缓存 / 「天气工具」
  const quoted = /[「"'"'《]([^」"'"'》]{2,24})[」"'"'》]/g;
  while ((m = quoted.exec(text))) {
    const s = m[1].trim();
    if (s && !/^(做|写|加|改|个|一个)$/.test(s)) out.add(s);
  }
  return [...out].slice(0, 12);
}

/** 从文本里抽验收点（「要…」「必须…」「…不能变」），没有则给通用两条。 */
function extractAcceptance(text, op) {
  const out = [];
  const segs = String(text || '').split(/[，,；;。\n]/);
  for (const s of segs) {
    if (/^(?:要|必须|保证|要求|需要|不能|不得|尽量|支持)/.test(s.trim())) {
      out.push(s.trim().slice(0, 60));
    }
  }
  if (!out.length) {
    out.push(op === 'modify' ? '改动只落在相关文件' : '产物可直接运行');
    out.push('既有测试/新增测试全部通过');
  }
  return out.slice(0, 5);
}

/** 约束（「不改 X」「别动 Y」）。 */
function extractConstraints(text) {
  const out = [];
  const re = /(?:不(?:要|能|得|许)|别|禁止|保持)\s*([^，,。；;\n]{2,30})/g;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[0].trim().slice(0, 40));
  return out.slice(0, 4);
}

/**
 * 判定编码意图。非工作档 / 普通问答返回 null（老链路原样处理）。
 * @param {string} text 用户本轮输入
 * @param {string|object} [mode] 'work' 或 {mode}
 * @param {object} [opts] {target:{name,id,source}, targets:[], forceOp, now}
 * @returns {object|null} taskSpec
 */
function detect(text, mode, opts = {}) {
  const q = norm(text);
  const modeVal = typeof mode === 'string' ? mode : (mode && mode.mode);
  if (modeVal && modeVal !== 'work') return null;
  if (!q) return null;
  // 必须命中「编码动作 + 产物名词」，或显式 modify 动词（打开/继续上次/导入），
  // 否则视为普通问答，避免「解释一下这段代码」被误判成编码任务。
  const hasArtifact = ARTIFACT_WORDS.test(q);
  const explicitModify = /(?:打开|加载|继续上次|继续那个|导入)\s*\S+/.test(q) || /(?:修(?:复|一下|改)?|改一下|修改|优化|重构)\s*\S+/.test(q);
  const hasCreate = CREATE_WORDS.test(q) && hasArtifact;
  if (!hasCreate && !explicitModify) return null;

  const forced = opts.forceOp === 'create' || opts.forceOp === 'modify' ? opts.forceOp : null;
  let op = forced || (MODIFY_WORDS.test(q) && !/(?:帮我|请)?\s*(?:做|写|实现|新建|创建|生成一个)\s*(?:一?个)?/.test(q) ? 'modify' : 'create');
  // 提到具体项目名/路径但没明说造新的 → 按 modify 并让用户确认目标（设计 4.1）
  if (!forced && /(?:打开|加载|继续上次|导入|[A-Za-z]:[\\/])/.test(q)) op = 'modify';

  const targets = (opts.targets && opts.targets.length ? opts.targets : extractTargets(q));
  const stack = detectStack(q);
  const shape = detectShape(q);
  const spec = {
    op,
    target: op === 'modify' ? (opts.target || (targets.length ? { name: targets[0], source: 'unknown' } : null)) : null,
    goal: q.slice(0, 300),
    stack,
    shape,
    acceptance: extractAcceptance(q, op),
    constraints: extractConstraints(q),
    complexity: estimateComplexity(q, op, { targets }),
    packages: detectPackages(q),
    targets,
    rawText: q,
  };
  return spec;
}

/**
 * 信息不足合并追问（2–3 问一次性发出）。判不清默认 create，不强求用户回答才能进规划。
 * @returns {{needClarify:boolean, questions:string[], spec:object}}
 */
function clarify(spec, opts = {}) {
  const s = spec || {};
  const questions = [];
  if (!s.op) questions.push('这次是从零新建，还是改一个已有项目？');
  if (s.op === 'modify' && !(s.target && (s.target.id || s.target.name))) {
    questions.push('要改哪个项目？（可说名字，或给出本机目录路径）');
  }
  if (!s.stack || s.stack === 'node') {
    // node 是默认值，不追问，避免默认路径也要用户确认；真判不清由 complexity 偏高兜底。
  }
  return {
    needClarify: questions.length > 0,
    questions: questions.slice(0, 3),
    spec: s,
  };
}

module.exports = {
  detect, clarify, estimateComplexity, detectStack, detectShape,
  detectPackages, extractTargets, extractAcceptance, extractConstraints,
  CREATE_WORDS, MODIFY_WORDS, ARTIFACT_WORDS,
};
