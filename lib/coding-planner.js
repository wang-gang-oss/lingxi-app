'use strict';
/**
 * 任务规划器（批次 5 · 串闭环）
 * ---------------------------------------------------------------------------
 * 把任务单（taskSpec）拆成有序子任务数组，供编排器逐步执行并发 `task_plan` 帧。
 *
 * 设计要点（设计 4.2）：
 *   · plan(taskSpec, codeMap, opts) → [{id, goal, files, verify, dependsOn, kind}]
 *   · modify 路径：files 被约束在 existing-project.analyzeImpact() 给出的影响范围清单内，
 *     规划帧同时标注「新增文件」与「修改既有文件」；超范围的编辑由 file-edit 拒绝。
 *   · 自由度分流由 mode-router 的二维判定提供（pause/auto/preview），编排器据此决定是否暂停；
 *     本模块只产出 plan 与分流建议，不阻塞、不写 SSE（帧由编排器发）。
 *   · 纯逻辑、依赖注入，可单测。
 */

const DEFAULTS = { now: () => Date.now() };
function ctx(opts) { return { ...DEFAULTS, ...(opts || {}) }; }

/**
 * 影响范围约束：modify 时只保留在 allowedFiles 内的文件；没有影响范围时返回空数组
 * （表示「待澄清」，编排器据此发 impact_scope 并只问 1 问，不盲列文件）。
 */
function constrainFiles(files, impact) {
  const wanted = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f) : [];
  if (!impact) return { files: wanted.filter((f) => !f.startsWith('/') && !f.includes('..')), constrained: false };
  const allowed = Array.isArray(impact.files) ? impact.files : [];
  const kept = wanted.filter((f) => allowed.includes(f));
  return { files: kept, constrained: true, blocked: wanted.filter((f) => !allowed.includes(f)) };
}

/** 技术栈 → 静态检查方式（给 verify 字段用） */
function staticVerify(stack) {
  return stack === 'python' ? 'python -m py_compile'
    : stack === 'go' ? 'go vet ./...'
      : stack === 'rust' ? 'cargo check'
        : 'node --check';
}

/**
 * 生成子任务。
 * @param {object} spec 任务单（coding-intent.detect 产出）
 * @param {object|null} codeMap 代码地图（map() 结果，含 tree/files/entry）
 * @param {object} opts {impact:{files,symbols,risk}, freedom, now}
 * @returns {{tasks:Array, op, freedomDecided, note, impactScope}}
 */
function plan(spec, codeMap, opts = {}) {
  const c = ctx(opts);
  const s = spec || {};
  const op = s.op === 'modify' ? 'modify' : 'create';
  const stack = s.stack || 'node';
  const impact = opts.impact || null;
  const freedom = opts.freedom || 'plan';
  const tasks = [];
  const mk = (id, goal, files, verify, dependsOn, kind) => ({
    id, goal, files, verify, dependsOn: dependsOn || [], kind: kind || 'edit',
  });

  if (op === 'create') {
    tasks.push(mk('t1', '搭建项目骨架（package.json / 入口 / 测试骨架）',
      ['package.json'], staticVerify(stack), [], 'create'));
    tasks.push(mk('t2', `实现核心功能：${s.goal || '用户目标'}`,
      ['index.js', 'lib/core.js'], staticVerify(stack), ['t1'], 'edit'));
    tasks.push(mk('t3', '补齐单元与冒烟测试',
      ['test/core.test.js'], 'test', ['t2'], 'create'));
    tasks.push(mk('t4', '四层自测 + 失败自修复',
      [], 'verify', ['t3'], 'verify'));
  } else {
    // modify：files 受 analyzeImpact 约束
    let candidate = (s.targets || []).filter((t) => /\.(js|ts|py|go|rs|vue|jsx|tsx|json)$/i.test(t));
    if (!candidate.length && codeMap && Array.isArray(codeMap.entry)) candidate = codeMap.entry.slice();
    const cst = constrainFiles(candidate, impact);
    const files = cst.files;
    // 明确「新增」与「修改既有」：既有文件来自 codeMap.tree，其余视为新增
    const existing = new Set((codeMap && (codeMap.tree || (codeMap.files || []).map((f) => f.path))) || []);
    const toModify = files.filter((f) => existing.has(f));
    const toCreate = files.filter((f) => !existing.has(f));
    const scopeNote = cst.constrained
      ? (files.length ? `受控文件：${files.join('、')}` : '影响范围未定位，先澄清目标模块')
      : `影响范围未定位，先澄清目标模块（候选：${files.join('、') || '待根据代码地图定位'}）`;

    tasks.push(mk('t1', '加载已有项目 + 基线快照/基线测试（由编排器在前置门禁完成）',
      [], 'baseline', [], 'baseline'));
    tasks.push(mk('t2', `改动既有文件：${s.goal || '用户目标'}`,
      toModify, staticVerify(stack), ['t1'], 'edit'));
    if (toCreate.length) {
      tasks.push(mk('t3', '新增必要文件', toCreate, staticVerify(stack), ['t2'], 'create'));
    }
    tasks.push(mk('t4', '全量回归 + 四层自测 + 失败自修复（含回滚保护）',
      [], 'verify', [toCreate.length ? 't3' : 't2'], 'verify'));
    if (cst.blocked && cst.blocked.length) {
      tasks[tasks.length - 1] = {
        ...tasks[tasks.length - 1],
        note: `以下文件超出影响范围、已拒绝写入：${cst.blocked.join('、')}`,
      };
    }
    tasks[1].note = scopeNote;
  }

  const note = op === 'modify'
    ? '改旧路径：改动限定在影响范围内，改完跑全量回归与基线对比'
    : '从零路径：先出骨架，再实现核心与测试，最后四层自测';
  return {
    tasks,
    op,
    freedomDecided: freedom,
    note,
    impactScope: impact ? { files: impact.files || [], symbols: impact.symbols || [], risk: impact.risk || '' } : null,
    createdAt: c.now(),
  };
}

/** 自由度 → 规划阶段行为（与 mode-router 的 INTERSECTION 对齐，供编排器决定暂停点）。 */
function behaviorFor(freedom) {
  if (freedom === 'readonly') return { pauseAtPlan: true, sideEffects: false, shouldRun: false, label: '仅预览' };
  if (freedom === 'plan') return { pauseAtPlan: true, sideEffects: true, shouldRun: true, label: '先确认' };
  return { pauseAtPlan: false, sideEffects: true, shouldRun: true, label: '直接执行' };
}

/** 生成 task_plan SSE 帧数据。 */
function planFrame(planResult) {
  return {
    type: 'task_plan',
    op: planResult.op,
    tasks: planResult.tasks.map((t) => ({ ...t })),
    impactScope: planResult.impactScope,
    note: planResult.note,
  };
}

/** 生成 task_progress 帧数据。 */
function progressFrame(task, status, extra = {}) {
  return {
    type: 'task_progress',
    id: task && task.id,
    goal: task && task.goal,
    status: status || 'running',
    ...extra,
  };
}

module.exports = {
  plan, constrainFiles, behaviorFor, planFrame, progressFrame, staticVerify,
};
