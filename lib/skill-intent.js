'use strict';
/*
 * 对话式技能安装：让用户在聊天里说一句话就能装技能。
 *
 * 支持两种说法：
 *   ① 给地址   "帮我装这个技能 https://github.com/anthropics/skills"
 *   ② 只给名字 "装个 pdf 技能" / "添加周报生成技能"
 *
 * 原则：绝不编造。
 *   · 名字搜索先查 GitHub 候选，再用 tree API 验证仓库里真的有 SKILL.md；
 *   · 最终只报告 skills.install() 真正装进注册表的结果；
 *   · 搜不到 / 装不上就说清楚，并给出可手动粘贴的地址。
 *
 * 本模块只负责「识别意图 + 找候选 + 调安装」，SSE 帧与落库由 server.js 负责。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const skills = require('./skills');
const websearch = require('./websearch');

// GitHub 未鉴权 API 每小时只有 60 次，反复按名字找技能很快耗尽。
// 把仓库 tree（SKILL.md 路径清单）缓存到临时目录，避免每次都打 API。
const CACHE_TTL = 24 * 60 * 60 * 1000;
function cacheFile(key) {
  const name = 'lingxi-skill-tree-' + require('crypto').createHash('md5').update(key).digest('hex') + '.json';
  return path.join(os.tmpdir(), name);
}
function cacheGet(key) {
  try {
    const f = cacheFile(key);
    if (!fs.existsSync(f)) return null;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Date.now() - (j.at || 0) > CACHE_TTL) return null;
    return j.paths;
  } catch (_) { return null; }
}
function cachePut(key, paths) {
  try { fs.writeFileSync(cacheFile(key), JSON.stringify({ at: Date.now(), paths }), 'utf8'); } catch (_) {}
}

// 明确的「安装」动作词。只有出现这些词才当作安装命令，避免把「有哪些技能」误判。
const INSTALL_VERB = /(安装|添加|装一下|装上|装个|装一个|装上|帮我装|给我装|帮我加|下载|拉取|引入|加载|install|add)/i;
// 「怎么安装 / 如何添加」是问方法，不是下命令。
const HOW_RE = /(怎么|如何|怎样|咋)\s*(安装|添加|装|下载|拉取|引入|加载)/;
// 「工具 / MCP / 插件 / 服务」——这类是 MCP 工具，不是 SKILL.md 技能
const MCP_WORD_RE = /(mcp|工具|插件|服务|server)/i;
// 填充词，提取技能名时剥掉
const FILLER_RE = /(请|帮我|帮忙|给我|一下|这个|那个|装个|装一个|装上|装一下|安装|添加|下载|拉取|引入|加载|技能|skill|的|吧|啊|呀|谢谢|install|add)/gi;

// URL 不能吞掉后面的中文（git 仓库路径本身都是 ASCII）。
// 旧写法 [^\s...]+ 会把 "…Windows-MCP帮我安装这个工具吧" 整句吞进去，地址就错了。
const URL_RE = /(?:https?:\/\/|git@)[^\s<>"'，。；：）)\]\u4e00-\u9fff]+/i;
const BARE_REPO_RE = /(?:https?:\/\/)?(?:www\.)?(?:github|gitee)\.com\/[\w.-]+\/[\w.-]+(?:\/tree\/[^\s\u4e00-\u9fff]+)?/i;

/**
 * 从一句话里抠出「地址」。支持：
 *   https://github.com/o/r        git@github.com:o/r.git
 *   github.com/o/r （补 https://）  D:\本地\技能目录（必须真实存在）
 */
function extractSource(text) {
  const s = String(text || '');
  const m = s.match(URL_RE) || s.match(BARE_REPO_RE);
  if (m) {
    let url = m[0].replace(/[.,;:，。；：）)\]]+$/, '');
    if (/^(github|gitee)\.com\//i.test(url)) url = 'https://' + url;
    // 交给 skills.parseSource 做归一化；认不出来就当没地址
    return skills.parseSource(url) ? url : null;
  }
  // 本地目录：必须真的存在，避免把「安装到 D 盘」之类误判成路径
  const local = s.match(/[A-Za-z]:\\[^\r\n，。；：！？]+/);
  if (local) {
    const p = local[0].trim().replace(/[，。；：！？]+$/, '');
    try {
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) return p;
    } catch (_) {}
  }
  return null;
}

