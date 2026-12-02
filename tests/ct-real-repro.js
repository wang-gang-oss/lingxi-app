'use strict';
/** 用用户真实会话的 14 条历史复现「具体一点」的流式串台，打印每个 delta 帧。 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-ctreal-'));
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

// 用户真实会话（AppData/Roaming/Lingxi/data/conversations.json，17:16 那轮）
const H = [
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '国家主席习近平将同俄罗斯总统普京、美国总统特朗普在深圳举行中俄美元首会晤，时间为11月19日。'],
  ['user', '杭州LGDnbw后续的比赛'],
  ['assistant', '目前没有下一场比赛。 2026-03-26以4:3的比分战胜对手后，杭州LGD.NBW成功挺进败者组第二轮，但后续比赛结果显示他们遗憾告别2026王者荣耀挑战者杯淘汰赛舞台。'],
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '特朗普将于11月19日在深圳同俄罗斯总统普京、美国总统特朗普举行中俄美元首会晤。'],
  ['user', '杭州LGDnbw后续的比赛'],
  ['assistant', '目前没有下一场比赛。 2026-03-26以4:3的比分战胜对手后，杭州LGD.NBW成功挺进败者组第二轮，但后续比赛结果显示他们遗憾告别2026王者荣耀挑战者杯淘汰赛舞台。'],
  ['user', '特朗普什么时候来深圳'],
  ['assistant', '2026年11月18日至19日在深圳举行APEC领导人非正式会议。 11月18日至19日。'],
  ['user', '一般工厂排产系统如何排产'],
  ['assistant', '一般工厂排产系统通过考虑生产任务、资源约束和时间限制，自动生成生产计划，以优化生产效率和资源利用率。'],
  ['user', '具体一点'],
].map(([role, content]) => ({ role, content }));

async function main() {
  await ready;
  console.log('服务端口', port, '历史消息', H.length, '条');
  const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: H, modelRef: 'local:gemma3:4b', web: true, forceFresh: true }),
  });
  const text = await res.text();
  let streamed = '';      // 用户实际在流式过程中看到的正文（delta 累加）
  let replaced = '';      // 最后的 answer_replace
  let hasStats = false, hasDone = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    if (line.includes('[DONE]')) { hasDone = true; continue; }
    let d; try { d = JSON.parse(line.slice(5)); } catch (_) { continue; }
    if (d.choices?.[0]?.delta?.content) streamed += d.choices[0].delta.content;
    if (d.type === 'answer_replace') replaced = d.text || '';
    if (d.type === 'stats') hasStats = true;
  }
  console.log('\n--- 流式过程中用户看到的正文 ---\n' + streamed.slice(0, 600));
  console.log('\n--- 最终 answer_replace ---\n' + (replaced.slice(0, 600) || '(无)'));
  console.log('\n--- 帧收口 ---\nstats=' + hasStats + ' DONE=' + hasDone);
  const dirty = /特朗普|LGD|深圳.*会晤|11月19日/.test(streamed);
  console.log('\n流式正文含无关历史话题：', dirty ? '★ 是（复现成功，用户会看到）' : '否');
  child.kill('SIGTERM');
  setTimeout(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {} process.exit(0); }, 300);
}
main().catch((e) => { console.error(e.stack); console.error(log.slice(-2000)); child.kill('SIGTERM'); process.exit(1); });
