'use strict';
// electron-builder 的 afterPack 钩子：把暂存好的后端整体放进 resources/app-server。
//
// 为什么不用 extraResources：
//   1. from 指向项目根时会把同名文件从 app.asar 里"抢走"（表现为 package.json 丢失）；
//   2. 即使 from 指向独立目录，extraResources 仍会过滤掉 node_modules —— 后端就跑不起来。
//   所以干脆不用它，打包完直接把暂存目录整个拷过去，行为完全可控。

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'build', 'app-server');
// 内置 Python 运行时：文档解析/生成全靠它，必须随包走，不能指望目标机器装过
const PY_SRC = path.join(__dirname, '..', 'runtime');

module.exports = async function afterPack(context) {
  const dst = path.join(context.appOutDir, 'resources', 'app-server');
  if (!fs.existsSync(SRC)) {
    throw new Error(`后端暂存目录不存在：${SRC}（beforePack 未执行？）`);
  }

  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(SRC, dst, { recursive: true, force: true, dereference: true });

  // 内置 Python 运行时（含 python-docx / openpyxl / python-pptx / pypdfium2）
  if (!fs.existsSync(PY_SRC)) {
    throw new Error(`内置 Python 运行时缺失：${PY_SRC}（请先运行 scripts/build-runtime.js）`);
  }
  fs.cpSync(PY_SRC, path.join(dst, 'runtime'), { recursive: true, force: true, dereference: true });
  console.log('[after-pack] 内置 Python 运行时已随包');

  // 自检：关键文件与依赖必须都在，否则装完打不开
  const need = [
    'server.js',
    'index.html',
    'app.js',
    'styles.css',
    'electron/setup.html',
    'electron/quick.html',
    'electron/icon.png',
    'lib/kb.js',
    'lib/python-runtime.js',
    'lib/agent.js',
    'lib/agent-chat.js',
    'lib/websearch.js',
    'lib/config.js',
    'lib/triage.js',
    'lib/conv.js',
    'lib/safety.js',
    'lib/gen-attach.js',
    'lib/chat-doc.js',
    'lib/output-router.js',
    'lib/output-tools.js',
    'lib/mcp.js',
    'runtime/python/python.exe',
    'runtime/python/Lib/site-packages/docx/__init__.py',
    'node_modules/express/index.js',
    'node_modules/multer/index.js',
  ];
  const missing = need.filter((rel) => !fs.existsSync(path.join(dst, rel)));
  if (missing.length) {
    throw new Error(`打包后的后端缺少文件：${missing.join(', ')}`);
  }

  console.log(`[after-pack] 后端已就位：${path.relative(context.appOutDir, dst)}`);
};
