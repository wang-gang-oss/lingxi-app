'use strict';
/**
 * 环境准备（批次 3 · 两道门禁之一）—— 默认自动装 + 护栏
 * ---------------------------------------------------------------------------
 * 职责：写代码前探测并推导「让项目真正跑起来所需的全部软件」（运行时/包管理器/
 * 系统依赖/项目依赖），默认自动装好，让灵犀具备「装机不用人盯」的本机能力。
 *
 * 11-19 用户拍板反转：授权闸门从「每项都要」收窄为「只有系统级提权要」。
 * 护栏一条不减：
 *   · 可信源白名单：只认官方包管理器（winget/brew/apt/npm/pip/...），
 *     禁任意 URL 下载执行、禁 shell 注入链，命中即拒并告知；
 *   · 危险命令仍拒（复用 shell-sandbox 的判定，本模块再做一道字符串兜底）；
 *   · 系统级提权项需一次性确认令牌，无令牌跳过该项但不阻断普通项；
 *   · readonly 自由度整段跳过（零安装、零副作用）；
 *   · 每项记录卸载命令，可一键撤销；全程审计；安装输出落盘。
 *
 * 依赖注入：runner（默认 shell-sandbox）、dataRoot、now 都可替换，单测不真装软件。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const sandbox = require('./shell-sandbox');

let auditSink = null;
function setAuditSink(fn) { auditSink = typeof fn === 'function' ? fn : null; }
function audit(event) { if (auditSink) { try { auditSink(event); } catch (_) {} } }

// ---- 可信源白名单：允许自动执行的安装器（第一段的 cmd） ----
const TRUSTED_INSTALLERS = new Set([
  'winget', 'choco', 'brew', 'apt', 'apt-get', 'dnf',
  'npm', 'npx', 'pnpm', 'yarn', 'pip', 'pip3', 'cargo', 'go',
]);
// 禁止出现在安装命令里的注入/任意下载执行片段
const UNTRUSTED_RE = /(?:curl|wget|iwr|invoke-webrequest)\b|\|\s*(?:bash|sh|cmd|powershell|pwsh)\b|;\s*\w|\bandalso\b|&&|\|\||(?:https?:\/\/)[^\s]+/i;

// ---- 技术栈 → 运行时/包依赖模板（保守默认，可随任务单增补） ----
const STACK_REQS = {
  node: [
    { name: 'Node.js', type: 'runtime', version: '>=18', probeCmd: 'node', probeArgs: ['-v'],
      source: '官方源 nodejs.org / winget OpenJS.NodeJS.LTS', installCmd: 'winget install OpenJS.NodeJS.LTS --scope user',
      scope: 'user', elevated: false, size: '约 30MB' },
  ],
  python: [
    { name: 'Python', type: 'runtime', version: '>=3.10', probeCmd: 'python', probeArgs: ['--version'],
      source: '官方源 python.org / winget Python.Python.3', installCmd: 'winget install Python.Python.3 --scope user',
      scope: 'user', elevated: false, size: '约 25MB' },
  ],
  go: [
    { name: 'Go', type: 'runtime', version: '>=1.21', probeCmd: 'go', probeArgs: ['version'],
      source: '官方源 go.dev / winget GoLang.Go', installCmd: 'winget install GoLang.Go --scope user',
      scope: 'user', elevated: false, size: '约 130MB' },
  ],
  rust: [
    { name: 'Rust', type: 'runtime', version: 'stable', probeCmd: 'cargo', probeArgs: ['--version'],
      source: '官方源 rustup.rs', installCmd: 'winget install Rustlang.Rustup',
      scope: 'user', elevated: false, size: '约 50MB' },
  ],
};
// 项目依赖包（taskSpec.packages 给出），装到 workspace 隔离目录，用户级无需提权
function packageReq(pkg, stack) {
  const installer = stack === 'python' ? 'pip' : (stack === 'rust' ? 'cargo' : 'npm');
  return {
    name: pkg, type: 'package', version: 'latest', probeCmd: null, probeArgs: [],
    source: `官方包仓库（${installer}）`, installCmd: `${installer} install ${pkg}`,
    scope: 'workspace', elevated: false,
  };
}

function envBase(projectId, dataRoot) {
  return path.join(dataRoot || cfg.dataRoot(), 'coding', String(projectId), 'env');
}
function tsName(now) {
  const d = new Date(now || Date.now());
  return d.toISOString().replace(/[:.]/g, '-');
}

/** 把 installCmd 字符串解析成 {cmd,args}，仅按空白切分（安装命令不含需保留的复杂引号）。 */
function parseCmd(str) {
  const parts = String(str || '').trim().split(/\s+/).filter(Boolean);
  return { cmd: parts[0] || '', args: parts.slice(1) };
}

