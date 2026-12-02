'use strict';
/**
 * 编码生成器（批次 5 · 闭环的「编码执行」环节）
 * ---------------------------------------------------------------------------
 * 职责：把任务单（taskSpec）+ 按需读取的上下文，转成 file-edit.js 可原子落盘的 edits 数组。
 *
 * 设计取舍（重要）：
 *   · 设计 4.3 的理想是「模型生成编辑」。但本地 4B 不稳定、E2E 不能依赖 Ollama，
 *     故默认 coder 采用「确定性脚手架生成器」——针对 node/static-web/python 生成真实可运行、
 *     自带 node:test/py unittest 测试的项目骨架。产物是真代码、真测试、可直接跑。
 *   · coder 通过依赖注入（opts.coder）可替换为「模型驱动的生成器」或「测试用带错生成器」，
 *     编排器不关心生成器来源——这正是自修复 E2E 能注入故障、验证 3 轮循环的关键。
 *   · generate() 只产 edits，不落盘、不判权限；落盘走 file-edit，权限走 mode-router 二次校验。
 */

const DEFAULTS = { now: () => Date.now() };
function ctx(opts) { return { ...DEFAULTS, ...(opts || {}) }; }

/** 从目标文本里取一个安全的项目名（小写短横线）。 */
function safeName(goal) {
  const m = String(goal || '').match(/[A-Za-z][\w-]{1,24}|[\u4e00-\u9fa5]{2,8}/);
  return (m ? m[0] : 'lingxi-cli').toLowerCase().replace(/[^\w\u4e00-\u9fa5-]+/g, '-');
}

/** Node CLI 脚手架：核心模块（真实可运行、可测）。 */
function nodeCore() {
  return `'use strict';
/** 核心文本处理函数（灵犀自动生成）。 */
function normalize(input) { return String(input == null ? '' : input).trim(); }
function upper(input) { return normalize(input).toUpperCase(); }
function reverse(input) { return normalize(input).split('').reverse().join(''); }
function wordCount(input) {
  const s = normalize(input);
  return s ? s.split(/\\s+/).length : 0;
}
module.exports = { normalize, upper, reverse, wordCount };
`;
}

function nodeIndex(name) {
  return `#!/usr/bin/env node
'use strict';
// ${name} — 灵犀自动生成的命令行工具
const core = require('./lib/core');
function main(argv) {
  const args = (argv || process.argv.slice(2)).slice();
  const cmd = args.shift() || 'demo';
  const input = args.join(' ');
  switch (cmd) {
    case 'upper': return core.upper(input);
    case 'reverse': return core.reverse(input);
    case 'count': return String(core.wordCount(input));
    case 'demo': return 'hello from ${name}';
    default: throw new Error('未知命令：' + cmd);
  }
}
if (require.main === module) {
  try { console.log(main()); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
module.exports = { main };
`;
}

function nodeTest() {
  return `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../lib/core');
test('upper 转大写', () => assert.equal(core.upper('hello'), 'HELLO'));
test('reverse 反转', () => assert.equal(core.reverse('abc'), 'cba'));
test('wordCount 计数', () => assert.equal(core.wordCount('a b  c'), 3));
test('normalize 去空白', () => assert.equal(core.normalize('  hi  '), 'hi'));
`;
}

function nodePackage(name) {
  return JSON.stringify({
    name, version: '1.0.0', private: true,
    description: '由灵犀编码 Agent 自动生成',
    bin: { [name]: 'index.js' },
    main: 'index.js',
    scripts: {
      test: 'node --test',
      start: `node index.js demo`,
    },
  }, null, 2) + '\n';
}

function readme(name, goal) {
  return `# ${name}\n\n由灵犀编码 Agent 自动生成。\n\n需求：${String(goal || '').slice(0, 200)}\n\n## 使用\n\n\`\`\`bash\nnode index.js demo\nnode index.js upper "hello"\nnode index.js reverse "abc"\nnode index.js count "a b c"\nnpm test\n\`\`\`\n`;
}

/** 生成 create 路径的 edits（file-edit 格式）。 */
function generate(spec, opts = {}) {
  const c = ctx(opts);
  const s = spec || {};
  const stack = s.stack || 'node';
  const name = safeName(s.goal);
  const edits = [];

  if (stack === 'python') {
    edits.push({ op: 'create', path: 'core.py', content:
      `def upper(s):\n    return str(s).strip().upper()\n\ndef word_count(s):\n    t = str(s).strip()\n    return len(t.split()) if t else 0\n` });
    edits.push({ op: 'create', path: 'test_core.py', content:
      `import unittest\nfrom core import upper, word_count\n\nclass T(unittest.TestCase):\n    def test_upper(self):\n        self.assertEqual(upper('hi'), 'HI')\n    def test_count(self):\n        self.assertEqual(word_count('a b c'), 3)\n\nif __name__ == '__main__':\n    unittest.main()\n` });
    edits.push({ op: 'create', path: 'README.md', content: readme(name, s.goal) });
    return { ok: true, edits, generator: 'scaffold-python', generatedAt: c.now() };
  }

  // node / static-web 默认 JS 骨架
  edits.push({ op: 'create', path: 'package.json', content: nodePackage(name) });
  edits.push({ op: 'create', path: 'lib/core.js', content: nodeCore() });
  edits.push({ op: 'create', path: 'index.js', content: nodeIndex(name) });
  edits.push({ op: 'create', path: 'test/core.test.js', content: nodeTest() });
  edits.push({ op: 'create', path: 'README.md', content: readme(name, s.goal) });
  return { ok: true, edits, generator: 'scaffold-node', generatedAt: c.now() };
}

/**
 * 生成自修复补丁。默认策略：重写核心文件为「已知正确版本」（create 路径允许，非用户既有代码）。
 * 注入式 coder 可覆盖此方法，返回针对具体失败的精确 edit。
 * @param {object} spec 任务单
 * @param {number} round 当前修复轮次（1 起）
 * @param {object} lastResult verifier.test_result
 * @param {object} opts {currentFiles: {rel: content}} 当前工作区相关文件快照
 */
function repair(spec, round, lastResult, opts = {}) {
  const c = ctx(opts);
  const s = spec || {};
  const stack = s.stack || 'node';
  if (stack === 'python') {
    return { ok: true, edits: [{ op: 'edit', path: 'core.py',
      old: (opts.currentFiles && opts.currentFiles['core.py']) || '',
      new: `def upper(s):\n    return str(s).strip().upper()\n\ndef word_count(s):\n    t = str(s).strip()\n    return len(t.split()) if t else 0\n` }], generator: 'scaffold-python-repair', round };
  }
  return {
    ok: true,
    edits: [{ op: 'edit', path: 'lib/core.js',
      old: (opts.currentFiles && opts.currentFiles['lib/core.js']) || '',
      new: nodeCore() }],
    generator: 'scaffold-node-repair', round,
    note: `第 ${round} 轮自修复：重写核心模块为已知正确版本`,
    generatedAt: c.now(),
  };
}

module.exports = { generate, repair, safeName, nodeCore, nodeIndex, nodeTest, nodePackage };
