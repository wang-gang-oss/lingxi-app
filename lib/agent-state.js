'use strict';
/**
 * 编码 Agent 状态机（批次 5 · 断点续跑）
 * ---------------------------------------------------------------------------
 * 每步落盘 agent-state.json：服务重启 / 用户叫停后从 stage + stepIndex 续跑，
 * 已完成的前置步骤不重跑；阻塞时停在对应 stage + status='blocked' + blockReason。
 *
 * stage 有序（设计 4.6）：
 *   intent → (load_existing) → capability_check → plan → env_setup → coding → test → done
 *   · load_existing 仅 modify 路径；readonly 在 plan 后即终态 preview_done。
 *   · 门禁（capability/env/load）未通过必须先解除才能往下。
 *
 * 依赖注入 fs/path/dataRoot/now，单测用临时目录，不碰真实数据根。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

// create 路径的标准序列（不含 load_existing）；modify 路径在创建状态时插入 load_existing。
const STAGES = ['intent', 'capability_check', 'plan', 'env_setup', 'coding', 'test', 'done'];
const STATUS = ['running', 'paused', 'blocked', 'done', 'preview_done'];
const BLOCK_REASONS = ['load', 'capability', 'env', 'test', 'rollback', 'interrupted', null];

const DEFAULTS = { fs, path, dataRootFn: () => cfg.dataRoot(), now: () => Date.now() };
function ctx(opts) { return { ...DEFAULTS, ...(opts || {}) }; }

function stateFile(c, projectId) {
  return c.path.join(c.dataRootFn(), 'coding', String(projectId), 'agent-state.json');
}

function read(projectId, opts = {}) {
  const c = ctx(opts);
  try { return JSON.parse(c.fs.readFileSync(stateFile(c, projectId), 'utf8')); }
  catch (_) { return null; }
}

function write(projectId, state, opts = {}) {
  const c = ctx(opts);
  const f = stateFile(c, projectId);
  c.fs.mkdirSync(c.path.dirname(f), { recursive: true });
  const out = { ...state, updatedAt: c.now() };
  c.fs.writeFileSync(f, JSON.stringify(out, null, 2), 'utf8');
  return out;
}

/** 新状态（create 与 modify 的 stage 序列不同）。 */
function create(opts = {}) {
  const c = ctx(opts);
  const o = opts || {};
  const stages = o.op === 'modify'
    ? ['intent', 'load_existing', 'capability_check', 'plan', 'env_setup', 'coding', 'test', 'done']
    : STAGES.slice();
  return write(o.projectId, {
    taskId: o.taskId || ('task-' + c.now()),
    projectId: o.projectId || '',
    stage: 'intent',
    stepIndex: 0,
    stages,
    mode: o.mode || 'work',
    freedom: o.freedom || 'plan',
    op: o.op || 'create',
    target: o.target || null,
    modelId: o.modelId || '',
    taskSpec: o.taskSpec || null,
    capabilityCheck: null,
    loadResult: null,
    envPlan: null,
    envStatus: 'pending',
    plan: null,
    completed: [],
    // stepwise 渐进模式：已通过的任务 id、生成的 edits 缓存、需求确认标记
    completedTasks: [],
    generatedEdits: [],
    requirementConfirmed: false,
    edits: [],
    testRounds: 0,
    lastTestResult: null,
    status: 'running',
    blockReason: null,
    rollbackAt: null,
    startedAt: c.now(),
  }, opts);
}

/** 标记某阶段完成并推进到下一阶段；completed 去重。 */
function completeStage(projectId, stage, detail, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (!s.completed.includes(stage)) s.completed.push(stage);
  if (detail && typeof detail === 'object') Object.assign(s, detail);
  const idx = s.stages.indexOf(stage);
  if (idx >= 0 && idx < s.stages.length - 1) {
    s.stage = s.stages[idx + 1];
    // 推进到终点 done 阶段即视为完成
    if (s.stage === 'done') s.status = 'done';
  } else {
    s.stage = 'done';
    s.status = 'done';
  }
  return write(projectId, s, opts);
}

/** 阻塞：停在 stage，记录原因。 */
function block(projectId, reason, detail, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  s.status = 'blocked';
  s.blockReason = reason;
  if (detail && typeof detail === 'object') Object.assign(s, detail);
  return write(projectId, s, opts);
}

/** 叫停：置 paused（保留 stage/stepIndex，下次「继续」从这里恢复）。 */
function pause(projectId, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (s.status === 'done' || s.status === 'preview_done') return s;
  s.status = 'paused';
  return write(projectId, s, opts);
}

/** 恢复：从 paused/blocked 回到 running（门禁阻塞时由编排器先重判门禁）。 */
function resume(projectId, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (s.status === 'done' || s.status === 'preview_done') return s;
  s.status = 'running';
  s.blockReason = null;
  return write(projectId, s, opts);
}

/** readonly 规划终态。 */
function previewDone(projectId, detail, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (!s.completed.includes('plan')) s.completed.push('plan');
  s.stage = 'preview_done';
  s.status = 'preview_done';
  if (detail && typeof detail === 'object') Object.assign(s, detail);
  return write(projectId, s, opts);
}

/**
 * 断点续跑：返回「下一条应执行的 stage」。已完成的前置步骤跳过。
 * 若 freedom 从 plan 改成 readonly 且 plan 已完成，直接给 preview_done。
 */
function nextStage(projectId, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (opts.freedom && opts.freedom !== s.freedom) {
    s.freedom = opts.freedom;
    if (opts.freedom === 'readonly' && s.completed.includes('plan')) {
      s.stage = 'preview_done'; s.status = 'preview_done';
      write(projectId, s, opts);
      return 'preview_done';
    }
    write(projectId, s, opts);
  }
  if (s.status === 'done' || s.status === 'preview_done') return s.status;
  return s.stage;
}

/** 判断某前置步骤是否已完成（续跑时不重跑）。 */
function isDone(projectId, stage, opts = {}) {
  const s = read(projectId, opts);
  return !!(s && s.completed.includes(stage));
}

/** 附加一条编辑记录 / 自增测试轮次。 */
function record(projectId, field, value, opts = {}) {
  const c = ctx(opts);
  const s = read(projectId, opts);
  if (!s) return null;
  if (field === 'edits' && value) s.edits.push(value);
  else if (field === 'testRounds') s.testRounds = Number(value);
  else if (field === 'lastTestResult') s.lastTestResult = value;
  else s[field] = value;
  return write(projectId, s, opts);
}

module.exports = {
  STAGES, STATUS, BLOCK_REASONS,
  create, read, write, completeStage, block, pause, resume, previewDone,
  nextStage, isDone, record, stateFile,
};
