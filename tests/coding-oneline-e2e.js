'use strict';
/**
 * E2E：验证「默认聊天档一句话就编码」真正生效（用户反馈的痛点）。
 * 场景与用户截图一致：不切档、不建编码项目、发一句「用 tree.js 做一个鹅骑骑自行车 html」，
 * 期望：自动建项目 → 自动接管 → plan 档出计划 → 确认后落盘 → 产物是贴合需求的 HTML（不是 upper/reverse 脚手架）。
 * 运行：node tests/coding-oneline-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-oneline-'));
// 关掉模型，验证无模型时确定性模板也能真实交付（这是用户当前的实际环境）
const child = spawn(process.execPath, ['server.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: dataDir, LINGXI_NO_OLLAMA: '1', LINGXI_NO_CODING_MODEL: '1' },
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
const post = (p, body) => fetch(`http://127.0.0.1:${port}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
});
const chat = async (body) => (await post('/api/chat', body)).text();
const frames = (raw) => raw.split('\n').filter((l) => l.startsWith('data: ') && l.includes('{')).map((l) => {
  try { return JSON.parse(l.slice(6)); } catch (_) { return null; }
}).filter(Boolean);
const allHtml = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') allHtml(p, out); }
    else if (/\.html$/i.test(e.name)) out.push(p);
  }
  return out;
};

async function main() {
  await ready;
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  const question = '用tree.js做一个鹅骑骑自行车html';
  // 关键：默认 chat 档，不带 codingTask/codingProjectId，不建项目——和用户截图完全一致
  const raw = await chat({
    messages: [{ role: 'user', content: question }],
    mode: 'chat', freedom: 'auto',
  });
  const fs1 = frames(raw);

  ok('一句话触发编码闭环（出 mode/task_spec/task_plan 帧，不再是普通问答）', () => {
    assert.ok(fs1.some((f) => f.type === 'mode'), '应发 mode 帧（已切工作档）');
    assert.ok(fs1.some((f) => f.type === 'task_spec'), '应发 task_spec 帧');
    assert.ok(fs1.some((f) => f.type === 'task_plan'), '应发 task_plan 帧');
    assert.ok(fs1.some((f) => f.type === 'code_edit'), '应发 code_edit 帧');
  });
  ok('意图识别为 static-web + web 形态', () => {
    const sp = fs1.find((f) => f.type === 'task_spec');
    assert.ok(sp, '应有 task_spec');
    assert.strictEqual(sp.stack, 'static-web');
    assert.strictEqual(sp.shape, 'web');
  });
  const cr = fs1.find((f) => f.type === 'coding_result');
  ok('闭环 done 且成功', () => {
    assert.ok(cr, '应有 coding_result');
    assert.strictEqual(cr.ok, true, JSON.stringify(cr));
    assert.strictEqual(cr.status, 'done', JSON.stringify(cr));
  });

  // 找到自动建的项目 workspace，验证产物
  const codingRoot = path.join(dataDir, 'coding');
  const projects = fs.existsSync(codingRoot) ? fs.readdirSync(codingRoot) : [];
  ok('自动创建了编码项目', () => assert.ok(projects.length >= 1, 'coding 目录下应有项目'));

  const htmlFiles = [];
  for (const pid of projects) allHtml(path.join(codingRoot, pid, 'workspace'), htmlFiles);
  ok('产出真实 .html 文件（不是 upper/reverse 脚手架）', () => {
    assert.ok(htmlFiles.length >= 1, '应有 html 产物，找到：' + JSON.stringify(htmlFiles));
  });
  ok('HTML 贴合需求：含 tree.js/树状图 + 鹅骑骑自行车', () => {
    const html = fs.readFileSync(htmlFiles[0], 'utf8');
    assert.match(html, /tree|d3/i, '应含 tree/d3 可视化');
    assert.match(html, /鹅骑骑自行车/);
    assert.match(html, /children/, '应有树状结构数据');
  });
  ok('未产出误导性 CLI 脚手架（无 lib/core.js 的 upper/reverse）', () => {
    let bad = false;
    for (const pid of projects) {
      const core = path.join(codingRoot, pid, 'workspace', 'lib', 'core.js');
      if (fs.existsSync(core) && /function upper/.test(fs.readFileSync(core, 'utf8'))) bad = true;
    }
    assert.strictEqual(bad, false, '不应生成答非所问的 upper CLI');
  });

  // 收尾
  try { child.kill('SIGTERM'); } catch (_) {}
  console.log(`\n总计：${pass} passed, 0 failed`);
}
main().catch((e) => {
  console.error('❌', e.stack || e.message);
  console.error('--- server log ---\n' + log.slice(-1200));
  try { child.kill('SIGTERM'); } catch (_) {}
  process.exit(1);
});