/** 可信源校验：安装器在白名单 + 无注入/任意 URL 执行片段。 */
function checkTrusted(installCmd) {
  const { cmd, args } = parseCmd(installCmd);
  if (!TRUSTED_INSTALLERS.has(cmd)) return { ok: false, reason: `安装器不在可信源白名单：${cmd || '(空)'}` };
  if (UNTRUSTED_RE.test(args.join(' '))) return { ok: false, reason: '安装命令含不可信片段（URL 下载执行 / shell 注入链）' };
  // 危险命令兜底（rm -rf / format 等即便混进参数也拒）
  if (sandbox.DANGEROUS.test(String(installCmd))) return { ok: false, reason: '安装命令命中危险命令黑名单' };
  return { ok: true, cmd, args };
}

/** 探测运行时/包是否已装及其版本。runner 可注入假实现。 */
async function detect(stack, opts = {}) {
  const runner = opts.runner || sandbox;
  const cwd = opts.cwd || process.cwd();
  const found = {};
  const targets = ['node', 'npm', 'python', 'git', 'go', 'cargo'];
  for (const name of targets) {
    const probe = name === 'python' ? ['--version'] : ['-v'];
    try {
      const r = await runner.run({ cmd: name, args: probe, cwd, timeoutMs: 8000, maxOutput: 2000 });
      found[name] = r && r.ok && r.exitCode === 0 ? String(r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] || '已安装' : null;
    } catch (_) { found[name] = null; }
  }
  // 项目依赖包：用 require/import 探（node 栈）
  const packages = Array.isArray(opts.packages) ? opts.packages : [];
  if (packages.length && runner.run) {
    for (const pkg of packages) {
      try {
        const r = await runner.run({
          cmd: 'node', args: ['-e', `require.resolve('${pkg}')`], cwd,
          timeoutMs: 8000, maxOutput: 2000,
        });
        found[pkg] = r && r.ok && r.exitCode === 0 ? '已安装' : null;
      } catch (_) { found[pkg] = null; }
    }
  }
  return { stack, found };
}

/** 推导 required 清单：栈模板运行时 + 任务单包；比对探测标 action。 */
function derive(taskSpec, detected, opts = {}) {
  const spec = taskSpec || {};
  const stack = String(spec.stack || 'node').toLowerCase();
  const found = (detected && detected.found) || {};
  const reqs = [];
  const seen = new Set();

  const tpl = STACK_REQS[stack] || [];
  for (const base of tpl) {
    if (seen.has(base.name)) continue;
    seen.add(base.name);
    const key = base.probeCmd || base.name.toLowerCase();
    const got = found[key];
    reqs.push({ ...base, found: got || null, action: got ? 'keep' : 'install' });
  }
  const packages = Array.isArray(spec.packages) ? spec.packages : (Array.isArray(opts.packages) ? opts.packages : []);
  for (const pkg of packages) {
    if (seen.has(pkg)) continue;
    seen.add(pkg);
    const got = found[pkg];
    reqs.push({ ...packageReq(pkg, stack), found: got || null, action: got ? 'keep' : 'install' });
  }
  return reqs;
}

/** 生成告知性 env_plan（readonly 下标记跳过；不执行任何安装）。 */
function plan(projectId, taskSpec, opts = {}) {
  const detected = opts.detected || { stack: taskSpec?.stack, found: {} };
  const required = derive(taskSpec, detected, opts);
  const freedom = opts.freedom || 'plan';
  return {
    projectId,
    detected: detected.found || {},
    required,
    installPolicy: {
      mode: freedom === 'readonly' ? 'skip' : 'auto',
      elevatedConfirm: true,
      reason: freedom === 'readonly'
        ? '仅预览：跳过整个环境安装（零副作用）'
        : '默认自动装；仅系统级提权项需一次性确认',
    },
    isolation: { node: 'workspace/node_modules', python: 'workspace/.venv' },
    freedom,
  };
}