/**
 * 从一句话里抠出「技能名」。优先取引号内容与「XX技能」的修饰语。
 */
function extractName(text) {
  const s = String(text || '').replace(URL_RE, ' ').replace(BARE_REPO_RE, ' ');

  const quoted = s.match(/["'「『《]([^"'「」『』《》]{1,40})["'「」『』《》]/);
  if (quoted && quoted[1].trim()) {
    const n = quoted[1].trim().replace(FILLER_RE, '').trim();
    if (n) return n;
  }

  // "装个 pdf 技能" / "技能：天气查询" / "添加周报生成技能"
  const before = s.match(/([\u4e00-\u9fa5A-Za-z0-9_.+-]{1,30})\s*(?:技能|skill)/i);
  if (before) {
    const n = before[1].replace(FILLER_RE, '').trim();
    if (n && n.length >= 1) return n;
  }
  const after = s.match(/(?:技能|skill)\s*[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9_.+-]{1,30})/i);
  if (after) {
    const n = after[1].replace(FILLER_RE, '').trim();
    if (n) return n;
  }

  // 兜底：剥掉动作词与填充词，剩下的当名字
  const rest = s.replace(FILLER_RE, ' ').replace(/[，。；：！？、\s]+/g, ' ').trim();
  if (rest && rest.length <= 40 && !HOW_RE.test(s)) return rest.split(' ')[0];
  return null;
}

/**
 * 识别用户的这一句是不是「装技能」命令。
 * 返回 { kind:'url', source } / { kind:'name', name } / null
 */
function detect(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  // 问方法不算命令（"这些技能怎么安装？"）
  if (HOW_RE.test(s)) return null;
  // 必须有明确的安装动作；目标可以是「技能」，也可以是「工具/MCP/插件/服务」
  const saysSkill = /(技能|skill)/i.test(s);
  const saysMcp = MCP_WORD_RE.test(s);
  if (!INSTALL_VERB.test(s) || (!saysSkill && !saysMcp)) return null;

  const source = extractSource(s);
  if (source) {
    // 给了地址：默认当 MCP 工具装（能 clone 并推断启动命令就注册）；
    // 明确说「技能/skill」时才走 SKILL.md 技能安装。
    const target = saysSkill && !saysMcp ? 'skill' : 'mcp';
    return { kind: 'url', source, target };
  }

  const name = extractName(s);
  if (!name) return { kind: 'ask', target: saysSkill && !saysMcp ? 'skill' : 'mcp' }; // 有意图没目标，让服务端提示补充
  return { kind: 'name', name, target: saysSkill && !saysMcp ? 'skill' : 'mcp' };
}

// ---------- 按名字找候选 ----------
//
// 核心原则：绝不因为「仓库名沾边」就把整个仓库的技能全装进来。
// 只有当一个技能的目录名/技能名与用户说的名字严格对得上时，才安装那个具体子目录。
// 找不到严格匹配就如实说找不到，给出候选链接让用户自己确认——宁可少装，不可装错。

// 已知的技能合集仓库：先在这里面按目录名找，命中率最高、也最可信。
const KNOWN_COLLECTIONS = [
  'anthropics/skills',
];

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

function repoUrl(item) {
  return item && item.html_url ? item.html_url : null;
}

/** 取仓库里所有 SKILL.md 路径（带 24h 缓存，省 GitHub API 配额） */
async function skillPathsOf(fullName, branch, timeout) {
  if (!fullName) return [];
  const key = fullName + '@' + (branch || 'default');
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const tr = await websearch.httpGet(
      `https://api.github.com/repos/${encodeURIComponent(fullName)}/git/trees/${encodeURIComponent(branch || 'main')}?recursive=1`,
      { timeout, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'lingxi-skill-search' } }
    );
    if (tr.ok) {
      const j = JSON.parse(tr.body);
      const paths = (j.tree || []).filter((x) => /SKILL\.md$/i.test(x.path)).map((x) => x.path);
      cachePut(key, paths);
      return paths;
    }
    // 默认分支猜错（master/main）时再试另一个
    const alt = (branch || 'main') === 'main' ? 'master' : 'main';
    const tr2 = await websearch.httpGet(
      `https://api.github.com/repos/${encodeURIComponent(fullName)}/git/trees/${alt}?recursive=1`,
      { timeout, headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'lingxi-skill-search' } }
    );
    if (tr2.ok) {
      const j = JSON.parse(tr2.body);
      const paths = (j.tree || []).filter((x) => /SKILL\.md$/i.test(x.path)).map((x) => x.path);
      cachePut(key, paths);
      return paths;
    }
  } catch (_) {}
  return [];
}

