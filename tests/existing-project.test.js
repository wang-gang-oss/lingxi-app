'use strict';
/*
 * 读旧项目护栏离线自测（批次 4）。
 * 用临时 dataRoot + 临时源目录隔离，不碰真实数据；覆盖复制副本/原目录只读/
 * 配置反推/基线快照哈希/回滚（覆盖+删新增）/readonly 拒绝/路径越界/基线测试注入。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-existing-'));
const dataRoot = path.join(tmp, 'data');
fs.mkdirSync(dataRoot, { recursive: true });

const ep = require('../lib/existing-project');
const auditEvents = [];
ep.setAuditSink((e) => auditEvents.push(e));

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
const aok = async (n, f) => { await f(); pass++; console.log('  ✓', n); };
console.log('# 读旧项目护栏自测');

// ---- 建一个模拟的外部项目目录 ----
const src = path.join(tmp, 'myproj');
fs.mkdirSync(path.join(src, 'src'), { recursive: true });
fs.mkdirSync(path.join(src, 'node_modules', 'evil'), { recursive: true }); // 应被忽略
fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({
  name: 'demo', scripts: { test: 'node --test', start: 'node src/index.js', build: 'echo build' },
}));
fs.writeFileSync(path.join(src, 'src', 'index.js'), "console.log('v1');\n");
fs.writeFileSync(path.join(src, 'src', 'util.js'), 'module.exports = 1;\n');
fs.writeFileSync(path.join(src, 'node_modules', 'evil', 'x.js'), 'should not copy');

const C = { dataRootFn: () => dataRoot };
const PID = 'proj-1';
const wsDir = ep.workspaceOf(C, PID);

(async () => {
  ok('配置反推：从 package.json 得到 node/test/start', () => {
    const s = ep.detectStack(C, src);
    assert.strictEqual(s.stack, 'node');
    assert.strictEqual(s.testCmd, 'npm test');
    assert.strictEqual(s.startCmd, 'npm start');
  });

  ok('detectStack python 兜底', () => {
    const p = path.join(tmp, 'pyproj');
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, 'requirements.txt'), 'flask');
    const s = ep.detectStack(C, p);
    assert.strictEqual(s.stack, 'python');
    assert.strictEqual(s.testCmd, 'pytest');
  });

  await aok('importCopy 复制到工作区副本，忽略 node_modules', async () => {
    const beforeHash = fs.readFileSync(path.join(src, 'src', 'index.js'), 'utf8');
    const r = ep.importCopy(src, PID, C);
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.copied, 3); // package.json + index.js + util.js
    assert.ok(fs.existsSync(path.join(wsDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(wsDir, 'src', 'index.js')));
    assert.ok(!fs.existsSync(path.join(wsDir, 'node_modules')), 'node_modules 不该被复制');
    // 原目录一个字节没动
    assert.strictEqual(fs.readFileSync(path.join(src, 'src', 'index.js'), 'utf8'), beforeHash);
  });

  ok('importCopy 拒绝 readonly', () => {
    const r = ep.importCopy(src, 'proj-ro', { ...C, freedom: 'readonly' });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /仅预览/);
  });

  ok('importCopy 拒绝不存在的源目录', () => {
    const r = ep.importCopy(path.join(tmp, 'nope'), 'proj-x', C);
    assert.strictEqual(r.ok, false);
  });

  ok('importCopy 拒绝把灵犀自己导入自己', () => {
    const r = ep.importCopy(wsDir, PID, C);
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /自己的工作区/);
  });

  await aok('load 建代码地图+配置反推+基线快照+哈希清单', async () => {
    let captured = null;
    const runner = async () => { captured = true; return { ok: true, exitCode: 0, stdout: '1 pass', stderr: '' }; };
    const r = await ep.load(PID, { ...C, mapFn: (root) => ({ files: [{ path: 'src/index.js' }], symbols: [], entry: [] }), runner, testCmd: 'npm test' });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.config.stack, 'node');
    assert.strictEqual(r.codeMap.files, 1);
    assert.ok(r.baseline.dir.includes('baseline-'));
    assert.ok(r.baseline.fileHashes['src/index.js'], '哈希清单应含 src/index.js');
    assert.strictEqual(captured, true, 'runner 应被调用');
    assert.strictEqual(r.baselineTest.ok, true);
    // baseline.json 指针落盘
    const ptr = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'coding', PID, 'baseline.json'), 'utf8'));
    assert.strictEqual(ptr.snapshot, r.baseline.dir);
  });

  ok('analyzeImpact 依据 codeMap 定位文件', () => {
    const r = ep.analyzeImpact(C, PID, { targets: ['index.js'] });
    assert.ok(r.files.includes('src/index.js'));
    assert.strictEqual(r.risk, 'scoped');
  });
  ok('analyzeImpact 无目标返回 unclear', () => {
    const r = ep.analyzeImpact(C, PID, { targets: [] });
    assert.strictEqual(r.risk, 'unclear');
  });

  await aok('rollback 覆盖改动 + 删除基线后新增文件', async () => {
    // 改一个既有文件 + 加一个新文件
    fs.writeFileSync(path.join(wsDir, 'src', 'index.js'), "console.log('BROKEN');\n");
    fs.writeFileSync(path.join(wsDir, 'src', 'added-later.js'), 'new file\n');
    assert.ok(fs.existsSync(path.join(wsDir, 'src', 'added-later.js')));
    const r = ep.rollback(PID, C);
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(fs.readFileSync(path.join(wsDir, 'src', 'index.js'), 'utf8'), "console.log('v1');\n");
    assert.ok(!fs.existsSync(path.join(wsDir, 'src', 'added-later.js')), '基线后新增文件应被删除');
    const baselineCount = Object.keys(JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'coding', PID, 'baseline.json'), 'utf8')).fileHashes).length;
    assert.strictEqual(r.restored, baselineCount);
    assert.strictEqual(r.removed, 1);
  });

  ok('rollback 拒绝 readonly', () => {
    const r = ep.rollback(PID, { ...C, freedom: 'readonly' });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /仅预览/);
  });

  ok('rollback 拒绝越界快照路径', () => {
    const r = ep.rollback(PID, { ...C, snapshotDir: path.join(tmp, 'outside') });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /越界/);
  });

  ok('审计事件已记录关键动作', () => {
    const types = auditEvents.map((e) => e.type);
    assert.ok(types.includes('import_copy'));
    assert.ok(types.includes('baseline_created'));
    assert.ok(types.includes('baseline_test'));
    assert.ok(types.includes('rollback'));
  });

  console.log(`\n# ${pass} passed, 0 failed`);
})().catch((e) => { console.error('\n❌', e.stack || e); process.exitCode = 1; });