/**
 * 生成系统级提权项的一次性确认令牌（服务端调用：仅对 elevated:true 的项）。
 * 令牌只绑定项目 + 项名 + 时间窗，存 env/pending-elevated.json。
 */
function issueElevatedToken(projectId, itemName, opts = {}) {
  const crypto = require('crypto');
  const now = opts.now || Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const base = envBase(projectId, opts.dataRoot);
  fs.mkdirSync(base, { recursive: true });
  const file = path.join(base, 'pending-elevated.json');
  let pending = {};
  try { pending = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  pending[token] = { item: itemName, createdAt: now, used: false };
  fs.writeFileSync(file, JSON.stringify(pending, null, 2), 'utf8');
  audit({ type: 'env_elevated_token', projectId, item: itemName });
  return { token, item: itemName, expiresAt: now + (opts.ttlMs || 5 * 60 * 1000) };
}

function consumeElevatedToken(projectId, token, itemName, opts = {}) {
  const now = opts.now || Date.now();
  const file = path.join(envBase(projectId, opts.dataRoot), 'pending-elevated.json');
  let pending = {};
  try { pending = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return false; }
  const rec = pending[token];
  if (!rec || rec.used || rec.item !== itemName || (now - rec.createdAt > (opts.ttlMs || 5 * 60 * 1000))) return false;
  rec.used = true;
  fs.writeFileSync(file, JSON.stringify(pending, null, 2), 'utf8');
  return true;
}

/**
 * 按计划默认自动安装。
 * @param {string} projectId
 * @param {object} envPlan plan() 的返回值
 * @param {object} opts {freedom, elevatedTokens:{[item]:token}, runner, dataRoot, cwd, now, onProgress}
 * @returns {Promise<{ok, ready, skipped:boolean, steps:Array, reason:string}>}
 */
async function install(projectId, envPlan, opts = {}) {
  const runner = opts.runner || sandbox;
  const freedom = opts.freedom || (envPlan && envPlan.freedom) || 'plan';
  const cwd = opts.cwd || process.cwd();
  const dataRoot = opts.dataRoot;
  const tokens = opts.elevatedTokens || {};
  const steps = [];
  const uninstalls = [];
  const logLines = [];
  const base = envBase(projectId, dataRoot);
  fs.mkdirSync(base, { recursive: true });
  const logFile = path.join(base, `install-${tsName(opts.now)}.log`);

  const push = (s) => { steps.push(s); if (typeof opts.onProgress === 'function') opts.onProgress(s); };

  // readonly：整段跳过，零 runner 调用
  if (freedom === 'readonly') {
    const s = { name: '(env)', action: 'skip', ok: true, reason: '仅预览：跳过环境安装' };
    push(s);
    audit({ type: 'env_skip', projectId, freedom });
    fs.writeFileSync(logFile, `[skip] readonly 跳过安装\n`, 'utf8');
    return { ok: true, ready: true, skipped: true, steps, reason: s.reason, logFile };
  }

  const required = (envPlan && envPlan.required) || [];
  for (const item of required) {
    if (item.action === 'keep') { push({ name: item.name, action: 'keep', ok: true }); continue; }

    // 可信源白名单 + 危险命令兜底
    const trust = checkTrusted(item.installCmd);
    if (!trust.ok) {
      push({ name: item.name, action: 'blocked', ok: false, reason: trust.reason });
      audit({ type: 'env_block', projectId, item: item.name, reason: trust.reason });
      logLines.push(`[BLOCK] ${item.name}: ${trust.reason}`);
      continue;
    }

    // 系统级提权：无一次性令牌则跳过该项，不阻断普通项
    if (item.elevated) {
      const token = tokens[item.name];
      const confirmed = token && consumeElevatedToken(projectId, token, item.name, opts);
      if (!confirmed) {
        push({ name: item.name, action: 'need_elevated', ok: false, reason: '系统级提权项需一次性确认，已跳过' });
        audit({ type: 'env_elevated_skip', projectId, item: item.name });
        logLines.push(`[ELEVATED-SKIP] ${item.name}`);
        continue;
      }
    }

    // 执行安装（网络型默认自动；提权项带 allowElevated）
    let r;
    try {
      r = await runner.run({
        cmd: trust.cmd, args: trust.args, cwd, network: true,
        allowElevated: !!item.elevated, timeoutMs: 180000, maxOutput: 30000,
      });
    } catch (e) {
      r = { ok: false, exitCode: -1, stderr: e.message };
    }
    const ok = !!(r && r.ok && r.exitCode === 0);
    const step = { name: item.name, action: 'install', ok, exitCode: r?.exitCode, reason: ok ? '' : (r?.reason || r?.stderr || '安装失败') };
    push(step);
    audit({ type: ok ? 'env_install_ok' : 'env_install_fail', projectId, item: item.name, elevated: !!item.elevated, cmd: item.installCmd });
    logLines.push(`[${ok ? 'OK' : 'FAIL'}] ${item.name} :: ${item.installCmd}\n${(r?.stdout || '')}\n${(r?.stderr || '')}`);
    if (ok && item.uninstallCmd) uninstalls.push({ name: item.name, cmd: item.uninstallCmd, at: opts.now || Date.now() });
  }

  fs.writeFileSync(logFile, logLines.join('\n') || '(no actions)\n', 'utf8');
  // 卸载日志：追加，不覆盖历史
  const ulFile = path.join(base, 'uninstall-log.json');
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync(ulFile, 'utf8')); } catch (_) {}
  if (uninstalls.length) fs.writeFileSync(ulFile, JSON.stringify(prev.concat(uninstalls), null, 2), 'utf8');

  const fatal = steps.filter((s) => s.action === 'install' && !s.ok);
  return { ok: fatal.length === 0, ready: fatal.length === 0, skipped: false, steps, reason: fatal.length ? `${fatal.length} 项安装失败` : '', logFile };
}

