'use strict';
/**
 * E2E（批次 1）：验证二维闸门在真实 server 中接线正确。
 *  1) GET /api/modes 返回双矩阵与交集规则（前端双切换器的数据源）
 *  2) POST /api/chat 带 mode=work 时，流首帧是 mode 帧，含两个维度与 allowed
 *  3) mode=upgrade+freedom=auto 时，mode 帧里 effectiveFreedom=plan、downgraded=true
 *  4) 缺省（不传 mode）不发 mode 帧，问答行为不变（向后兼容）
 *
 * 运行：node tests/mode-router-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-mode-'));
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
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('server 退出 ' + c)); });
});

function parseFrames(raw) {
  const frames = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const d = line.slice(5).trim();
    if (d === '[DONE]') continue;
    try { frames.push(JSON.parse(d)); } catch (_) {}
  }
  return frames;
}

async function chat(body) {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }], ...body }),
  });
  return parseFrames(await res.text());
}

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  // 1) 元数据
  const defs = await (await fetch(`http://127.0.0.1:${port}/api/modes`)).json();
  ok('/api/modes 返回三维切换器元数据', () => {
    assert.deepStrictEqual(defs.modes.map((m) => m.id), ['chat', 'work', 'upgrade']);
    assert.deepStrictEqual(defs.freedoms.map((f) => f.id), ['auto', 'plan', 'readonly']);
    assert.strictEqual(defs.defaults.mode, 'chat');
    assert.strictEqual(defs.defaults.freedom, 'plan');
    assert.strictEqual(defs.intersection.work.readonly, 'preview');
  });

  // 2) work 档位发 mode 帧
  const workFrames = await chat({ mode: 'work', freedom: 'plan' });
  const mf = workFrames.find((f) => f.type === 'mode');
  ok('mode=work 首发 mode 帧，含两维与 allowed', () => {
    assert.ok(mf, '应有 mode 帧');
    assert.strictEqual(mf.mode, 'work');
    assert.strictEqual(mf.freedom, 'plan');
    assert.strictEqual(mf.allowed.write, true);
    assert.ok(mf.note && mf.note.length > 0);
  });

  // 3) upgrade+auto 降级
  const upFrames = await chat({ mode: 'upgrade', freedom: 'auto' });
  const uf = upFrames.find((f) => f.type === 'mode');
  ok('upgrade+auto 服务端强制回退 plan', () => {
    assert.ok(uf, '应有 mode 帧');
    assert.strictEqual(uf.mode, 'upgrade');
    assert.strictEqual(uf.freedom, 'plan');
    assert.strictEqual(uf.declaredFreedom, 'auto');
    assert.strictEqual(uf.downgraded, true);
  });

  // 4) readonly 帧标记 preview
  const roFrames = await chat({ mode: 'work', freedom: 'readonly' });
  const rf = roFrames.find((f) => f.type === 'mode');
  ok('work+readonly 帧标记 preview 且无副作用', () => {
    assert.strictEqual(rf.behavior, 'preview');
    assert.strictEqual(rf.allowed.sideEffects, false);
  });

  // 5) 缺省不发 mode 帧（向后兼容）
  const defaultFrames = await chat({});
  ok('缺省不传 mode 时不发 mode 帧（老前端无感）', () => {
    assert.strictEqual(defaultFrames.find((f) => f.type === 'mode'), undefined);
  });

  console.log(`总计：${pass} passed, 0 failed`);
}

main()
  .then(() => { child.kill(); process.exit(0); })
  .catch((e) => { console.error('FAIL:', e.message); child.kill(); process.exit(1); });
