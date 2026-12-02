'use strict';
// 统一的 Python 运行时解析：文档解析（extract）与文档生成（office）共用。
//
// 解析顺序：
//   1) 内置便携运行时 runtime/python（安装包自带，换机器装完即用，不依赖目标机器环境）
//   2) 环境变量 PYTHON_BIN
//   3) 系统 Python（常见安装路径 + PATH）
//   4) 系统 Python 但缺依赖 → 自动 pip 装到用户目录，再用 PYTHONPATH 注入
//
// 这样「用户电脑没装 Python / 装了但没装 python-docx」两种情况都能自动兜住。

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CHECK = 'import docx, openpyxl, pptx; print("ok")';
const CHECK_PDF = 'import pypdfium2; print("ok")';

// 用户级依赖目录（系统 Python 缺依赖时补装到这里，不需要管理员权限）
const USER_LIBS = path.join(os.homedir(), '.lingxi', 'pylibs');

function bundledCandidates() {
  const exe = process.platform === 'win32' ? 'python.exe' : path.join('bin', 'python3');
  const rel = path.join('runtime', 'python', exe);
  const list = [];
  if (process.resourcesPath) list.push(path.join(process.resourcesPath, rel));
  list.push(path.join(__dirname, '..', rel)); // 开发态（项目根/runtime/python）
  return list;
}

// 常见 Windows 安装目录（Python 官方安装器默认位置 + 用户目录）
function commonWindowsBins() {
  if (process.platform !== 'win32') return [];
  const roots = [
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python'),
    'C:\\Program Files\\Python',
    'C:\\Program Files (x86)\\Python',
  ];
  const out = [];
  for (const root of roots) {
    let dirs = [];
    try { dirs = fs.readdirSync(root); } catch (_) { continue; }
    for (const d of dirs) {
      if (!/^Python3\d{1,2}$/.test(d)) continue;
      const exe = path.join(root, d, 'python.exe');
      if (fs.existsSync(exe)) out.push(exe);
    }
  }
  // 新版本优先
  out.sort((a, b) => (b.match(/Python3(\d+)/) || [])[1] - (a.match(/Python3(\d+)/) || [])[1]);
  return out;
}

function systemCandidates() {
  const list = [];
  if (process.env.PYTHON_BIN) list.push({ bin: process.env.PYTHON_BIN, pre: [] });
  for (const b of commonWindowsBins()) list.push({ bin: b, pre: [] });
  // py 启动器（多个 Python 版本时让它自己挑）
  if (process.platform === 'win32') list.push({ bin: 'py', pre: ['-3'] });
  list.push({ bin: 'python3', pre: [] });
  list.push({ bin: 'python', pre: [] });
  return list;
}

function run(bin, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(opts.env || {}) },
      });
    } catch (e) {
      return resolve({ code: -2, out: '', err: e.message });
    }
    let out = '';
    let err = '';
    const timeout = opts.timeout || 20000;
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({ code: -1, out, err: err + '\n[超时]' });
    }, timeout);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -2, out, err: err + e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    if (opts.input) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

async function check(bin, pre, env) {
  const r = await run(bin, [...pre, '-c', CHECK], { env });
  if (r.code !== 0 || !/ok/.test(r.out)) return { ok: false, detail: (r.err || r.out || '').trim().slice(0, 200) };
  const p = await run(bin, [...pre, '-c', CHECK_PDF], { env });
  return { ok: true, pdf: p.code === 0 && /ok/.test(p.out) };
}

let cached = null;

/**
 * 解析可用运行时。
 * @param {boolean} force 强制重新探测
 * @returns {Promise<{bin:string|null, pre:string[], ok:boolean, pdf:boolean, source:string, error:string|null, env?:object}>}
 */
async function ready(force = false) {
  if (!force && cached) return cached;

  // 1) 内置便携运行时
  for (const bin of bundledCandidates()) {
    if (!fs.existsSync(bin)) continue;
    const r = await check(bin, []);
    if (r.ok) {
      cached = { bin, pre: [], ok: true, pdf: r.pdf, source: 'bundled', error: null };
      return cached;
    }
  }

  // 2/3) 系统 Python
  for (const c of systemCandidates()) {
    const r = await check(c.bin, c.pre, {});
    if (r.ok) {
      cached = { bin: c.bin, pre: c.pre, ok: true, pdf: r.pdf, source: 'system', error: null };
      return cached;
    }
  }

  // 4) 系统有 Python 但缺依赖：如果之前补装过，就用 PYTHONPATH 注入
  if (fs.existsSync(USER_LIBS)) {
    for (const c of systemCandidates()) {
      const r = await check(c.bin, c.pre, { PYTHONPATH: USER_LIBS });
      if (r.ok) {
        cached = { bin: c.bin, pre: c.pre, ok: true, pdf: r.pdf, source: 'userlibs', error: null, env: { PYTHONPATH: USER_LIBS } };
        return cached;
      }
    }
  }

  cached = {
    bin: null,
    pre: [],
    ok: false,
    pdf: false,
    source: 'none',
    error: '未找到可用的 Python 运行时（内置运行时缺失，本机也没有安装 python-docx/openpyxl/python-pptx）',
  };
  return cached;
}

/**
 * 给系统 Python 补装依赖（内置运行时缺失时的兜底）。
 * 装到 ~/.lingxi/pylibs，不需要管理员权限。
 */
async function installDeps(log = () => {}) {
  const pkgs = ['python-docx', 'openpyxl', 'python-pptx', 'pypdfium2'];
  let last = '';
  for (const c of systemCandidates()) {
    const has = await run(c.bin, [...c.pre, '-c', 'import sys; print(sys.version)'], { timeout: 15000 });
    if (has.code !== 0) continue;
    const r = await run(
      c.bin,
      [...c.pre, '-m', 'pip', 'install', '--no-warn-script-location', '--disable-pip-version-check',
        '--target', USER_LIBS, '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple', ...pkgs],
      { timeout: 600000 }
    );
    log(r.out + r.err);
    if (r.code === 0) {
      cached = null;
      const st = await ready(true);
      if (st.ok) return { ok: true, ...st };
    }
    last = (r.err || r.out || '').slice(-300);
  }
  return { ok: false, error: last || '本机没有可用的 Python，无法自动补装依赖（请重装灵犀安装包以恢复内置运行时）' };
}

/** 读取运行时信息，用于自检展示 */
async function info() {
  const st = await ready();
  return {
    ok: st.ok,
    source: st.source,
    bin: st.bin,
    pdf: !!st.pdf,
    detail: st.ok ? (st.source === 'bundled' ? '使用内置运行时' : st.source === 'system' ? '使用本机 Python' : '使用已补装的依赖') : st.error,
  };
}

module.exports = { ready, installDeps, info, run, USER_LIBS };
