'use strict';
// electron-builder 的 beforePack 钩子：
//   1. 内置 Python 运行时缺失时先构建（build-runtime.js，文档解析/生成全靠它）；
//   2. 打包前把后端暂存到 build/app-server（逻辑都在 stage-server.js）。

const fs = require('fs');
const path = require('path');
const stage = require('./stage-server');

module.exports = async function beforePack() {
  const pyExe = path.join(__dirname, '..', 'runtime', 'python', 'python.exe');
  const pyDeps = path.join(__dirname, '..', 'runtime', 'python', 'Lib', 'site-packages', 'docx', '__init__.py');
  if (!fs.existsSync(pyExe) || !fs.existsSync(pyDeps)) {
    console.log('[before-pack] 内置 Python 运行时缺失，开始构建…');
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'build-runtime.js')], {
      stdio: 'inherit',
    });
  }
  stage();
};
