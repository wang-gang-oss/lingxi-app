'use strict';
/**
 * 编码 Agent 闭环编排器（批次 5 · P1 串闭环）—— 本批次的中枢
 * ---------------------------------------------------------------------------
 * 把 intent / planner / verifier / agent-state / 两道门禁 / 编码执行器 / 自修复
 * 按设计 4.1.1 的门禁顺序串成一轮可断点续跑的编码任务：
 *
 *   freedom 分流 → (modify) load_existing → capability_check → plan →[确认]→
 *   env_setup → coding → test →[失败]自修复×≤3 → done
 *
 * 硬约束（全部服务端判定，前端与模型绕不过）：
 *   · 每道门禁失败即整轮终止并落 blocked 状态，不往下走；
 *   · readonly 到 plan 即终态（preview_done）：只产计划 + Diff 预览，磁盘零变化；
 *   · plan 档规划后暂停，须带 confirmToken/已确认状态才继续；
 *   · 每次落盘前 mode-router.assertAllowed('file.edit', 目标路径) 二次校验；
 *   · modify 的编辑路径受 analyzeImpact 影响范围约束；
 *   · 测试必须真跑过才可标记 done；modify 回归修不回 → 自动回滚到基线快照。
 *
 * 依赖注入（opts.deps）：所有底座模块可替换，单测/E2E 用假实现，不真跑 Ollama/安装。
 * 本模块不直接写 SSE、不 require server；通过 emit(frame) 回调输出帧。
 */

const path = require('path');
const fs = require('fs');
const cfg = require('./config');

const codingIntent = require('./coding-intent');
const codingPlanner = require('./coding-planner');
const codingCoder = require('./coding-coder-model'); // 模型优先 + 确定性兜底（修复答非所问）
const verifier = require('./verifier');
const agentState = require('./agent-state');
const modeRouter = require('./mode-router');
// 一次性确认令牌用内存表（进程重启即失效，符合「一次性」语义）；单测可注入。
const confirmTokens = new Map();

function nowTs() { return Date.now(); }

/** 默认依赖：真实模块。E2E/单测可整体或部分替换。 */
function defaultDeps() {
  return {
    modeRouter,
    intent: codingIntent,
    planner: codingPlanner,
    coder: codingCoder,
    verifier,
    state: agentState,
    modelCapability: require('./model-capability'),
    envSetup: require('./env-setup'),
    existingProject: require('./existing-project'),
    fileEdit: require('./file-edit'),
    codebase: require('./codebase'),
    sandbox: require('./shell-sandbox'),
    workspace: require('./coding-workspace'),
    fs, path, dataRootFn: () => cfg.dataRoot(),
    now: nowTs,
  };
}

