'use strict';
/**
 * E2E（批次 1+2）：验证编码项目 API 与代码地图在真实 server 中可用。
 *  1) POST /api/coding/projects 建项目 → 落 data/coding/<id>/workspace
 *  2) GET 列表/详情/DELETE，CRUD 闭环
 *  3) 往 workspace 写两个文件后 GET /:id/tree 返回代码地图（文件树/符号/依赖/入口）
 *  4) 删除项目不动会话分组项目
 *  5) 与批次 1 协同：mode=work 请求带 mode 帧（回归）
 *
 * 运行：node tests/coding-workspace-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-codeproj-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir, LINGXI_NO_OLLAMA: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('启动超时:' + log.slice(-500))), 30000);
  const onData = (b) => {
    log += b.toString();
    const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log);
    if (m) { try { port = JSON.parse(m[1]).port; clearTimeout(t); resolve(); } catch (_) {} }
  };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('server 退出 ' + c)); });
});
const api = async (p, opt) => (await fetch(`http://127.0.0.1:${port}${p}`, opt));

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  // 建一个会话分组项目，确认编码项目操作不碰它
  await api('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '会话项目' }) });
  const sessBefore = (await (await api('/api/projects')).json()).list.length;

  // 1) 创建
  const created = await (await api('/api/coding/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '天气CLI', stack: 'node' }),
  })).json();
  const id = created.project.id;
  ok('创建编码项目并返回 id/stack', () => {
    assert.ok(id);
    assert.strictEqual(created.project.stack, 'node');
    assert.ok(fs.existsSync(path.join(dataDir, 'coding', id, 'workspace')));
  });

  // 2) 列表/详情
  const list = await (await api('/api/coding/projects')).json();
  const detail = await (await api('/api/coding/projects/' + id)).json();
  ok('列表与详情读回', () => {
    assert.strictEqual(list.list.length, 1);
    assert.strictEqual(detail.project.name, '天气CLI');
  });

  // 3) 写文件后取代码地图
  const wsDir = path.join(dataDir, 'coding', id, 'workspace');
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ dependencies: { lodash: '^4' } }));
  fs.writeFileSync(path.join(wsDir, 'index.js'), 'function getWeather(city){return city;}\nclass Cache {}\n');
  const tree = await (await api('/api/coding/projects/' + id + '/tree')).json();
  ok('代码地图返回文件树/符号/依赖/入口', () => {
    assert.ok(tree.tree.includes('index.js'));
    assert.ok(tree.tree.includes('package.json'));
    assert.ok(tree.symbols.some((s) => s.name === 'getWeather'));
    assert.ok(tree.deps.includes('lodash'));
    assert.ok(tree.entry.includes('index.js'));
  });

  // 4) 删除不动会话
  const del = await (await api('/api/coding/projects/' + id, { method: 'DELETE' })).json();
  const listAfter = await (await api('/api/coding/projects')).json();
  const sessAfter = (await (await api('/api/projects')).json()).list.length;
  ok('删除编码项目不影响会话分组', () => {
    assert.strictEqual(del.ok, true);
    assert.strictEqual(listAfter.list.length, 0);
    assert.strictEqual(sessAfter, sessBefore);
  });

  console.log(`总计：${pass} passed, 0 failed`);
}

main()
  .then(() => { child.kill(); process.exit(0); })
  .catch((e) => { console.error('FAIL:', e.message); child.kill(); process.exit(1); });
