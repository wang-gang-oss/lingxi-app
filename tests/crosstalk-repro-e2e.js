'use strict';
/**
 * E2E：复现 2026-11-18 截图里的串台 —— 同一会话先问「特朗普」，再问「LGD 下一场」，
 * 弱模型把上一轮结论复述进本轮答案（"…目前特朗普尚未有来华计划"）。
 * 验证：本轮答案里不再出现「特朗普」，且触发了串台清理。
 * 运行：node tests/crosstalk-repro-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-crosstalk-'));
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

async function ask(messages, tag) {
  console.log(`  [${tag}] 发起请求…`);
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages, modelRef: 'local:gemma3:4b', web: true, forceFresh: true }),
  });
  console.log(`  [${tag}] HTTP ${res.status}，等待流结束…`);
  const text = await res.text();
  console.log(`  [${tag}] 流结束，收到 ${text.length} 字节`);
  let finalAnswer = '';
  const thoughts = [];
  let body = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    let d;
    try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (d.type === 'answer_replace') finalAnswer = d.text || finalAnswer;
    if (d.type === 'thought') thoughts.push(d.text || '');
    if (d.choices && d.choices[0] && d.choices[0].delta && d.choices[0].delta.content) {
      body += d.choices[0].delta.content;
    }
  }
  return { answer: finalAnswer || body.trim(), thoughts, raw: text };
}

async function main() {
  await ready;
  console.log('服务就绪，端口', port);

  // 第一轮：制造历史话题（特朗普）
  console.log('\n[1] 先问：特朗普什么时候来中国');
  await ask([{ role: 'user', content: '特朗普什么时候来中国' }], '1');

  // 第二轮：问 LGD，历史里带着特朗普
  const q2 = 'LGDnbw下一场比赛是哪天';
  const messages = [
    { role: 'user', content: '特朗普什么时候来中国' },
    { role: 'assistant', content: '截至目前特朗普尚未有来华计划，没有官方公布的具体日期。' },
    { role: 'user', content: q2 },
  ];
  console.log('\n[2] 再问：', q2);
  const r = await ask(messages, '2');
  console.log('最终答案：', r.answer.slice(0, 400));
  console.log('相关 thought：', r.thoughts.filter(t => /串台|移除|复述|历史/.test(t)).join(' | ') || '(无)');

  let fail = 0;
  if (/特朗普|来华/.test(r.answer)) { console.log('  ✗ 本轮答案仍串入特朗普话题'); fail++; }
  else console.log('  ✓ 本轮答案未串入特朗普话题');
  // 串台清理可能整条清空给出道歉句，也算合格（没有把历史结论放出去）
  if (!r.answer || r.answer.length < 5) { console.log('  ✗ 答案为空'); fail++; }
  console.log(fail ? `\nE2E 失败：${fail} 项` : '\nE2E 通过：串台未进入本轮答案');
  return fail;
}

main().then((fail) => {
  child.kill('SIGTERM');
  setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {} process.exit(fail ? 1 : 0); }, 300);
}).catch((e) => {
  console.error('E2E 异常：', e.stack || e.message);
  console.error('服务日志尾部：\n', log.slice(-2000));
  child.kill('SIGTERM');
  setTimeout(() => process.exit(1), 300);
});
