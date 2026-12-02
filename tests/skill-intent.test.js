'use strict';
const assert = require('assert');
const intent = require('../lib/skill-intent');

let pass = 0;
function eq(actual, expected, msg) {
  assert.deepStrictEqual(actual, expected, msg);
  pass++;
}

// ---- 意图识别：技能 ----
eq(intent.detect('帮我装这个技能 https://github.com/anthropics/skills').kind, 'url', '带地址');
eq(intent.detect('帮我装这个技能 https://github.com/anthropics/skills').target, 'skill', '技能地址 → skill');
eq(intent.detect('帮我装这个技能 https://github.com/anthropics/skills').source, 'https://github.com/anthropics/skills', '地址提取');
eq(intent.detect('装个 pdf 技能'), { kind: 'name', name: 'pdf', target: 'skill' }, '名字-英文');
eq(intent.detect('添加周报生成技能'), { kind: 'name', name: '周报生成', target: 'skill' }, '名字-中文');
eq(intent.detect('安装技能：天气查询'), { kind: 'name', name: '天气查询', target: 'skill' }, '冒号名字');
eq(intent.detect('帮我装一下 claude-api 技能'), { kind: 'name', name: 'claude-api', target: 'skill' }, '带帮我装一下');
eq(intent.detect('给我添加一个 PPT 技能'), { kind: 'name', name: 'PPT', target: 'skill' }, '给我添加');
eq(intent.detect('安装技能'), { kind: 'ask', target: 'skill' }, '没给目标 → 引导补充');

// ---- 意图识别：MCP 工具（截图 bug：说「工具」却没触发）----
const mcpCase = 'https://github.com/CursorTouch/Windows-MCP帮我安装这个工具吧';
eq(intent.detect(mcpCase).kind, 'url', '中文紧邻地址也识别为 url');
eq(intent.detect(mcpCase).target, 'mcp', '说工具 → mcp');
eq(intent.detect(mcpCase).source, 'https://github.com/CursorTouch/Windows-MCP', '关键回归：URL 不吞后面的中文');
eq(intent.detect('帮我装这个 MCP 工具 https://github.com/foo/bar').target, 'mcp', 'MCP 字样');
eq(intent.detect('安装这个插件 https://github.com/foo/bar').target, 'mcp', '插件字样');
eq(intent.detect('帮我添加这个服务 github.com/foo/bar').source, 'https://github.com/foo/bar', '裸地址 MCP');

// ---- 意图识别：不该拦的放过 ----
eq(intent.detect('这些技能怎么安装？'), null, '问方法不拦');
eq(intent.detect('有哪些技能'), null, '罗列不拦');
eq(intent.detect('技能是什么'), null, '询问不拦');
eq(intent.detect('工具怎么安装'), null, '问工具方法不拦');
eq(intent.detect('今天天气怎么样'), null, '普通问答不拦');
eq(intent.detect(''), null, '空串不拦');

// ---- 名字提取 ----
eq(intent.extractName('装个「前端设计」技能'), '前端设计', '引号提取');

// ---- 地址提取 ----
eq(intent.extractSource('安装 github.com/anthropics/skills 这个技能'), 'https://github.com/anthropics/skills', '裸地址补协议');
eq(intent.extractSource('装这个技能 git@github.com:anthropics/skills.git 试试'), 'git@github.com:anthropics/skills.git', 'ssh 地址');
eq(intent.extractSource(mcpCase), 'https://github.com/CursorTouch/Windows-MCP', '中文紧邻地址截断');

// ---- 严格目录匹配：只在目录名完全一致时匹配，杜绝盲装 ----
const paths = ['skills/pdf/SKILL.md', 'skills/docx/SKILL.md', 'skills/frontend-design/SKILL.md', 'SKILL.md'];
eq(intent.strictSubdir(paths, 'pdf'), 'skills/pdf', '严格匹配 pdf');
eq(intent.strictSubdir(paths, 'docx'), 'skills/docx', '严格匹配 docx');
eq(intent.strictSubdir(paths, 'pdf2skill'), '', '不模糊匹配 pdf2skill');
eq(intent.strictSubdir(paths, '不存在'), '', '不存在返回空，绝不盲装根 SKILL.md');

console.log(`skill-intent: ${pass} assertions passed`);
