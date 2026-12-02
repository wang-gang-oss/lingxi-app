'use strict';
/**
 * 二维权限闸门：权限档位(mode) × 执行自由度(freedom)
 * ---------------------------------------------------------------------------
 * 这是灵犀编码/改造能力的「立规矩」层，服务端硬判定，前端与模型都改不动。
 *
 * 两个正交维度（别和 Agent/Plan/Ask 混淆，详见主方案「一B」与「附录 A」）：
 *   · mode（权限档位，决定「能不能」）：chat 只答 / work 干活 / upgrade 改自己
 *   · freedom（执行自由度，决定「要不要先问」）：auto 直跑 / plan 先确认 / readonly 只预览
 *
 * 硬约束：
 *   1. 前端传来的 mode/freedom 只是「意图声明」，能力一律由本模块的矩阵决定；
 *   2. 只收紧不提权——freedom 只能在 mode 允许范围内做减法，readonly 无副作用；
 *   3. upgrade 档位禁用 auto，服务端强制回退 plan；
 *   4. 路径硬闸——work 档位所有读写路径解析后必须落在 workspaceRoot 内，
 *      写操作额外排除灵犀自身目录（server.js / lib / electron / scripts / package.json …）；
 *   5. 每次工具调用都过 assertAllowed() 二次校验，不只在会话开头判一次；
 *   6. 拒绝即审计——通过 setAuditSink 注入的回调写 fallback-stats（本模块不直接碰文件，便于单测）。
 *
 * 本模块只做判定，不执行工具、不写响应帧；SSE 帧与接线由 server.js 负责。
 */

const path = require('path');
const cfg = require('./config');

// ---------------------------------------------------------------------------
// 常量与矩阵（服务端硬编码，前端改不动）
// ---------------------------------------------------------------------------

const MODES = ['chat', 'work', 'upgrade'];
const FREEDOMS = ['auto', 'plan', 'readonly'];
const DEFAULT_MODE = 'chat';
const DEFAULT_FREEDOM = 'plan';

// 维度一 · 权限档位能力矩阵。P0 阶段 upgrade 不挂任何写/执行工具。
const MODE_MATRIX = {
  chat: {
    label: '聊天', desc: '纯文字回答，不写文件、不跑命令、不改配置',
    caps: { read: false, write: false, shell: false, selfModify: false },
  },
  work: {
    label: '工作', desc: '读写项目文件、跑命令与测试、生成文档与编码',
    caps: { read: true, write: true, shell: true, selfModify: false },
  },
  upgrade: {
    label: '自我升级', desc: '改造灵犀自身（P0 仅预览，暂不开放写入）',
    caps: { read: false, write: false, shell: false, selfModify: false },
  },
};

// 维度二 · 执行自由度（只作用于 work 档位的产物链路）。
const FREEDOM_MATRIX = {
  auto: { label: '直接执行', desc: '规划后直接执行、落盘，不中途等确认', sideEffects: true, pauseAtPlan: false },
  plan: { label: '先确认', desc: '先出计划，等你确认后再继续（默认）', sideEffects: true, pauseAtPlan: true },
  readonly: { label: '仅预览', desc: '只出计划与 Diff 预览，不落盘、不装环境、不跑写命令', sideEffects: false, pauseAtPlan: true },
};

// 二维交集矩阵：最终 sideEffects 与各阶段行为。
const INTERSECTION = {
  chat: { auto: 'qa', plan: 'qa', readonly: 'qa' },
  work: { auto: 'run', plan: 'pause', readonly: 'preview' },
  upgrade: { auto: 'plan_forced', plan: 'plan_forced', readonly: 'preview' },
};

// 工具 → 所需能力位。未登记的工具默认视为「无副作用读」，但调用方应用具名工具。
const TOOL_CAPS = {
  'codebase.map': 'read', 'codebase.read': 'read', 'codebase.search': 'read', 'codebase.symbols': 'read',
  'project.tree': 'read', 'project.get': 'read', 'project.list': 'read',
  'file.edit': 'write', 'file.insert': 'write', 'file.create': 'write', 'file.delete': 'write', 'file.rename': 'write',
  'shell.run': 'shell', 'test.run': 'shell',
  'env.install': 'write', 'env.uninstall': 'write',
  // 读旧项目（批次 4）：导入/回滚写副本→write；加载/基线/影响范围只读→read。
  // readonly 下 import/rollback 被硬拦，load/baseline 可读。
  'existing.import': 'write', 'existing.rollback': 'write',
  'existing.load': 'read', 'existing.baseline': 'read', 'existing.impact': 'read',
  // GUI 驱动（批次 3B）：只读类观屏映射 read，物理写操作映射 write，
  // 这样 readonly 下 click/type/hotkey 会被 assertAllowed 硬拦，形成纵深防御。
  'gui.shot': 'read', 'gui.screenshot': 'read', 'gui.windows': 'read', 'gui.elements': 'read',
  'gui.find': 'read', 'gui.foreground': 'read', 'gui.match': 'read',
  'gui.click': 'write', 'gui.type': 'write', 'gui.hotkey': 'write', 'gui.activate': 'write',
  'self.modify': 'selfModify',
};

