'use strict';
// 构建内置 Python 运行时：runtime/python（含 python-docx / openpyxl / python-pptx / pypdfium2）
//
// 为什么内置：
//   用户机器不一定装过 Python，装了也不一定有这些库。内置一份便携运行时后，
//   文档导入/文档生成在任何机器上装完就能用，不联网、不需要管理员权限。
//
// 用法：node scripts/build-runtime.js [--force]
//   --force  已存在也重新构建

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const RUNTIME = path.join(ROOT, 'runtime');
const PY = path.join(RUNTIME, 'python');
const ZIP = path.join(RUNTIME, 'py-embed.zip');
const VER = '3.12.10';
const URL = `https://www.python.org/ftp/python/${VER}/python-${VER}-embed-amd64.zip`;
const PKGS = ['python-docx', 'openpyxl', 'python-pptx', 'pypdfium2', 'pywin32'];
const MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple';

// 找一个能跑 pip 的“宿主 Python”（只用于往目标目录装包，不会装进它自己）
function hostPython() {
  const cands = [
    process.env.PYTHON_BIN,
    ...(process.platform === 'win32'
      ? [`${process.env.LOCALAPPDATA}\\Programs\\Python\\Python312\\python.exe`]
      : []),
    'python3',
    'python',
  ].filter(Boolean);
  for (const bin of cands) {
    try {
      execFileSync(bin, ['-c', 'import pip'], { stdio: 'ignore', timeout: 20000 });
      return bin;
    } catch (_) {}
  }
  return null;
}

function main() {
  const force = process.argv.includes('--force');
  fs.mkdirSync(RUNTIME, { recursive: true });

  const hasExe = fs.existsSync(path.join(PY, 'python.exe'));
  const hasDeps = fs.existsSync(path.join(PY, 'Lib', 'site-packages', 'docx', '__init__.py'));
  if (!force && hasExe && hasDeps) {
    console.log('[build-runtime] 已存在且完整，跳过（--force 可重建）');
    return;
  }

  if (force) {
    try { fs.rmSync(PY, { recursive: true, force: true }); } catch (_) {}
  }

  if (!hasExe || force) {
    console.log(`[build-runtime] 下载 Python ${VER} embeddable`);
    execFileSync('curl', ['-L', '--fail', '--max-time', '600', '-o', ZIP, URL], { stdio: 'inherit' });
    fs.mkdirSync(PY, { recursive: true });
    // Windows 10+ 自带 bsdtar，可直接解 zip
    execFileSync('tar', ['-xf', ZIP, '-C', PY], { stdio: 'inherit' });
    fs.unlinkSync(ZIP);
  }

  // 打开 site-packages（嵌入式发行版默认关闭）
  const pth = path.join(PY, 'python312._pth');
  fs.writeFileSync(pth, 'python312.zip\n.\nLib\\site-packages\n\nimport site\n');
  fs.mkdirSync(path.join(PY, 'Lib', 'site-packages'), { recursive: true });

  const host = hostPython();
  if (!host) throw new Error('找不到可用的宿主 Python（需要它执行 pip install --target）');
  console.log(`[build-runtime] 用 ${host} 安装依赖到内置运行时`);
  execFileSync(
    host,
    ['-m', 'pip', 'install', '--no-warn-script-location', '--disable-pip-version-check',
      '--target', path.join(PY, 'Lib', 'site-packages'), '-i', MIRROR, ...PKGS],
    { stdio: 'inherit' }
  );

  // 自检
  execFileSync(path.join(PY, 'python.exe'), ['-c', 'import docx, openpyxl, pptx, pypdfium2; print("deps ok")'], {
    stdio: 'inherit',
  });
  console.log('[build-runtime] 完成：runtime/python');
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(`[build-runtime] 失败：${e.message}`);
    process.exit(1);
  }
}
