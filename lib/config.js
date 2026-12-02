'use strict';
// 系统设置配置落盘（config.json），对应设计稿“系统设置”模块

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// 数据目录可配置：真实数据根由 dataRoot() 解析。
// 为避免「数据目录」改名后 config.json 自己找不到自己，用一个位于项目根、独立于数据目录的
// 指针文件 datadir.json 记录当前 dataDir（它不随数据目录一起迁移）。
const ROOT = path.join(__dirname, '..');
// 桌面壳（Electron）模式下项目目录在 asar 内只读，指针文件必须挪到可写的用户数据目录。
// 由 sidecar 通过 LINGXI_POINTER 指定；不设置时仍是项目根，行为与命令行启动完全一致。
const POINTER_PATH = process.env.LINGXI_POINTER
  ? path.resolve(process.env.LINGXI_POINTER)
  : path.join(ROOT, 'datadir.json');
// 默认数据目录：命令行模式下是 <项目>/data；桌面模式下由 sidecar 指向用户数据目录。
const DEFAULT_DATA = process.env.LINGXI_DEFAULT_DATA
  ? path.resolve(process.env.LINGXI_DEFAULT_DATA)
  : path.join(ROOT, 'data');

function pointerDir() {
  try {
    const p = JSON.parse(fs.readFileSync(POINTER_PATH, 'utf8'));
    if (p && typeof p.dataDir === 'string' && p.dataDir) return path.resolve(p.dataDir);
  } catch (_) {}
  return null;
}
// 数据根目录：优先读指针文件，否则回退默认 data 目录。所有 lib / server 的数据子路径都基于此派生。
function dataRoot() {
  return pointerDir() || DEFAULT_DATA;
}
// 迁移预览用的目录大小统计（与 server.js 的 dirSize 解耦，避免跨模块依赖）
function dirSizeLocal(dir) {
  let total = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      try { total += e.isDirectory() ? dirSizeLocal(f) : fs.statSync(f).size; } catch (_) {}
    }
  } catch (_) {}
  return total;
}

const CONFIG_PATH = path.join(dataRoot(), 'config.json');

// RAG 参数的合法区间：前端可随意输入，落盘与生效前一律钳制到区间内，
// 避免把 chunkSize 填成 5 或 topK 填成 500 直接把检索拖垮。
const RAG_LIMITS = {
  chunkSize: { min: 200, max: 2000 },
  overlap: { min: 0, max: 400 },
  topK: { min: 1, max: 12 },
};

function clampInt(v, fallback, { min, max }) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/* 内容安全白名单：前端可能传数组，也可能传「逗号 / 换行分隔」的一段文本。
 * 每条短语限长、去掉控制字符，避免一条超长词条把整条规则层关掉。 */
function normWhitelist(v) {
  const parts = Array.isArray(v)
    ? v
    : typeof v === 'string' ? v.split(/[,，\n\r;；]+/) : [];
  const out = [];
  const seen = new Set();
  for (const raw of parts) {
    const s = String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    if (s.length < 2 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 50) break;
  }
  return out;
}

/* —— 外观主题 —— */
const THEME_MODES = ['light', 'dark', 'auto'];

