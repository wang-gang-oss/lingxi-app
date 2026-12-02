'use strict';
/*
 * 技能（Skills）：从 git 仓库下载并安装到本地，问答时按问题匹配后注入系统提示。
 *
 * 目录约定
 *   <dataRoot>/skills/<id>/SKILL.md    技能本体（可带任意附属文件）
 *   <dataRoot>/skills.json             注册表
 *   { version: 1, list: [ { id, name, description, keywords, source, ref, commit, subdir, enabled, installedAt, updatedAt } ] }
 *
 * 安全边界
 *   技能只作为「写给模型的说明书」注入上下文，本模块**不执行**技能里的任何脚本，
 *   也不会把技能文件加进可执行路径。装了什么、启用了什么，用户都能在技能页看到。
 *
 * 兼容的技能来源
 *   · 任意 git 仓库（https / ssh 都会归一化成 https）
 *   · GitHub / Gitee 的 tree 地址（自动识别分支与子目录）
 *   · 本地已经 clone 好的目录（离线安装，测试也走这条）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const cfg = require('./config');

const GIT_CANDIDATES = [
  'git',
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
];

const MAX_SKILL_FILE = 200 * 1024; // SKILL.md 超过 200KB 视为异常，只读前 200KB

function dataRoot() {
  try { return cfg.dataRoot(); } catch (_) { return path.join(process.cwd(), 'data'); }
}
function skillsRoot() { return path.join(dataRoot(), 'skills'); }
function registryFile() { return path.join(dataRoot(), 'skills.json'); }

// ---------- 注册表 ----------

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const f = registryFile();
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      cache = { version: 1, list: Array.isArray(j.list) ? j.list.filter((x) => x && x.id) : [] };
    } else {
      cache = { version: 1, list: [] };
    }
  } catch (e) {
    console.error('[skills] 注册表读取失败，重建:', e.message);
    cache = { version: 1, list: [] };
  }
  return cache;
}

function save() {
  try {
    fs.mkdirSync(dataRoot(), { recursive: true });
    const tmp = registryFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 1), 'utf8');
    fs.renameSync(tmp, registryFile());
  } catch (e) {
    console.error('[skills] 注册表写入失败:', e.message);
  }
}

// ---------- 工具 ----------

function slugify(s, fallback = 'skill') {
  const base = String(s || '')
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || fallback;
}

/** 目录必须在 skillsRoot 之内，挡掉 `../` 之类的路径穿越 */
function safeDir(id) {
  const root = path.resolve(skillsRoot());
  const dir = path.resolve(root, id);
  if (dir !== root && !dir.startsWith(root + path.sep)) return null;
  return dir;
}

/**
 * 构造 git 环境。克隆失败常见于两类本机配置：
 *   · 全局 url.<镜像>.insteadOf 把 github 重写到某个镜像，而镜像连不上
 *   · 代理变量指向一个不通的代理
 * 所以提供「忽略全局配置 / 直连」两级降级，尽量让安装能成功。
 */
function gitEnv(opts = {}) {
  const env = { ...process.env };
  if (opts.ignoreGlobal) {
    // Windows 下 os.devNull 是 `\\.\nul`，git 会报 "unable to access '//./nul'"，
    // 必须用裸的 NUL
    const nul = process.platform === 'win32' ? 'NUL' : os.devNull;
    env.GIT_CONFIG_GLOBAL = nul;
    env.GIT_CONFIG_SYSTEM = nul;
  }
  if (opts.noProxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      delete env[k];
    }
    env.NO_PROXY = '*';
  }
  env.GIT_TERMINAL_PROMPT = '0'; // 需要凭据时直接失败，不要卡住窗口
  env.GIT_ASKPASS = 'echo';
  return env;
}

function runGit(args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    const bin = opts.bin || GIT_CANDIDATES[0];
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        env: opts.env || gitEnv(),
      });
    } catch (e) {
      return resolve({ code: -2, out: '', err: e.message });
    }
    let out = '';
    let err = '';
    const timeout = opts.timeout || 120000;
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({ code: -1, out, err: err + '\n[超时]' });
    }, timeout);
    child.stdout.on('data', (d) => (out += d.toString('utf8')));
    child.stderr.on('data', (d) => (err += d.toString('utf8')));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -2, out, err: err + e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

