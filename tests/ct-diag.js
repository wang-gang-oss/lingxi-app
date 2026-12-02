'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ctdiag-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT, env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '', port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), 30000);
  const onData = (b) => { log += b.toString(); const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log); if (m) { port = JSON.parse(m[1]).port; clearTimeout(t); resolve(); } };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('exit ' + c)); });
});
async function ask(messages, tag) {
  console.log(`\n===== ${tag} =====`);
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, modelRef: 'local:gemma3:4b', web: true, forceFresh: true }),
  });
  const text = await res.text();
  let frameNo = 0, lastType = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    let d; try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (line.includes('[DONE]')) { console.log('[FRAME] [DONE]'); continue; }
    const t = d.type || (d.choices ? 'delta' : '?');
    if (t === 'delta') { if (d.choices[0]?.delta?.content) process.stdout.write(d.choices[0].delta.content); continue; }
    if (['thought', 'answer_replace', 'stats', 'safety', 'web', 'tool'].includes(t)) {
      const txt = d.text || d.title || d.preview || '';
      console.log(`[FRAME ${++frameNo}] ${t}: ${String(txt).slice(0, 160)}`);
      if (t === 'stats') console.log('   stats:', JSON.stringify({ totalMs: d.totalMs, thinkMs: d.thinkMs, genMs: d.genMs, totalTokens: d.totalTokens }));
    }
    lastType = t;
  }
  console.log('\n[STREAM END] lastType=' + lastType + ' bytes=' + text.length);
}
(async () => {
  await ready;
  // 跳过第1轮，直接注入历史
  await ask([
    { role: 'user', content: 'LGDnbw下一场比赛是哪天' },
    { role: 'assistant', content: '目前没有下一场比赛。 2026-03-26以4:3的比分战胜对手后，杭州LGD.NBW成功挺进败者组第二轮，但后续比赛结果显示他们遗憾告别2026王者荣耀挑战者杯淘汰赛舞台。' },
    { role: 'user', content: '特朗普什么时候来深圳' },
  ], '第2轮 特朗普（带 LGD 历史）');
  child.kill('SIGTERM');
  setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {} process.exit(0); }, 300);
})().catch((e) => { console.error(e.stack); console.error(log.slice(-2000)); child.kill('SIGTERM'); process.exit(1); });