function normTheme(v) {
  return THEME_MODES.includes(v) ? v : DEFAULTS.theme;
}
// 时间统一成 HH:MM（补零），非法输入回落到默认值，避免 "7:5" 这种值传到前端算错
function normTime(v, fallback) {
  if (typeof v !== 'string') return fallback;
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(v.trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return fallback;
  return String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0');
}
function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
/*
 * 把「用户选的模式」解析成「此刻真正该用哪套配色」。
 * 前端 app.js 里有一份等价实现（浏览器没法 require 服务端模块），
 * 两处规则必须一致：浅色时段按 [start, end) 左闭右开，且支持跨午夜
 * （例如把浅色时段设成 20:00–06:00 也成立）。
 */
function resolveTheme(theme, lightStart, lightEnd, now) {
  const mode = normTheme(theme);
  if (mode !== 'auto') return mode;
  const d = now instanceof Date ? now : new Date();
  const cur = d.getHours() * 60 + d.getMinutes();
  const a = toMinutes(normTime(lightStart, DEFAULTS.themeLightStart));
  const b = toMinutes(normTime(lightEnd, DEFAULTS.themeLightEnd));
  const inLight = a <= b ? cur >= a && cur < b : cur >= a || cur < b;
  return inLight ? 'light' : 'dark';
}

/* —— 账户信息（左下角显示） ——
 * 本产品是本地离线工具，没有账号体系，所以这里的「用户」不是登录来的，
 * 而是「本机账户 + 用户自定义」：首启取系统账户名作初值（用户一眼能认出是自己），
 * 之后可在系统设置里改成真名或岗位。昵称、角色、头像三者只影响界面显示，
 * 不参与任何鉴权，删掉 config.json 也不会丢数据。
 */
const LABEL_MAX = 24;   // 昵称/角色最大字数：再长会把侧边栏底部撑成两行、挤掉头像
function normLabel(v, fallback, max) {
  if (typeof v !== 'string') return fallback;
  // 去掉控制字符与零宽字符：否则多行内容或不可见字符会把单行标签排坏
  const s = v
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;
  return s.slice(0, max || LABEL_MAX);
}
// 系统账户名：取不到时返回空串，由调用方兜底（容器/精简系统里 userInfo 可能抛错）
function systemUserName() {
  try {
    const u = os.userInfo();
    return normLabel((u && u.username) || '', '');
  } catch (_) {
    return '';
  }
}
// 头像文字：昵称第一个字符。中文取首字，英文名首字母转大写，
// 用 Array.from 而非 [0]，否则 emoji 昵称会被截成半个代理对显示成方块。
function initialOf(name) {
  const s = normLabel(name, '');
  if (!s) return '·';
  const ch = Array.from(s)[0];
  return /[a-zA-Z]/.test(ch) ? ch.toUpperCase() : ch;
}

const DEFAULTS = {
  offline: false,          // 离线优先：true 时完全不调用云端 API（数据不出本机）
  dataDir: DEFAULT_DATA,
  defaultModel: '内置兜底',
  /*
   * 外观主题。三种取值：
   *   light —— 浅色（内容区白底，外壳深色。这是本产品最初的形态）
   *   dark  —— 深色（内容区翻深，外壳保持深色基座）
   *   auto  —— 按时间自动：themeLightStart ~ themeLightEnd 之间用浅色，其余用深色
   * 存在 config.json 而不是 localStorage，是因为桌面壳每次启动端口随机，
   * localStorage 的 origin 会变，主题设置会"自己忘掉"。
   */
  theme: 'light',
  themeLightStart: '07:00',
  themeLightEnd: '18:30',
  // 左下角账户显示。空串 = 未自定义，effective() 回退到系统账户名 / 默认角色
  userName: '',
  userRole: '',
  userAvatar: '',       // 预留位：当前用「昵称首字 + 自动配色」，留字段便于日后换真实头像图片
  // 自定义智能体人设：一段追加到 system prompt 的指令（例：「你是精通法律的助手，回答引用法条」）。
  // 空串 = 用默认人设。限长防止把上下文塞爆。
  persona: '',
  allowCloudApi: false,    // 与 cloud.enabled 是同一个开关，以 cloud.enabled 为准（此处仅兜底）
  kbGroup: '全部',
  rerank: false,           // 二阶段精排（本地模型对候选重新打分；CPU 环境较慢，默认关闭）
  ragThreshold: 0.4,      // 知识库相关性门槛：检索最高分低于此值视为「未搜到相关内容」，问答不编造
  // 知识库切分 / 检索参数（设置页可调，改完只对「新导入」或「重建索引」的文档生效）
  ragChunkSize: 600,      // 单个片段的目标字数：越大上下文越完整，但检索粒度越粗
  ragOverlap: 80,         // 相邻片段的重叠字数：防止关键句被切断在块边界
  ragTopK: 4,             // 每次问答最多注入几个片段：越大信息越全，但更慢、更易跑题
  // 知识库向量化模型：留空表示自动挑选（bge-m3 → nomic-embed-text → mxbai → bge-large-zh）。
  // 指定后若该模型被删除，会自动回退到自动挑选，不会让索引链路直接断掉。
  embedModel: '',
  // 首启兜底下载：记录用户点过「稍后下载」的模型名，避免每次启动都弹窗打扰
  embedPromptDismissed: '',
  // 简单问题免检索：算术 / 常识类问题直接作答，不联网、不查知识库
  // （这类问题检索不但没用，搜回来的无关网页还会把答案带偏）
  smartSkip: true,
  // 自动调用 MCP 工具：问答时若已配置启用的 MCP 服务，允许模型自动选择并调用工具
  toolsAuto: true,
  /*
   * Agent 模式：用模型原生 tool_calls 跑「规划 → 调工具 → 看结果 → 再决定」的循环，
   * 而不是先让模型吐一段 JSON 选工具再一次性作答。
   * 关掉它 = 回退到旧的 JSON 规划器（模型不支持 tools 时也会自动回退）。
   */
  agentMode: true,
  agentMaxSteps: 6,     // 一轮回答最多几轮「模型思考 + 可能调工具」
  agentNumCtx: 8192,    // Agent 模式的上下文窗口（旧链路仍是 4096，分开配避免互相拖累）
  /*
   * 动作通道：
   *   text   模型输出一行 `CALL 工具名 {...}`，由我们解析执行。
   *          任何 completion 模型都能用，本地小模型上最稳（实测 gemma3:4b 3/3 命中、单步 4~7s）。
   *   native 走 Ollama 原生 tools 参数。规范但对模型要求高，本地 7B 实测不触发、单步 135s+。
   */
  agentChannel: 'text',
  /*
   * 模型深度思考（thinking）。带该能力的模型会先输出一大段「思考链」再给答案：
   * 本机纯 CPU 实测 qwen3.5:9b 会连吐 200+ 片段、150 秒都出不来正式答案，
   * 因为思考链把 num_predict 预算吃光了。默认关闭以保证可用。
   * 开启后：推理模型的思考链会显示在「推理过程」里，但速度会显著变慢。
   * 注意：Agent 自身的决策轨迹（判断/调工具/看结果）与此项无关，始终可见。
   */
  agentThinking: false,
  /*
   * 深度思考档位（对齐豆包的「深度思考 / R1」开关）：
   *   off    —— 关闭模型思考链，最快（默认；本机 CPU 上思考链会吃光生成预算）
   *   normal —— 开启模型自带思考链，显示「推理过程」，速度明显变慢
   *   deep   —— 开启思考链并放宽生成预算，适合难题；CPU 上可能要等 1~3 分钟
   * 该值优先于旧的 agentThinking 布尔（保留后者仅为兼容老配置）：
   * thinkingLevel !== 'off' 等价于 agentThinking=true。
   */
  thinkingLevel: 'off',
  /*
   * 快速通道：分诊已经明确判定「该查知识库」时，跳过 Agent 的规划轮。
   *
   * 规划轮本身要跑一次完整生成（只为输出一行 CALL），在 CPU 上实测约 7 秒；
   * 而分诊规则对「文档/手册/流程/制度」这类问题的判断已经足够准，没必要让模型
   * 再确认一遍。开启后：直接检索 → 资料进上下文 → 一次性生成答案。
   *
   * 关闭它 = 每轮都由模型自己决定要不要调工具（更灵活，但慢 7 秒左右）。
   */
  fastPath: true,
  /*
   * 快速模式：本地问答强制走一个轻量小模型（默认自动挑选本机最小的对话模型，
   * 如 qwen2.5:1.5b；也可用 fastModel 指定）。
   * 目的：在内存紧张 / 纯 CPU 的机器上，4B+ 模型会被换页、解码掉到 2~3 tok/s；
   * 1~2B 小模型能常驻、单 token 计算量小，本地问答快 5~10 倍。
   * 只影响本地问答（/api/chat 的本地分支）；云端模型、文档生成不受影响。
   */
  fastMode: false,
  // 快速模式锁定的本地模型名；空 = 自动挑本机最小的 chat 模型
  fastModel: '',
  /*
   * 作答长度约束（字）。CPU 上生成速度约 5 字/秒，答案每多 100 字就多等 20 秒。
   * 设成 0 = 不加约束，让模型自己决定长短。
   */
  answerMaxChars: 280,
  /*
   * 历史答案复用（按时效分级）。
   * 强时效问题（今天 / 最新 / 天气 / 股价 / 第几名 …）一律重新检索；
   * 其余问题重复提问时，优先从当前会话、再跨会话复用已有答案，
   * 既让同一问题回答稳定，也省掉一次模型调用和一次联网。
   * 用户点回答上的「重新查询」会带 forceFresh 强制跳过复用。
   */
  answerReuse: true,
  answerReuseCrossConv: true,  // 是否允许跨会话找答案
  answerReuseMaxAgeDays: 0,    // 答案有效期（天）；0 = 不限
  answerReuseSimilarity: 0.82, // 同会话近似问法匹配阈值；跨会话只认完全一致
  /*
   * 内容安全（独立规则层）：本机正则判定，不上传问题、不调用外部审核服务。
   *   前置检查 —— 命中就不进推理、不联网、不耗 token；
   *   输出审核 —— 生成完成后整段检查，命中整体替换答案与落库内容。
   * 白名单用于放行被误伤的正常问法，命中其中一个短语即整条放行。
   * 三项开关都可在「系统设置 → 内容安全」里单独关掉。
   */
  safetyEnabled: true,
  safetyCheckInput: true,
  safetyCheckOutput: true,
  safetyWhitelist: [],
  // 联网搜索（问答页「联网」开关 / 设置页同名开关，同一真相源）
  web: {
    // 默认开启：对齐豆包 / AnythingLLM 的「开箱即用」体验——装机后直接能查实时信息，
    // 不必先进设置页打开开关。灵犀走公开搜索页、无需 API Key，默认开启不增加依赖。
    // 真正要不要联网仍由分诊决定（闲聊/算术/知识库命中不联网），离线优先是硬闸。
    enabled: true,        // 关闭时完全不发起外网检索
    topN: 4,              // 每次最多采用几条网页结果
  },
  // 文档生成优先云端：已废弃（并入文档页「撰写模型」下拉）。
  // 保留字段只为读老配置：load() 会把 genCloud === false 迁移成「指定本地模型」，
  // 然后把这里落成 true，迁移只发生一次。
  genCloud: true,
  // 云端模型接入（模型管理页可编辑；key 仅存本机，接口不回传明文）
  // cloud 是「主模型」的镜像，保留给老接口/自检；真正的清单在 cloudModels。
  cloud: {
    baseUrl: '',
    apiKey: '',
    model: '',
    enabled: false,
  },
  /*
   * 云端模型清单：一条 = 一套完整接入信息（服务商 + key + 模型名）。
   * 之所以是列表而不是单条：实际使用中往往同时接了几家（DeepSeek 写文档、百炼跑问答、
   * 硅基流动跑轻量任务），不同任务该用不同模型；只有一个槽位时每次都得来回改配置。
   */
  cloudModels: [],
  /*
   * 默认使用的模型（问答页 / 文档生成页各自记一份，互不干扰）：
   *   ''                → 自动（问答本地优先、云端兜底；文档云端优先、本地兜底）
   *   'local:模型名'    → 指定本机 Ollama 模型
   *   'cloud:条目id'    → 指定云端模型清单里的某一条
   */
  chatModel: '',
  genModel: '',
  /*
   * 关闭主窗口时的行为（仅桌面壳生效）：
   *   'tray'  —— 收进托盘继续后台运行（默认，保索引/下载不中断）
   *   'quit'  —— 直接退出应用并关闭后端服务（退出前会先优雅停机）
   */
  closeAction: 'tray',
  // 桌面悬浮球：关闭主窗口后留在桌面右下角的动态活动图标（类豆包悬浮球），默认开
  floatyEnabled: true,
};

// 角色默认文案：中性描述「这是本机账户」，不假装是职位，用户可自行改成岗位
const DEFAULTS_USER_ROLE = '本地账户';

/* —— 云端模型清单 ——
 * 每条是一套完整的 OpenAI 兼容接入信息。key 只留在本机，任何接口都不回传明文。
 * 一致性约束：cloudModels[0] 会镜像到 cloud.baseUrl/model/apiKey，
 * 让「设置页开关、自检、cloud.resolve() 无参调用」这些老路径不用改也能继续工作。
 */
const CLOUD_NAME_MAX = 20;

function newCloudId() {
  return 'cm_' + crypto.randomBytes(4).toString('hex');
}
// 服务商简称：从域名取，「https://api.deepseek.com/v1」→「deepseek」
// 只是给没填名称的条目一个能认的默认值，用户可以随时改。
function hostLabel(url) {
  try {
    return new URL(String(url)).host.replace(/^api\./, '').replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}
function normCloudModel(m) {
  if (!m || typeof m !== 'object') return null;
  const baseUrl = typeof m.baseUrl === 'string' ? m.baseUrl.trim().replace(/\/+$/, '') : '';
  // Key 里的空格/换行是复制粘贴最常见的坑：服务端不报错但鉴权必挂，保存前统一去掉
  const apiKey = typeof m.apiKey === 'string' ? m.apiKey.replace(/\s+/g, '') : '';
  const model = typeof m.model === 'string' ? m.model.trim() : '';
  // 三项全空视为「空条目」直接丢弃：列表里不该出现点不动的空卡片
  if (!baseUrl && !apiKey && !model) return null;
  return {
    id: typeof m.id === 'string' && m.id ? m.id : newCloudId(),
    name: (normLabel(m.name, '') || hostLabel(baseUrl) || model || '云端模型').slice(0, CLOUD_NAME_MAX),
    baseUrl,
    apiKey,
    model,
    // enabled 缺省视为启用：用户刚填完就看到「已保存但未启用」会以为没生效
    enabled: m.enabled !== false,
  };
}
function normCloudList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const one = normCloudModel(raw);
    if (!one) continue;
    // id 重复会让「选中哪条」变得不可预测，后出现的直接换新 id
    if (seen.has(one.id)) one.id = newCloudId();
    seen.add(one.id);
    out.push(one);
  }
  return out;
}
// 老配置迁移：只有一个 cloud.{baseUrl,apiKey,model} 时，包成清单里的第一条
function migrateLegacyCloud(cloud) {
  if (!cloud || (!cloud.baseUrl && !cloud.apiKey)) return [];
  const one = normCloudModel({
    id: 'cm_legacy',
    name: hostLabel(cloud.baseUrl) || cloud.model || '云端模型',
    baseUrl: cloud.baseUrl,
    apiKey: cloud.apiKey,
    model: cloud.model,
    // 单模型时代的 cloud.enabled 是「总开关」，迁移时不拿它决定条目启用状态，
    // 否则用户只是没开总开关，条目却显示成禁用，容易误判成配置丢了
    enabled: true,
  });
  return one ? [one] : [];
}
// 模型选择 ref：「cloud:<id>」/「local:<模型名>」/ 空 = 自动
function normModelRef(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim().slice(0, 80);
  if (!s) return '';
  if (/^(cloud|local):.+/.test(s)) return s;
  return '';
}

