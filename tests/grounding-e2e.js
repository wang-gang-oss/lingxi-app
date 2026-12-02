'use strict';
/**
 * E2E：真实跑一遍「LGDnbw下一场比赛是哪天」，验证接地校验拦住编造答案。
 * 用隔离数据目录 + 本地模型，不污染用户的真实对话。
 * 运行：node tests/grounding-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ground-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let log = '';
let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('启动超时：' + log.slice(-500))), 30000);
  const onData = (buf) => {
    log += buf.toString();
    const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log);
    if (m) { try { port = JSON.parse(m[1]).port; clearTimeout(t); resolve(); } catch (_) {} }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('服务提前退出 ' + c)); });
});

async function ask(question) {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: question }],
      modelRef: 'local:gemma3:4b',
      web: true,
      forceFresh: true,
    }),
  });
  const text = await res.text();
  // 解析 SSE：累积 answer_replace（最终替换）与最后的正文 delta
  let finalAnswer = '';
  const lines = text.split('\n');
  let curEvent = '';
  for (const line of lines) {
    if (line.startsWith('event:')) { curEvent = line.slice(6).trim(); continue; }
    if (!line.startsWith('data:')) continue;
    let d;
    try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (d.type === 'answer_replace') finalAnswer = d.text || finalAnswer;
    if (d.type === 'thought' && /编造|未通过事实核对|替换为基于检索/.test(d.text || '')) {
      console.log('  [拦截日志]', d.text);
    }
  }
  // 从完整文本里抽最后一段人类可读答案（SSE delta 拼起来）
  let body = '';
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    let d;
    try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (d.choices && d.choices[0] && d.choices[0].delta && d.choices[0].delta.content) {
      body += d.choices[0].delta.content;
    }
  }
  return { finalAnswer, body: body.trim(), raw: text };
}

async function main() {
  await ready;
  console.log('服务就绪，端口', port);
  const q = 'LGDnbw下一场比赛是哪天';
  const r = await ask(q);
  const answer = r.finalAnswer || r.body;
  console.log('\n问题：', q);
  console.log('最终答案：', answer.slice(0, 500));
  console.log('');

  let fail = 0;
  const banned = ['11月18日', '15:00', '深圳', 'VSG'];
  for (const kw of banned) {
    if (answer.includes(kw)) { console.log('  ✗ 仍在编造：', kw); fail++; }
    else console.log('  ✓ 未出现编造事实：', kw);
  }
  if (!answer || answer.length < 5) { console.log('  ✗ 答案为空'); fail++; }
  console.log(fail ? `\nE2E 失败：${fail} 项` : '\nE2E 通过：编造事实已被拦截');
  return fail;
}

main().then((fail) => {
  child.kill('SIGTERM');
  setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {} process.exit(fail ? 1 : 0); }, 300);
}).catch((e) => {
  console.error('E2E 异常：', e.stack || e.message);
  console.error('服务日志尾部：\n', log.slice(-1500));
  child.kill('SIGTERM');
  setTimeout(() => process.exit(1), 300);
});
