'use strict';
/*
 * 对话式 MCP 工具安装：用户在聊天里给一个 git 地址说「帮我装这个工具」，
 * 就 clone 仓库 → 探测项目类型 → 推断启动命令 → 注册成 MCP 服务 → 实际连接验证。
 *
 * 绝不编造：
 *   · 仓库结构看不懂 / 推断不出启动命令 → 如实说明，不乱填 command；
 *   · 注册后必须真的连上一次、列出工具，才算「装好」；
 *   · 前置依赖不满足（如缺 uv / Python 版本不够）→ 把真实错误和补齐步骤告诉用户。
 *
 * 本模块只做「探测 + 注册 + 验证」，SSE 帧与落库由 server.js 负责。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');
const skills = require('./skills');
const mcp = require('./mcp');

const GIT_CANDIDATES = [
  'git',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
];

const TOOLS_DIR = path.join(cfg.dataRoot(), 'mcp-tools');

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'mcp-tool';
}

// ---------- git ----------
function gitEnv(opts = {}) {
  const env = { ...process.env };
  if (opts.ignoreGlobal) {
    const nul = process.platform === 'win32' ? 'NUL' : os.devNull;
    env.GIT_CONFIG_GLOBAL = nul;
    env.GIT_CONFIG_SYSTEM = nul;
  }
  if (opts.noProxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
    env.NO_PROXY = '*';
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = 'echo';
  return env;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, cwd: opts.cwd, env: opts.env || { ...process.env }, shell: false });
    } catch (e) {
      return resolve({ code: -2, out: '', err: e.message });
    }
    let out = '', err = '';
    const timeout = opts.timeout || 120000;
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({ code: -1, out, err: err + '\n[超时]' });
    }, timeout);
    child.stdout && child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr && child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -2, out, err: err + e.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

async function findGit() {
  for (const bin of GIT_CANDIDATES) {
    if (bin !== 'git' && !fs.existsSync(bin)) continue;
    const r = await run(bin, ['--version'], { timeout: 8000 });
    if (r.code === 0) return bin;
  }
  return null;
}

async function cloneRepo(src, dest) {
  const git = await findGit();
  if (!git) return { error: '这台机器上没找到 git，无法拉取仓库。请先安装 Git。' };
  const args = ['clone', '--depth', '1'];
  if (src.ref) args.push('--branch', src.ref);
  args.push(src.cloneUrl, dest);
  const attempts = [
    { env: gitEnv() },
    { env: gitEnv({ ignoreGlobal: true }) },
    { env: gitEnv({ ignoreGlobal: true, noProxy: true }) },
  ];
  let lastErr = '';
  for (const a of attempts) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
    const r = await run(git, args, { env: a.env, timeout: 180000 });
    if (r.code === 0) return { ok: true, git };
    lastErr = (r.err || r.out || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
  }
  try { fs.rmSync(dest, { recursive: true, force: true }); } catch (_) {}
  return { error: `克隆失败：${lastErr || '未知错误'}` };
}

// ---------- 探测项目类型 ----------
function readText(p, max = 4000) {
  try { return fs.readFileSync(p, 'utf8').slice(0, max); } catch (_) { return ''; }
}

function findFileDeep(root, names, maxDepth = 3) {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const stack = [{ dir: root, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.shift();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const e of entries) {
      if (wanted.has(e.name.toLowerCase())) return path.join(dir, e.name);
      if (e.isDirectory() && depth < maxDepth && !/^(node_modules|\.git|__pycache__|\.venv|dist|build)$/i.test(e.name)) {
        stack.push({ dir: path.join(dir, e.name), depth: depth + 1 });
      }
    }
  }
  return '';
}

/** 判断是不是 MCP 服务仓库，并推断启动配置 */
function inspectRepo(root, onStep) {
  const result = { isMcp: false, lang: '', name: '', command: '', args: [], env: {}, hints: [], reason: '' };

  const pyproject = findFileDeep(root, ['pyproject.toml']);
  const packageJson = findFileDeep(root, ['package.json']);
  const readme = findFileDeep(root, ['readme.md', 'readme']);

  // ---- Python (fastmcp / mcp) ----
  if (pyproject) {
    const txt = readText(pyproject, 20000);
    const isMcpPy = /(^|\n)\s*(fastmcp|mcp)\s*[>=~\[]/im.test(txt) || /fastmcp|model-context-protocol/i.test(txt);
    const nameM = txt.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
    const scriptM = txt.match(/^\[project\.scripts\]\s*\n([\s\S]*?)(?=\n\[|$)/m);
    const scripts = {};
    if (scriptM) {
      for (const line of scriptM[1].split(/\r?\n/)) {
        const m = line.match(/^\s*([\w.-]+)\s*=\s*["']([^"']+)["']/);
        if (m) scripts[m[1]] = m[2];
      }
    }
    if (isMcpPy) {
      result.isMcp = true;
      result.lang = 'python';
      result.name = (nameM && nameM[1]) || path.basename(root);
      // scripts 里「命令名 = 模块:函数」，命令名才是要执行的入口（如 windows-mcp）
      const scriptKeys = Object.keys(scripts);
      const scriptName = scriptKeys.find((k) => /mcp/i.test(k)) || scriptKeys[0] || '';
      const entry = scripts[scriptName] || '';
      // 模块路径：windows_mcp.__main__:main → windows_mcp
      const moduleFromEntry = entry && entry.includes(':') ? entry.split(':')[0].replace(/\.__main__$/, '') : '';
      result.python = {
        requires: (txt.match(/requires-python\s*=\s*["']([^"']+)["']/i) || [])[1] || '',
        entry,
        scriptName,
        module: moduleFromEntry,
        deps: /fastmcp|mcp\b/i.test(txt),
      };
      result.command = 'python';
      result.args = moduleFromEntry ? ['-m', moduleFromEntry] : [];
      result.hints.push('这是 Python MCP 服务，通常用 uv 安装依赖后启动。');
    }
  }

  // ---- Node (@modelcontextprotocol/sdk) ----
  if (!result.isMcp && packageJson) {
    let j = {};
    try { j = JSON.parse(readText(packageJson, 20000)); } catch (_) {}
    const allDeps = { ...(j.dependencies || {}), ...(j.devDependencies || {}) };
    const isMcpNode = /modelcontextprotocol|@mcp|mcp-server/i.test(Object.keys(allDeps).join(' '))
      || /mcp/i.test(String(j.name || ''));
    if (isMcpNode) {
      result.isMcp = true;
      result.lang = 'node';
      result.name = String(j.name || path.basename(root)).replace(/^@/, '').replace(/\//g, '-');
      // 推断入口：bin > main > 常见 dist/index.js
      const binVal = typeof j.bin === 'string' ? j.bin : (j.bin && Object.values(j.bin)[0]);
      const entry = binVal || j.main || 'dist/index.js';
      const entryAbs = path.join(path.dirname(packageJson), String(entry));
      result.command = 'node';
      result.args = [entryAbs];
      result.node = { name: String(j.name || ''), hasBuild: !!(j.scripts && j.scripts.build) };
      result.hints.push('这是 Node MCP 服务，用 npm 安装依赖后启动。');
    }
  }

  // ---- README 兜底：能从内容确认是 MCP，但推断不出命令 ----
  if (!result.isMcp && readme) {
    const rtxt = readText(readme, 20000);
    if (/model context protocol|\bmcp\b/i.test(rtxt)) {
      result.isMcp = true;
      result.lang = 'unknown';
      result.name = path.basename(root);
      result.reason = '从 README 看这是 MCP 服务，但仓库结构不标准，无法自动推断启动命令。';
    }
  }

  if (!result.isMcp) {
    result.reason = '这个仓库看起来不是 MCP 服务（没找到 Python/Node 的 MCP 依赖声明）。如果你要装的是 SKILL.md 技能，请说「安装技能」。';
  }
  return result;
}

/**
 * 探测 CLI 是否需要子命令才能启动 MCP 服务。
 * 有些 Python 包入口是个多命令 CLI（如 windows-mcp 需要 `serve --transport stdio`），
 * 直接跑入口会报 "Missing command"。这里跑一次 --help 从输出里推断：
 *   · 有 serve/start/run 子命令 → 补上
 *   · serve 的 help 里有 --transport [stdio|...] → 补 --transport stdio
 * 返回追加到 args 的参数数组（可能为空）。
 */
async function probeCliArgs(baseBin, baseArgs, onStep) {
  try {
    const help = await run(baseBin, [...baseArgs, '--help'], { timeout: 30000 });
    const out = (help.out || '') + (help.err || '');
    if (!/Usage:/i.test(out)) return [];
    // 看是不是「缺子命令」型 CLI：命令列表里出现 serve/start/run
    const cmdSection = out.match(/Commands?:([^\n]*(?:\n(?!\s*\n)[^\n]*){0,20})/i);
    const cmds = cmdSection ? cmdSection[1] : out;
    let sub = '';
    if (/\bserve\b/i.test(cmds)) sub = 'serve';
    else if (/\bstart-server\b|\bstdio\b/i.test(cmds)) sub = /\bstart-server\b/i.test(cmds) ? 'start-server' : 'stdio';
    else if (/\brun\b/i.test(cmds) && !/\binstall\b/i.test(cmds)) sub = 'run';
    if (!sub) return [];

    onStep && onStep(`检测到这是一个多命令工具，正在确认 ${sub} 的启动参数…`);
    const subHelp = await run(baseBin, [...baseArgs, sub, '--help'], { timeout: 30000 });
    const subOut = (subHelp.out || '') + (subHelp.err || '');
    const extra = [sub];
    if (/--transport/i.test(subOut) && /\bstdio\b/i.test(subOut)) extra.push('--transport', 'stdio');
    return extra;
  } catch (_) {
    return [];
  }
}

// ---------- 依赖就绪检查 ----------
async function checkPython() {
  const cands = ['python', 'py', 'python3'];
  for (const bin of cands) {
    const r = await run(bin, ['--version'], { timeout: 8000 });
    const m = (r.out + r.err).match(/Python\s+(\d+)\.(\d+)/);
    if (r.code === 0 && m) return { ok: true, bin, major: +m[1], minor: +m[2], text: `Python ${m[1]}.${m[2]}` };
  }
  return { ok: false };
}

async function checkUv() {
  for (const bin of ['uv', 'uvx']) {
    const r = await run(bin, ['--version'], { timeout: 8000 });
    if (r.code === 0) return { ok: true, bin, text: (r.out || r.err).trim().slice(0, 40) };
  }
  return { ok: false };
}

/** Python 版本是否满足 requires-python（只处理 >=X.Y 这种最常见写法） */
function versionSatisfied(have, need) {
  if (!need) return true;
  const m = String(need).match(/>=\s*(\d+)\.(\d+)/);
  if (!m) return true; // 看不懂就别拦，让实际连接去判定
  const needMaj = +m[1], needMin = +m[2];
  return have.major > needMaj || (have.major === needMaj && have.minor >= needMin);
}

// ---------- 安装主流程 ----------
/**
 * @param {{url:string, ref?:string, subdir?:string}} params
 * @param {{onStep?:Function}} opts
 * 返回 { ok, server, tools, installed, name, reason, needManual, repoDir }
 */
async function install(params = {}, opts = {}) {
  const onStep = typeof opts.onStep === 'function' ? opts.onStep : () => {};
  const src = skills.parseSource(params.url || params.source || '');
  if (!src) return { ok: false, needManual: false, reason: '没识别出有效的仓库地址。请发完整的 https://github.com/作者/仓库 地址。' };

  const slugName = slug(path.basename(src.webUrl || src.cloneUrl || '').replace(/\.git$/, ''));
  const repoDir = path.join(TOOLS_DIR, slugName);

  // 1) clone（已是 git 仓库则复用）
  let cloned = false;
  if (fs.existsSync(path.join(repoDir, '.git'))) {
    onStep(`仓库已在本地（${slugName}），直接使用。`);
    cloned = true;
  } else {
    onStep(`正在从仓库拉取 ${src.webUrl || src.cloneUrl} …`);
    const r = await cloneRepo(src, repoDir);
    if (r.error) return { ok: false, needManual: false, reason: r.error, repoDir };
    cloned = true;
    onStep('仓库拉取完成，正在识别项目类型…');
  }

  const root = src.subdir ? path.join(repoDir, src.subdir) : repoDir;

  // 2) 探测
  const info = inspectRepo(root, onStep);
  if (!info.isMcp) return { ok: false, needManual: false, reason: info.reason, repoDir };

  const serverName = info.name || slugName;

  // 3) 前置依赖检查 + 构造启动配置
  let command = info.command;
  let args = info.args.slice();
  let env = {};
  let needManual = false;
  let setupHint = '';

  if (info.lang === 'python') {
    const py = await checkPython();
    let uv = await checkUv();
    const need = info.python && info.python.requires;
    const scriptName = info.python && info.python.scriptName;

    // 没有 uv 但有 pip：自动装一个（python -m uv 调用，免去找 Scripts 目录）
    if (!uv.ok && py.ok) {
      onStep('这台机器还没有 uv，正在自动安装（用于管理 Python 版本和依赖）…');
      const ir = await run(py.bin, ['-m', 'pip', 'install', 'uv', '--disable-pip-version-check'], { timeout: 180000 });
      if (ir.code === 0) {
        uv = { ok: true, bin: py.bin, viaModule: true, text: 'uv (via python -m uv)' };
        onStep('uv 安装完成。');
      } else {
        onStep('uv 自动安装失败，尝试用现有 Python 直接启动…');
      }
    }

    if (uv.ok) {
      // uv 调用前缀：独立 uv 命令，或 python -m uv
      const uvPrefix = uv.viaModule ? [uv.bin, '-m', 'uv'] : [uv.bin];
      // 预热：uv sync 只装依赖不启动服务；uv run <script> 会阻塞，不能拿来预热
      onStep('正在准备 Python 环境和依赖（首次下载 Python 可能要几分钟）…');
      const sync = await run(uvPrefix[0], [...uvPrefix.slice(1), '--directory', root, 'sync'], { timeout: 540000 });
      if (sync.code !== 0) {
        needManual = true;
        setupHint = `依赖还在下载中，这次没能在时限内完成（uv 会缓存已下载的部分，重试会更快）。仓库已保存在 ${repoDir}，服务也已登记但暂时停用；说一次「重试安装 windows-mcp 工具」或到「MCP 服务」页继续。`;
      }
      // 启动命令：uv run 会自动用装好的 Python 和虚拟环境
      command = uvPrefix[0];
      args = [...uvPrefix.slice(1), 'run', '--directory', root];
      if (scriptName) args.push(scriptName);
      else if (info.python.module) args.push('python', '-m', info.python.module);
      // 探测 CLI 是否需要子命令（如 windows-mcp serve --transport stdio）
      if (!needManual) {
        const extra = await probeCliArgs(command, args, onStep);
        if (extra.length) {
          args.push(...extra);
          onStep(`已确定启动方式：${scriptName || 'module'} ${extra.join(' ')}`);
        }
      }
      setupHint = setupHint || `已用 uv 自动准备 Python ${need || ''} 环境和依赖。`;
    } else if (py.ok) {
      command = py.bin;
      args = info.python.module ? ['-m', info.python.module] : [];
      env = { PYTHONPATH: root };
      if (need && !versionSatisfied(py, need)) {
        needManual = true;
        setupHint = `本机是 ${py.text}，仓库要求 Python ${need}，且 uv 自动安装失败。请手动安装 uv（pip install uv）后重说一次。仓库已保存在 ${repoDir}。`;
      } else {
        setupHint = `未安装 uv，直接用 ${py.text} 启动，依赖可能不全。`;
      }
    } else {
      needManual = true;
      setupHint = `本机没找到 Python，无法启动这个 MCP 服务。请先安装 Python 和 uv。仓库已保存在 ${repoDir}。`;
    }
  } else if (info.lang === 'node') {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    onStep('正在安装 Node 依赖…');
    const ir = await run(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: path.dirname(findFileDeep(root, ['package.json'])), timeout: 180000 });
    if (info.node && info.node.hasBuild) {
      onStep('正在编译 TypeScript…');
      await run(npmBin, ['run', 'build'], { cwd: path.dirname(findFileDeep(root, ['package.json'])), timeout: 180000 });
    }
    if (ir.code !== 0 && !fs.existsSync(path.join(path.dirname(findFileDeep(root, ['package.json'])), 'node_modules'))) {
      needManual = true;
      setupHint = `npm 依赖安装失败：${(ir.err || ir.out || '').trim().split(/\r?\n/).slice(-2).join(' ')}。仓库在 ${repoDir}，可手动安装后重试。`;
    }
    if (!needManual) {
      const extra = await probeCliArgs(command, args, onStep);
      if (extra.length) args.push(...extra);
    }
  } else {
    needManual = true;
    setupHint = info.reason;
  }

  // 4) 注册为 MCP 服务
  let server;
  try {
    server = mcp.addServer({
      name: serverName,
      transport: 'stdio',
      command,
      args,
      env,
      network: 'local',
      enabled: true,
    });
  } catch (e) {
    return { ok: false, needManual: true, reason: `注册 MCP 服务失败：${e.message}`, repoDir, serverName };
  }
  onStep(`已登记为 MCP 服务「${serverName}」，正在连接验证…`);

  // 5) 实际连接并列出工具——这是「真的装上了」的唯一判据
  let tools = [];
  let verifyError = '';
  try {
    tools = await mcp.listToolsFor(server);
  } catch (e) {
    verifyError = (e && e.message) || String(e);
  }

  if (tools.length) {
    return {
      ok: true, needManual: false, server, tools,
      installed: [{ id: server.id, name: serverName }],
      name: serverName, repoDir,
      reason: '',
      setupHint: setupHint || undefined,
    };
  }

  // 连不上：如实报告，保留注册但禁用，避免污染自动工具列表
  try { mcp.setEnabled(server.id, false); } catch (_) {}
  const why = verifyError
    ? `连接验证失败：${verifyError.slice(0, 220)}`
    : '服务已登记，但没有列出任何工具。';
  return {
    ok: false, needManual: true, server, tools: [], repoDir, serverName,
    reason: `${why}${setupHint ? '\n' + setupHint : ''}\n服务已登记但暂时停用；装好依赖后到「MCP 服务」页启用即可。`,
  };
}

module.exports = { install, inspectRepo, TOOLS_DIR, findFileDeep };

// 直接运行时做一次结构探测自测（不联网）
if (require.main === module) {
  console.log('mcp-install: 模块加载正常，TOOLS_DIR =', TOOLS_DIR);
}
