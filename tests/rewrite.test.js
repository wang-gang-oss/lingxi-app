'use strict';
/**
 * 回归测试：改写问题接口必须正确解析 modelRef。
 * 用户实测报错「改写失败：模型调用失败 HTTP 400 {"error":"invalid model name"}」，
 * 根因是把 `local:gemma3:4b` 整个当成了 Ollama 模型名。
 * 运行：node tests/rewrite.test.js
 */
const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let log = '';
let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('后端启动超时：' + log.slice(-400))), 20000);
  const onData = (buf) => {
    log += buf.toString();
    const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log);
    if (m) {
      try { port = JSON.parse(m[1]).port; clearTimeout(t); resolve(); } catch (_) {}
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('后端提前退出 ' + c)); });
});

async function main() {
  await ready;
  console.log(`后端已就绪：127.0.0.1:${port}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  const r = await fetch(`http://127.0.0.1:${port}/api/rewrite`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: ctrl.signal,
    body: JSON.stringify({ text: '杭州LGDnbw最近的比赛', modelRef: 'local:gemma3:4b' }),
  });
  const j = await r.json();
  clearTimeout(timer);
  console.log(`HTTP ${r.status}`, JSON.stringify(j));
  assert.strictEqual(r.status, 200, '改写接口未返回 200：' + JSON.stringify(j));
  assert(j.text && j.text.length > 5, '改写结果为空');
  assert(!/invalid model name/.test(JSON.stringify(j)), '仍然把 modelRef 当成了模型名');
  console.log('\n✅ 改写接口通过（local: 前缀已正确剥离）');
}

main()
  .catch((e) => { console.error('\n❌ ' + e.message); process.exitCode = 1; })
  .finally(() => { try { child.kill(); } catch (_) {} });
