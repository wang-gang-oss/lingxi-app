'use strict';
/**
 * model-capability 单测（批次 3）
 * 全部用依赖注入的假 ollama/cloud，不依赖真实连接。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mc = require('../lib/model-capability');

const MODELS = [
  { id: 'ollama/tiny:1.5b', label: '小本地', source: 'local', contextWindow: 8192,
    stacks: { node: 2, 'static-web': 2, python: 1, go: 0 }, maxComplexity: 2, status: 'active' },
  { id: 'cloud/coder', label: '大云端', source: 'cloud', contextWindow: 131072,
    stacks: { node: 3, 'static-web': 3, python: 3, go: 2 }, maxComplexity: 5, status: 'active' },
  { id: 'ollama/off:1.5b', label: '停用', source: 'local', contextWindow: 8192,
    stacks: { node: 3 }, maxComplexity: 5, status: 'disabled' },
];

const deps = (over = {}) => ({
  models: MODELS,
  ollama: {
    status: async () => ({ up: true }),
    listModels: async () => [{ name: 'tiny:1.5b' }, { name: 'off:1.5b' }],
  },
  cloud: {
    listPublic: () => [{ usable: true }],
    hasKey: () => true,
  },
  ...over,
});

test('清单命中 + 栈/复杂度全过 → pass:true', async () => {
  const r = await mc.check({ stack: 'node', complexity: 2 }, 'ollama/tiny:1.5b', deps());
  assert.equal(r.pass, true);
  assert.equal(r.checks.foundInManifest, true);
  assert.equal(r.checks.connected, true);
  assert.equal(r.checks.stackOk, true);
  assert.equal(r.checks.complexityOk, true);
  assert.equal(r.model.id, 'ollama/tiny:1.5b');
});

test('local: 前缀归一化能命中清单', async () => {
  const r = await mc.check({ stack: 'node', complexity: 1 }, 'local:tiny:1.5b', deps());
  assert.equal(r.pass, true);
  assert.equal(r.model.id, 'ollama/tiny:1.5b');
});

test('模型未在清单启用 → pass:false（硬停）', async () => {
  const r = await mc.check({ stack: 'node', complexity: 1 }, 'ollama/ghost:9b', deps());
  assert.equal(r.pass, false);
  assert.match(r.reason, /未在能力清单启用|未找到/);
  assert.equal(r.checks.foundInManifest, false);
});

test('停用模型不作为命中（status!==active）', async () => {
  const r = await mc.check({ stack: 'node', complexity: 1 }, 'ollama/off:1.5b', deps());
  assert.equal(r.pass, false);
});

test('连接实测：本地 Ollama 未运行 → pass:false', async () => {
  const r = await mc.check({ stack: 'node', complexity: 1 }, 'ollama/tiny:1.5b', deps({
    ollama: { status: async () => ({ up: false }), listModels: async () => [] },
  }));
  assert.equal(r.pass, false);
  assert.match(r.reason, /Ollama 未运行/);
  assert.equal(r.checks.connected, false);
});

test('连接实测：本地模型未安装 → pass:false', async () => {
  const r = await mc.check({ stack: 'node', complexity: 1 }, 'ollama/tiny:1.5b', deps({
    ollama: { status: async () => ({ up: true }), listModels: async () => [{ name: 'other:7b' }] },
  }));
  assert.equal(r.pass, false);
  assert.match(r.reason, /未安装模型/);
});

test('连接实测：云端无可用 Key → pass:false', async () => {
  const r = await mc.check({ stack: 'node', complexity: 3 }, 'cloud/coder', deps({
    cloud: { listPublic: () => [{ usable: false }], hasKey: () => false },
  }));
  assert.equal(r.pass, false);
  assert.match(r.reason, /未配置可用密钥/);
});

test('技术栈能力不足（go 评分 0）→ pass:false', async () => {
  const r = await mc.check({ stack: 'go', complexity: 1 }, 'ollama/tiny:1.5b', deps());
  assert.equal(r.pass, false);
  assert.match(r.reason, /技术栈 go.*能力不足/);
  assert.equal(r.checks.stackOk, false);
});

test('复杂度超出 → pass:false', async () => {
  const r = await mc.check({ stack: 'node', complexity: 4 }, 'ollama/tiny:1.5b', deps());
  assert.equal(r.pass, false);
  assert.match(r.reason, /复杂度/);
});

test('pass:false 给出可胜任的建议模型，且排除自身', async () => {
  const r = await mc.check({ stack: 'node', complexity: 4 }, 'ollama/tiny:1.5b', deps());
  assert.equal(r.pass, false);
  assert.ok(r.suggestModels.length >= 1);
  assert.ok(r.suggestModels.every((m) => m.id !== 'ollama/tiny:1.5b'));
  assert.ok(r.suggestModels.some((m) => m.id === 'cloud/coder'));
});

test('云端模型做高复杂度 go 任务可通过', async () => {
  const r = await mc.check({ stack: 'go', complexity: 5 }, 'cloud/coder', deps());
  assert.equal(r.pass, true);
});

test('审计 sink 收到 capability_block / capability_pass', async () => {
  const events = [];
  mc.setAuditSink((e) => events.push(e));
  await mc.check({ stack: 'go', complexity: 1 }, 'ollama/tiny:1.5b', deps());
  await mc.check({ stack: 'node', complexity: 1 }, 'ollama/tiny:1.5b', deps());
  mc.setAuditSink(null);
  assert.ok(events.some((e) => e.type === 'capability_block'));
  assert.ok(events.some((e) => e.type === 'capability_pass'));
});

test('loadManifest 首次从模板复制到 data 副本', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-manifest-'));
  const template = path.join(tmp, 'template.json');
  const dataFile = path.join(tmp, 'data', 'coding', 'model-capabilities.json');
  fs.writeFileSync(template, JSON.stringify({ models: MODELS }), 'utf8');
  assert.equal(fs.existsSync(dataFile), false);
  const r = mc.loadManifest({ dataFile, template });
  assert.equal(r.ok, true);
  assert.equal(r.models.length, MODELS.length);
  assert.equal(fs.existsSync(dataFile), true, '应已复制到 data 副本');
  // 改 data 副本后再读，以副本为准
  fs.writeFileSync(dataFile, JSON.stringify({ models: [MODELS[0]] }), 'utf8');
  const r2 = mc.loadManifest({ dataFile, template });
  assert.equal(r2.models.length, 1);
});