/**
 * 在路径列表里找「目录名严格等于技能名」的那个 SKILL.md。
 * 例如用户说 pdf，命中 skills/pdf/SKILL.md；说 docx 命中 skills/docx/SKILL.md。
 * 不做模糊匹配——"pdf2skill" 这种不算 pdf。
 */
function strictSubdir(paths, name) {
  const n = norm(name);
  if (!n) return '';
  for (const p of paths) {
    const segments = p.split('/').slice(0, -1); // 去掉 SKILL.md 本身
    const dir = segments[segments.length - 1] || '';
    if (norm(dir) === n) return segments.join('/');
  }
  return '';
}

/** 搜 GitHub 仓库候选（只做仓库级搜索，技能级匹配交给 strictSubdir） */
async function searchRepos(name, { timeout = 12000 } = {}) {
  const out = [];
  const q = `${name} skill SKILL.md in:name,description`;
  const api = 'https://api.github.com/search/repositories?q=' + encodeURIComponent(q)
    + '&sort=stars&order=desc&per_page=10';
  let items = [];
  try {
    const r = await websearch.httpGet(api, {
      timeout,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'lingxi-skill-search',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
    if (r.ok) {
      const j = JSON.parse(r.body);
      items = Array.isArray(j.items) ? j.items : [];
    }
  } catch (_) {}

  if (!items.length) {
    try {
      const wr = await websearch.search(`site:github.com ${name} skill SKILL.md`, { limit: 6 });
      const seen = new Set();
      for (const it of (wr && wr.items) || []) {
        const m = String(it.url || '').match(/(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)/);
        if (m && !seen.has(m[1])) {
          seen.add(m[1]);
          items.push({ html_url: m[1], full_name: m[1].replace('https://github.com/', ''), description: it.content || it.title || '', stargazers_count: 0, default_branch: 'main' });
        }
      }
    } catch (_) {}
  }

  const n = norm(name);
  for (const item of items.slice(0, 10)) {
    const url = repoUrl(item);
    if (!url) continue;
    const fullName = item.full_name || '';
    let score = 0;
    const repoName = norm(fullName.split('/').pop());
    if (repoName === n) score += 100;
    else if (repoName.includes(n) || n.includes(repoName)) score += 30;
    if (norm(item.description).includes(n)) score += 10;
    score += Math.min(10, (Number(item.stargazers_count) || 0) / 1000);
    out.push({ url, fullName, desc: String(item.description || '').slice(0, 160), stars: Number(item.stargazers_count) || 0, default_branch: item.default_branch || 'main', score });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 8);
}

/** 兼容旧导出名：返回一个带 skillPaths 的候选列表（供测试/调试） */
async function searchGitHub(name, opts = {}) {
  const repos = await searchRepos(name, opts);
  const result = [];
  for (const r of repos) {
    const skillPaths = await skillPathsOf(r.fullName, r.default_branch, opts.timeout || 12000);
    result.push({ ...r, skillPaths });
  }
  return result;
}

/**
 * 按名字安装：先查已知合集，再查 GitHub 搜索结果；
 * 只有目录名严格匹配才安装那个子目录，绝不整仓盲装。
 * 返回 { ok, installed, candidates, reason }
 */
async function installByName(name, { onStep = () => {}, timeout = 12000 } = {}) {
  // 1) 已知技能合集：直接用约定目录 skills/<名字> 尝试，走 git clone（不占 GitHub API 配额）。
  //    skills.install 内部会验证目录里真有 SKILL.md，装不上就自然失败，绝不会误装。
  for (const fullName of KNOWN_COLLECTIONS) {
    const url = `https://github.com/${fullName}`;
    const candidatesDirs = [
      `skills/${name}`,   // anthropics/skills 的标准布局
      name,               // 少数仓库直接放根目录
    ];
    for (const subdir of candidatesDirs) {
      onStep(`正在「${fullName}」里尝试安装 ${subdir}…`);
      try {
        const r = await skills.install({ url, subdir });
        if (r.ok) {
          // 目录存在但装出来的技能名必须对得上，防止仓库结构变化装错
          const real = (r.installed || []).filter((x) => !x.skipped);
          const match = (r.installed || []).find((x) => norm(x.id) === norm(name) || norm(x.name) === norm(name));
          if (match || real.some((x) => norm(x.id) === norm(name) || norm(x.name) === norm(name))) {
            return {
              ok: true,
              installed: real.length ? real : r.installed,
              candidates: [{ url, fullName, skillPaths: [subdir + '/SKILL.md'] }],
              reason: real.length ? '' : '这个技能之前已经装过了',
            };
          }
          // 装出来了但名字对不上：清掉，别留一堆无关技能
          for (const x of real) skills.remove(x.id);
          onStep(`${subdir} 里装出的技能与「${name}」不符，已跳过`);
        }
      } catch (e) {
        onStep(`${fullName} 尝试 ${subdir} 出错：${e.message}`);
      }
    }
  }

  // 2) GitHub 仓库搜索：要求目录名严格匹配（受 API 配额限制，作为兜底）
  onStep('正在 GitHub 上搜索…');
  const candidates = await searchRepos(name, { timeout });
  if (!candidates.length) {
    return {
      ok: false, installed: [], candidates: [],
      reason: `没有搜到与「${name}」相关的技能。请直接把 git 地址发给我，例如 https://github.com/用户名/仓库`,
    };
  }

  let tried = 0;
  for (const cand of candidates.slice(0, 6)) {
    tried++;
    const paths = await skillPathsOf(cand.fullName, cand.default_branch, timeout);
    const subdir = strictSubdir(paths, name);
    if (!subdir) continue; // 没有严格匹配的技能 → 跳过，绝不整仓盲装
    onStep(`在 ${cand.fullName} 找到匹配技能 ${subdir}，正在安装…`);
    try {
      const r = await skills.install({ url: cand.url, subdir });
      if (r.ok) {
        const real = (r.installed || []).filter((x) => !x.skipped);
        return {
          ok: true,
          installed: real.length ? real : r.installed,
          candidates: [{ ...cand, skillPaths: paths }],
          reason: real.length ? '' : '这个技能之前已经装过了',
        };
      }
      onStep(`${cand.fullName} 安装未成功，继续找…`);
    } catch (e) {
      onStep(`${cand.fullName} 安装出错：${e.message}`);
    }
  }

  const sample = candidates.slice(0, 2).map((c) => c.url).join(' 或 ');
  return {
    ok: false, installed: [], candidates,
    reason: `搜到了 ${candidates.length} 个相关仓库，但没有一个包含名字正好叫「${name}」的技能。为避免装错，我没有自动安装。你可以确认地址后让我装：${sample}`,
  };
}

/**
 * 执行安装。onStep(text) 用来推进度帧。
 * 返回 { ok, installed, candidates, reason }
 */
async function install(intent, opts = {}) {
  if (intent.kind === 'url') {
    const onStep = opts.onStep || (() => {});
    onStep('正在从仓库拉取技能…');
    const r = await skills.install({ url: intent.source });
    if (!r.ok) return { ok: false, installed: [], candidates: [], reason: r.error || '安装失败' };
    return { ok: true, installed: r.installed || [], candidates: [], reason: '' };
  }
  if (intent.kind === 'name') return installByName(intent.name, opts);
  return { ok: false, installed: [], candidates: [], reason: '请告诉我技能地址或技能名字' };
}

module.exports = { detect, extractSource, extractName, searchGitHub, searchRepos, strictSubdir, install };

// 直接运行时用于快速自测
if (require.main === module) {
  const cases = [
    '帮我装这个技能 https://github.com/anthropics/skills',
    '装个 pdf 技能',
    '添加周报生成技能',
    '安装技能：天气查询',
    '这些技能怎么安装？',
    '有哪些技能',
  ];
  for (const c of cases) console.log(JSON.stringify(c), '=>', JSON.stringify(detect(c)));
}
