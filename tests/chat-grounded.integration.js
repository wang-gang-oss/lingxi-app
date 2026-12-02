'use strict';
/**
 * 端到端核验：联网时效问题的提示词、答案形态与追问承接。
 *
 * 起一个隔离端口的后端，用真实检索 + 本地 gemma3:4b 跑两轮对话：
 *   第一轮「杭州LGDnbw最近的比赛」，检查：
 *     ① system 里注入的是清洗后的【参考事实】，不是带编号的网页原文；
 *     ② 有【归纳要求】/【写法示范】；
 *     ③ 最终答案不是「[1] 社区 » … 21 回复 / 8000 浏览」那种搜索结果罗列。
 *   第二轮追问「后续的赛程呢」（字面里没有主体），检查：
 *     ④ 检索词承接了上一轮主体（含 LGD / 杭州），不再是字面直搜；
 *     ⑤ 最终答案基于 KPL 赛程资料，而不是拿「后续是什么意思」类泛结果硬编。
 * LINGXI_DEBUG_PROMPT=1 会让后端把 system 写到系统临时目录，便于离线核对。
 *
 * 运行：node tests/chat-grounded.integration.js
 */
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const QUESTION = '杭州LGDnbw最近的比赛';
const FOLLOWUP = '后续的赛程呢';
const PROMPT_FILE = path.join(os.tmpdir(), 'lingxi-system.txt');

// 追问判定是检索承接的前提，先离线断言分诊信号
const triage = require('../lib/triage');
assert.strictEqual(triage.signals(FOLLOWUP).realtime, true, '「后续的赛程呢」未判为时效问题，追问轮不会触发联网检索');

const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0', LINGXI_DEBUG_PROMPT: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('后端启动超时：' + serverLog.slice(-500))), 20000);
  const onData = (buf) => {
    serverLog += buf.toString();
    const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(serverLog);
    if (m) {
      try {
        port = JSON.parse(m[1]).port;
        clearTimeout(t);
        resolve();
      } catch (_) { /* 继续等下一行 */ }
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => { clearTimeout(t); reject(new Error('后端提前退出 ' + code + '：' + serverLog.slice(-500))); });
});

function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 发一轮 SSE 对话，收齐 web / citations / thought / 答案 */
async function chat(messages) {
  try { fs.unlinkSync(PROMPT_FILE); } catch (_) {}
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 150000);
  const resp = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: ctrl.signal,
    body: JSON.stringify({ messages, modelRef: 'local:gemma3:4b', web: true, kbMode: 'off' }),
  });
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let answer = '';
  let replaced = '';
  let webFrame = null;
  let citations = [];
  const thoughts = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') continue;
      let j;
      try { j = JSON.parse(raw); } catch (_) { continue; }
      if (j.type === 'web') webFrame = j;
      if (j.type === 'citations') citations = j.items || [];
      if (j.type === 'thought') thoughts.push(j.text || '');
      if (j.type === 'answer_replace') replaced = j.text || '';
      const d = j.choices?.[0]?.delta?.content;
      if (typeof d === 'string') answer += d;
    }
  }
  clearTimeout(timer);
  return { answer, replaced, finalText: replaced || answer, webFrame, citations, thoughts };
}