function readRaw() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  } catch {
    return {};
  }
}

// 归一化：把「系统设置 → 允许云端 API 增强」和「模型管理 → 启用云端 API」合并成一个开关。
// cloud.enabled 是唯一真相源，load() 出来的 allowCloudApi 永远与它一致，
// 避免两处开关各说各话、看起来「点了没反应」。
function load() {
  const raw = readRaw();
  const cloudRaw = { ...DEFAULTS.cloud, ...(raw.cloud || {}) };
  // 清单优先；清单为空但有老的单条配置时，就地迁移（不写盘，下次 save 时固化）
  let cloudModels = normCloudList(raw.cloudModels);
  if (!cloudModels.length) cloudModels = migrateLegacyCloud(cloudRaw);
  // 主模型镜像回 cloud.*：老代码只认这三个字段，不镜像会出现「列表里有、流程里却不认」
  const primary = cloudModels[0] || null;
  const cloud = primary
    ? { ...cloudRaw, baseUrl: primary.baseUrl, apiKey: primary.apiKey, model: primary.model }
    : cloudRaw;
  let allowCloudApi;
  if (typeof cloud.enabled === 'boolean') {
    allowCloudApi = cloud.enabled;
  } else if (typeof raw.allowCloudApi === 'boolean') {
    // 老配置只有 allowCloudApi，迁移到 cloud.enabled
    allowCloudApi = raw.allowCloudApi;
    cloud.enabled = allowCloudApi;
  } else {
    allowCloudApi = DEFAULTS.allowCloudApi;
    cloud.enabled = DEFAULTS.cloud.enabled;
  }
  // 联网搜索：兼容老配置里可能出现的顶层 webEnabled
  const web = { ...DEFAULTS.web, ...(raw.web || {}) };
  if (typeof raw.webEnabled === 'boolean') web.enabled = raw.webEnabled;
  if (typeof web.enabled !== 'boolean') web.enabled = DEFAULTS.web.enabled;
  /*
   * 深度思考档位迁移：老配置只有 agentThinking 布尔，没有 thinkingLevel。
   * DEFAULTS 会把 thinkingLevel 补成 'off'，若不在这里折算，老用户开了思考也会失效。
   * 只在 raw 明确没带 thinkingLevel 时迁移；新配置一律以 thinkingLevel 为准。
   */
  let thinkingLevel = raw.thinkingLevel;
  if (thinkingLevel !== 'off' && thinkingLevel !== 'normal' && thinkingLevel !== 'deep') {
    thinkingLevel = raw.agentThinking === true ? 'normal' : DEFAULTS.thinkingLevel;
  }
  /*
   * 老开关「文档生成优先云端」（genCloud）已并入文档页的「撰写模型」下拉，设置页不再有这一行。
   * 当年关掉它的用户，这里迁移成「指定本地模型」——行为一模一样（文档一律本地），
   * 但状态从此在文档页看得见、也能改回来，而不是藏在一个没人记得的布尔值里。
   * 迁移后把 genCloud 落为 true，避免用户之后把文档模型改回「自动」又被反复迁回本地。
   */
  let genModel = normModelRef(raw.genModel);
  if (!genModel && raw.genCloud === false) {
    const dm = String(raw.defaultModel || DEFAULTS.defaultModel || '').trim();
    // 没有默认模型时无从指定，只能停在「自动」（此时本地会自动挑一个）
    if (dm) genModel = 'local:' + dm;
  }
  return {
    ...DEFAULTS,
    ...raw,
    cloud,
    cloudModels,
    web,
    allowCloudApi,
    thinkingLevel,
    chatModel: normModelRef(raw.chatModel),
    genModel,
    genCloud: true,
    // 白名单兼容早期的「一段逗号分隔文本」写法，读出来统一是数组
    safetyWhitelist: normWhitelist(raw.safetyWhitelist),
  };
}

