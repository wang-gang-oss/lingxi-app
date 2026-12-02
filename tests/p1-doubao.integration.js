'use strict';
/**
 * P1「像豆包一样好用」改动端到端验证（隔离数据目录，不碰真实 data/）：
 *  ① GET /api/config 默认 webEnabled=true、thinkingLevel=off
 *  ② POST /api/config 改 thinkingLevel 三档，effective 正确折算（含 agentThinking 兼容字段）
 *  ③ 会话创建 + PATCH 重命名生效（前端重命名按钮依赖此接口）
 *  ④ 冷启动配置里 agentThinking:true 的老用户被折算成 thinkingLevel=normal
 * 运行：node tests/p1-doubao.integration.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-p1-'));

function startServer(envExtra = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0', LINGXI_DEFAULT_DATA: DATA, ...envExtra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('启动超时: ' + log.slice(-500))), 25000);
    const onData = (b) => {
      log += b.toString();
      const m = /\[lingxi-ready\]\s+(\{[^}]+\})/.exec(log);
      if (m) { try { clearTimeout(t); resolve(JSON.parse(m[1]).port); } catch (_) {} }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (c) => { clearTimeout(t); reject(new Error('提前退出 ' + c)); });
  });
  return { child, ready };
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  FAIL:', m); } };

async function main() {
  const { child, ready } = startServer();
  const port = await ready;
  const base = `http://127.0.0.1:${port}`;
  console.log(`后端就绪 :${port}`);

  // ① 默认配置
  let j = await (await fetch(base + '/api/config')).json();
  const eff = j.effective || {};
  ok(eff.webEnabled === true, `默认联网开启 (webEnabled=${eff.webEnabled})`);
  ok(eff.thinkingLevel === 'off', `默认思考档 off (thinkingLevel=${eff.thinkingLevel})`);
  ok(eff.agentThinking === false, `兼容字段 agentThinking=false (${eff.agentThinking})`);

  // ② 改思考档位
  for (const [level, expectThink] of [['normal', true], ['deep', true], ['off', false]]) {
    j = await (await fetch(base + '/api/config', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ thinkingLevel: level }),
    })).json();
    const e = j.effective || {};
    ok(e.thinkingLevel === level, `设 ${level} → thinkingLevel=${e.thinkingLevel}`);
    ok(e.agentThinking === expectThink, `设 ${level} → agentThinking=${e.agentThinking}`);
  }

  // ③ 会话创建 + 重命名
  j = await (await fetch(base + '/api/conv', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '原始标题' }),
  })).json();
  const cid = (j.conversation || {}).id;
  ok(!!cid, '创建会话拿到 id');
  if (cid) {
    const r = await fetch(base + '/api/conv/' + cid, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '改名后的标题' }),
    });
    ok(r.ok, 'PATCH 重命名 HTTP 200');
    const detail = await (await fetch(base + '/api/conv/' + cid)).json();
    ok((detail.conversation || {}).title === '改名后的标题', '重命名已落库');
  }

  child.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 300));

  // ④ 老配置兼容：预置 agentThinking:true 后冷启动
  const cfgPath = path.join(DATA, 'config.json');
  const raw = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  delete raw.thinkingLevel;
  raw.agentThinking = true;
  fs.writeFileSync(cfgPath, JSON.stringify(raw));

  const s2 = startServer();
  const port2 = await s2.ready;
  const j2 = await (await fetch(`http://127.0.0.1:${port2}/api/config`)).json();
  ok((j2.effective || {}).thinkingLevel === 'normal', `老 agentThinking=true 折算 normal (${(j2.effective || {}).thinkingLevel})`);
  s2.child.kill('SIGTERM');

  console.log(`\nP1 端到端：${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