// ---------------------------------------------------------------------------
// 确认令牌：需求确认 / 计划确认两道闸门的「继续执行」凭据。
// phase: 'requirement'（需求确认后规划）| 'plan'（计划确认后编码），缺省 'plan' 兼容旧链路。
// ---------------------------------------------------------------------------
function issueConfirm(projectId, taskId, opts = {}) {
  const d = (opts && opts.deps) || {};
  const now = d.now || nowTs;
  const store = opts && opts.tokenStore ? opts.tokenStore : confirmTokens;
  const token = 'cf_' + now().toString(36) + Math.random().toString(36).slice(2, 10);
  const key = String(projectId);
  const prev = Array.isArray(store.get(key)) ? store.get(key) : [];
  const phase = opts.phase || 'plan';
  const expiresAt = now() + (opts.ttlMs || 10 * 60 * 1000);
  prev.push({ token, taskId: String(taskId || ''), phase, expiresAt, used: false });
  store.set(key, prev.slice(-10));
  return { token, projectId, taskId, phase, expiresAt };
}
function consumeConfirm(projectId, token, opts = {}) {
  const d = (opts && opts.deps) || {};
  const now = d.now || nowTs;
  const store = opts && opts.tokenStore ? opts.tokenStore : confirmTokens;
  const key = String(projectId);
  const list = store.get(key) || [];
  const hit = list.find((x) => x.token === token && !x.used);
  if (!hit) return { ok: false, reason: '确认令牌无效或已使用' };
  if (hit.expiresAt < now()) return { ok: false, reason: '确认令牌已过期' };
  // 指定 phase 时只消费对应阶段的令牌；未指定则兼容旧链路（任意令牌）
  if (opts.phase && hit.phase && hit.phase !== opts.phase) {
    return { ok: false, reason: `确认令牌阶段不匹配（需要 ${opts.phase}）` };
  }
  hit.used = true;
  store.set(key, list);
  return { ok: true, taskId: hit.taskId, phase: hit.phase || 'plan' };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function safeText(v) { return String(v == null ? '' : v); }

function diffsPreview(coderResult, deps, workspace) {
  // readonly：用 file-edit.makeDiff 生成「如果落盘会怎样」的预览，不写盘。
  const previews = [];
  for (const ed of (coderResult && coderResult.edits) || []) {
    const rel = ed.path || ed.from || '';
    let before = '';
    if (ed.op === 'edit' || ed.op === 'insert' || ed.op === 'delete') {
      try { before = deps.fs.readFileSync(deps.path.join(workspace, rel), 'utf8'); } catch (_) { before = ''; }
    }
    let after = before;
    if (ed.op === 'create') after = ed.content || '';
    else if (ed.op === 'edit') after = before.replace(ed.old || '', ed.new || '');
    else if (ed.op === 'insert') {
      const lines = before.split('\n'); lines.splice(Math.max(0, (Number(ed.line) || 1) - 1), 0, String(ed.text || '')); after = lines.join('\n');
    } else if (ed.op === 'delete') after = '';
    previews.push({ op: ed.op, path: rel, diff: deps.fileEdit.makeDiff(rel, before, after) });
  }
  return previews;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
/**
 * 运行一轮编码（或从 agent-state 断点续跑）。
 * @param {object} opts {
 *   projectId, spec, verdict, freedom, modelRef, workspace,
 *   emit(frame), isStopped(), confirmToken, resume,
 *   deps, tokenStore, confirmPlan  // confirmPlan:()=>Promise<bool> plan 档确认钩子（可选）
 * }
 * @returns {Promise<{ok, status, reason, state, blocked?, needConfirm?, token?}>}
 */
async function run(opts = {}) {
  const deps = { ...defaultDeps(), ...(opts.deps || {}) };
  const emit = typeof opts.emit === 'function' ? opts.emit : () => {};
  const isStopped = typeof opts.isStopped === 'function' ? opts.isStopped : () => false;
  const projectId = String(opts.projectId || '');
  const workspace = opts.workspace || (deps.workspace && deps.workspace.workspaceOf ? deps.workspace.workspaceOf(projectId) : '');
  const freedom = opts.freedom || (opts.verdict && opts.verdict.effectiveFreedom) || 'plan';
  const behavior = deps.planner.behaviorFor(freedom);
  // 模型驱动生成：server 注入真实模型调用函数；coder 收到后按需求生成真实代码，
  // 无模型/失败时 coder 内部回退到贴合需求的确定性模板。旧注入 coder 会忽略此字段。
  const coderOpts = { generateText: opts.generateText };
  let state = null;

  const halt = async (status, reason, blockReason) => {
    if (blockReason) state = deps.state.block(projectId, blockReason, { reason }, { fs: deps.fs, path: deps.path, dataRootFn: deps.dataRootFn, now: deps.now })
      || state;
    return { ok: false, status, reason, state, blocked: !!blockReason };
  };

  // ---- 断点续跑：从 state 恢复 ----
  if (opts.resume) {
    state = deps.state.read(projectId, stateOpts(deps));
    if (!state) return { ok: false, status: 'blocked', reason: '没有可续跑的状态', state: null };
    if (state.status === 'done' || state.status === 'preview_done') {
      return { ok: true, status: state.status, reason: '已完成，无需续跑', state };
    }
    state = deps.state.resume(projectId, stateOpts(deps)) || state;
  } else {
    state = deps.state.create({
      projectId, taskId: opts.taskId, op: (opts.spec && opts.spec.op) || 'create',
      mode: (opts.verdict && opts.verdict.mode) || 'work',
      freedom, target: opts.spec && opts.spec.target,
      modelId: opts.modelRef || '', taskSpec: opts.spec,
      ...stateOpts(deps),
    });
  }

  const spec = opts.spec || (state && state.taskSpec);
  if (!spec) return halt('blocked', '缺少任务单（taskSpec）', 'load');
  if (isStopped()) return halt('paused', '用户叫停', 'interrupted');

  // ---- stage: intent（需求澄清：可合并追问，但不阻断；判不清按 create 继续）----
  if (!deps.state.isDone(projectId, 'intent', stateOpts(deps))) {
    const cl = deps.intent.clarify(spec, {});
    emit({ type: 'task_spec', op: spec.op, goal: spec.goal, stack: spec.stack, shape: spec.shape,
      acceptance: spec.acceptance, complexity: spec.complexity, questions: cl.questions,
      note: cl.needClarify ? '信息不足，已合并追问（按最佳判断继续）' : '' });
    deps.state.completeStage(projectId, 'intent', { taskSpec: spec }, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // ---- 需求确认闸门（stepwise 渐进模式）----
  // 独立于 intent 块之外：首轮 intent 已完成，用户确认后 resume 时必须仍能消费令牌。
  // 用 state.requirementConfirmed 标记已确认，避免重复暂停；用 phase 区分于 plan 确认。
  if (opts.stepwise && behavior.pauseAtPlan && freedom !== 'readonly'
      && !(deps.state.read(projectId, stateOpts(deps)) || state).requirementConfirmed) {
    const reqConfirmed = (opts.confirmToken && consumeConfirm(projectId, opts.confirmToken, { deps, tokenStore: opts.tokenStore, phase: 'requirement' }).ok)
      || (typeof opts.confirmPlan === 'function' && await opts.confirmPlan())
      || opts.assumeConfirmed === true;
    if (!reqConfirmed) {
      const ticket = issueConfirm(projectId, state.taskId, { deps, tokenStore: opts.tokenStore, phase: 'requirement' });
      state = deps.state.pause(projectId, stateOpts(deps)) || state;
      emit({ type: 'task_progress', status: 'paused', needConfirm: true, phase: 'requirement',
        confirmToken: ticket.token, step: { current: 0, total: 0 },
        note: '需求已梳理完成，请确认后再规划任务' });
      return { ok: true, status: 'paused', reason: '等待需求确认', state, needConfirm: true, phase: 'requirement', token: ticket.token };
    }
    state = deps.state.record(projectId, 'requirementConfirmed', true, stateOpts(deps)) || state;
    deps.state.resume(projectId, stateOpts(deps));
  }

  // ---- stage: load_existing（仅 modify）----
  if (spec.op === 'modify' && state.stages.includes('load_existing')
      && !deps.state.isDone(projectId, 'load_existing', stateOpts(deps))) {
    const load = await safeExistingLoad(deps, projectId, spec, workspace, opts, emit);
    if (!load.ok) return halt('blocked', load.reason, 'load');
    deps.state.completeStage(projectId, 'load_existing', { loadResult: load.result }, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // ---- stage: capability_check（能力预检硬停）----
  if (!deps.state.isDone(projectId, 'capability_check', stateOpts(deps))) {
    const cap = await safeCapability(deps, spec, opts);
    emit({ type: 'capability_check', pass: cap.pass, reason: cap.reason || '',
      suggestModels: cap.suggestModels || [], checks: cap.checks || {} });
    if (!cap.pass) {
      const sug = (cap.suggestModels || []).map((m) => m.label || m.id).join('、');
      emit({ type: 'delta', text: `\n\n⛔ 能力预检未通过：${cap.reason}${sug ? `。建议切换模型：${sug}` : ''}。未生成任何代码。` });
      return halt('blocked', cap.reason, 'capability');
    }
    deps.state.completeStage(projectId, 'capability_check', { capabilityCheck: { pass: true, checkedAt: deps.now() } }, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // ---- stage: plan（规划 + 自由度分流）----
  let planResult = state.plan;
  if (!deps.state.isDone(projectId, 'plan', stateOpts(deps))) {
    const impact = (spec.op === 'modify' && state.loadResult)
      ? deps.existingProject.analyzeImpact({}, projectId, spec) : null;
    if (impact) emit({ type: 'impact_scope', files: impact.files, symbols: impact.symbols, risk: impact.risk });
    planResult = deps.planner.plan(spec, state.loadResult && state.loadResult.codeMap, { impact, freedom });
    emit(deps.planner.planFrame(planResult));
    deps.state.completeStage(projectId, 'plan', { plan: planResult.tasks }, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // readonly：规划即终点——只出计划 + Diff 预览，零落盘
  if (freedom === 'readonly') {
    const coderResult = await (opts.coder || deps.coder).generate(spec, { workspace, deps, ...coderOpts });
    const previews = diffsPreview(coderResult, deps, workspace);
    emit({ type: 'code_edit', diff: previews.map((p) => p.diff).join('\n'), reversible: true, previewOnly: true,
      edits: previews.map((p) => ({ op: p.op, path: p.path })) });
    state = deps.state.previewDone(projectId, { previewDiff: previews }, stateOpts(deps));
    emit({ type: 'done', status: 'preview_done', note: '仅预览：未落盘、未安装、未执行写命令' });
    return { ok: true, status: 'preview_done', reason: '', state, previews };
  }

  // plan：规划后暂停，须确认令牌（或 confirmPlan 钩子）才继续
  if (freedom === 'plan') {
    let confirmed = false;
    if (opts.confirmToken) {
      // stepwise 模式用 phase 精确匹配 plan 令牌（需求确认令牌已在上一闸门消费）；
      // 旧链路不传 phase，保持兼容任意令牌。
      const r = consumeConfirm(projectId, opts.confirmToken, {
        deps, tokenStore: opts.tokenStore, ...(opts.stepwise ? { phase: 'plan' } : {}),
      });
      confirmed = r.ok;
    }
    else if (typeof opts.confirmPlan === 'function') confirmed = await opts.confirmPlan();
    else if (opts.assumeConfirmed) confirmed = true;
    if (!confirmed) {
      const ticket = issueConfirm(projectId, state.taskId, { deps, tokenStore: opts.tokenStore, phase: 'plan' });
      state = deps.state.pause(projectId, stateOpts(deps)) || state;
      emit({ type: 'task_progress', status: 'paused', needConfirm: true, phase: 'plan', confirmToken: ticket.token,
        step: { current: 0, total: (planResult.tasks || []).length },
        note: opts.stepwise
          ? `任务计划已生成（共 ${(planResult.tasks || []).length} 步），确认后逐个执行`
          : '计划已生成，请确认后继续（可用返回的 confirmToken 续跑）' });
      return { ok: true, status: 'paused', reason: '等待计划确认', state, needConfirm: true, phase: 'plan', token: ticket.token };
    }
    state = deps.state.resume(projectId, stateOpts(deps)) || state;
  }

  // ---- stage: env_setup（规划确认之后、编码之前；默认自动装 + 护栏）----
  if (!deps.state.isDone(projectId, 'env_setup', stateOpts(deps))) {
    const envOK = await safeEnvSetup(deps, projectId, spec, workspace, opts, emit);
    if (!envOK.ok) {
      emit({ type: 'env_fail', reason: envOK.reason });
      return halt('blocked', envOK.reason, 'env');
    }
    deps.state.completeStage(projectId, 'env_setup', { envPlan: envOK.plan, envStatus: 'ready' }, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // ---- stepwise 渐进模式：逐个任务 编码→测试→下一个，全程可见 ----
  // 与下方旧链路互斥。工作档默认开启（由 server 注入 stepwise:true）。
  if (opts.stepwise) {
    return await runStepwise({
      deps, emit, isStopped, projectId, workspace, spec, freedom, behavior,
      opts, state, planTasks: (state.plan || (planResult && planResult.tasks) || []),
      halt, stateOpts: stateOpts(deps), coderOpts,
    });
  }

  // ---- stage: coding（逐任务生成编辑 + 二次校验 + 原子落盘）----
  const allEdits = [];
  if (!deps.state.isDone(projectId, 'coding', stateOpts(deps))) {
    const tasks = (state.plan || planResult.tasks || []).filter((t) => t.kind === 'edit' || t.kind === 'create');
    const coder = opts.coder || deps.coder;
    const gen = await coder.generate(spec, { workspace, tasks, deps, ...coderOpts });
    if (!gen || !gen.ok) return halt('blocked', (gen && gen.reason) || '编码生成失败', 'test');
    // verdict 必须是 parse() 的完整结果（含 allowed/workspaceRoot）；调用方给了残缺对象时在此补齐。
    const baseVerdict = (opts.verdict && opts.verdict.allowed)
      ? opts.verdict
      : deps.modeRouter.parse({
        mode: (opts.verdict && opts.verdict.mode) || 'work',
        freedom,
      }, projectId);
    // workspace 是本轮任务目录（server 侧由 codingWorkspace.workspaceOf 解析，必在 dataRoot 内），
    // 用它作为路径硬闸锚点，避免 parse() 的默认锚点与本轮实际目录不一致。
    const verdict = { ...baseVerdict, workspaceRoot: workspace };
    for (const ed of gen.edits || []) {
      if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
      const target = deps.path.join(workspace, ed.path || ed.from || '');
      const gate = deps.modeRouter.assertAllowed(verdict, 'file.edit', target);
      if (!gate.allowed) {
        emit({ type: 'mode', blocked: true, reason: gate.reason });
        return halt('blocked', gate.reason, 'load');
      }
      // modify 影响范围：超出范围的写入拒绝
      if (spec.op === 'modify' && state.loadResult && state.loadResult.impactScope) {
        const allowedFiles = state.loadResult.impactScope.files || [];
        if (!allowedFiles.includes(ed.path || ed.from)) {
          emit({ type: 'task_progress', status: 'blocked', note: `文件超出影响范围：${ed.path}` });
          continue;
        }
      }
      const applied = deps.fileEdit.apply(workspace, [ed]);
      if (!applied.ok) return halt('blocked', `落盘失败：${applied.reason}`, 'test');
      allEdits.push({ op: ed.op, path: ed.path || ed.from });
      state = deps.state.record(projectId, 'edits', { op: ed.op, path: ed.path || ed.from }, stateOpts(deps)) || state;
      emit({ type: 'code_edit', edits: applied.applied, diff: applied.diff, reversible: true });
    }
    deps.state.completeStage(projectId, 'coding', {}, stateOpts(deps));
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
  }

  // ---- stage: test（四层 + 回归 + 自修复 ≤3 轮）----
  let round = Number(state.testRounds) || 0;
  let result = null;
  const baseTestOpts = {
    projectId, stack: spec.stack || 'node', workspace, cwd: workspace,
    files: listWorkspaceFiles(deps, workspace),
    testCmd: opts.testCmd || (opts.project && opts.project.testCmd) || 'npm test',
    // 静态网页没有 index.js，冒烟用 node index.js demo 会失败；网页的冒烟即「产物文件存在 + 语法自检」，
    // 由静态层与单元层覆盖，故此处不配置命令行冒烟（verifier 记为跳过，不算失败）。
    smokeCmd: opts.smokeCmd != null ? opts.smokeCmd
      : (spec.stack === 'python' || spec.stack === 'static-web' ? null : 'node index.js demo'),
    runner: makeRunner(deps, opts),
    writeReport: true, dataRootFn: deps.dataRootFn, now: deps.now,
    op: spec.op, round,
  };
  // modify 回归基线
  if (spec.op === 'modify') {
    const bl = readBaseline(deps, projectId);
    baseTestOpts.baselineReport = bl && bl.testReport ? bl.testReport : null;
  }
  while (round < verifier.MAX_FIX_ROUNDS) {
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
    result = await deps.verifier.verify({ ...baseTestOpts, round, ts: deps.now() });
    emit(deps.verifier.resultFrame(result, { round }));
    deps.state.record(projectId, 'testRounds', round + 1, stateOpts(deps));
    deps.state.record(projectId, 'lastTestResult', result.report, stateOpts(deps));
    if (result.ok) break;
    if (!deps.verifier.canRetry(round + 1)) break;
    // 自修复：注入式 coder 优先，默认 scaffolds 重写核心文件
    const coder = opts.coder || deps.coder;
    const current = { 'lib/core.js': readRel(deps, workspace, 'lib/core.js'), 'core.py': readRel(deps, workspace, 'core.py') };
    const patch = await coder.repair(spec, round + 1, result.report, { currentFiles: current, workspace, deps, ...coderOpts });
    if (!patch || !patch.ok || !(patch.edits || []).length) break;
    const applied = deps.fileEdit.apply(workspace, patch.edits);
    if (!applied.ok) break;
    emit({ type: 'code_edit', edits: applied.applied, diff: applied.diff, reversible: true, repairRound: round + 1 });
    round += 1;
  }

  if (!result || !result.ok) {
    // modify 回归修不回 → 自动回滚到基线快照
    if (spec.op === 'modify' && result && result.regression && result.regression.regression && opts.autoRollback !== false) {
      const rb = deps.existingProject.rollback(projectId, { freedom: 'auto', fs: deps.fs, path: deps.path, dataRootFn: deps.dataRootFn, now: deps.now });
      emit({ type: 'rollback', ok: rb.ok, reason: rb.reason || '', note: '回归 3 轮修不回，已自动回滚到改前基线' });
      state = deps.state.record(projectId, 'rollbackAt', deps.now(), stateOpts(deps)) || state;
      return halt('blocked', '回归修不回，已自动回滚到改前基线', 'rollback');
    }
    return halt('blocked', (result && result.reason) || '测试未通过（已达 3 轮上限）', 'test');
  }

  deps.state.completeStage(projectId, 'test', { lastTestResult: result.report }, stateOpts(deps));
  state = deps.state.read(projectId, stateOpts(deps)) || state;
  emit({ type: 'done', status: 'done', note: '代码已落盘，四层测试通过', reportFile: result.reportFile });
  return { ok: true, status: 'done', reason: '', state, edits: allEdits, testResult: result.report, reportFile: result.reportFile };
}

// ---------------------------------------------------------------------------
// stepwise 渐进模式：逐任务 编码 → 测试 → 下一个，全部通过才整体交付。
// 设计要点：
//   · coder 一次产出全部 edits，这里按 planner 每个任务的 files 分组，逐组落盘；
//   · 每个编码任务落盘后跑一次四层测试（含自修复）；失败则阻断，不进入下一任务；
//   · 每步发 task_progress 帧（running/testing/passed/failed），前端据此实时展示；
//   · 断点续跑：已通过的任务记在 state.completedTasks，resume 时跳过。
// ---------------------------------------------------------------------------
async function runStepwise(ctx) {
  const { deps, emit, isStopped, projectId, workspace, spec, freedom, opts, state, planTasks, halt, stateOpts, coderOpts } = ctx;
  const sOpts = stateOpts;
  const cur = deps.state.read(projectId, sOpts) || state;
  let completed = Array.isArray(cur.completedTasks) ? cur.completedTasks.slice() : [];
  const allEdits = [];
  let lastResult = null;

  // 用户勾选的任务（规划确认阶段可选）；未勾选则执行全部。
  // 只影响「要编码哪些」，verify 收尾任务始终保留做整体交付测试。
  const selected = Array.isArray(opts.selectedTaskIds) && opts.selectedTaskIds.length
    ? new Set(opts.selectedTaskIds.map(String)) : null;
  const inScope = (t) => !selected || selected.has(String(t.id));

  // 实际编码任务（排除 verify/baseline 这类无文件产出的检查任务）
  const workTasks = planTasks.filter((t) => (t.kind === 'edit' || t.kind === 'create') && (t.files || []).length && inScope(t));
  const total = workTasks.length;
  if (!total) {
    // 用户一个编码任务都没勾：不落盘，直接交付说明
    emit({ type: 'task_progress', status: 'passed', phase: 'delivery', step: { current: 0, total: 0 },
      note: '未选择任何编码任务，本轮不落盘' });
    return { ok: true, status: 'done', reason: '未选择编码任务', state: cur };
  }

  // 1. 一次性生成全部 edits（兼容注入式 coder）；失败则阻断
  let gen;
  if (Array.isArray(cur.generatedEdits) && cur.generatedEdits.length) {
    gen = { ok: true, edits: cur.generatedEdits, generator: 'cached' };
  } else {
    const coder = opts.coder || deps.coder;
    gen = await coder.generate(spec, { workspace, tasks: planTasks, deps, ...coderOpts });
  }
  if (!gen || !gen.ok) return halt('blocked', (gen && gen.reason) || '编码生成失败', 'test');
  const edits = gen.edits || [];
  deps.state.record(projectId, 'generatedEdits', edits, sOpts);

  // 2. 把 edits 分配到各任务：按任务 files 匹配；未归属的（如 README）归入最后一个编码任务
  const claimed = new Set();
  const buckets = workTasks.map((task) => {
    const wanted = new Set((task.files || []).map((f) => String(f).replace(/\\/g, '/')));
    const mine = [];
    for (let i = 0; i < edits.length; i++) {
      if (claimed.has(i)) continue;
      const p = String(edits[i].path || edits[i].from || '').replace(/\\/g, '/');
      if (wanted.has(p)) { mine.push(edits[i]); claimed.add(i); }
    }
    return { task, edits: mine };
  });
  // 未被任何任务认领的 edits 补到最后一个桶，保证不丢文件
  const lastBucket = buckets[buckets.length - 1];
  if (lastBucket) {
    for (let i = 0; i < edits.length; i++) if (!claimed.has(i)) lastBucket.edits.push(edits[i]);
  }

  // 3. 权限闸门基础 verdict（与旧链路一致）
  const baseVerdict = (opts.verdict && opts.verdict.allowed)
    ? opts.verdict
    : deps.modeRouter.parse({ mode: (opts.verdict && opts.verdict.mode) || 'work', freedom }, projectId);
  const verdict = { ...baseVerdict, workspaceRoot: workspace };

  // 4. 逐任务执行
  for (let idx = 0; idx < buckets.length; idx++) {
    if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
    const { task, edits: taskEdits } = buckets[idx];
    const step = { current: idx + 1, total };

    // 跳过已通过的任务（断点续跑）
    if (completed.includes(task.id)) {
      emit({ type: 'task_progress', status: 'passed', phase: 'task', id: task.id, goal: task.goal, step, note: '已完成（续跑跳过）' });
      continue;
    }

    emit({ type: 'task_progress', status: 'running', phase: 'task', id: task.id, goal: task.goal,
      files: task.files, step, note: `正在编码：${task.goal}` });

    // 4a. 落盘该任务的编辑（含权限/影响范围二次校验）
    for (const ed of taskEdits) {
      const target = deps.path.join(workspace, ed.path || ed.from || '');
      const gate = deps.modeRouter.assertAllowed(verdict, 'file.edit', target);
      if (!gate.allowed) {
        emit({ type: 'mode', blocked: true, reason: gate.reason });
        return halt('blocked', gate.reason, 'load');
      }
      if (spec.op === 'modify' && cur.loadResult && cur.loadResult.impactScope) {
        const allowedFiles = cur.loadResult.impactScope.files || [];
        if (!allowedFiles.includes(ed.path || ed.from)) {
          emit({ type: 'task_progress', status: 'blocked', phase: 'task', id: task.id, step, note: `文件超出影响范围：${ed.path}` });
          continue;
        }
      }
      const applied = deps.fileEdit.apply(workspace, [ed]);
      if (!applied.ok) return halt('blocked', `落盘失败：${applied.reason}`, 'test');
      allEdits.push({ op: ed.op, path: ed.path || ed.from, taskId: task.id });
      deps.state.record(projectId, 'edits', { op: ed.op, path: ed.path || ed.from, taskId: task.id }, sOpts);
      emit({ type: 'code_edit', edits: applied.applied, diff: applied.diff, reversible: true, taskId: task.id, step });
    }
    if (!deps.state.isDone(projectId, 'coding', sOpts)) deps.state.completeStage(projectId, 'coding', {}, sOpts);

    // 4b. 该任务落盘后立即跑四层测试（含自修复 ≤3 轮）
    emit({ type: 'task_progress', status: 'testing', phase: 'task', id: task.id, goal: task.goal, step,
      note: `任务 ${idx + 1}/${total} 编码完成，正在测试` });
    // 冒烟层按当前已落盘文件动态决定：入口文件还没生成时跳过，避免中间态
    // 「找不到 index.js」的假失败；等入口出现后再跑完整四层。
    const wsFiles = listWorkspaceFiles(deps, workspace);
    const hasEntry = wsFiles.some((f) => /^(index\.(js|mjs|cjs)|main\.py|app\.py)$/i.test(String(f).replace(/\\/g, '/')));
    const defaultSmoke = (spec.stack === 'python' || spec.stack === 'static-web') ? null : 'node index.js demo';
    const smokeForStep = (opts.smokeCmd != null ? opts.smokeCmd : defaultSmoke);
    const testOpts = {
      projectId, stack: spec.stack || 'node', workspace, cwd: workspace,
      files: wsFiles,
      testCmd: opts.testCmd || (opts.project && opts.project.testCmd) || 'npm test',
      smokeCmd: hasEntry ? smokeForStep : null,
      runner: makeRunner(deps, opts),
      writeReport: true, dataRootFn: deps.dataRootFn, now: deps.now,
      op: spec.op, round: 0,
    };
    if (spec.op === 'modify') {
      const bl = readBaseline(deps, projectId);
      if (bl && bl.testReport) testOpts.baselineReport = bl.testReport;
    }
    let round = 0, result = null;
    while (round < deps.verifier.MAX_FIX_ROUNDS) {
      if (isStopped()) return halt('paused', '用户叫停', 'interrupted');
      result = await deps.verifier.verify({ ...testOpts, round, ts: deps.now() });
      emit(deps.verifier.resultFrame(result, { round, taskId: task.id, step }));
      if (result.ok) break;
      if (!deps.verifier.canRetry(round + 1)) break;
      const coder = opts.coder || deps.coder;
      const current = { 'lib/core.js': readRel(deps, workspace, 'lib/core.js'), 'core.py': readRel(deps, workspace, 'core.py') };
      const patch = await coder.repair(spec, round + 1, result.report, { currentFiles: current, workspace, deps, ...coderOpts });
      if (!patch || !patch.ok || !(patch.edits || []).length) break;
      const applied = deps.fileEdit.apply(workspace, patch.edits);
      if (!applied.ok) break;
      emit({ type: 'code_edit', edits: applied.applied, diff: applied.diff, reversible: true, repairRound: round + 1, taskId: task.id, step });
      round += 1;
    }
    lastResult = result;

    if (!result || !result.ok) {
      emit({ type: 'task_progress', status: 'failed', phase: 'task', id: task.id, goal: task.goal, step,
        note: `任务 ${idx + 1}/${total} 测试未通过：${(result && result.reason) || '未知原因'}` });
      return halt('blocked', (result && result.reason) || '测试未通过', 'test');
    }

    // 4c. 该任务通过 → 记账 → 继续下一个
    completed.push(task.id);
    deps.state.record(projectId, 'completedTasks', completed, sOpts);
    deps.state.record(projectId, 'lastTestResult', result.report, sOpts);
    emit({ type: 'task_progress', status: 'passed', phase: 'task', id: task.id, goal: task.goal, step,
      note: `任务 ${idx + 1}/${total} 测试通过` });
  }

  // 5. 全部任务完成 → 整体交付
  if (!deps.state.isDone(projectId, 'test', sOpts)) deps.state.completeStage(projectId, 'test', { lastTestResult: lastResult && lastResult.report }, sOpts);
  emit({ type: 'task_progress', status: 'delivered', phase: 'delivery', step: { current: total, total },
    note: `全部 ${total} 个任务完成，测试通过，整体交付` });
  emit({ type: 'done', status: 'done', note: `全部 ${total} 个任务完成，四层测试通过`, reportFile: lastResult && lastResult.reportFile });
  const finalState = deps.state.read(projectId, sOpts) || state;
  return { ok: true, status: 'done', reason: '', state: finalState, edits: allEdits,
    testResult: lastResult && lastResult.report, reportFile: lastResult && lastResult.reportFile, completedTasks: completed };
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------
function stateOpts(deps) {
  return { fs: deps.fs, path: deps.path, dataRootFn: deps.dataRootFn, now: deps.now };
}

function listWorkspaceFiles(deps, workspace) {
  const out = [];
  const walk = (dir, base) => {
    let ents;
    try { ents = deps.fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (['node_modules', '.git', '.lingxi-snapshots', 'tests'].includes(e.name)) continue;
      const full = deps.path.join(dir, e.name);
      const rel = base ? `${base}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, rel);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(workspace, '');
  return out.slice(0, 60);
}

function readRel(deps, workspace, rel) {
  try { return deps.fs.readFileSync(deps.path.join(workspace, rel), 'utf8'); } catch (_) { return ''; }
}

function makeRunner(deps, opts) {
  if (opts.runner) return opts.runner;
  if (!deps.sandbox) return null;
  // Windows 上 npm/npx 是 .cmd 脚本，spawn(shell:false) 直接调会 ENOENT；此处做命令名映射。
  const mapCmd = (c) => (process.platform === 'win32' && /^(npm|npx|pnpm|yarn)$/i.test(String(c)))
    ? String(c) + '.cmd' : c;
  return (cmd, args, o) => deps.sandbox.run({
    cmd: mapCmd(cmd), args: args || [], cwd: (o && o.cwd) || opts.workspace,
    allowedRoot: opts.workspace, network: false,
    timeoutMs: (o && o.timeoutMs) || 120000, maxOutput: 20000,
  }).then((r) => ({ ok: !!r.ok, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, reason: r.reason, timedOut: r.timedOut }));
}

function readBaseline(deps, projectId) {
  try {
    const dir = deps.path.join(deps.dataRootFn(), 'coding', String(projectId));
    const meta = JSON.parse(deps.fs.readFileSync(deps.path.join(dir, 'baseline.json'), 'utf8'));
    let testReport = null;
    if (meta && meta.baselineTestFile) {
      try { testReport = JSON.parse(deps.fs.readFileSync(meta.baselineTestFile, 'utf8')); } catch (_) {}
    }
    return { meta, testReport };
  } catch (_) { return null; }
}

async function safeExistingLoad(deps, projectId, spec, workspace, opts, emit) {
  if (!deps.existingProject || !deps.existingProject.load) return { ok: false, reason: '未接入 existing-project' };
  try {
    const r = await deps.existingProject.load(projectId, {
      freedom: 'auto', workspaceRoot: workspace,
      mapFn: deps.codebase ? (root) => deps.codebase.map(root) : null,
      runner: makeRunner(deps, opts),
      fs: deps.fs, path: deps.path, dataRootFn: deps.dataRootFn, now: deps.now,
    });
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || '加载旧项目失败' };
    emit({ type: 'project_loaded', projectId, codeMap: r.codeMap, config: r.config });
    if (r.baselineTest) emit({ type: 'baseline', ok: r.baselineTest.ok, skipped: !!r.baselineTest.skipped, report: r.baselineTest });
    const impact = deps.existingProject.analyzeImpact({ fs: deps.fs, path: deps.path, dataRootFn: deps.dataRootFn }, projectId, spec);
    return { ok: true, result: { ...r, impactScope: impact } };
  } catch (e) { return { ok: false, reason: '加载旧项目异常：' + e.message }; }
}

async function safeCapability(deps, spec, opts) {
  if (opts.skipCapability) return { pass: true, reason: '', checks: {} };
  if (!deps.modelCapability || !deps.modelCapability.check) return { pass: true, reason: '', checks: {} };
  try {
    return await deps.modelCapability.check(spec, opts.modelRef || '', opts.capabilityDeps || {});
  } catch (e) { return { pass: false, reason: '能力预检异常：' + e.message, suggestModels: [] }; }
}

async function safeEnvSetup(deps, projectId, spec, workspace, opts, emit) {
  if (opts.skipEnv) return { ok: true, plan: null, skipped: true };
  if (!deps.envSetup || !deps.envSetup.plan) return { ok: true, plan: null, skipped: true };
  try {
    const detected = await deps.envSetup.detect(spec.stack || 'node', { cwd: workspace, packages: spec.packages || [] });
    const plan = deps.envSetup.plan(projectId, { stack: spec.stack || 'node', packages: spec.packages || [] }, { detected, freedom: 'auto' });
    emit({ type: 'env_plan', plan, note: '告知性展示；默认自动安装，仅系统级提权项需确认' });
    const installed = await deps.envSetup.install(projectId, plan, {
      freedom: 'auto', cwd: workspace, elevatedTokens: opts.elevatedTokens || {},
    });
    if (installed && installed.steps) {
      for (const st of installed.steps) emit({ type: 'env_progress', item: st.name, action: st.action, ok: st.ok });
    }
    if (installed && installed.ready === false) return { ok: false, reason: '环境安装失败：' + (installed.reason || '复检未通过') };
    emit({ type: 'env_ready', note: '环境就绪' });
    return { ok: true, plan, installed };
  } catch (e) { return { ok: false, reason: '环境准备异常：' + e.message }; }
}

module.exports = {
  run, issueConfirm, consumeConfirm, defaultDeps,
  confirmTokens, SAFTY_NOTE: 'coder 可注入；产物为可运行脚手架，模型驱动生成器后续可插拔',
};