// 合并式保存：只覆盖传入的键，未传的保留原值（cloud / web 子对象也做深合并）
function save(patch) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const cur = load();
  const p = patch || {};
  const next = { ...cur, ...p };
  const nextCloud = { ...cur.cloud, ...(p.cloud || {}) };
  // 云端模型清单按「整体替换」处理：管理页每次提交的都是完整列表，逐条 merge 反而会让删除失效。
  // 密钥从不回传前端，所以条目里传空 key 表示「不修改」，按 id 从旧值补回来。
  let nextModels;
  if (p.cloudModels !== undefined) {
    const prevById = new Map((cur.cloudModels || []).map((m) => [m.id, m]));
    nextModels = normCloudList(p.cloudModels).map((m) => {
      const prev = prevById.get(m.id);
      return { ...m, apiKey: m.apiKey || (prev ? prev.apiKey : '') };
    });
  } else {
    nextModels = cur.cloudModels || [];
  }
  // 老的「单条云端配置」接口仍可用：patch 作用到清单第一条上
  if (
    p.cloud &&
    nextModels.length &&
    (p.cloud.baseUrl !== undefined || p.cloud.apiKey !== undefined || p.cloud.model !== undefined)
  ) {
    const [first, ...rest] = nextModels;
    nextModels = [
      {
        ...first,
        baseUrl:
          p.cloud.baseUrl !== undefined
            ? String(p.cloud.baseUrl || '').trim().replace(/\/+$/, '')
            : first.baseUrl,
        apiKey: p.cloud.apiKey ? String(p.cloud.apiKey).trim() : first.apiKey,
        model: p.cloud.model !== undefined ? String(p.cloud.model || '').trim() : first.model,
      },
      ...rest,
    ];
  }
  next.cloudModels = nextModels;
  // 主模型镜像：保证 cloud.* 永远等于清单第一条，两套读法不会各说各话
  const primary = nextModels[0] || null;
  nextCloud.baseUrl = primary ? primary.baseUrl : '';
  nextCloud.apiKey = primary ? primary.apiKey : '';
  nextCloud.model = primary ? primary.model : '';
  // 任一入口写入云端开关，都同步到同一个真相源 cloud.enabled
  if (typeof p.cloudEnabled === 'boolean') nextCloud.enabled = p.cloudEnabled;
  if (typeof p.allowCloudApi === 'boolean') nextCloud.enabled = p.allowCloudApi;
  if (typeof nextCloud.enabled !== 'boolean') nextCloud.enabled = false;
  next.cloud = nextCloud;
  next.allowCloudApi = nextCloud.enabled;
  // 联网开关同理：顶层 webEnabled 与 web.enabled 互为同一真相源
  const nextWeb = { ...cur.web, ...(p.web || {}) };
  if (typeof p.webEnabled === 'boolean') nextWeb.enabled = p.webEnabled;
  if (typeof nextWeb.enabled !== 'boolean') nextWeb.enabled = false;
  next.web = nextWeb;
  // RAG 参数落盘前先钳制，让配置文件里的值就是真正生效的值（effective() 再兜一层）
  if (p.ragChunkSize !== undefined) next.ragChunkSize = clampInt(p.ragChunkSize, cur.ragChunkSize, RAG_LIMITS.chunkSize);
  if (p.ragOverlap !== undefined) next.ragOverlap = clampInt(p.ragOverlap, cur.ragOverlap, RAG_LIMITS.overlap);
  if (p.ragTopK !== undefined) next.ragTopK = clampInt(p.ragTopK, cur.ragTopK, RAG_LIMITS.topK);
  // 重叠不超过块长一半（与 effective() 保持同一规则）
  if (typeof next.ragChunkSize === 'number' && typeof next.ragOverlap === 'number') {
    next.ragOverlap = Math.min(next.ragOverlap, Math.floor(next.ragChunkSize / 2));
  }
  // Agent 参数同样先钳制再落盘，免得配置文件里出现 999 步这种值
  if (p.agentMode !== undefined) next.agentMode = p.agentMode !== false;
  if (p.agentMaxSteps !== undefined) next.agentMaxSteps = clampInt(p.agentMaxSteps, cur.agentMaxSteps, { min: 2, max: 10 });
  if (p.agentNumCtx !== undefined) next.agentNumCtx = clampInt(p.agentNumCtx, cur.agentNumCtx, { min: 2048, max: 32768 });
  if (p.agentChannel !== undefined) next.agentChannel = p.agentChannel === 'native' ? 'native' : 'text';
  // 深度思考档位：只认 off/normal/deep 三值；同时兼容旧的 agentThinking 布尔
  if (p.thinkingLevel !== undefined) {
    next.thinkingLevel = ['off', 'normal', 'deep'].includes(p.thinkingLevel) ? p.thinkingLevel : 'off';
  } else if (p.agentThinking !== undefined) {
    next.thinkingLevel = p.agentThinking === true ? 'normal' : 'off';
  }
  if (p.fastPath !== undefined) next.fastPath = p.fastPath !== false;
  // 快速模式：布尔开关；锁定的模型名若是合法 ref 就保留，否则回落自动
  if (p.fastMode !== undefined) next.fastMode = p.fastMode === true;
  if (p.fastModel !== undefined) next.fastModel = normModelRef(p.fastModel);
  if (p.answerMaxChars !== undefined) next.answerMaxChars = clampInt(p.answerMaxChars, cur.answerMaxChars, { min: 0, max: 1200 });
  // 历史答案复用：两个布尔开关 + 有效期 / 相似度钳制，避免脏值把复用链路拖垮
  if (p.answerReuse !== undefined) next.answerReuse = p.answerReuse !== false;
  if (p.answerReuseCrossConv !== undefined) next.answerReuseCrossConv = p.answerReuseCrossConv !== false;
  if (p.answerReuseMaxAgeDays !== undefined) {
    next.answerReuseMaxAgeDays = clampInt(p.answerReuseMaxAgeDays, cur.answerReuseMaxAgeDays, { min: 0, max: 3650 });
  }
  if (p.answerReuseSimilarity !== undefined) {
    const v = Number(p.answerReuseSimilarity);
    next.answerReuseSimilarity = Number.isFinite(v) ? Math.min(1, Math.max(0.5, v)) : cur.answerReuseSimilarity;
  }
  // 内容安全：三个布尔开关 + 白名单归一化（字符串/数组都收）
  if (p.safetyEnabled !== undefined) next.safetyEnabled = p.safetyEnabled !== false;
  if (p.safetyCheckInput !== undefined) next.safetyCheckInput = p.safetyCheckInput !== false;
  if (p.safetyCheckOutput !== undefined) next.safetyCheckOutput = p.safetyCheckOutput !== false;
  if (p.safetyWhitelist !== undefined) next.safetyWhitelist = normWhitelist(p.safetyWhitelist);
  // 外观：非法值不落盘，避免配置里留下 style="…" 这类脏数据
  if (p.theme !== undefined) next.theme = normTheme(p.theme);
  if (p.themeLightStart !== undefined) next.themeLightStart = normTime(p.themeLightStart, cur.themeLightStart);
  if (p.themeLightEnd !== undefined) next.themeLightEnd = normTime(p.themeLightEnd, cur.themeLightEnd);
  // 账户：允许传空串表示「清空自定义、回到系统账户名」，因此这里不能用 fallback 兜住
  if (p.userName !== undefined) next.userName = normLabel(p.userName, '');
  if (p.userRole !== undefined) next.userRole = normLabel(p.userRole, '');
  // 人设指令：保留换行（多行人设），去掉控制字符，限长 2000 字
  if (p.persona !== undefined) {
    next.persona = String(p.persona || '')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
      .slice(0, 2000);
  }
  // 模型选择：非法 ref 一律回落「自动」，避免配置里留下指向不存在模型的死值
  if (p.chatModel !== undefined) next.chatModel = normModelRef(p.chatModel);
  if (p.genModel !== undefined) next.genModel = normModelRef(p.genModel);
  delete next.cloudEnabled;
  delete next.webEnabled;
  delete next.effective;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return load();
}

