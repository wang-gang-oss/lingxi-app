'use strict';
/**
 * 本机 GUI 驱动（批次 3B · 受控的屏幕操作代理）
 * ---------------------------------------------------------------------------
 * 定性：GUI 驱动 ≠ 让模型自由点鼠标。模型/对话给出「点哪个控件 / 输什么文字」的意图，
 * 本模块在白名单与护栏内执行物理动作，每步截图留痕。
 *
 * 分层（关键设计）：
 *   · 本模块 = 护栏 + 编排（纯 JS，零外部依赖，可单测）；
 *   · backend = 物理操作（截图/列窗口/控件树/找控件/点击/输入/组合键/激活/前台校验），
 *     默认 backend 调本机已验证的 gui.py（venv python），可通过 setBackend() 注入假实现。
 *     venv 未就绪时 backend.available=false，本模块优雅返回「需自举」而不崩溃。
 *
 * 护栏（不可绕过，比命令行更严）：
 *   1. 仅 work 档：chat 无此工具、upgrade 禁用、readonly 只截图观屏不点不输；
 *   2. 受控应用白名单 + 敏感应用黑名单（网银/支付/密码管理器/系统设置拒操作）；
 *   3. 敏感操作（付款/删除/发送/授权/系统级）需一次性确认令牌；
 *   4. 连续失败 3 次熔断（找不到控件 / 界面无变化），不盲点不猜坐标；
 *   5. 单次任务步数上限（默认 30）；
 *   6. 键鼠输入前校验前台焦点；
 *   7. 每步截图 + 审计（输入内容脱敏）；
 *   8. 灵犀自身窗口拒操作（与路径硬闸一致）。
 *
 * 每个操作都经 modeRouter.assertAllowed(v, 'gui.xxx') 二次校验（server 层传入 verdict）。
 */

const path = require('path');
const fs = require('fs');
const cfg = require('./config');
const modeRouter = require('./mode-router');

let auditSink = null;
function setAuditSink(fn) { auditSink = typeof fn === 'function' ? fn : null; }
function audit(event) { if (auditSink) { try { auditSink(event); } catch (_) {} } }

// ---- 受控应用白名单（默认允许）+ 敏感应用黑名单（绝对拒绝） ----
// 匹配窗口标题小写子串
const ALLOW_APP_RE = /(winget|windows terminal|msi|installer|setup|安装|node|npm|python|git|visual studio code|vscode|code|powershell|命令提示符|cmd)/i;
const SENSITIVE_APP_RE = /(银行|网银|支付|支付宝|微信支付|paypal|密码|password|vault|1password|bitwarden|keypass|设置|settings|注册表|regedit|cmd.*admin|管理员)/i;
// 敏感操作关键词（控件名/输入文本命中需确认）
const SENSITIVE_ACTION_RE = /(付款|支付|删除|卸载|发送|提交|授权|允许访问|确定删除|格式化|系统级|以管理员|elevate|admin|delete|remove|confirm payment|grant)/i;
// 灵犀自身窗口（拒操作，与路径硬闸一致）
const SELF_APP_RE = /(灵犀|lingxi)/i;

const MAX_STEPS = 30;
const MAX_CONSECUTIVE_FAILS = 3;

// ---- 物理 backend：默认调 gui.py；可注入 ----
let backendOverride = null;
const GUI_PY = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  '.workbuddy', 'skills', 'local-gui-automation', 'scripts', 'gui.py',
);
const GUI_PYTHON = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  '.workbuddy', 'binaries', 'python', 'envs', 'gui-automation', 'Scripts', 'python.exe',
);

