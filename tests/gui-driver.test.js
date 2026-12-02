'use strict';
/**
 * gui-driver 单测（批次 3B）—— 全部注入 fake backend，不真点、不依赖 venv。
 * verdict 用真实 modeRouter.parse() 构造，确保护栏判定走真实能力矩阵。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gd = require('../lib/gui-driver');
const modeRouter = require('../lib/mode-router');

function ctx() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gui-'));
  return { root, projectId: 'cGui1', dataRoot: root };
}

/** 假 backend：所有物理操作可控；默认成功。 */
function fakeBackend(over = {}) {
  const calls = [];
  const b = {
    available: true,
    call(name) { return async (o) => { calls.push({ name, o }); return { ok: true, ...(over[name] || {}) }; }; },
  };
  for (const m of ['windows', 'elements', 'find', 'click', 'typeText', 'hotkey', 'activate', 'foreground', 'match']) {
    b[m] = b.call(m);
  }
  // screenshot 真写一个空 png，模拟物理截图落盘，便于 listShots 验证
  b.screenshot = async (o) => {
    calls.push({ name: 'screenshot', o });
    try { fs.mkdirSync(path.dirname(o.path), { recursive: true }); fs.writeFileSync(o.path, Buffer.from('89504e470d0a1a0a', 'hex')); } catch (_) {}
    return { ok: true, ...(over.screenshot || {}) };
  };
  b._calls = calls;
  return b;
}
function setup(over = {}) {
  const b = fakeBackend(over);
  gd.setBackend(b);
  return b;
}
const verdict = (mode, freedom) => modeRouter.parse({ mode, freedom }, 'cGui1');
const sess = (c, opts) => gd.newSession(c.projectId, { dataRoot: c.dataRoot, ...(opts || {}) });

test('checkApp：安装器窗口允许', () => {
  assert.equal(gd.checkApp('Windows Installer 安装向导').ok, true);
  assert.equal(gd.checkApp('Setup - Node.js').ok, true);
});
test('checkApp：敏感应用拒绝（网银/密码管理器/设置）', () => {
  for (const a of ['招商银行网银', '1Password', 'Bitwarden Vault', 'Windows 设置']) {
    assert.equal(gd.checkApp(a).ok, false, a);
  }
});
test('checkApp：灵犀自身窗口拒绝', () => {
  assert.equal(gd.checkApp('灵犀 - 智能问答').ok, false);
});
test('checkApp：白名单外普通应用拒绝', () => {
  assert.equal(gd.checkApp('某游戏客户端').ok, false);
});

test('仅 work 档可用：chat / upgrade 档拒绝', async () => {
  const c = ctx(); setup(); const s = sess(c);
  const r1 = await gd.act(s, verdict('chat', 'plan'), { app: 'Setup', op: 'click', x: 1, y: 2 });
  const r2 = await gd.act(s, verdict('upgrade', 'plan'), { app: 'Setup', op: 'click', x: 1, y: 2 });
  assert.equal(r1.ok, false); assert.match(r1.reason, /work/);
  assert.equal(r2.ok, false); assert.match(r2.reason, /work/);
});

test('readonly 只截图观屏：click/type 被拒，shot 允许', async () => {
  const c = ctx(); const b = setup(); const s = sess(c);
  const v = verdict('work', 'readonly');
  const click = await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2 });
  const type = await gd.act(s, v, { app: 'Setup', op: 'type', text: 'abc' });
  assert.equal(click.ok, false); assert.match(click.reason, /仅预览/);
  assert.equal(type.ok, false); assert.match(type.reason, /仅预览/);
  const shot = await gd.act(s, v, { app: 'Setup', op: 'shot' });
  assert.equal(shot.ok, true);
  assert.equal(shot.readonly, true);
  assert.ok(b._calls.some((x) => x.name === 'screenshot'), '截图确实发生了');
  assert.ok(!b._calls.some((x) => x.name === 'click'), '点击绝未发生');
});