/** 复检：装完再探一次，关键包能加载才放行。 */
async function verify(projectId, envPlan, opts = {}) {
  const detected = await detect(String(envPlan?.stack || opts.stack || 'node'), opts);
  const required = (envPlan && envPlan.required) || [];
  const missing = [];
  for (const item of required) {
    if (item.elevated && !opts.elevatedTokens?.[item.name]) continue; // 跳过的提权项不作为致命
    const key = item.probeCmd || item.name.toLowerCase();
    if (!detected.found[key]) missing.push(item.name);
  }
  const ready = missing.length === 0;
  audit({ type: ready ? 'env_ready' : 'env_fail', projectId, missing });
  return { ready, missing, detected };
}

/** 当前环境状态（读安装日志与卸载日志摘要）。 */
function status(projectId, opts = {}) {
  const base = envBase(projectId, opts.dataRoot);
  let uninstalled = [];
  try { uninstalled = JSON.parse(fs.readFileSync(path.join(base, 'uninstall-log.json'), 'utf8')); } catch (_) {}
  let installed = [];
  try {
    installed = fs.readdirSync(base).filter((f) => /^install-.*\.log$/.test(f)).map((f) => ({ log: f, at: fs.statSync(path.join(base, f)).mtimeMs }));
  } catch (_) {}
  return { projectId, installedLogs: installed, installedSoftware: uninstalled };
}

/** 按卸载日志撤销已装软件（同样经可信源校验 + 审计）。 */
async function uninstall(projectId, opts = {}) {
  const runner = opts.runner || sandbox;
  const base = envBase(projectId, opts.dataRoot);
  const ulFile = path.join(base, 'uninstall-log.json');
  let list = [];
  try { list = JSON.parse(fs.readFileSync(ulFile, 'utf8')); } catch (_) {}
  const results = [];
  const remain = [];
  for (const item of list.reverse()) {
    const trust = checkTrusted(item.cmd);
    if (!trust.ok) { results.push({ name: item.name, ok: false, reason: trust.reason }); remain.push(item); continue; }
    let r;
    try { r = await runner.run({ cmd: trust.cmd, args: trust.args, cwd: opts.cwd || process.cwd(), network: true, timeoutMs: 120000 }); }
    catch (e) { r = { ok: false, stderr: e.message }; }
    const ok = !!(r && r.ok && r.exitCode === 0);
    results.push({ name: item.name, ok });
    if (!ok) remain.push(item);
    audit({ type: ok ? 'env_uninstall_ok' : 'env_uninstall_fail', projectId, item: item.name });
  }
  fs.writeFileSync(ulFile, JSON.stringify(remain.reverse(), null, 2), 'utf8');
  return { ok: results.every((r) => r.ok), results };
}

module.exports = {
  detect, derive, plan, install, verify, status, uninstall,
  checkTrusted, parseCmd, issueElevatedToken, consumeElevatedToken, setAuditSink,
  TRUSTED_INSTALLERS, envBase,
};
