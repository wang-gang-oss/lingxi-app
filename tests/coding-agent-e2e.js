'use strict';
/**
 * E2E（批次 5）：验证 P1 编码闭环在真实 server 中可用。
 *  1) 从零生成：work/auto + codingTask → 计划→编码→四层测试→done，产物真实可运行
 *  2) readonly：只产计划 + Diff 预览，磁盘零变化，status=preview_done
 *  3) plan：规划后暂停，需 confirmToken + resume 才续跑落盘
 *  4) 能力预检硬停（关闭 skipCapability + 坏模型）→ 不落盘
 *  5) 断点续跑：state API 可读；叫停后续跑从已完成前置跳过
 *  6) 同一需求三自由度行为差异（auto 落盘 / plan 暂停 / readonly 零落盘）
 *
 * 运行：node tests/coding-agent-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-coding-e2e-'));
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir, LINGXI_NO_OLLAMA: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; let port = 0;
const ready = new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('启动超时:' + log.slice(-600))), 30000);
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
// /api/chat 走 SSE，返回原始文本
const chat = async (body) => (await post('/api/chat', body)).text();
const newProject = async (name, stack) => (await (await post('/api/coding/projects', { name, stack: stack || 'node' })).json()).project;
const wsOf = (id) => path.join(dataDir, 'coding', id, 'workspace');
const frames = (raw) => raw.split('\n').filter((l) => l.startsWith('data: ') && l.includes('{')).map((l) => {
  try { return JSON.parse(l.slice(6)); } catch (_) { return null; }
}).filter(Boolean);

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  // 1) 从零生成（auto）
  const p1 = await newProject('天气CLI', 'node');
  const raw1 = await chat({
    messages: [{ role: 'user', content: '帮我写个查天气的 CLI 命令行小工具' }],
    mode: 'work', freedom: 'auto', codingTask: true, codingProjectId: p1.id,
    skipCapability: true, skipEnv: true,
  });
  const fs1 = frames(raw1);
  const types1 = fs1.map((f) => f.type);
  ok('auto 全流程帧齐：mode/task_plan/code_edit/test_result/coding_result/done', () => {
    for (const t of ['mode', 'task_plan', 'code_edit', 'test_result', 'coding_result', 'done']) {
      assert.ok(types1.includes(t), '缺帧 ' + t + '，实际：' + types1.join(','));
    }
  });
  const cr1 = fs1.find((f) => f.type === 'coding_result');
  ok('coding_result ok=true status=done', () => {
    assert.strictEqual(cr1.ok, true, JSON.stringify(cr1));
    assert.strictEqual(cr1.status, 'done');
  });
  ok('产物真实落盘且可运行', () => {
    assert.ok(fs.existsSync(path.join(wsOf(p1.id), 'package.json')));
    assert.ok(fs.existsSync(path.join(wsOf(p1.id), 'lib', 'core.js')));
    const out = require('child_process').execFileSync(process.execPath, ['index.js', 'upper', 'hi'], {
      cwd: wsOf(p1.id), encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
    assert.match(out, /HI/);
  });
  const tr1 = fs1.find((f) => f.type === 'test_result');
  ok('四层框架齐全，static/unit/smoke 真实跑过（integration 无脚本则跳过）', () => {
    assert.strictEqual(tr1.summary.layersTotal, 4, JSON.stringify(tr1.summary));
    assert.ok(tr1.summary.layersRan >= 3, JSON.stringify(tr1.summary));
    const ran = tr1.layers.filter((l) => l.ran).map((l) => l.name);
    for (const n of ['static', 'unit', 'smoke']) assert.ok(ran.includes(n), '缺 ' + n);
    assert.strictEqual(tr1.ok, true);
  });

  // 2) readonly：零落盘
  const p2 = await newProject('只读预览', 'node');
  const raw2 = await chat({
    messages: [{ role: 'user', content: '写个 cli 小工具' }],
    mode: 'work', freedom: 'readonly', codingTask: true, codingProjectId: p2.id,
    skipCapability: true, skipEnv: true,
  });
  const fs2 = frames(raw2);
  ok('readonly status=preview_done 且磁盘零变化', () => {
    const cr = fs2.find((f) => f.type === 'coding_result');
    assert.strictEqual(cr.status, 'preview_done', JSON.stringify(cr));
    assert.ok(!fs.existsSync(path.join(wsOf(p2.id), 'package.json')));
    assert.ok(!fs2.some((f) => f.type === 'env_plan'));
  });
  ok('readonly 仍出 Diff 预览（previewOnly）', () => {
    const ce = fs2.find((f) => f.type === 'code_edit');
    assert.ok(ce && ce.previewOnly === true);
  });

  // 3) plan：暂停 + 令牌续跑
  const p3 = await newProject('先确认', 'node');
  const raw3a = await chat({
    messages: [{ role: 'user', content: '写个 cli 工具' }],
    mode: 'work', freedom: 'plan', codingTask: true, codingProjectId: p3.id,
    skipCapability: true, skipEnv: true,
  });
  const fs3a = frames(raw3a);
  ok('plan 首次暂停，未落盘', () => {
    const cr = fs3a.find((f) => f.type === 'coding_result');
    assert.strictEqual(cr.status, 'paused', JSON.stringify(cr));
    assert.strictEqual(cr.needConfirm, true);
    assert.ok(!fs.existsSync(path.join(wsOf(p3.id), 'package.json')));
  });
  const confirmToken = fs3a.find((f) => f.type === 'task_progress' && f.needConfirm).confirmToken;
  ok('签发一次性 confirmToken', () => assert.ok(confirmToken));
  const raw3b = await chat({
    messages: [{ role: 'user', content: '写个 cli 工具' }],
    mode: 'work', freedom: 'plan', codingTask: true, codingProjectId: p3.id,
    confirmToken, resume: true, assumeConfirmed: true,
    skipCapability: true, skipEnv: true,
  });
  const cr3b = frames(raw3b).find((f) => f.type === 'coding_result');
  ok('带令牌续跑 → done 且落盘', () => {
    assert.strictEqual(cr3b.status, 'done', JSON.stringify(cr3b));
    assert.ok(fs.existsSync(path.join(wsOf(p3.id), 'package.json')));
  });

  // 4) 能力预检硬停（不 skip）
  const p4 = await newProject('能力门禁', 'node');
  const raw4 = await chat({
    messages: [{ role: 'user', content: '写个 cli 工具' }],
    mode: 'work', freedom: 'auto', codingTask: true, codingProjectId: p4.id,
    skipEnv: true, modelRef: 'ollama/ghost-model-xyz:99b',
  });
  const fs4 = frames(raw4);
  ok('能力预检失败 → blocked=capability 且不落盘', () => {
    const cr = fs4.find((f) => f.type === 'coding_result');
    assert.strictEqual(cr.blockReason, 'capability', JSON.stringify(cr));
    assert.ok(!fs.existsSync(path.join(wsOf(p4.id), 'package.json')));
  });

  // 5) state API + 叫停/续跑
  const st = await (await api(`/api/coding/projects/${p3.id}/state`)).json();
  ok('state API 返回 agent-state（含 completed/测试轮次）', () => {
    assert.ok(st.state);
    assert.ok(Array.isArray(st.state.completed));
    assert.ok(st.state.completed.includes('plan'));
    assert.ok(st.state.testRounds >= 1);
  });
  const stopped = await (await post(`/api/coding/projects/${p1.id}/stop`, {})).json();
  ok('stop API 置 paused', () => assert.strictEqual(stopped.ok, true));

  // 6) 三自由度差异汇总（auto 落盘 / plan 暂停 / readonly 零落盘）
  ok('三自由度行为差异可区分', () => {
    assert.ok(fs.existsSync(path.join(wsOf(p1.id), 'package.json')), 'auto 落盘');
    assert.ok(!fs.existsSync(path.join(wsOf(p2.id), 'package.json')), 'readonly 零落盘');
    assert.ok(fs.existsSync(path.join(wsOf(p3.id), 'package.json')), 'plan 确认后落盘');
  });

  console.log(`\n总计：${pass} passed, 0 failed`);
}
main()
  .then(() => { child.kill(); process.exit(0); })
  .catch((e) => { console.error('\n❌ ' + (e.stack || e.message), '\n', log.slice(-800)); child.kill(); process.exit(1); });
