'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-persona-'));
process.env.LINGXI_DEFAULT_DATA = tmp;
const cfg = require('../lib/config');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

ok('默认人设为空', () => {
  assert.strictEqual(cfg.effective().persona, '');
});

ok('保存人设后 effective 可读，保留换行', () => {
  cfg.save({ persona: '你是律师。\n回答引用法条。' });
  assert.strictEqual(cfg.effective().persona, '你是律师。\n回答引用法条。');
});

ok('人设限长 2000 字', () => {
  cfg.save({ persona: 'A'.repeat(3000) });
  assert.strictEqual(cfg.effective().persona.length, 2000);
});

ok('控制字符被清除', () => {
  cfg.save({ persona: '你\u0001好' });
  assert.strictEqual(cfg.effective().persona, '你好');
});

ok('清空人设回到默认', () => {
  cfg.save({ persona: '' });
  assert.strictEqual(cfg.effective().persona, '');
});

ok('两条链路都注入人设（源码级检查）', () => {
  const ac = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent-chat.js'), 'utf8');
  const sv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/用户自定义人设/.test(ac), 'agent-chat 未注入');
  assert.ok(/personaSuffix\(\)/.test(sv), 'server 旧链路未注入');
  const cloud = sv.match(/function baseSysForCloud\(\)[\s\S]{0,600}/);
  assert.ok(cloud && /personaSuffix\(\)/.test(cloud[0]), '云端 system 未注入');
  const local = sv.match(/const baseSys =[\s\S]{0,700}/);
  assert.ok(local && /personaSuffix\(\)/.test(local[0]), '本地 system 未注入');
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
