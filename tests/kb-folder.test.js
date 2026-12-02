'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const sv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

ok('后端有批量导入路由并复用 enqueueIngest', () => {
  assert.ok(/app\.post\('\/api\/kb\/upload-batch'/.test(sv));
  const route = sv.match(/app\.post\('\/api\/kb\/upload-batch'[\s\S]{0,2200}/);
  assert.ok(route && /upload\.array\('files', 100\)/.test(route[0]), '未限制文件数');
  assert.ok(route && /enqueueIngest\(f\.buffer, base, \{ groupId \}\)/.test(route[0]), '未复用入库队列');
  assert.ok(route && /extract\.SUPPORTED\.has\(ext\)/.test(route[0]), '未过滤类型');
  assert.ok(route && /40 \* 1024 \* 1024/.test(route[0]), '未限制单文件大小');
  assert.ok(route && /base\.startsWith\('\.'\)/.test(route[0]), '未跳过隐藏文件');
});

ok('前端有文件夹选择入口（webkitdirectory）', () => {
  assert.ok(/id="kb-folder-btn"/.test(html));
  assert.ok(/id="kb-folder-file"[^>]*webkitdirectory/.test(html));
});

ok('前端批量请求走 upload-batch 并等待索引完成', () => {
  const seg = app.match(/kbFolderFile\.addEventListener\('change'[\s\S]{0,1400}/);
  assert.ok(seg, '未找到文件夹 change 处理');
  assert.ok(/\/api\/kb\/upload-batch/.test(seg[0]));
  assert.ok(/waitForIngest\(ids\)/.test(seg[0]), '未等待索引');
  assert.ok(/fd\.append\('files'/.test(seg[0]));
});

ok('不递归、不写目录映射（保持数据格式不变）', () => {
  const route = sv.match(/app\.post\('\/api\/kb\/upload-batch'[\s\S]{0,2200}/);
  assert.ok(route && !/webkitRelativePath/.test(route[0]), '后端不应记录目录路径');
  assert.ok(route && !/source:/.test(route[0]), '不应复用 URL 的 source 字段');
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
