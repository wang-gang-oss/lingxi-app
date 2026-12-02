'use strict';
// Ollama 本机探测与启动（与 lib/ollama 的 HTTP 探测互补）：
//   - 后端 lib/ollama.status() 只探 HTTP 端口，装了没启动 / 没装都报「未运行」，
//     导致向导和提示条把「已装未启动」误判成「没安装」。
//   - 这里从文件系统判断「可执行文件在不在」，从而区分「未安装」与「已装未启动」，
//     并能在应用内把 Ollama 服务拉起来（启动本地模型），不必让用户自己去开始菜单找。
//
// 设计为零业务依赖：只用到 child_process / fs / os / path，以及全局 fetch，
// 因此 Electron 主进程（electron/main.js）和后端（server.js）都能安全地 require。

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const OLLAMA_BASE = (process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/+$/, '');

// 各平台常见安装位置（含一份「装在用户目录」的路径）
function candidatePaths() {
  const home = os.homedir();
  const paths = [];
  if (process.platform === 'win32') {
    paths.push(path.join(home, 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'));
    paths.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Ollama', 'ollama.exe'));
    paths.push(path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Ollama', 'ollama.exe'));
    // 桌面端 GUI：AppData\Local\Ollama\Ollama.exe
    paths.push(path.join(home, 'AppData', 'Local', 'Ollama', 'Ollama.exe'));
  } else if (process.platform === 'darwin') {
    paths.push('/usr/local/bin/ollama');
    paths.push('/opt/homebrew/bin/ollama');
    paths.push('/Applications/Ollama.app/Contents/Resources/ollama');
  } else {
    paths.push('/usr/local/bin/ollama');
    paths.push('/usr/bin/ollama');
  }
  return paths;
}

let installedCache = { at: 0, result: null };
const INSTALL_TTL = 8000;

function whichOllama() {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    let p;
    try {
      p = spawn(cmd, ['ollama'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (_) {
      return resolve(null);
    }
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.on('close', () => resolve(out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null));
    p.on('error', () => resolve(null));
  });
}

// 判断本机是否安装了 Ollama（看可执行文件在不在），命中 8s 短缓存，
// 避免启动向导高频刷新时每次都扫盘。
async function detectInstalled() {
  if (Date.now() - installedCache.at < INSTALL_TTL && installedCache.result) return installedCache.result;
  let found = null;
  for (const p of candidatePaths()) {
    try { if (fs.existsSync(p)) { found = p; break; } } catch (_) {}
  }
  if (!found) {
    const w = await whichOllama();
    if (w && fs.existsSync(w)) found = w;
  }
  const result = { installed: !!found, path: found };
  installedCache = { at: Date.now(), result };
  return result;
}

async function pingUp() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch (_) {
    return false;
  }
}

// 在应用内把 Ollama 服务拉起来：优先启 GUI（它会托管后台服务并最小化为托盘），
// 没有 GUI 时退回到 `ollama serve`。返回 { ok, started, reason?, error? }
async function startServer() {
  const info = await detectInstalled();
  if (!info.installed) return { ok: false, started: false, reason: 'notinstalled' };

  // 已经起来了就不必再拉
  if (await pingUp()) return { ok: true, started: false, reason: 'already' };

  const exe = info.path;
  // Windows 上 GUI 是 Ollama.exe（首字母大写），CLI 是 ollama.exe
  const isGui = /[\\/]Ollama\.exe$/i.test(exe);
  let child;
  try {
    if (isGui) {
      // 启动 GUI：它会拉起后台服务并缩到托盘，不直接抢前台焦点
      child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      // CLI：直接 `ollama serve` 起服务；detached + unref 让它跟本进程解耦
      child = spawn(exe, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
    }
    child.unref();
  } catch (e) {
    return { ok: false, started: false, error: e.message };
  }

  // 轮询最多 ~20s：Ollama 冷启动偏慢，给足时间
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800));
    if (await pingUp()) return { ok: true, started: true };
  }
  // 进程起来了但端口仍不通：多半是启动方式不对，提示用户手动打开
  return { ok: false, started: true, reason: 'timeout' };
}

module.exports = { detectInstalled, startServer, candidatePaths, OLLAMA_BASE };
