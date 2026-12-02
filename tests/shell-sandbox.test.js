'use strict';
/*
 * 命令沙箱离线自测（批次 2）。
 * 覆盖白名单、分级、危险命令拒绝、网络型需授权、cwd 越界、环境变量清洗、超时与输出截断。
 * 只跑 node 的安全命令，不联网、不跑破坏性命令。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sb = require('../lib/shell-sandbox');

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
console.log('# 命令沙箱自测');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-shell-'));

(async () => {
  {
    const r = await sb.run({ cmd: 'curl', args: [], cwd: root });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /白名单/);
  }
  console.log('  ✓ 白名单外命令被拒');

  {
    const r = await sb.run({ cmd: 'node', args: ['-v'], cwd: root });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.exitCode, 0);
    assert.match(r.stdout, /^v\d+/);
  }
  console.log('  ✓ node -v 只读命令跑通');

  {
    const r = await sb.run({ cmd: 'node', args: ['-e', 'process.stdout.write("hello")'], cwd: root });
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.stdout, 'hello');
  }
  console.log('  ✓ 项目内命令执行并回喂 stdout');

  {
    const r = await sb.run({ cmd: 'node', args: ['-e', 'process.stderr.write("oops"); process.exit(3)'], cwd: root });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.exitCode, 3);
    assert.match(r.stderr, /oops/);
  }
  console.log('  ✓ stderr 与退出码结构化返回（供自修复）');

  {
    const r = await sb.run({ cmd: 'node', args: ['-e', 'console.log("x".repeat(5000))'], cwd: root, maxOutput: 100 });
    assert.strictEqual(r.truncated, true);
    assert.ok(r.stdout.length <= 100);
  }
  console.log('  ✓ 输出截断防刷屏');

  {
    const r = await sb.run({ cmd: 'node', args: ['-e', 'setTimeout(()=>{},5000)'], cwd: root, timeoutMs: 200 });
    assert.strictEqual(r.timedOut, true);
  }
  console.log('  ✓ 超时 kill 并标记 timedOut');

  {
    const r = await sb.run({ cmd: 'node', args: ['-e', 'console.log(1)'], cwd: os.tmpdir(), allowedRoot: root });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /越界/);
  }
  console.log('  ✓ cwd 越界被拒');

  {
    assert.strictEqual(sb.classify('git', ['status']), 'readonly');
    assert.strictEqual(sb.classify('npm', ['test']), 'project-write');
    assert.strictEqual(sb.classify('npm', ['install']), 'network');
    assert.strictEqual(sb.classify('git', ['clone', 'x']), 'network');
    assert.strictEqual(sb.classify('rm', ['-rf', '/']), 'danger');
  }
  console.log('  ✓ 命令分级：只读/项目写/网络/危险');

  {
    const r1 = await sb.run({ cmd: 'npm', args: ['install'], cwd: root });
    assert.strictEqual(r1.ok, false);
    assert.match(r1.reason, /授权/);
  }
  console.log('  ✓ 网络型命令默认拒绝，需显式授权');

  {
    const env = sb.cleanEnv({ AWS_SECRET_ACCESS_KEY: 'leak', MY_TOKEN: 'x', SAFE_VAR: 'ok' });
    assert.strictEqual(env.AWS_SECRET_ACCESS_KEY, undefined);
    assert.strictEqual(env.MY_TOKEN, undefined);
    assert.strictEqual(env.SAFE_VAR, 'ok');
    assert.strictEqual(env.ELECTRON_RUN_AS_NODE, undefined);
  }
  console.log('  ✓ 敏感环境变量被剥离');

  console.log('总计：10 passed, 0 failed');
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