// 灵犀自身敏感路径（相对项目根）——写操作一律拒绝，防止用编码能力反向改写闸门本身。
const SELF_PATHS = [
  'server.js', 'app.js', 'index.html', 'styles.css', 'package.json',
  'lib', 'electron', 'scripts', 'build', 'release',
];

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function normMode(m) { return MODES.includes(m) ? m : DEFAULT_MODE; }
function normFreedom(f) { return FREEDOMS.includes(f) ? f : DEFAULT_FREEDOM; }

const _lower = process.platform === 'win32' ? (s) => String(s).toLowerCase() : (s) => String(s);
function isInside(child, parent) {
  if (!child || !parent) return false;
  const c = _lower(path.resolve(child));
  const p = _lower(path.resolve(parent));
  return c === p || c.startsWith(p + path.sep);
}

/** 计算某项目的代码工作区根；projectId 为空时返回 coding 根（此时不应放行任何具体读写）。 */
function workspaceRootFor(projectId) {
  const base = path.join(cfg.dataRoot(), 'coding');
  return projectId ? path.join(base, String(projectId), 'workspace') : base;
}

/** 判断目标路径是否命中灵犀自身敏感目录/文件。 */
function isSelfPath(targetPath) {
  if (!targetPath) return false;
  const abs = _lower(path.resolve(targetPath));
  const root = _lower(path.resolve(path.join(__dirname, '..')));
  return SELF_PATHS.some((rel) => {
    const p = _lower(path.resolve(root, rel));
    return abs === p || abs.startsWith(p + path.sep);
  });
}

// ---------------------------------------------------------------------------
// 审计（注入式，本模块不直接写文件）
// ---------------------------------------------------------------------------

let auditSink = null;
function setAuditSink(fn) { auditSink = typeof fn === 'function' ? fn : null; }
function audit(event) {
  if (auditSink) { try { auditSink(event); } catch (_) {} }
}

// ---------------------------------------------------------------------------
// 主接口
// ---------------------------------------------------------------------------

/**
 * 解析一次请求的二维能力判定。
 * @param {{mode?:string, freedom?:string}} input 前端声明（仅意图，不作授权依据）
 * @param {string} [projectId] 当前编码项目 id，用于确定 workspaceRoot
 * @returns {{mode,freedom,effectiveFreedom,allowed,workspaceRoot,behavior,downgraded,reason,note}}
 */
function parse(input, projectId) {
  const rawMode = normMode(input && input.mode);
  const rawFreedom = normFreedom(input && input.freedom);

  // upgrade + auto → 服务端强制回退 plan，且记录被降权
  let freedom = rawFreedom;
  let downgraded = false;
  let downgradeNote = '';
  if (rawMode === 'upgrade' && rawFreedom === 'auto') {
    freedom = 'plan';
    downgraded = true;
    downgradeNote = '（自我升级档位禁用「直接执行」，已改为先确认）';
  }

  const modeCaps = MODE_MATRIX[rawMode].caps;
  const freedomRule = FREEDOM_MATRIX[freedom];
  // 只有 work 档位才挂读写/执行工具；readonly 抹掉一切副作用。
  const sideEffects = rawMode === 'work' && freedomRule.sideEffects;
  const allowed = {
    read: modeCaps.read,
    write: modeCaps.write && sideEffects,
    shell: modeCaps.shell && sideEffects,
    selfModify: modeCaps.selfModify, // P0 恒 false
    sideEffects,
  };

  const behavior = INTERSECTION[rawMode][freedom];
  const note = buildNote(rawMode, freedom, behavior) + downgradeNote;

  return {
    mode: rawMode,
    freedom: rawFreedom,
    effectiveFreedom: freedom,
    allowed,
    workspaceRoot: workspaceRootFor(projectId),
    behavior,
    downgraded,
    reason: downgraded ? 'upgrade+auto 非法组合，已降级为 plan' : '',
    note,
  };
}

function buildNote(mode, freedom, behavior) {
  const m = MODE_MATRIX[mode].label;
  const f = FREEDOM_MATRIX[freedom].label;
  if (behavior === 'qa') return `${m}档位 · 纯文字回答，不写文件、不跑命令`;
  if (behavior === 'preview') return `${m}档位 · 仅预览：只出计划与 Diff，不落盘、不装环境`;
  if (behavior === 'plan_forced') return `${m}档位 · 改造需先确认，在副本上改并跑全量测试`;
  if (behavior === 'pause') return `${m}档位 · 先出计划，确认后继续：可读写项目、跑测试`;
  return `${m}档位 · ${f}：规划后直接执行，事后可看 Diff 回滚`;
}