// 实际生效状态：设置页与问答链路都读这里，保证「看到的」就是「真正用的」
function effective() {
  const c = load();
  const offline = c.offline === true;
  // 昵称只解析一次，下面 userName / userInitial 共用，避免两处表达式不一致
  const userName = resolveUserName(c);
  const cloudEnabled = c.cloud.enabled === true;
  const cloudBlockReason = offline ? 'offline' : !cloudEnabled ? 'disabled' : '';
  const webEnabled = c.web.enabled === true;
  // 离线优先 = 数据不出本机 → 联网搜索同样被阻断（否则「离线」名不副实）。
  // 注意 webBlocked 只表示「被策略阻断」，开关是否打开看 webEnabled，两者别混用。
  const webBlocked = offline;
  // RAG 三参数统一在这里钳制：设置页展示的、问答实际用的，都是这一份值
  const ragChunkSize = clampInt(c.ragChunkSize, DEFAULTS.ragChunkSize, RAG_LIMITS.chunkSize);
  // 重叠不能超过块长的一半，否则相邻块会大面积重复，检索得分虚高
  const ragOverlap = Math.min(
    clampInt(c.ragOverlap, DEFAULTS.ragOverlap, RAG_LIMITS.overlap),
    Math.floor(ragChunkSize / 2)
  );
  const ragTopK = clampInt(c.ragTopK, DEFAULTS.ragTopK, RAG_LIMITS.topK);
  return {
    offline,
    rerank: c.rerank === true,
    ragThreshold: typeof c.ragThreshold === 'number' ? c.ragThreshold : DEFAULTS.ragThreshold,
    ragChunkSize,
    ragOverlap,
    ragTopK,
    // 空字符串 = 自动挑选；非空但本机没有该模型时，ollama 层会自动回退
    embedModel: typeof c.embedModel === 'string' ? c.embedModel : '',
    smartSkip: c.smartSkip !== false,
    toolsAuto: c.toolsAuto !== false,
    agentMode: c.agentMode !== false,
    // 步数 2~10：1 步等于没循环，10 步以上小模型只会反复查同一件事
    agentMaxSteps: clampInt(c.agentMaxSteps, DEFAULTS.agentMaxSteps, { min: 2, max: 10 }),
    // 上下文 2048~32768：低于 2048 装不下一次工具结果，高于 32768 本地机器扛不住
    agentNumCtx: clampInt(c.agentNumCtx, DEFAULTS.agentNumCtx, { min: 2048, max: 32768 }),
    agentChannel: c.agentChannel === 'native' ? 'native' : 'text',
    // 深度思考档位：off/normal/deep；老配置只有 agentThinking 时按其布尔值折算
    thinkingLevel: ['off', 'normal', 'deep'].includes(c.thinkingLevel)
      ? c.thinkingLevel
      : (c.agentThinking === true ? 'normal' : 'off'),
    // 兼容字段：由 thinkingLevel 推导，问答链路二选一读取均可
    agentThinking: (['off', 'normal', 'deep'].includes(c.thinkingLevel)
      ? c.thinkingLevel !== 'off'
      : c.agentThinking === true),
    fastPath: c.fastPath !== false,
    // 快速模式：本地问答切小模型（仅问答本地分支生效，不影响云端与文档生成）
    fastMode: c.fastMode === true,
    fastModel: typeof c.fastModel === 'string' ? c.fastModel : '',
    answerMaxChars: clampInt(c.answerMaxChars, DEFAULTS.answerMaxChars, { min: 0, max: 1200 }),
    // 历史答案复用（按时效分级）：设置页开关与问答链路读的是同一份 effective
    answerReuse: c.answerReuse !== false,
    answerReuseCrossConv: c.answerReuseCrossConv !== false,
    answerReuseMaxAgeDays: clampInt(c.answerReuseMaxAgeDays, DEFAULTS.answerReuseMaxAgeDays, { min: 0, max: 3650 }),
    answerReuseSimilarity: Math.min(1, Math.max(0.5, Number(c.answerReuseSimilarity) || DEFAULTS.answerReuseSimilarity)),
    // 内容安全：设置页与问答链路读同一份 effective，避免「开关点了没生效」
    safetyEnabled: c.safetyEnabled !== false,
    safetyCheckInput: c.safetyCheckInput !== false,
    safetyCheckOutput: c.safetyCheckOutput !== false,
    safetyWhitelist: normWhitelist(c.safetyWhitelist),
    defaultModel: c.defaultModel,
    // 两处各自的模型选择（'' = 自动）；保存的是 ref 字符串，解析在调用方做。
    // 文档要不要走云端只看 genModel（下拉），不再有独立的 genCloud 开关。
    chatModel: normModelRef(c.chatModel),
    genModel: normModelRef(c.genModel),
    // 云端条目数与「有可用条目」分开给：前者用于列表提示，后者用于「能不能真的发请求」
    cloudModelCount: (c.cloudModels || []).length,
    cloudEnabled,
    allowCloudApi: c.allowCloudApi,
    cloudBlocked: !!cloudBlockReason,
    cloudBlockReason,
    webEnabled,
    webBlocked,
    webBlockReason: webBlocked ? 'offline' : '',
    webUsable: webEnabled && !webBlocked,
    webTopN: typeof c.web.topN === 'number' ? c.web.topN : DEFAULTS.web.topN,
    // 外观：theme 是用户选的模式（可能 auto），resolved 是此刻真正生效的配色
    theme: normTheme(c.theme),
    themeLightStart: normTime(c.themeLightStart, DEFAULTS.themeLightStart),
    themeLightEnd: normTime(c.themeLightEnd, DEFAULTS.themeLightEnd),
    themeResolved: resolveTheme(c.theme, c.themeLightStart, c.themeLightEnd),
    // 账户显示：昵称优先级 = 用户自定义 > 系统账户名 > 中性兜底。
    // 三层兜底是为了「任何时候左下角都不会出现空白块」——尤其在取不到系统名的容器环境。
    userName,
    userRole: normLabel(c.userRole, '') || DEFAULTS_USER_ROLE,
    userAvatar: typeof c.userAvatar === 'string' ? c.userAvatar : '',
    persona: typeof c.persona === 'string' ? c.persona.slice(0, 2000) : '',
    userInitial: initialOf(userName),
    // 设置页据此区分「当前是系统账户名」还是「用户自己填的」，决定输入框留空还是填值
    userNameCustom: !!normLabel(c.userName, ''),
    userRoleCustom: !!normLabel(c.userRole, ''),
    // 关闭主窗口行为：归一化为 'tray' | 'quit'，其它值（含误写）一律回落托盘，避免误退出
    closeAction: c.closeAction === 'quit' ? 'quit' : 'tray',
    // 桌面悬浮球开关（仅桌面壳读取）
    floatyEnabled: c.floatyEnabled !== false,
  };
}

