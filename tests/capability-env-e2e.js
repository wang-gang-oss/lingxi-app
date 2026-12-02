'use strict';
/**
 * E2E（批次 3）：验证两道门禁在真实 server 中可用。
 *  1) GET /api/models/capabilities → 返回能力清单（含每条连接状态）
 *  2) 环境 API 闭环：/env/plan → /env/install（默认自动装，用 keep 项避开真装）→ /env/status
 *  3) readonly 下 /env/install 被 403 拒绝（零副作用）
 *  4) 系统级提权项无令牌 → install 跳过该项、标记 need_elevated
 *  5) /api/chat work 档带 taskSpec + 未启用模型 → capability_check{pass:false} 硬停、不发模型调用
 *
 * 运行：node tests/capability-env-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-gate-'));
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
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('exit', (c) => { clearTimeout(t); reject(new Error('server 退出 ' + c)); });
});
const api = async (p, opt) => (await fetch(`http://127.0.0.1:${port}${p}`, opt));
const post = (p, body) => api(p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
});

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  // 0) 建项目
  const created = await (await post('/api/coding/projects', { name: '门禁测试', stack: 'node' })).json();
  const id = created.project.id;

  // 1) 能力清单
  const caps = await (await api('/api/models/capabilities')).json();
  ok('能力清单路由返回 models 且每条带连接状态', () => {
    assert.strictEqual(caps.ok, true);
    assert.ok(Array.isArray(caps.models));
    assert.ok(caps.models.every((m) => typeof m.reachable === 'boolean'));
  });

  // 2) env plan
  const planRes = await (await post(`/api/coding/projects/${id}/env/plan`, {
    mode: 'work', freedom: 'auto', packages: ['express'],
  })).json();
  ok('env/plan 返回 detected + required 清单', () => {
    assert.ok(planRes.plan);
    assert.ok(planRes.plan.required.length >= 2, '含 Node 运行时 + express 包');
    assert.strictEqual(planRes.plan.installPolicy.mode, 'auto');
  });

  // 3) install：用 keep 项（避免真实安装），验证默认自动装接口通
  const keepPlan = {
    projectId: id, freedom: 'auto', required: [{ name: 'already', action: 'keep' }],
  };
  const inst = await (await post(`/api/coding/projects/${id}/env/install`, {
    mode: 'work', freedom: 'auto', plan: keepPlan,
  })).json();
  ok('env/install 默认自动（keep 项）返回 ready', () => {
    assert.ok(inst.result);
    assert.strictEqual(inst.result.skipped, false);
    assert.strictEqual(inst.result.ready, true);
  });

  // 4) readonly install 被拒
  const ro = await post(`/api/coding/projects/${id}/env/install`, {
    mode: 'work', freedom: 'readonly', plan: keepPlan,
  });
  ok('readonly 下 env/install 被 403 拒绝', () => {
    assert.strictEqual(ro.status, 403);
  });

  // 5) 提权项无令牌 → need_elevated（不真装）
  const elevPlan = {
    projectId: id, freedom: 'auto', required: [
      { name: 'sysdep', action: 'install', elevated: true, installCmd: 'apt install libffi' },
    ],
  };
  const elev = await (await post(`/api/coding/projects/${id}/env/install`, {
    mode: 'work', freedom: 'auto', plan: elevPlan,
  })).json();
  ok('提权项无令牌被跳过（need_elevated）', () => {
    assert.strictEqual(elev.result.steps[0].action, 'need_elevated');
  });

  // 6) chat work 档 + taskSpec + 未启用模型 → 硬停
  const chatRes = await fetch(`http://127.0.0.1:${port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: '用 go 写个高并发服务' }],
      mode: 'work', freedom: 'auto',
      modelRef: 'ollama/ghost-model-xyz:99b',
      taskSpec: { stack: 'go', complexity: 5 },
    }),
  });
  const raw = await chatRes.text();
  ok('work+taskSpec+未启用模型 → capability_check{pass:false} 硬停', () => {
    assert.ok(raw.includes('"type":"mode"'), '应先发 mode 帧');
    assert.ok(raw.includes('"type":"capability_check"'), '应发能力预检帧');
    assert.ok(/"pass":false/.test(raw), '应为不通过');
    assert.ok(raw.includes('"type":"done"'), '应以 done 收尾');
  });

  console.log(`总计：${pass} passed, 0 failed`);
}

main()
  .then(() => { child.kill(); process.exit(0); })
  .catch((e) => { console.error('FAIL:', e.message, '\n', log.slice(-800)); child.kill(); process.exit(1); });