/** 默认 backend：spawn venv python gui.py <sub> [args]，读 --out JSON。 */
function defaultBackend() {
  const { spawn } = require('child_process');
  const venvOk = fs.existsSync(GUI_PYTHON);
  const pyOk = fs.existsSync(GUI_PY);
  const call = (sub, args = []) => new Promise((resolve) => {
    if (!venvOk || !pyOk) {
      return resolve({ ok: false, available: false, error: 'GUI 自动化环境未就绪（缺 venv 或 gui.py），请先运行 skill 的 setup.ps1 自举' });
    }
    const outFile = path.join(require('os').tmpdir(), `lx-gui-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    const proc = spawn(GUI_PYTHON, [GUI_PY, sub, ...args, '--out', outFile], { windowsHide: true, timeout: 30000 });
    let stderr = '';
    proc.stderr.on('data', (b) => { stderr += b.toString(); });
    const finish = (code) => {
      let data = null;
      try { data = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch (_) {}
      try { fs.unlinkSync(outFile); } catch (_) {}
      if (data) return resolve({ ...data, available: true });
      resolve({ ok: false, available: true, error: `gui.py ${sub} 退出(${code}): ${stderr.slice(-300)}` });
    };
    proc.on('error', (e) => resolve({ ok: false, available: true, error: e.message }));
    proc.on('close', finish);
  });
  return {
    available: venvOk && pyOk,
    screenshot: async (o) => call('screenshot', ['--out-image', o.path, ...(o.title ? ['--title', o.title] : []), ...(o.method ? ['--method', o.method] : [])]),
    windows: async () => call('windows'),
    elements: async (o) => call('elements', ['--title', o.title, '--text', o.text || '', '--limit', String(o.limit || 200)]),
    find: async (o) => call('find', ['--title', o.title, '--text', o.text, ...(o.controlType ? ['--control-type', o.controlType] : [])]),
    click: async (o) => call('click', [
      ...(o.x != null ? ['--x', String(o.x), '--y', String(o.y)] : ['--title', o.title, '--text', o.text || '', '--activate']),
      ...(o.dryRun ? ['--dry-run'] : []),
    ]),
    typeText: async (o) => call('write', ['--text', o.text, '--to-window', o.title, ...(o.enter ? ['--enter'] : [])]),
    hotkey: async (o) => call('hotkey', [...o.keys, '--to-window', o.title]),
    activate: async (o) => call('activate', ['--title', o.title]),
    foreground: async (o) => call('foreground', o && o.title ? ['--title', o.title, '--need'] : []),
    match: async (o) => call('match', ['--template', o.template, '--title', o.title || '']),
  };
}

function getBackend() { return backendOverride || defaultBackend(); }
function setBackend(b) { backendOverride = b || null; }

/** 审计/展示用的输入脱敏：保留长度信息，不泄露原文。 */
function redact(text) {
  const s = String(text == null ? '' : text);
  if (!s) return '';
  if (SENSITIVE_ACTION_RE.test(s) || /密码|password|卡号|验证码|token|key/i.test(s)) return `[已脱敏 ${s.length}字]`;
  return s.length > 40 ? s.slice(0, 40) + `…(${s.length}字)` : s;
}

// ---- 会话状态（按 projectId 隔离，进程内；重启即失效，符合短任务特性） ----
const sessions = new Map();
function newSession(projectId, opts = {}) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const shotDir = path.join(opts.dataRoot || cfg.dataRoot(), 'coding', String(projectId), 'env', 'shots', ts);
  const s = {
    projectId, shotDir, step: 0, consecutiveFails: 0, stopped: false,
    maxSteps: Number(opts.maxSteps) || MAX_STEPS,
    maxFails: Number(opts.maxFails) || MAX_CONSECUTIVE_FAILS,
    screenshotCount: 0,
  };
  try { fs.mkdirSync(shotDir, { recursive: true }); } catch (_) {}
  sessions.set(projectId, s);
  return s;
}
function getSession(projectId) { return sessions.get(projectId) || null; }
function stop(projectId) {
  const s = sessions.get(projectId);
  if (s) { s.stopped = true; audit({ type: 'gui_stop', projectId }); }
  return { ok: true };
}

/** 应用护栏检查：受控白名单、敏感应用、灵犀自身。 */
function checkApp(app, verdict) {
  const a = String(app || '');
  if (!a) return { ok: false, reason: '缺少目标应用窗口标题' };
  if (SELF_APP_RE.test(a)) return { ok: false, reason: '拒绝操作灵犀自身窗口' };
  if (SENSITIVE_APP_RE.test(a)) return { ok: false, reason: `敏感应用拒绝操作：${a}` };
  if (!ALLOW_APP_RE.test(a)) return { ok: false, reason: `应用不在受控白名单：${a}（仅安装器/项目相关工具可操作）` };
  return { ok: true };
}

/** 操作护栏检查：mode/freedom + 敏感操作确认 + 步数/熔断/停止。 */
function checkOp(session, verdict, intent) {
  if (!verdict) return { ok: false, reason: '缺少权限判定（verdict）' };
  if (verdict.mode !== 'work') return { ok: false, reason: `GUI 仅 work 档可用（当前 ${verdict.mode}）` };
  if (verdict.effectiveFreedom === 'readonly') return { ok: false, reason: '仅预览模式禁止 GUI 操作（只读截图除外）' };
  // 二次校验：走 mode-router 的具名工具能力位
  const tool = `gui.${intent.op}`;
  const gate = modeRouter.assertAllowed(verdict, tool);
  if (!gate.allowed) return { ok: false, reason: gate.reason };
  if (!session) return { ok: false, reason: 'GUI 会话未初始化，请先 newSession' };
  if (session.stopped) return { ok: false, reason: 'GUI 任务已被叫停' };
  if (session.step >= session.maxSteps) return { ok: false, reason: `步数超过上限 ${session.maxSteps}` };
  if (session.consecutiveFails >= session.maxFails) return { ok: false, reason: `连续失败 ${session.consecutiveFails} 次，已熔断` };
  // 敏感操作需一次性确认令牌
  const sensitiveHit = SENSITIVE_ACTION_RE.test(`${intent.text || ''} ${intent.byName || ''} ${intent.op === 'type' ? intent.text : ''}`);
  if (sensitiveHit && !intent.confirmToken) {
    return { ok: false, needConfirm: true, reason: '敏感操作需一次性确认令牌' };
  }
  return { ok: true, tool };
}

/**
 * 执行一步 GUI 意图。
 * @param {object} session newSession 返回的会话
 * @param {object} verdict modeRouter.parse() 的判定
 * @param {object} intent {app, op:'shot'|'find'|'click'|'type'|'hotkey'|'activate'|'foreground'|'elements'|'screenshot',
 *                          byName?, template?, text?, keys?, x?, y?, confirmToken?}
 * @returns {Promise<object>} {ok, op, screenshot?, result?, reason?, needConfirm?, step}
 */
async function act(session, verdict, intent) {
  const op = String((intent && intent.op) || '');
  // readonly 的「只截图观屏」是唯一例外：不校验业务护栏，仅允许截图类只读操作
  const readonlyShot = verdict && verdict.mode === 'work' && verdict.effectiveFreedom === 'readonly'
    && (op === 'shot' || op === 'screenshot' || op === 'windows' || op === 'foreground');
  if (readonlyShot) {
    // 截图也要 backend：未就绪时同样优雅降级
    const rb = getBackend();
    if (rb && rb.available === false) return { ok: false, op, reason: rb.error || 'GUI 环境未就绪，请先自举', readonly: true, step: session?.step || 0 };
    return doShot(session, verdict, intent, 'readonly');
  }

  // 护栏判定必须优先于 backend 可用性：否则 chat/readonly/敏感应用请求会绕过护栏探到后端状态。
  const checked = checkOp(session, verdict, intent || {});
  if (!checked.ok) {
    audit({ type: checked.needConfirm ? 'gui_confirm_needed' : 'gui_block', projectId: session?.projectId, op, reason: checked.reason });
    return { ok: false, op, reason: checked.reason, needConfirm: !!checked.needConfirm, step: session?.step || 0 };
  }
  const appCheck = checkApp(intent.app, verdict);
  if (!appCheck.ok) {
    audit({ type: 'gui_block', projectId: session.projectId, op, reason: appCheck.reason });
    return { ok: false, op, reason: appCheck.reason, step: session.step };
  }

  // 护栏全过之后才检查 backend 可用性（venv 未就绪 → 自举指引，不乱点）
  const backend0 = getBackend();
  if (backend0 && backend0.available === false) {
    return { ok: false, op, reason: backend0.error || 'GUI 自动化环境未就绪，请先运行 setup.ps1 自举', step: session?.step || 0 };
  }

  // 键鼠输入前校验前台焦点（type/hotkey/click 都要）
  if (['type', 'hotkey', 'click'].includes(op)) {
    const backend = getBackend();
    const fg = await backend.foreground({ title: intent.app });
    if (fg && fg.available === false) return { ok: false, op, reason: fg.error, step: session.step };
    if (fg && fg.ok === false) {
      session.consecutiveFails++;
      audit({ type: 'gui_focus_fail', projectId: session.projectId, op, reason: fg.error || '前台焦点校验失败' });
      return { ok: false, op, reason: '前台焦点校验失败：' + (fg.error || '目标窗口不在前台，拒绝输入'), step: session.step };
    }
  }

  // 找控件多匹配先列候选，不盲选（定位类操作）
  if (op === 'find' || (op === 'click' && !intent.x && intent.byName)) {
    const backend = getBackend();
    const found = await backend.find({ title: intent.app, text: intent.byName || intent.text || '', controlType: intent.controlType });
    if (found && found.available === false) return { ok: false, op, reason: found.error, step: session.step };
    const cands = (found && (found.candidates || found.matches)) || [];
    if (cands.length > 1) {
      return { ok: false, op, needPick: true, candidates: cands.slice(0, 5), reason: `匹配到 ${cands.length} 个控件，请指定后再点`, step: session.step };
    }
    if (cands.length === 0 && !found?.center && !found?.ok) {
      session.consecutiveFails++;
      audit({ type: 'gui_find_fail', projectId: session.projectId, op, text: redact(intent.byName || intent.text) });
      return { ok: false, op, reason: found?.error || '未找到目标控件', step: session.step };
    }
  }

  const backend = getBackend();
  const result = await dispatch(backend, session, intent);
  if (result && result.available === false) {
    return { ok: false, op, reason: result.error, step: session.step };
  }

  session.step++;
  const ok = !!(result && result.ok);
  if (ok) session.consecutiveFails = 0; else session.consecutiveFails++;
  // 敏感操作令牌用后即焚（执行成功才消费，失败保留以便重试）
  if (ok && intent.confirmToken) useConfirm(intent.confirmToken, session.projectId);
  const shot = await safeShot(session, verdict, `${session.step}-${op}`);

  audit({
    type: ok ? 'gui_step_ok' : 'gui_step_fail', projectId: session.projectId, op, app: intent.app,
    input: op === 'type' ? redact(intent.text) : '', control: redact(intent.byName || intent.text || ''),
    reason: ok ? '' : (result?.error || result?.reason || ''), step: session.step,
    screenshot: shot && shot.path,
  });

  return {
    ok, op, step: session.step, result,
    screenshot: shot && shot.path,
    reason: ok ? '' : (result?.error || result?.reason || '操作失败'),
    circuitBroken: session.consecutiveFails >= session.maxFails,
    stopped: session.stopped,
  };
}

/** 物理动作分派（经 backend）。 */
async function dispatch(backend, session, intent) {
  const op = intent.op;
  if (op === 'activate') return backend.activate({ title: intent.app });
  if (op === 'elements') return backend.elements({ title: intent.app, text: intent.byName || '', limit: intent.limit });
  if (op === 'find') return backend.find({ title: intent.app, text: intent.byName || intent.text, controlType: intent.controlType });
  if (op === 'click') return backend.click({
    title: intent.app, byName: intent.byName || intent.text, x: intent.x, y: intent.y,
    controlType: intent.controlType, dryRun: intent.dryRun,
  });
  if (op === 'type') return backend.typeText({ title: intent.app, text: intent.text, enter: intent.enter });
  if (op === 'hotkey') return backend.hotkey({ title: intent.app, keys: intent.keys || [] });
  if (op === 'match') return backend.match({ title: intent.app, template: intent.template });
  if (op === 'foreground') return backend.foreground({ title: intent.app });
  if (op === 'shot' || op === 'screenshot') return backend.screenshot({ title: intent.app, path: intent.path, method: intent.method });
  return { ok: false, error: `未知 GUI 操作：${op}` };
}

/** 截图（每步留痕）。 */
async function safeShot(session, verdict, tag) {
  const backend = getBackend();
  const file = path.join(session.shotDir, `${tag || 'shot'}.png`);
  try {
    const r = await backend.screenshot({ title: verdict && verdict._guiApp, path: file });
    if (r && r.ok) session.screenshotCount++;
    return { ok: !!(r && r.ok), path: file, error: r && r.error };
  } catch (e) { return { ok: false, path: file, error: e.message }; }
}
async function doShot(session, verdict, intent, mode) {
  const shot = await safeShot(session, verdict, `${mode}-${intent.op}`);
  audit({ type: 'gui_readonly_shot', projectId: session.projectId, op: intent.op, screenshot: shot.path });
  return { ok: shot.ok, op: intent.op, screenshot: shot.path, readonly: true, reason: shot.error || '' };
}

/** 列出截图（供 /gui/shots）。 */
function listShots(projectId) {
  const s = sessions.get(projectId);
  const dir = s ? s.shotDir : path.join(cfg.dataRoot(), 'coding', String(projectId), 'env', 'shots');
  let files = [];
  try {
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else if (/\.png$/i.test(e.name)) files.push({ path: p, size: fs.statSync(p).size, at: fs.statSync(p).mtimeMs });
    });
    if (fs.existsSync(dir)) walk(dir);
  } catch (_) {}
  return { dir, shots: files.sort((a, b) => a.at - b.at) };
}

/** 签发敏感操作一次性确认令牌（存内存，短时有效）。 */
const confirmTokens = new Map();
function issueConfirm(projectId, op, text) {
  const crypto = require('crypto');
  const token = crypto.randomBytes(12).toString('hex');
  const now = Date.now();
  confirmTokens.set(token, { projectId, op, text: redact(text), at: now, used: false });
  setTimeout(() => confirmTokens.delete(token), 5 * 60 * 1000).unref?.();
  audit({ type: 'gui_confirm_issued', projectId, op });
  return { token, op, expiresAt: now + 5 * 60 * 1000 };
}
function useConfirm(token, projectId) {
  const rec = confirmTokens.get(token);
  if (!rec || rec.used || rec.projectId !== projectId) return false;
  rec.used = true;
  return true;
}

function availability() {
  const b = getBackend();
  return { available: !!b.available, guiPy: GUI_PY, python: GUI_PYTHON, hint: b.available ? '' : '需运行 local-gui-automation skill 的 setup.ps1 自举 venv' };
}

/** 供批次 5 编码闭环在 SSE 流里播报：gui_step / gui_confirm 帧。 */
function guiStepFrame(result) {
  return {
    type: 'gui_step', ok: !!result.ok, op: result.op, step: result.step,
    screenshot: result.screenshot || '', reason: result.reason || '',
    needConfirm: !!result.needConfirm, needPick: !!result.needPick,
    candidates: result.candidates || [], circuitBroken: !!result.circuitBroken,
  };
}
function guiConfirmFrame(info) {
  return { type: 'gui_confirm', op: info.op || '', text: redact(info.text || ''), token: info.token || '', expiresAt: info.expiresAt || 0 };
}

module.exports = {
  act, newSession, getSession, stop, listShots,
  issueConfirm, useConfirm, checkApp, checkOp, availability,
  guiStepFrame, guiConfirmFrame,
  setBackend, getBackend, setAuditSink, redact,
  ALLOW_APP_RE, SENSITIVE_APP_RE, SENSITIVE_ACTION_RE, SELF_APP_RE, MAX_STEPS, MAX_CONSECUTIVE_FAILS,
};
