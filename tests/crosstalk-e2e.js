'use strict';
/**
 * E2E：复现「问特朗普，答案却串进 LGDnbw 的旧答案」。
 * 同一 convId 里连续两问，抓每一轮最终答案。
 * 运行：node tests/crosstalk-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-cross-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('启动超时:' + log.slice(-400))), 30000);
  const onData = (b) => { log += b.toString(); const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log); if (m) { try { port = JSON.parse(m[1]).port; clearTimeout(t); resolve(); } catch (_) {} } };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('退出' + c)); });
});

async function turn(convId, text, history) {
  const messages = [...history, { role: 'user', content: text }];
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, convId, modelRef: 'local:gemma3:4b', web: true }),
  });
  const raw = await res.text();
  let final = '', body = '';
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data:')) continue;
    let d; try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (d.type === 'answer_replace') final = d.text || final;
    if (d.type === 'reuse') console.log('  [复用帧]', JSON.stringify(d).slice(0, 300));
    if (d.choices && d.choices[0] && d.choices[0].delta && d.choices[0].delta.content) body += d.choices[0].delta.content;
  }
  return { answer: final || body.trim(), raw };
}

async function main() {
  await ready; console.log('端口', port);
  const convId = 'case-' + Date.now();
  console.log('\n--- 第1轮：LGDnbw下一场比赛是哪天 ---');
  const r1 = await turn(convId, 'LGDnbw下一场比赛是哪天', []);
  console.log('答案1:', r1.answer.slice(0, 300));
  const history = [
    { role: 'user', content: 'LGDnbw下一场比赛是哪天' },
    { role: 'assistant', content: 'LGDnbw下一场比赛是11月19日。' },
  ];
  console.log('\n--- 第2轮：特朗普什么时候来中国（历史里故意留一条LGD答案）---');
  const r2 = await turn(convId, '特朗普什么时候来中国', history);
  console.log('答案2:', r2.answer.slice(0, 400));
  console.log('\n=== 串台检查 ===');
  const leaked = /LGD|nbw|下一场/i.test(r2.answer);
  console.log(leaked ? '✗ 串台：答案2里出现了LGD/下一场内容' : '✓ 无串台');
}

main().then(() => { child.kill('SIGTERM'); setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {} process.exit(0); }, 300); })
  .catch((e) => { console.error('异常', e.stack); console.error(log.slice(-1000)); child.kill('SIGTERM'); setTimeout(() => process.exit(1), 300); });
