'use strict';
/**
 * E2E（批次 3B）：验证 GUI API 在真实 server 中可用、护栏生效、venv 未就绪时优雅降级。
 *  1) GET /gui/availability → 返回 venv 状态与自举指引
 *  2) POST /gui/confirm → 签发一次性令牌
 *  3) POST /gui/act：chat 档 / readonly 被护栏拦截（403）
 *  4) POST /gui/act：敏感应用（网银）拒绝、白名单外拒绝
 *  5) POST /gui/act：work 档 + 合法安装器 → venv 未就绪时返回自举指引（不崩溃、不乱点）
 *  6) GET /gui/shots + POST /gui/stop → 路由可用
 *
 * 运行：node tests/gui-driver-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-gui-'));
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
const post = (p, body) => api(p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
});

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  const created = await (await post('/api/coding/projects', { name: 'GUI测试', stack: 'node' })).json();
  const id = created.project.id;
  const base = `/api/coding/projects/${id}/gui`;

  // 1) availability
  const av = await (await api(base + '/availability')).json();
  ok('availability 返回 venv 状态与 python 路径', () => {
    assert.equal(typeof av.available, 'boolean');
    assert.ok(av.python);
  });

  // 2) confirm 令牌
  const cf = await (await post(base + '/confirm', { mode: 'work', freedom: 'auto', op: 'click', text: '删除' })).json();
  ok('confirm 签发一次性令牌', () => {
    assert.ok(cf.token);
    assert.ok(cf.expiresAt > Date.now());
  });

  // 3) chat 档 / readonly 被拦（403）
  const chat = await post(base + '/act', { mode: 'chat', freedom: 'plan', app: 'Setup', intent: { op: 'click', x: 1, y: 2 } });
  const ro = await post(base + '/act', { mode: 'work', freedom: 'readonly', app: 'Setup', intent: { op: 'click', x: 1, y: 2 } });
  ok('chat 档 GUI 被 403 拦截', () => assert.equal(chat.status, 403));
  ok('readonly 下 click 被 403 拦截', () => assert.equal(ro.status, 403));

  // 4) 敏感应用 / 白名单外拒绝
  const bank = await post(base + '/act', { mode: 'work', freedom: 'auto', app: '招商银行网银', intent: { op: 'click', x: 1, y: 2 } });
  const rando = await post(base + '/act', { mode: 'work', freedom: 'auto', app: '某游戏', intent: { op: 'click', x: 1, y: 2 } });
  ok('敏感应用（网银）被 403 拒绝', () => assert.equal(bank.status, 403));
  ok('白名单外应用被 403 拒绝', () => assert.equal(rando.status, 403));

  // 5) work 档合法安装器 → venv 未就绪时优雅返回自举指引（200 + 原因，不崩溃）
  const legit = await (await post(base + '/act', {
    mode: 'work', freedom: 'auto', app: 'Setup', newSession: true,
    intent: { op: 'click', x: 1, y: 2 },
  })).json();
  ok('venv 未就绪时返回自举指引而非崩溃', () => {
    assert.equal(legit.result.ok, false);
    assert.match(legit.result.reason, /自举|未就绪/);
  });

  // 6) shots / stop
  const shots = await (await api(base + '/shots')).json();
  const stopped = await (await post(base + '/stop', {})).json();
  ok('shots 与 stop 路由可用', () => {
    assert.ok(shots.dir);
    assert.ok(Array.isArray(shots.shots));
    assert.equal(stopped.ok, true);
  });

  console.log(`总计：${pass} passed, 0 failed`);
}

main()
  .then(() => { child.kill(); process.exit(0); })
  .catch((e) => { console.error('FAIL:', e.message, '\n', log.slice(-800)); child.kill(); process.exit(1); });