/** 找到一个可用的 git（GUI 启动时 PATH 里不一定有） */
async function findGit() {
  for (const bin of GIT_CANDIDATES) {
    if (bin !== 'git' && !fs.existsSync(bin)) continue;
    const r = await runGit(['--version'], { bin, timeout: 8000 });
    if (r.code === 0) return bin;
  }
  return null;
}

// ---------- 来源解析 ----------

/**
 * 把用户粘贴的各种写法归一化成 git 克隆参数。
 * 支持：
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   https://github.com/owner/repo/tree/main/skills/foo
 *   git@github.com:owner/repo.git
 *   https://gitee.com/owner/repo
 *   https://github.com/owner/repo#dev            指定分支
 *   https://github.com/owner/repo/tree/main/x#dev 罕见，分支以 URL 为准
 */
function parseSource(input) {
  let raw = String(input || '').trim();
  if (!raw) return null;

  // 本地目录：离线安装
  try {
    if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
      return { kind: 'local', dir: path.resolve(raw), ref: '', subdir: '', slug: slugify(path.basename(raw)) };
    }
  } catch (_) {}

  // 片段里的 #ref
  let ref = '';
  const h = raw.indexOf('#');
  if (h > 0) {
    ref = raw.slice(h + 1).trim();
    raw = raw.slice(0, h).trim();
  }

  // git@host:owner/repo.git → https://host/owner/repo.git
  const ssh = raw.match(/^git@([^:]+):(.+)$/);
  if (ssh) raw = `https://${ssh[1]}/${ssh[2]}`;

  let subdir = '';
  let base = raw;

  // 形如 /tree/<branch>/<subdir>
  const tree = raw.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+?)\/tree\/([^/]+)(?:\/(.+?))?\/?$/);
  if (tree) {
    base = tree[1];
    if (!ref) ref = tree[2];
    subdir = (tree[3] || '').replace(/\/+$/, '');
  }

  base = base.replace(/\/+$/, '');
  const cloneUrl = /\.git$/.test(base) ? base : base + '.git';
  const repoName = base.split('/').pop().replace(/\.git$/, '');
  if (!/^https?:\/\//.test(base)) return null;

  return { kind: 'git', cloneUrl, webUrl: base, ref, subdir, slug: slugify(repoName) };
}

// ---------- SKILL.md 解析 ----------

/**
 * 解析 SKILL.md：支持 YAML frontmatter
 *   ---
 *   name: 周报生成
 *   description: 按团队模板生成周报
 *   keywords: [周报, 总结, weekly]
 *   ---
 *   # 正文说明
 * 没有 frontmatter 时用标题/首行兜底，绝不因为格式不标准就装不进来。
 */
function parseSkillFile(text, fallbackName) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const out = { name: '', description: '', keywords: [], body: raw.trim() };

  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (fm) {
    const block = fm[1];
    out.body = raw.slice(fm[0].length).trim();

    // 先按行扫描：要正确处理 YAML 的块标量（`description: >` 后面跟缩进段落），
    // 否则描述会变成 ">" 或 "|-" 这种标记符。
    const lines = block.split(/\r?\n/);
    let curKey = '';
    let blockKey = ''; // 正在收集块标量的键
    let blockBuf = [];
    const flushBlock = () => {
      if (!blockKey) return;
      const text = blockBuf.join(' ').replace(/\s+/g, ' ').trim();
      if (blockKey === 'description') out.description = text;
      else if (blockKey === 'name') out.name = text;
      blockKey = '';
      blockBuf = [];
    };

    for (const line of lines) {
      if (blockKey) {
        // 块内容必须缩进；遇到顶格的新键就收尾
        if (/^\s+\S/.test(line)) { blockBuf.push(line.trim()); continue; }
        if (!line.trim()) { blockBuf.push(''); continue; }
        flushBlock();
      }
      if (!line.trim()) continue;

      const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
      if (kv) {
        curKey = kv[1].toLowerCase();
        const val = kv[2].trim();
        if (/^[>|][+-]?$/.test(val)) {
          blockKey = curKey;
          blockBuf = [];
          continue;
        }
        if (curKey === 'name') out.name = stripQuotes(val);
        else if (curKey === 'description') out.description = stripQuotes(val);
        else if (curKey === 'keywords' || curKey === 'triggers' || curKey === 'tags') {
          out.keywords = splitList(val);
        }
        continue;
      }
      // 列表续行：  - 周报
      const li = line.match(/^\s*-\s*(.+)$/);
      if (li && (curKey === 'keywords' || curKey === 'triggers' || curKey === 'tags')) {
        out.keywords.push(stripQuotes(li[1]));
      }
    }
    flushBlock();
  }

  if (!out.name) {
    const h1 = out.body.match(/^#\s+(.+)$/m);
    out.name = h1 ? h1[1].trim().slice(0, 40) : String(fallbackName || '未命名技能').slice(0, 40);
  }
  if (!out.description) {
    // 用正文第一段非标题文字兜底，让列表里不至于只有名字
    const para = out.body.split(/\r?\n/).map((s) => s.trim())
      .find((s) => s && !s.startsWith('#') && !s.startsWith('---'));
    out.description = (para || '').slice(0, 120);
  }
  out.keywords = Array.from(new Set(out.keywords.filter(Boolean))).slice(0, 30);
  return out;
}

