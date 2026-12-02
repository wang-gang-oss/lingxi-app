'use strict';
// 打包前把"后端要用的东西"暂存到 build/app-server。
//
// 为什么要多这一步：
//   electron-builder 的 extraResources 如果写 from: "."（项目根），会把同一批文件从 app.asar
//   里一并剔掉 —— 表现为打包报错 `package.json was not found in this archive`。
//   所以先把后端单独拷到一个干净目录，extraResources 只指向那里，asar 那边就不受影响。
//
// 另外：子进程读不了 asar，后端必须以普通目录形式放在 resources/app-server。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'build', 'app-server');

// 后端运行时真正需要的文件（与 server.js 的 require 一一对应）
const FILES = ['server.js', 'index.html', 'app.js', 'styles.css', 'package.json'];
const DIRS = ['lib', 'assets'];
// 由后端静态目录提供、与主界面同源的页面（可直接 fetch /api/*，不用处理跨域）
const EXTRA = [
  path.join('electron', 'setup.html'), // 首启向导
  path.join('electron', 'quick.html'), // 快捷问答浮窗
  path.join('electron', 'icon.png'),   // 浮窗里的品牌头像
];

// 只在构建期存在、运行时用不到的包（npm 树拿不到时的兜底）
const SKIP_MODULES = /^(electron|electron-builder|electron-updater|electron-builder-[\w-]+|electron-winstaller|app-builder-lib|app-builder-bin|dmg-builder|builder-util|builder-util-runtime|@electron|@electron-builder|@electron-internal|@types|@malept|7zip-bin|postject|node-gyp)(\/|\\|$)/;

// 用 npm 的生产依赖树来确定要带哪些包。
// 直接用 node_modules 全拷会把 electron-winstaller / node-gyp / postject 这类构建期包
// 一起塞进安装包（实测多出 100MB 左右），所以这里按依赖树精确挑。
function prodModules() {
  const { execFileSync } = require('child_process');
  const win = process.platform === 'win32';
  const cmd = win ? 'npm.cmd' : 'npm';
  const args = ['ls', '--omit=dev', '--all', '--parseable'];
  // Windows 上 .cmd 不能直接 spawn（EINVAL），必须经 shell
  const run = (withShell) =>
    execFileSync(cmd, args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 90000,
      windowsHide: true,
      shell: withShell,
    });
  let raw = null;
  try {
    raw = win ? run(true) : run(false);
  } catch (e) {
    try {
      raw = run(true);
    } catch (e2) {
      console.warn(`[stage-server] 依赖树获取失败（${e2.message}），回退为全量拷贝`);
      return null;
    }
  }
  try {
    const nm = path.join(ROOT, 'node_modules');
    const rels = new Set();
    for (const line of String(raw).split(/\r?\n/)) {
      const p = line.trim();
      if (!p || p === ROOT) continue;
      const rel = path.relative(nm, p);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      rels.add(rel);
    }
    return [...rels];
  } catch (e) {
    console.warn(`[stage-server] 依赖树解析失败（${e.message}）`);
    return null;
  }
}

function fresh(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    // 某些环境（带删除守卫）会拒绝批量删除；此时就地覆盖，残留文件不影响运行
    console.warn(`[stage-server] 旧目录未清理干净（${e.message}），将就地覆盖`);
  }
}

function copyFile(rel) {
  const src = path.join(ROOT, rel);
  const dst = path.join(OUT, rel);
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function main() {
  fresh(OUT);
  fs.mkdirSync(OUT, { recursive: true });

  // 暂存目录里绝不能带运行时数据：万一有人在暂存目录里试跑过后端，
  // 会留下 data/config.json，打进去就会把开发者的设置带给用户。
  const strayData = path.join(OUT, 'data');
  if (fs.existsSync(strayData)) {
    try {
      fs.rmSync(strayData, { recursive: true, force: true });
      console.log('[stage-server] 已清除暂存目录里残留的 data');
    } catch (e) {
      throw new Error(`暂存目录残留 data 且无法清除：${e.message}`);
    }
  }

  let missing = [];
  for (const f of FILES.concat(EXTRA)) {
    if (!copyFile(f)) missing.push(f);
  }
  for (const d of DIRS) {
    const src = path.join(ROOT, d);
    if (!fs.existsSync(src)) { missing.push(d); continue; }
    fs.cpSync(src, path.join(OUT, d), { recursive: true });
  }

  // 生产依赖及其传递依赖
  const nm = path.join(ROOT, 'node_modules');
  if (fs.existsSync(nm)) {
    const rels = prodModules();
    if (rels && rels.length) {
      for (const rel of rels) {
        if (SKIP_MODULES.test(rel.split(path.sep).join('/'))) continue;
        const src = path.join(nm, rel);
        const dst = path.join(OUT, 'node_modules', rel);
        if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
        fs.cpSync(src, dst, { recursive: true, dereference: true });
      }
      console.log(`[stage-server] 生产依赖 ${rels.length} 项`);
    } else {
      // 兜底：全量拷贝，只剔掉明确的构建期大包
      fs.cpSync(nm, path.join(OUT, 'node_modules'), {
        recursive: true,
        dereference: true,
        filter: (src) => {
          const rel = path.relative(nm, src);
          if (!rel) return true;
          const norm = rel.split(path.sep).join('/');
          if (norm === '.bin') return false;
          return !SKIP_MODULES.test(norm);
        },
      });
    }
  }

  if (missing.length) {
    throw new Error(`暂存后端缺少必要文件：${missing.join(', ')}`);
  }

  // 自检：入口能在暂存目录里被解析到
  const entry = path.join(OUT, 'server.js');
  if (!fs.existsSync(entry)) throw new Error('暂存后端缺少 server.js');

  console.log(`[stage-server] 已暂存到 ${path.relative(ROOT, OUT)}`);
}

module.exports = main;

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`[stage-server] 失败：${e.message}`);
    process.exit(1);
  }
}
