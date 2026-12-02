'use strict';
/*
 * 技能模块单测：解析、来源归一化、本地安装、匹配、提示渲染、启停与删除。
 * 全部离线执行（安装走本地目录，不联网、不依赖 git）。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 隔离数据目录，绝不碰用户真实技能
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-skills-'));
process.env.LINGXI_DEFAULT_DATA = dataDir;

const skills = require('../lib/skills');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' :: ' + e.message); }
}

// ---------- 造一个本地技能仓库 ----------
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-skill-repo-'));
function writeSkill(rel, content) {
  const dir = path.join(repo, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
}

writeSkill('skills/weekly-report', [
  '---',
  'name: 周报生成',
  'description: 把零散进展整理成结构化周报',
  'keywords: [周报, 工作总结]',
  '---',
  '',
  '# 周报生成',
  '',
  '按「进展 / 问题 / 计划」三段写。',
].join('\n'));

writeSkill('skills/deep-block', [
  '---',
  'name: 会议纪要',
  'description: >',
  '  把会议录音转写整理成纪要，',
  '  包含决议与待办。',
  'keywords:',
  '  - 会议',
  '  - 纪要',
  '---',
  '',
  '# 会议纪要',
  '',
  '先列决议，再列待办。',
].join('\n'));

// 没有 frontmatter 的技能：必须能用目录名/标题兜底，而不是装不进来
writeSkill('skills/plain', '# 排产小贴士\n\n先算瓶颈工序再排。\n');

(async () => {
  console.log('技能模块：');

  // ---------- 解析 ----------
  ok('frontmatter 解析出名称/描述/关键词', () => {
    const p = skills.parseSkillFile(fs.readFileSync(path.join(repo, 'skills/weekly-report/SKILL.md'), 'utf8'), 'x');
    assert.strictEqual(p.name, '周报生成');
    assert.strictEqual(p.description, '把零散进展整理成结构化周报');
    assert.deepStrictEqual(p.keywords, ['周报', '工作总结']);
    assert.ok(!/^---/.test(p.body), '正文不应包含 frontmatter');
    assert.ok(p.body.includes('# 周报生成'));
  });

  ok('YAML 块标量 description 不会变成 ">"', () => {
    const p = skills.parseSkillFile(fs.readFileSync(path.join(repo, 'skills/deep-block/SKILL.md'), 'utf8'), 'x');
    assert.strictEqual(p.name, '会议纪要');
    assert.ok(p.description.startsWith('把会议录音转写整理成纪要'), '实得：' + p.description);
    assert.deepStrictEqual(p.keywords, ['会议', '纪要']);
  });

  ok('无 frontmatter 时用一级标题兜底', () => {
    const p = skills.parseSkillFile('# 排产小贴士\n\n先算瓶颈工序再排。\n', 'plain');
    assert.strictEqual(p.name, '排产小贴士');
    assert.ok(p.description.includes('先算瓶颈工序'));
  });

  // ---------- 来源归一化 ----------
  ok('github 仓库地址 → cloneUrl', () => {
    const s = skills.parseSource('https://github.com/anthropics/skills');
    assert.strictEqual(s.kind, 'git');
    assert.strictEqual(s.cloneUrl, 'https://github.com/anthropics/skills.git');
    assert.strictEqual(s.slug, 'skills');
    assert.strictEqual(s.ref, '');
  });

  ok('tree 地址解析出分支与子目录', () => {
    const s = skills.parseSource('https://github.com/owner/repo/tree/dev/skills/foo');
    assert.strictEqual(s.cloneUrl, 'https://github.com/owner/repo.git');
    assert.strictEqual(s.ref, 'dev');
    assert.strictEqual(s.subdir, 'skills/foo');
  });

  ok('ssh 地址归一化为 https', () => {
    const s = skills.parseSource('git@github.com:owner/repo.git');
    assert.strictEqual(s.cloneUrl, 'https://github.com/owner/repo.git');
  });

  ok('#分支 写法', () => {
    const s = skills.parseSource('https://gitee.com/owner/repo#main');
    assert.strictEqual(s.ref, 'main');
    assert.strictEqual(s.cloneUrl, 'https://gitee.com/owner/repo.git');
  });

  ok('本地目录被识别为 local', () => {
    const s = skills.parseSource(repo);
    assert.strictEqual(s.kind, 'local');
    assert.strictEqual(s.dir, path.resolve(repo));
  });

  ok('乱写的地址返回 null', () => {
    assert.strictEqual(skills.parseSource('随便写点什么'), null);
    assert.strictEqual(skills.parseSource(''), null);
  });

  // ---------- 安装 ----------
  await okAsync('本地安装：一次装进 3 个技能', async () => {
    const r = await skills.install({ url: repo });
    assert.strictEqual(r.ok, true, r.error);
    const ids = r.installed.map((x) => x.id).sort();
    assert.deepStrictEqual(ids, ['deep-block', 'plain', 'weekly-report']);
    // 文件真落盘了
    assert.ok(fs.existsSync(path.join(dataDir, 'skills', 'weekly-report', 'SKILL.md')));
  });

  await okAsync('同名重复安装默认跳过，不覆盖', async () => {
    const r = await skills.install({ url: repo });
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(r.installed.every((x) => x.skipped), '重复安装应全部标记 skipped');
  });

  await okAsync('replace=true 会覆盖', async () => {
    const r = await skills.install({ url: repo, replace: true });
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(r.installed.every((x) => !x.skipped));
  });

  await okAsync('找不到 SKILL.md 时给明确报错', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-empty-'));
    fs.writeFileSync(path.join(empty, 'README.md'), 'nothing here', 'utf8');
    const r = await skills.install({ url: empty });
    assert.strictEqual(r.ok, false);
    assert.ok(/SKILL\.md/.test(r.error), '报错应提示缺 SKILL.md，实得：' + r.error);
  });

  // ---------- 匹配 ----------
  ok('关键词命中才匹配，无关问题不匹配', () => {
    const hit = skills.match('帮我写一份本周的周报').map((s) => s.id);
    assert.deepStrictEqual(hit, ['weekly-report']);
    const miss = skills.match('明天深圳天气怎么样');
    assert.deepStrictEqual(miss, []);
  });

  ok('停用的技能不参与匹配', () => {
    skills.setEnabled('weekly-report', false);
    assert.deepStrictEqual(skills.match('写周报').map((s) => s.id), []);
    skills.setEnabled('weekly-report', true);
    assert.deepStrictEqual(skills.match('写周报').map((s) => s.id), ['weekly-report']);
  });

  ok('最多只返回指定数量，按分数排序', () => {
    const got = skills.match('周报 会议纪要 一起整理', { maxSkills: 1 });
    assert.strictEqual(got.length, 1);
  });

  // ---------- 提示渲染 ----------
  ok('提示块剥掉 frontmatter，且带方法论免责声明', () => {
    const p = skills.renderPrompt(skills.match('写周报'));
    assert.ok(p.includes('可用技能'));
    assert.ok(p.includes('### 技能：周报生成'));
    assert.ok(!/^---$/m.test(p), '提示词里不应出现 frontmatter 分隔线');
    assert.ok(/不构成事实依据|不得凭空编造/.test(p));
  });

  ok('renderPrompt 遵守字符预算', () => {
    const all = skills.list();
    const p = skills.renderPrompt(all, 300);
    assert.ok(p.length <= 700, '预算 300 时不该输出 ' + p.length + ' 字');
  });

  // ---------- 删除 ----------
  ok('移除技能会删注册表项与目录', () => {
    const before = skills.list().length;
    assert.strictEqual(skills.remove('plain'), true);
    assert.strictEqual(skills.list().length, before - 1);
    assert.ok(!fs.existsSync(path.join(dataDir, 'skills', 'plain')));
  });

  ok('不存在的技能返回 null/false', () => {
    assert.strictEqual(skills.detail('nope'), null);
    assert.strictEqual(skills.setEnabled('nope', true), null);
    assert.strictEqual(skills.remove('nope'), false);
  });


  // ---------- 接线：技能真的进了系统提示 ----------
  await okAsync('问答会把匹配到的技能拼进系统提示', async () => {
    const { skillsPromptFor } = require('../lib/agent-chat');
    const block = skillsPromptFor('帮我写一份本周周报');
    assert.ok(block.includes('周报生成'), '没匹配到技能：' + block.slice(0, 80));
    assert.strictEqual(skillsPromptFor('明天深圳天气怎么样'), '', '不相关的问题不该注入技能');
  });

  console.log(`\n总计：${pass} passed, ${fail} failed`);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch (_) {}
  process.exit(fail ? 1 : 0);
})();