function stripQuotes(s) {
  return String(s || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

function splitList(val) {
  const v = String(val || '').trim();
  if (!v) return [];
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map(stripQuotes).filter(Boolean);
  }
  return v.split(/[,，、]/).map(stripQuotes).filter(Boolean);
}

function readSkillMeta(dir) {
  const f = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(f)) return null;
  let text = '';
  try {
    const buf = fs.readFileSync(f);
    text = buf.slice(0, MAX_SKILL_FILE).toString('utf8');
  } catch (_) {
    return null;
  }
  return parseSkillFile(text, path.basename(dir));
}

// ---------- 发现仓库里的技能 ----------

/**
 * 在仓库里找所有技能目录（含 SKILL.md 的目录）。
 * 覆盖常见布局：根目录 / skills/<x> / <any>/<x>（深度 2）。
 * 只要找到就装，不强迫仓库遵守某一种结构。
 */
function discoverSkillDirs(root) {
  const found = [];
  const exists = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

  if (fs.existsSync(path.join(root, 'SKILL.md'))) found.push(root);

  const scan = (base, depth) => {
    if (depth > 2) return;
    let names = [];
    try { names = fs.readdirSync(base); } catch (_) { return; }
    for (const n of names) {
      if (n === '.git' || n === 'node_modules' || n.startsWith('.')) continue;
      const p = path.join(base, n);
      if (!exists(p)) continue;
      if (fs.existsSync(path.join(p, 'SKILL.md'))) found.push(p);
      else scan(p, depth + 1);
    }
  };
  scan(root, 1);

  // 去重 + 去掉已被父级包含的重复项
  return Array.from(new Set(found));
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, {
    recursive: true,
    force: true,
    filter: (p) => {
      const b = path.basename(p);
      return b !== '.git' && b !== 'node_modules' && b !== '__pycache__';
    },
  });
}

// ---------- 安装 ----------

