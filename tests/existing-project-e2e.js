'use strict';
/**
 * E2E（批次 4）：验证读旧项目护栏 API 在真实 server 中可用。
 *  1) 无 confirmImport → 403；chat 档导入 → 403；readonly 导入 → 403
 *  2) work 档 + confirmImport → 复制副本到工作区，原目录零改动
 *  3) load → 代码地图 + 改前基线快照 + baseline 报告可读
 *  4) 改坏副本文件 + 加新文件 → rollback 恢复（覆盖+删新增）
 *  5) readonly 回滚 → 403；越界快照 → 400
 *  6) impact 影响范围骨架可用
 *
 * 运行：node tests/existing-project-e2e.js
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-existing-e2e-'));
const src = path.join(dataDir, 'origin');
fs.mkdirSync(path.join(src, 'lib'), { recursive: true });
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
fs.writeFileSync(path.join(src, 'lib', 'a.js'), "module.exports = 'v1';\n");
const beforeHash = fs.readFileSync(path.join(src, 'lib', 'a.js'), 'utf8');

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
const post = (p, body) => api(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function main() {
  await ready;
  console.log('端口', port);
  let pass = 0;
  const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };

  // 1) 各种拒绝
  const noConfirm = await post('/api/coding/projects/import', { sourcePath: src, mode: 'work' });
  ok('无 confirmImport → 403', () => assert.strictEqual(noConfirm.status, 403));
  const chatImp = await post('/api/coding/projects/import', { sourcePath: src, confirmImport: true, mode: 'chat' });
  ok('chat 档导入 → 403', () => assert.strictEqual(chatImp.status, 403));
  const roImp = await post('/api/coding/projects/import', { sourcePath: src, confirmImport: true, mode: 'work', freedom: 'readonly' });
  ok('readonly 导入 → 403', () => assert.strictEqual(roImp.status, 403));

  // 2) 正常导入（复制副本）
  const impRes = await post('/api/coding/projects/import', { sourcePath: src, name: '旧项目', confirmImport: true, mode: 'work' });
  const imp = await impRes.json();
  ok('work 档导入成功，source=imported', () => {
    assert.strictEqual(impRes.status, 200, JSON.stringify(imp));
    assert.strictEqual(imp.project.source, 'imported');
    assert.ok(imp.project.originPath);
  });
  const id = imp.project.id;
  const wsDir = path.join(dataDir, 'coding', id, 'workspace');
  ok('副本已生成、原目录零改动', () => {
    assert.ok(fs.existsSync(path.join(wsDir, 'lib', 'a.js')));
    assert.strictEqual(fs.readFileSync(path.join(src, 'lib', 'a.js'), 'utf8'), beforeHash);
  });

  // 3) load + baseline
  const loadRes = await post(`/api/coding/projects/${id}/load`, { mode: 'work' });
  const load = await loadRes.json();
  ok('load 生成基线快照 + 代码地图', () => {
    assert.strictEqual(loadRes.status, 200, JSON.stringify(load));
    assert.ok(load.result.baseline.dir.includes('baseline-'));
    assert.ok(load.result.codeMap.files >= 2);
  });
  const bl = await (await api(`/api/coding/projects/${id}/baseline`)).json();
  ok('baseline 报告可读（含哈希清单）', () => {
    assert.ok(bl.baseline.fileHashes['lib/a.js']);
  });

  // 4) 改坏 + 回滚
  fs.writeFileSync(path.join(wsDir, 'lib', 'a.js'), "module.exports = 'BROKEN';\n");
  fs.writeFileSync(path.join(wsDir, 'lib', 'added.js'), 'new\n');
  const rbRes = await post(`/api/coding/projects/${id}/rollback`, { mode: 'work' });
  const rb = await rbRes.json();
  ok('rollback 覆盖改动 + 删除新增文件', () => {
    assert.strictEqual(rbRes.status, 200, JSON.stringify(rb));
    assert.strictEqual(fs.readFileSync(path.join(wsDir, 'lib', 'a.js'), 'utf8'), beforeHash);
    assert.ok(!fs.existsSync(path.join(wsDir, 'lib', 'added.js')));
    assert.strictEqual(rb.result.removed, 1);
  });

  // 5) readonly 回滚 / 越界快照
  const roRb = await post(`/api/coding/projects/${id}/rollback`, { mode: 'work', freedom: 'readonly' });
  ok('readonly 回滚 → 403', () => assert.strictEqual(roRb.status, 403));
  const oob = await post(`/api/coding/projects/${id}/rollback`, { mode: 'work', snapshotDir: path.join(dataDir, 'outside') });
  ok('越界快照 → 400', () => assert.strictEqual(oob.status, 400));

  // 6) impact 骨架
  const impactRes = await post(`/api/coding/projects/${id}/impact`, { targets: ['a.js'], mode: 'work' });
  const impact = await impactRes.json();
  ok('impact 影响范围可用', () => {
    assert.strictEqual(impactRes.status, 200, JSON.stringify(impact));
    assert.ok(Array.isArray(impact.impact.files));
  });

  console.log(`\n总计：${pass} passed, 0 failed`);
}
main()
  .catch((e) => { console.error('\n❌ ' + (e.stack || e.message)); process.exitCode = 1; })
  .finally(() => { try { child.kill(); } catch (_) {} });