// 昵称解析：用户自定义 > 系统账户名 > 中性兜底。
// 三层是为了「任何时候左下角都不会出现空白块」——容器环境里取不到系统名也不会空。
function resolveUserName(c) {
  return normLabel(c && c.userName, '') || systemUserName() || '本机用户';
}

// 供 lib/kb.js 直接取用的切分/检索参数（已钳制），避免各处重复读 effective()
function rag() {
  const e = effective();
  return { chunkSize: e.ragChunkSize, overlap: e.ragOverlap, topK: e.ragTopK };
}

// 迁移数据目录：把当前 dataRoot 下的全部内容复制到 target，并写入指针文件。
// dryRun=true 时只返回将要移动的文件清单与总大小，供前端「改目录时提示迁移」确认。
function setDataDir(target, opts = {}) {
  const dryRun = !!opts.dryRun;
  if (typeof target !== 'string' || !target.trim()) {
    return { ok: false, error: '数据目录路径不能为空' };
  }
  const to = path.resolve(target.trim());
  const from = dataRoot();
  if (to === from) return { ok: false, error: '新目录与当前目录相同' };
  const parent = path.dirname(to);
  if (!fs.existsSync(parent)) return { ok: false, error: '目标目录的上级目录不存在：' + parent };
  let existing = [];
  if (fs.existsSync(to)) {
    try { existing = fs.readdirSync(to).filter((n) => n !== '.' && n !== '..'); } catch (_) {}
    if (existing.length) return { ok: false, error: '目标目录已存在且非空，请选择空目录或新建目录' };
  }
  const entries = [];
  let totalBytes = 0;
  if (fs.existsSync(from)) {
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.name === '.' || e.name === '..') continue;
      const fp = path.join(from, e.name);
      let size = 0;
      try { size = e.isDirectory() ? dirSizeLocal(fp) : fs.statSync(fp).size; } catch (_) {}
      totalBytes += size;
      entries.push({ name: e.name, type: e.isDirectory() ? 'dir' : 'file', size });
    }
  }
  const plan = { from, to, count: entries.length, totalBytes, entries };
  if (dryRun) return { ok: true, dryRun: true, plan };
  try {
    fs.mkdirSync(to, { recursive: true });
    if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
    // 更新复制过去的 config.json 里的 dataDir 字段，使其指向新目录
    const cfgAtTarget = path.join(to, 'config.json');
    let merged = {};
    try { merged = JSON.parse(fs.readFileSync(cfgAtTarget, 'utf8')); } catch (_) {}
    merged.dataDir = to;
    fs.writeFileSync(cfgAtTarget, JSON.stringify(merged, null, 2), 'utf8');
    // 写入根指针，让后续所有进程都认新目录
    fs.writeFileSync(POINTER_PATH, JSON.stringify({ dataDir: to }, null, 2), 'utf8');
    return { ok: true, plan, restartRequired: true, message: '数据已迁移到新目录，重启服务后生效（旧目录已保留为备份）' };
  } catch (e) {
    return { ok: false, error: '迁移失败：' + e.message };
  }
}

module.exports = {
  load, save, effective, rag, DEFAULTS, RAG_LIMITS, CONFIG_PATH, dataRoot, setDataDir, ROOT, POINTER_PATH,
  THEME_MODES, resolveTheme, normTheme, normTime,
  systemUserName, initialOf, normLabel, normWhitelist, DEFAULTS_USER_ROLE,
  // 云端模型清单：server 侧增删改与 cloud.js 解析都走这几个，避免各自实现一套归一化
  normCloudModel, normCloudList, newCloudId, hostLabel, normModelRef, CLOUD_NAME_MAX,
};
