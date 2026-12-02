'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-tasks-'));
process.env.LINGXI_DEFAULT_DATA = tmp;
const tasks = require('../lib/tasks');
const root = path.join(__dirname, '..');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
}

tasks.clear();

ok('创建每日任务，规范化时间', () => {
  const t = tasks.create({ name: '  简报 ', prompt: '汇总新闻', type: 'daily', value: '9:5' });
  assert.strictEqual(t.name, '简报');
  assert.strictEqual(t.value, '09:05');
  assert.strictEqual(t.enabled, true);
  assert.ok(t.nextRunAt > Date.now());
});

ok('创建间隔任务，限幅 1~10080 分钟', () => {
  const a = tasks.create({ name: 'A', prompt: 'x', type: 'interval', value: '0' });
  const b = tasks.create({ name: 'B', prompt: 'x', type: 'interval', value: '99999' });
  assert.strictEqual(a.value, '1');
  assert.strictEqual(b.value, '10080');
});

ok('取到期任务会推进 nextRunAt，避免重复触发', () => {
  const t = tasks.create({ name: '到期', prompt: 'x', type: 'interval', value: '60' });
  const forced = tasks.get(t.id);
  forced.nextRunAt = Date.now() - 1000;
  const before = tasks.get(t.id).nextRunAt;
  const due = tasks.takeDue();
  assert.ok(due.some((d) => d.id === t.id), '未取得到期任务');
  assert.ok(tasks.get(t.id).nextRunAt > before, '未推进下次时间');
  const due2 = tasks.takeDue();
  assert.ok(!due2.some((d) => d.id === t.id), '同一任务被重复取出');
});

ok('停用任务不进入到期队列', () => {
  const t = tasks.create({ name: '停用', prompt: 'x', type: 'interval', value: '1' });
  tasks.setEnabled(t.id, false);
  const forced = tasks.get(t.id);
  forced.nextRunAt = Date.now() - 1000;
  assert.ok(!tasks.takeDue().some((d) => d.id === t.id));
});

ok('编辑只改名字不重置倒计时，改频率则重算', () => {
  const t = tasks.create({ name: '原名', prompt: 'x', type: 'daily', value: '10:00' });
  const before = tasks.get(t.id).nextRunAt;
  tasks.update(t.id, { name: '新名' });
  assert.strictEqual(tasks.get(t.id).nextRunAt, before);
  tasks.update(t.id, { type: 'interval', value: '15' });
  assert.notStrictEqual(tasks.get(t.id).nextRunAt, before);
});

ok('删除与 markRun', () => {
  const t = tasks.create({ name: '待删', prompt: 'x', type: 'daily', value: '08:00' });
  tasks.markRun(t.id);
  assert.ok(tasks.get(t.id).lastRunAt > 0);
  assert.strictEqual(tasks.remove(t.id), true);
  assert.strictEqual(tasks.get(t.id), null);
});

ok('后端有任务 CRUD 与调度器，且接入 listen', () => {
  const sv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  ['/api/tasks', "'/api/tasks'", 'runScheduledTask', 'startTaskScheduler'].forEach((k) => {
    assert.ok(sv.includes(k), '缺少 ' + k);
  });
  assert.ok(/app\.post\('\/api\/tasks'/.test(sv));
  assert.ok(/app\.delete\('\/api\/tasks\/:id'/.test(sv));
  assert.ok(/startTaskScheduler\(\);/.test(sv), '未在启动时开启调度器');
  assert.ok(/conv\.create\(task\.name, task\.projectId/.test(sv), '未把结果存成会话');
});

ok('前端有任务页面与导航', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  assert.ok(/data-target="screen-tasks"/.test(html));
  assert.ok(/id="screen-tasks"/.test(html));
  assert.ok(/id="task-add"/.test(html));
  assert.ok(/\/api\/tasks/.test(app));
});

console.log(`\n总计：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