async function cloneToTemp(src) {
  const tmp = path.join(os.tmpdir(), 'lingxi-skill-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));

  const git = await findGit();
  if (!git) {
    return { error: '这台机器上没找到 git，无法从仓库拉取。装 Git 后重试，或把仓库下载到本地后用「本地目录」方式安装。' };
  }

  const args = ['clone', '--depth', '1'];
  if (src.ref) args.push('--branch', src.ref);
  args.push(src.cloneUrl, tmp);

  // 三级尝试：原样 → 忽略全局 git 配置（绕开镜像重写）→ 再直连（绕开坏代理）
  const attempts = [
    { label: '默认', env: gitEnv() },
    { label: '忽略全局配置', env: gitEnv({ ignoreGlobal: true }) },
    { label: '忽略全局配置并直连', env: gitEnv({ ignoreGlobal: true, noProxy: true }) },
  ];

  let lastErr = '';
  for (const a of attempts) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    const r = await runGit(args, { bin: git, timeout: 180000, env: a.env });
    if (r.code === 0) {
      const rev = await runGit(['-C', tmp, 'rev-parse', '--short', 'HEAD'], { bin: git, timeout: 15000, env: a.env });
      return { dir: tmp, commit: (rev.out || '').trim().slice(0, 12), git };
    }
    lastErr = (r.err || r.out || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
  }

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  return { error: `克隆失败：${lastErr || '未知错误'}` };
}

/**
 * 安装技能。参数：
 *   { url, ref?, subdir?, replace? }
 * 返回 { ok, installed: [entry], error? }
 */
async function install(params = {}) {
  const src = parseSource(params.url);
  if (!src) return { ok: false, error: '看不懂这个地址，请粘贴 git 仓库地址，例如 https://github.com/用户名/仓库' };

  const ref = String(params.ref || src.ref || '').trim();
  const subdir = String(params.subdir || src.subdir || '').trim();

  let workDir = '';
  let tempDir = '';
  let commit = '';
  let localMode = false;

  if (src.kind === 'local') {
    workDir = src.dir;
    localMode = true;
  } else {
    const cloned = await cloneToTemp({ ...src, ref });
    if (cloned.error) return { ok: false, error: cloned.error };
    workDir = cloned.dir;
    tempDir = cloned.dir;
    commit = cloned.commit || '';
  }

  try {
    const base = subdir ? path.join(workDir, subdir) : workDir;
    if (!fs.existsSync(base)) {
      return { ok: false, error: `仓库里没有目录 ${subdir}` };
    }

    const dirs = discoverSkillDirs(base);
    if (!dirs.length) {
      return { ok: false, error: '这个仓库里没找到 SKILL.md。技能仓库的根目录（或 skills/ 子目录）需要有 SKILL.md 说明文件。' };
    }

    const installed = [];
    const db = load();

    for (const dir of dirs) {
      const meta = readSkillMeta(dir);
      if (!meta) continue;

      const rel = path.relative(base, dir);
      // id 优先级：仓库内的相对技能目录 > 安装时指定的 subdir 末段 > 仓库名 > 技能名。
      // 指定了 subdir（如 skills/pdf）时，技能 id 应叫 pdf 而不是仓库名 skills，
      // 否则按名字装技能会因为 id 对不上而误判失败。
      const subdirTail = subdir ? path.basename(subdir.replace(/\/+$/, '')) : '';
      const idSource = (rel && rel !== '.' ? rel.split(path.sep).pop() : '')
        || subdirTail || src.slug || meta.name;
      const id = slugify(idSource, 'skill');
      const dest = safeDir(id);
      if (!dest) continue; // 非法 id 直接跳过，不做任何越界写入

      const exists = db.list.find((s) => s.id === id);
      if (exists && !params.replace) {
        // 同名技能已存在：默认跳过，让用户显式点「更新」而不是静默覆盖
        installed.push({ ...exists, skipped: true });
        continue;
      }

      try {
        fs.rmSync(dest, { recursive: true, force: true });
        copyDir(dir, dest);
      } catch (e) {
        return { ok: false, error: `写入技能目录失败：${e.message}` };
      }

      const entry = {
        id,
        name: String(meta.name || id).slice(0, 60),
        description: String(meta.description || '').slice(0, 200),
        keywords: meta.keywords,
        source: localMode ? src.dir : src.webUrl,
        ref: ref || '',
        commit: commit || '',
        subdir: rel && rel !== '.' ? rel.replace(/\\/g, '/') : '',
        enabled: exists ? exists.enabled !== false : true,
        installedAt: exists ? exists.installedAt || Date.now() : Date.now(),
        updatedAt: Date.now(),
      };

      if (exists) Object.assign(exists, entry);
      else db.list.push(entry);
      installed.push(entry);
    }

    if (!installed.length) return { ok: false, error: '找到了 SKILL.md，但没能安装成功。' };
    save();
    return { ok: true, installed };
  } finally {
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

// ---------- 管理 ----------

function list() {
  return load().list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function get(id) {
  return load().list.find((s) => s.id === id) || null;
}

function setEnabled(id, enabled) {
  const s = get(id);
  if (!s) return null;
  s.enabled = !!enabled;
  s.updatedAt = Date.now();
  save();
  return s;
}

async function update(id) {
  const s = get(id);
  if (!s) return { ok: false, error: '技能不存在' };
  if (!s.source || !/^https?:\/\//.test(s.source)) {
    return { ok: false, error: '这个技能不是从 git 安装的，无法在线更新。' };
  }
  const url = s.subdir ? `${s.source}/tree/${s.ref || 'main'}/${s.subdir}` : s.source;
  const r = await install({ url, ref: s.ref, subdir: s.subdir, replace: true });
  if (!r.ok) return r;
  return { ok: true, skill: get(id) };
}

function remove(id) {
  const db = load();
  const i = db.list.findIndex((s) => s.id === id);
  if (i < 0) return false;
  const dir = safeDir(id);
  if (dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {
      console.error('[skills] 删除目录失败:', e.message);
    }
  }
  db.list.splice(i, 1);
  save();
  return true;
}

/** 技能详情：正文给前端预览，限制长度避免把几 MB 的文件塞进浏览器 */
function detail(id, maxChars = 20000) {
  const s = get(id);
  if (!s) return null;
  const dir = safeDir(id);
  let body = '';
  if (dir) {
    const f = path.join(dir, 'SKILL.md');
    try { body = fs.readFileSync(f, 'utf8').slice(0, maxChars); } catch (_) {}
  }
  return { ...s, body };
}

// ---------- 问答匹配 ----------

const CJK_RE = /[\u4e00-\u9fa5]{2,}/g;

/**
 * 按问题挑出应该启用的技能。
 * 打分：关键词命中 3 分、名称出现在问题里 4 分、描述里的中文片段命中 1 分。
 * 只返回分数 > 0 的，最多 maxSkills 个，避免把所有技能都塞进提示词。
 */
function match(query, opts = {}) {
  const q = String(query || '');
  if (!q.trim()) return [];
  const qLower = q.toLowerCase();
  const maxSkills = opts.maxSkills || 2;

  const scored = [];
  for (const s of load().list) {
    if (!s.enabled) continue;
    let score = 0;
    for (const kw of s.keywords || []) {
      const k = String(kw || '').toLowerCase();
      if (k && qLower.includes(k)) score += 3;
    }
    const nm = String(s.name || '').toLowerCase();
    if (nm && nm.length >= 2 && qLower.includes(nm)) score += 4;
    const desc = String(s.description || '');
    const marks = desc.match(CJK_RE) || [];
    for (const m of marks.slice(0, 20)) {
      if (m.length >= 2 && q.includes(m)) score += 1;
    }
    if (score > 0) scored.push({ skill: s, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxSkills).map((x) => x.skill);
}

/**
 * 技能正文（已剥掉 frontmatter）。注入模型上下文只能用它——
 * frontmatter 是给注册表看的元数据，混进提示词只会干扰模型。
 */
function bodyOf(id, maxChars = 2400) {
  const dir = safeDir(id);
  if (!dir) return '';
  const f = path.join(dir, 'SKILL.md');
  try {
    const text = fs.readFileSync(f, 'utf8').slice(0, MAX_SKILL_FILE);
    const parsed = parseSkillFile(text, id);
    return String(parsed.body || '').slice(0, maxChars);
  } catch (_) {
    return '';
  }
}

/**
 * 把技能渲染成系统提示片段。
 * 明确告诉模型：这是「怎么做」的说明书，不是事实来源，缺数据仍要查，不许编。
 */
function renderPrompt(skills, maxChars = 4000) {
  const items = (skills || []).filter(Boolean);
  if (!items.length) return '';
  const parts = [
    '【可用技能】以下技能是用户安装的「做法说明」。当问题与某技能用途匹配时，按它的步骤和要求来组织答案；技能内容只是方法论，不构成事实依据，涉及具体数据/日期仍需以检索结果为准，不得凭空编造。',
  ];
  let budget = maxChars;
  for (const s of items) {
    if (budget <= 200) break;
    const body = bodyOf(s.id, Math.min(2400, Math.max(200, budget - 200))).trim();
    if (!body) continue;
    const block = `### 技能：${s.name}${s.description ? `（${s.description}）` : ''}\n${body}`.slice(0, Math.max(200, budget));
    parts.push(block);
    budget -= block.length;
  }
  return parts.length > 1 ? parts.join('\n\n') : '';
}

module.exports = {
  list, get, detail, install, update, remove, setEnabled,
  match, renderPrompt, parseSource, parseSkillFile,
  skillsRoot, registryFile,
  // 测试用：清掉内存缓存，让下次 load() 重新读盘
  _reset: () => { cache = null; },
};