async function main() {
  await ready;
  console.log(`后端已就绪：127.0.0.1:${port}`);

  // ---------- 第一轮：独立时效问题 ----------
  console.log('\n========== 第一轮：' + QUESTION + ' ==========');
  const r1 = await chat([{ role: 'user', content: QUESTION }]);
  console.log('\n--- 联网帧 ---\n', JSON.stringify(r1.webFrame));
  console.log('--- 来源卡片 ---', r1.citations.length, '条');
  console.log('--- 推理过程 ---\n' + r1.thoughts.join('\n'));
  console.log('\n--- 模型原始答案 ---\n' + r1.answer);
  if (r1.replaced) console.log('\n--- 系统替换后的答案 ---\n' + r1.replaced);

  let sys = '';
  try { sys = fs.readFileSync(PROMPT_FILE, 'utf8'); } catch (e) { console.log('（未拿到 system 快照：' + e.message + '）'); }
  if (sys) {
    console.log(`\n--- system 长度 --- ${sys.length} 字`);
    assert(sys.includes('【参考事实】'), 'system 里没有注入【参考事实】');
    assert(sys.includes('【归纳要求】'), 'system 里缺少归纳约束');
    assert(sys.includes('【写法示范】'), 'system 里缺少写法示范');
    assert(!sys.includes('每条结论句末标出依据编号'), '旧版「逐条标编号」的要求还在');
    assert(!sys.includes('上一页') && !sys.includes('8000 浏览'), '网页 UI 噪声混进了提示词');
    assert(!sys.includes('https://'), '网页 URL 混进了提示词');
    assert(!/发表在|微博认证|导航 反馈|赛后数据如下/.test(sys), '论坛/微博页面模板混进了提示词');
    console.log('\n--- 注入的参考事实 ---');
    console.log(sys.split('\n').filter((l) => l.startsWith('· 发布于')).join('\n'));
  }

  if (r1.webFrame && r1.webFrame.used) {
    assert(r1.finalText.trim().length >= 20, '答案为空');
    assert(!/\[\s*1\s*\].*(回复|浏览|上一页)/.test(r1.finalText), '最终答案仍是搜索结果罗列');
    assert(!r1.finalText.includes('上一页') && !r1.finalText.includes('8000 浏览'), '最终答案含网页 UI 噪声');
    assert(!/春季赛冠军|夺得.{0,6}冠军/.test(r1.finalText), '最终答案编造了素材里没有的冠军');
    console.log('\n✅ 第一轮提示词与答案形态均通过');
  } else {
    console.log('\n⚠️ 第一轮联网未命中（网络受限），仅提示词断言生效');
  }

  // ---------- 第二轮：追问承接 ----------
  if (!(r1.webFrame && r1.webFrame.used && r1.finalText.trim())) {
    console.log('\n⚠️ 第一轮没有可用回答，追问承接无法端到端验证');
    return;
  }
  console.log('\n========== 第二轮追问：' + FOLLOWUP + ' ==========');
  const r2 = await chat([
    { role: 'user', content: QUESTION },
    { role: 'assistant', content: r1.finalText },
    { role: 'user', content: FOLLOWUP },
  ]);
  console.log('\n--- 联网帧 ---\n', JSON.stringify(r2.webFrame));
  console.log('--- 来源卡片 ---', r2.citations.length, '条');
  console.log('\n--- 模型原始答案 ---\n' + r2.answer);
  if (r2.replaced) console.log('\n--- 系统替换后的答案 ---\n' + r2.replaced);

  assert(r2.webFrame && r2.webFrame.used, '追问轮没有触发联网检索（会退回模型记忆瞎答）');
  const qs = (r2.webFrame.queries || []).map(String);
  console.log('\n--- 承接后的检索词 ---\n' + qs.join('\n'));
  assert(
    qs.some((s) => /LGD/i.test(s) || s.includes('杭州')),
    '追问检索词没有承接上一轮主体（仍是「后续的赛程」字面直搜）'
  );
  // 来源应与话题相关：标题里应能找到 LGD / KPL / 王者荣耀，而不是「后续是什么意思」
  const titles = r2.citations.map((c) => String(c.docName || ''));
  console.log('--- 来源标题 ---\n' + titles.slice(0, 6).join('\n'));
  const related = titles.filter((t) => /LGD|KPL|王者|EDG|狼队|总决赛/i.test(t)).length;
  assert(related >= 1, '追问检索来源与话题完全无关（' + titles.slice(0, 3).join(' / ') + '）');
  if (r2.finalText.trim().length >= 10) {
    assert(!r2.finalText.includes('深圳GT'), '答案编造了素材里没有的对手（深圳GT）');
    console.log('\n✅ 第二轮追问承接通过');
  }
}

main()
  .catch((e) => { console.error('\n❌ ' + e.message); process.exitCode = 1; })
  .finally(() => { try { child.kill(); } catch (_) {} });