/**
 * 每次工具调用前的二次校验（纵深防御）。
 * @param {object} verdict parse() 的返回值
 * @param {string} toolName 具名工具（见 TOOL_CAPS）
 * @param {string} [targetPath] 目标路径，传入则做路径硬闸
 * @returns {{allowed:boolean, reason:string}}
 */
function assertAllowed(verdict, toolName, targetPath) {
  const cap = TOOL_CAPS[toolName] || 'read'; // 未登记工具按无副作用读处理
  const v = verdict || parse(null, null);

  if (!v.allowed[cap]) {
    const reason = rejectReason(v, cap);
    audit({ type: 'mode_block', mode: v.mode, freedom: v.effectiveFreedom, tool: toolName, reason });
    return { allowed: false, reason };
  }

  // 路径硬闸：读写/执行工具给了路径就必须落在 workspaceRoot 内。
  if (targetPath && (cap === 'read' || cap === 'write' || cap === 'shell')) {
    // 写操作先判自身目录——这是最具体的违规，先报它，避免被宽泛的「路径越界」掩盖原因。
    // （自身目录本就在 workspace 外，若先判越界，用户看不到「不许改灵犀自己」这个关键点。）
    if (cap === 'write' && isSelfPath(targetPath)) {
      const reason = `拒绝写入灵犀自身文件：${targetPath}`;
      audit({ type: 'mode_block', mode: v.mode, freedom: v.effectiveFreedom, tool: toolName, reason });
      return { allowed: false, reason };
    }
    if (!isInside(targetPath, v.workspaceRoot)) {
      const reason = `路径越界：${targetPath} 不在项目工作区 ${v.workspaceRoot} 内`;
      audit({ type: 'mode_block', mode: v.mode, freedom: v.effectiveFreedom, tool: toolName, reason });
      return { allowed: false, reason };
    }
  }

  return { allowed: true, reason: '' };
}

function rejectReason(v, cap) {
  if (v.effectiveFreedom === 'readonly' && (cap === 'write' || cap === 'shell')) {
    return `「仅预览」模式禁止${cap === 'write' ? '写入' : '执行命令'}（无副作用）`;
  }
  if (cap === 'selfModify') return '自我改造能力在 P0 阶段未开放';
  if (cap === 'write' || cap === 'shell') return `${v.mode} 档位不允许${cap === 'write' ? '写文件' : '跑命令'}`;
  return `${v.mode} 档位不允许${cap === 'read' ? '读项目文件' : '该操作'}`;
}

/** 供 SSE `mode` 帧使用。 */
function modeFrame(verdict) {
  return {
    type: 'mode',
    mode: verdict.mode,
    freedom: verdict.effectiveFreedom,
    declaredFreedom: verdict.freedom,
    allowed: verdict.allowed,
    behavior: verdict.behavior,
    downgraded: verdict.downgraded,
    note: verdict.note,
  };
}

/** 供 GET /api/modes 使用，返回双切换器渲染所需的全部元数据。 */
function definitions() {
  return {
    modes: MODES.map((id) => ({ id, label: MODE_MATRIX[id].label, desc: MODE_MATRIX[id].desc, caps: { ...MODE_MATRIX[id].caps } })),
    freedoms: FREEDOMS.map((id) => ({ id, ...FREEDOM_MATRIX[id] })),
    matrixByMode: JSON.parse(JSON.stringify(MODE_MATRIX)),
    matrixByFreedom: JSON.parse(JSON.stringify(FREEDOM_MATRIX)),
    intersection: JSON.parse(JSON.stringify(INTERSECTION)),
    defaults: { mode: DEFAULT_MODE, freedom: DEFAULT_FREEDOM },
    rules: [
      '模式与自由度是两个正交维度，取交集取更严，自由度只能收紧不能提权',
      '仅预览(readonly)不产生任何副作用：不落盘、不装环境、不跑写命令',
      '自我升级档位禁用直接执行(auto)，强制改为先确认',
      '工作档位所有路径必须在项目工作区内，写操作不得触碰灵犀自身文件',
    ],
  };
}

module.exports = {
  MODES, FREEDOMS, DEFAULT_MODE, DEFAULT_FREEDOM,
  MODE_MATRIX, FREEDOM_MATRIX, INTERSECTION, TOOL_CAPS,
  parse, assertAllowed, modeFrame, definitions,
  workspaceRootFor, isInside, isSelfPath,
  setAuditSink,
};
