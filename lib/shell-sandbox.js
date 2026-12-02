'use strict';
/**
 * 终端命令沙箱（批次 2 · 建地基）
 * ---------------------------------------------------------------------------
 * 让模型能跑测试/构建，但把破坏性关在笼子里：
 *   · 命令白名单：只允许 node/npm/npx/python/pip/git/pytest/jest/vitest/mocha/tsc；
 *     docker 留到 P2。白名单外一律拒绝并审计。
 *   · 分级：只读、项目内写直接跑；网络型需显式允许；危险命令（rm -rf/del/format/系统级）默认拒绝。
 *   · 固定 cwd（必须落在 workspace 内）、不继承敏感环境变量、输出截断、超时 kill。
 *   · 结果（stdout/stderr/退出码/是否超时/是否截断）结构化回喂模型，作为自修复依据。
 *
 * 本模块不做权限判定——调用方先用 mode-router.assertAllowed(v,'shell.run',cwd) 校验过。
 */

const { spawn } = require('child_process');
const path = require('path');

// 批次 3 扩展：加入装机类命令（默认自动装+护栏）。winget/choco/brew/apt 等由 env-setup 的可信源白名单进一步约束。
const WHITELIST = new Set([
  'node', 'npm', 'npx', 'python', 'python3', 'pip', 'pip3', 'git', 'pytest', 'jest', 'vitest', 'mocha', 'tsc',
  'winget', 'choco', 'brew', 'apt', 'apt-get', 'dnf', 'pnpm', 'yarn', 'cargo', 'go',
]);
// 危险子命令/参数片段：命中即拒（比白名单更硬性）
const DANGEROUS = /(?:^|\s)(?:rm\s+-[rf]+|del\s+\/[sq]|format\s+[a-z]:|shutdown|reboot|taskkill|kill\s+-9|mkfs|diskpart)(?:\s|$)/i;
// 网络型命令：安装/克隆/拉包。默认需 allowNetwork 或显式授权。
const NETWORKY = /\b(install|i|add|clone|pull|fetch|update)\b/i;

function isInside(child, parent) {
  if (!child || !parent) return false;
  const lower = process.platform === 'win32' ? (x) => String(x).toLowerCase() : (x) => String(x);
  const c = path.resolve(lower(child));
  const p = path.resolve(lower(parent));
  return c === p || c.startsWith(p + path.sep);
}

/** 构造干净的环境：剥掉敏感项，避免项目代码读到密钥。extra 也参与清洗后再合并。 */
const SENSITIVE_RE = /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|PRIVATE_KEY|_AUTH|COOKIE/i;
function cleanEnv(extra) {
  const env = { ...process.env, ...(extra || {}) };
  for (const k of Object.keys(env)) {
    if (SENSITIVE_RE.test(k)) delete env[k];
  }
  // 避免 agent 的 shell 把 node 退化成 ELECTRON_RUN_AS_NODE 模式
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** 分级：danger | network | readonly | project-write */
function classify(cmd, args) {
  const full = [cmd, ...args].join(' ');
  if (DANGEROUS.test(full)) return 'danger';
  if (NETWORKY.test(args.join(' ')) || (cmd === 'git' && args.includes('clone'))) return 'network';
  const readonlyArgs = /\b(-v|--version|version|status|help|--help|-h|list|ls)\b/i;
  if (args.length === 0 || readonlyArgs.test(args.join(' '))) return 'readonly';
  return 'project-write';
}

/**
 * 是否系统级提权安装（批次 3 · env-setup 用）。
 * 用户级/便携安装不算提权：winget --scope user、npm/pip 装到 workspace、brew（用户目录）。
 * 系统级包管理器（apt/apt-get/dnf）与不带 --scope user 的 winget/choco 视为提权。
 */
const USER_SCOPE_RE = /--scope\s+user|--user\b|-g\b|--global\b/i;
function isElevated(cmd, args) {
  const c = String(cmd || '').toLowerCase();
  const a = Array.isArray(args) ? args : [];
  if (c === 'winget' || c === 'choco') return !USER_SCOPE_RE.test(a.join(' '));
  if (c === 'apt' || c === 'apt-get' || c === 'dnf') return true;
  return false; // npm/pip/pnpm/cargo/brew/go 等默认用户级或项目内
}

/**
 * 执行一条命令。
 * @param {object} o {cmd,args=[],cwd,timeoutMs=45000,maxOutput=20000,network=false,allowDanger=false,env={}}
 * @returns {Promise<{ok,exitCode,stdout,stderr,timedOut,truncated,reason?}>}
 */
function run(o) {
  const cmd = String(o.cmd || '').trim();
  // Windows 下 npm/npx 是 .cmd 脚本：白名单按去后缀名校验，spawn 仍用原名。
  const baseCmd = cmd.replace(/\.cmd$/i, '');
  const args = Array.isArray(o.args) ? o.args.map(String) : [];
  const cwd = o.cwd ? path.resolve(o.cwd) : process.cwd();
  const timeoutMs = Number(o.timeoutMs) || 45000;
  const maxOutput = Number(o.maxOutput) || 20000;

  // 白名单校验
  if (!WHITELIST.has(baseCmd)) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, truncated: false, reason: `命令不在白名单：${cmd}` });
  }
  // cwd 必须在调用方给的 root 内（若给了 allowedRoot）
  if (o.allowedRoot && !isInside(cwd, o.allowedRoot)) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, truncated: false, reason: '工作目录越界' });
  }
  const level = classify(cmd, args);
  if (level === 'danger' && !o.allowDanger) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, truncated: false, reason: '危险命令默认拒绝' });
  }
  if (level === 'network' && !o.network) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, truncated: false, reason: '网络型命令需 allowNetwork 授权', level });
  }
  // 系统级提权安装需显式确认令牌（env-setup 拿到一次性令牌后才传 allowElevated）。
  // 这是沙箱层的兜底：即使调用方忘了判，也不会静默提权。
  const elevated = isElevated(cmd, args);
  if (elevated && !o.allowElevated) {
    return Promise.resolve({ ok: false, exitCode: -1, stdout: '', stderr: '', timedOut: false, truncated: false, reason: '系统级提权安装需一次性确认令牌', level, elevated });
  }

  return new Promise((resolve) => {
    let child;
    try {
      // .cmd/.bat 是 cmd.exe 脚本，必须 shell:true 才能执行（Windows）；其余仍 shell:false。
      // 命令已过白名单 + 危险命令检查，shell:true 的注入面被约束。
      const needShell = /\.(cmd|bat)$/i.test(cmd);
      child = spawn(cmd, args, { cwd, env: cleanEnv(o.env), windowsHide: true, shell: needShell });
    } catch (e) {
      return resolve({ ok: false, exitCode: -1, stdout: '', stderr: e.message, timedOut: false, truncated: false, reason: e.message });
    }
    let stdout = '', stderr = '', truncated = false, timedOut = false;
    const cap = (cur, chunk) => {
      const s = cur + chunk.toString('utf8');
      if (s.length > maxOutput) { truncated = true; return s.slice(0, maxOutput); }
      return s;
    };
    child.stdout.on('data', (b) => { stdout = cap(stdout, b); });
    child.stderr.on('data', (b) => { stderr = cap(stderr, b); });
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch (_) {} }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, exitCode: -1, stdout, stderr: stderr + e.message, timedOut, truncated, level });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: true, exitCode: timedOut ? -2 : (code == null ? -1 : code), stdout, stderr, timedOut, truncated, level });
    });
  });
}

module.exports = { run, classify, cleanEnv, isElevated, WHITELIST, DANGEROUS, isInside };