test('敏感操作需一次性确认令牌', async () => {
  const c = ctx(); setup(); const s = sess(c);
  const v = verdict('work', 'auto');
  const r1 = await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2, byName: '删除' });
  assert.equal(r1.ok, false);
  assert.equal(r1.needConfirm, true);
  // 签发令牌后带令牌重放
  const t = gd.issueConfirm(c.projectId, 'click', '删除');
  const r2 = await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2, byName: '删除', confirmToken: t.token });
  assert.equal(r2.ok, true);
  assert.equal(gd.useConfirm(t.token, c.projectId), false, '令牌一次性');
});

test('前台焦点校验失败时拒绝输入', async () => {
  const c = ctx(); setup({ foreground: { ok: false, error: '目标窗口不在前台' } }); const s = sess(c);
  const r = await gd.act(s, verdict('work', 'auto'), { app: 'Setup', op: 'type', text: 'hello' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /前台焦点/);
});

test('控件多匹配先列候选，不盲点', async () => {
  const c = ctx();
  setup({ find: { ok: true, candidates: [{ name: '下一步', x: 10 }, { name: '下一步', x: 20 }] } });
  const s = sess(c);
  const r = await gd.act(s, verdict('work', 'auto'), { app: 'Setup', op: 'click', byName: '下一步' });
  assert.equal(r.ok, false);
  assert.equal(r.needPick, true);
  assert.equal(r.candidates.length, 2);
});

test('连续失败 3 次熔断', async () => {
  const c = ctx(); setup({ find: { ok: false, error: '未找到控件' } }); const s = sess(c, { maxFails: 3 });
  const v = verdict('work', 'auto');
  for (let i = 0; i < 3; i++) await gd.act(s, v, { app: 'Setup', op: 'click', byName: '不存在的按钮' });
  const r = await gd.act(s, v, { app: 'Setup', op: 'click', byName: '不存在的按钮' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /熔断/);
});

test('步数上限停机', async () => {
  const c = ctx(); setup(); const s = sess(c, { maxSteps: 2 });
  const v = verdict('work', 'auto');
  await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2 });
  await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2 });
  const r = await gd.act(s, v, { app: 'Setup', op: 'click', x: 1, y: 2 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /步数/);
});

test('每步截图落盘 + 审计写入', async () => {
  const events = [];
  gd.setAuditSink((e) => events.push(e));
  const c = ctx(); const b = setup(); const s = sess(c);
  await gd.act(s, verdict('work', 'auto'), { app: 'Setup', op: 'click', x: 5, y: 6 });
  gd.setAuditSink(null);
  assert.ok(b._calls.some((x) => x.name === 'screenshot'), '每步调用截图');
  assert.ok(events.some((e) => e.type === 'gui_step_ok'), '审计有 gui_step_ok');
  const shots = gd.listShots(c.projectId);
  assert.ok(shots.shots.length >= 1, '截图文件已落盘');
});

test('输入内容脱敏：敏感词不泄露原文', () => {
  assert.match(gd.redact('密码 123456'), /已脱敏/);
  assert.doesNotMatch(gd.redact('密码 123456'), /123456/);
  assert.equal(gd.redact('普通文本'), '普通文本');
});

test('stop 叫停后所有操作被拒', async () => {
  const c = ctx(); setup(); const s = sess(c);
  gd.stop(c.projectId);
  const r = await gd.act(s, verdict('work', 'auto'), { app: 'Setup', op: 'click', x: 1, y: 2 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /叫停/);
});

test('backend 不可用（venv 未就绪）优雅返回指引', async () => {
  const c = ctx();
  gd.setBackend({ available: false });
  const s = sess(c);
  const r = await gd.act(s, verdict('work', 'auto'), { app: 'Setup', op: 'click', x: 1, y: 2 });
  assert.equal(r.ok, false);
  assert.match(r.reason, /自举|未就绪/);
  gd.setBackend(null);
});

test('availability 报告 venv 状态与自举指引', () => {
  gd.setBackend(null);
  const a = gd.availability();
  assert.equal(typeof a.available, 'boolean');
  assert.ok(a.python);
});
