'use strict';
// 灵犀智能助手 — Node 后端（Express）
// 托管前端静态资源，并提供真实可用的 /api 接口：
//   智能问答（本地 Ollama 流式生成 + 知识库 RAG）
//   知识库（上传 → 分块 → bge-m3 向量化 → 混合检索）
//   文档生成（本地模型撰写 → 真实可下载文件）
//   系统设置（config.json 落盘）

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// 版本号从 package.json 读取，注入到前端首屏，便于用户一眼确认是否装了新包
let VERSION = '0.0.0';
try { VERSION = require('./package.json').version || VERSION; } catch (_) {}

const cloud = require('./lib/cloud');
const kb = require('./lib/kb');
const cfg = require('./lib/config');
const local = require('./lib/local');
const gen = require('./lib/gen');
const office = require('./lib/office');
const extract = require('./lib/extract');
const pyrt = require('./lib/python-runtime');
const conv = require('./lib/conv');
const projects = require('./lib/projects');
const tasks = require('./lib/tasks');
const skills = require('./lib/skills');
const skillIntent = require('./lib/skill-intent');
const mcpInstall = require('./lib/mcp-install');
const changelog = require('./lib/changelog');
const fallbackStats = require('./lib/fallback-stats');
const genmem = require('./lib/genmem');
const keystate = require('./lib/keystate');
const ollama = require('./lib/ollama');
const ollamaLaunch = require('./lib/ollama-launch');
const websearch = require('./lib/websearch');
const attach = require('./lib/attach');
const genAttach = require('./lib/gen-attach');
const triage = require('./lib/triage');
const mcp = require('./lib/mcp');
const safety = require('./lib/safety');
const modeRouter = require('./lib/mode-router');
const codingWorkspace = require('./lib/coding-workspace');
const codingFiles = require('./lib/coding-files'); // 0.7.2 项目文件只读查看 / 内置预览
const codebase = require('./lib/codebase');
const modelCapability = require('./lib/model-capability');
const modelCodingFit = require('./lib/model-coding-fit'); // 0.7.3 模型编码能力档位 + 推荐
const envSetup = require('./lib/env-setup');
const guiDriver = require('./lib/gui-driver');
const existingProject = require('./lib/existing-project');
const sandbox = require('./lib/shell-sandbox');
// 批次 5：P1 编码闭环（intent/planner/verifier/state/coder/编排器）
const codingAgent = require('./lib/coding-agent');
const agentState = require('./lib/agent-state');
const codingIntent = require('./lib/coding-intent');
// 二维闸门拒绝时写审计（复用 fallback-stats 的本地滚动日志，不上报）。
// mode-router 不直接碰文件，审计回调用注入方式接进来，保持模块可单测。
modeRouter.setAuditSink((e) => fallbackStats.record('mode_block', {
  reason: `${e.mode}/${e.freedom} ${e.tool}: ${e.reason}`,
}));
// 批次 3：能力预检 / 环境安装的审计也接同一本地日志（事件类型作前缀区分，不上报）。
modelCapability.setAuditSink((e) => fallbackStats.record('capability', { reason: `${e.type}: ${e.reason || e.modelId || e.item || ''}` }));
envSetup.setAuditSink((e) => fallbackStats.record('env', { reason: `${e.type}: ${e.item || e.reason || ''}` }));
guiDriver.setAuditSink((e) => fallbackStats.record('gui', { reason: `${e.type}: ${e.op || ''} ${e.reason || e.input || ''}` }));
existingProject.setAuditSink((e) => fallbackStats.record('existing', { reason: `${e.type}: ${e.reason || e.originPath || e.snapshot || ''}` }));
const outputRouter = require('./lib/output-router');
const outputTools = require('./lib/output-tools');
const { agentChat } = require('./lib/agent-chat');

// 云端密钥是否可用（本地模型优先，云端仅作补充）
let keyInvalid = !cloud.hasKey();
keystate.set(keyInvalid);

const app = express();
const PORT = process.env.PORT || 8080;
const ROOT = __dirname;

// 桌面壳（Electron）会传入自己的 pid。壳被强杀（任务管理器结束进程、崩溃）时子进程收不到任何信号，
// 如果不管，就会留下一个占着端口和 Ollama 连接、用户却看不见的僵尸服务。这里定期探活父进程。
const PARENT_PID = Number(process.env.LINGXI_PARENT_PID || 0);
if (PARENT_PID > 0) {
  const watchdog = setInterval(() => {
    try {
      process.kill(PARENT_PID, 0); // 信号 0 = 只检查进程是否存在
    } catch (_) {
      console.log('[lingxi] 父进程（桌面壳）已退出，后端自动关闭');
      try { mcp.closeAll(); } catch (_) {}
      process.exit(0);
    }
  }, 5000);
  if (watchdog.unref) watchdog.unref();
}

app.use(express.json({ limit: '4mb' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024 } });

// SSE 输出：帧要在真正产生时就发出去（工具调用可能耗时几十秒），
// 所以头只在第一次写帧时设置，后续上游（ollama/local/cloud）不再重复 setHeader。
function ensureSSE(res) {
  if (res.headersSent || res.writableEnded) return;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
}

function sseWrite(res, obj) {
  if (res.destroyed || res.writableEnded) return false;
  ensureSSE(res);
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
  return true;
}

/*
 * 首页路由：必须是「先于 express.static」的动态注入，否则静态中间件会先把
 * index.html 原样吐出去，主题要等 JS 跑完才生效——深色用户会先看到一帧白屏。
 * 这里把主题配置写进 <head> 最前面的内联脚本，HTML 解析到 body 之前就定了
 * data-theme，首屏直接是对的颜色。
 */
app.get(['/', '/index.html'], (req, res, next) => {
  let html;
  try {
    html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  } catch (_) {
    return next();
  }
  const e = cfg.effective();
  const boot = {
    mode: e.theme,
    theme: e.themeResolved,
    lightStart: e.themeLightStart,
    lightEnd: e.themeLightEnd,
  };
  // 左下角账户信息一并内联：首屏由同步脚本直接填入 DOM，
  // 不必等 app.js 里的 /api/config 请求回来，因此不会闪一下占位文字。
  const bootUser = {
    name: e.userName,
    role: e.userRole,
    initial: e.userInitial,
  };
  // JSON 内联进 <script>：转义 < 防止提前闭合标签
  const payload = JSON.stringify(boot).replace(/</g, '\\u003c');
  const userPayload = JSON.stringify(bootUser).replace(/</g, '\\u003c');
  html = html.replace('<!--LINGXI_THEME-->', `<script>window.__LINGXI_THEME__=${payload};</script>`);
  html = html.replace('<!--LINGXI_USER-->', `<script>window.__LINGXI_USER__=${userPayload};</script>`);
  html = html.replace('<!--LINGXI_VERSION-->', `<script>window.__LINGXI_VERSION__=${JSON.stringify(VERSION)};</script>`);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(html);
});

app.use(express.static(ROOT, { index: 'index.html' }));

// ---------- 健康检查 / 运行态 ----------
app.get('/api/health', async (req, res) => {
  const st = await ollama.status(true);
  const [off, ex] = await Promise.all([office.ready(), extract.ready()]);
  res.json({
    ok: true,
    model: '内置兜底',
    hasKey: cloud.hasKey(),
    keyInvalid,
    ollama: {
      up: st.up,
      base: ollama.BASE,
      modelCount: st.models.length,
      chatModel: st.up ? await ollama.pickChatModel() : null,
      embedModel: st.up ? await ollama.pickEmbedModel() : null,
      error: st.error,
    },
    office: {
      ready: off.ok,
      native: off.ok ? ['docx', 'xlsx', 'pptx'] : [],
      error: off.error,
    },
    extract: {
      ready: ex.ok,
      formats: [...extract.SUPPORTED].sort(),
      pdf: !!ex.pdf,
      error: ex.ok ? (ex.pdf ? null : 'PDF 解析需 pypdfium2') : ex.error,
    },
    kb: kb.stats(),
    conv: conv.stats(),
    mode: st.up ? 'local-llm' : keyInvalid ? 'retrieval' : 'cloud',
  });
});

// ---------- 二维权限闸门元数据（前端渲染档位切换器 + 自由度开关） ----------
// P0+P1：权限档位(mode) × 执行自由度(freedom)，矩阵在服务端硬编码，这里只做只读下发。
app.get('/api/modes', (req, res) => res.json(modeRouter.definitions()));

// ---------- 模型能力清单 + 各模型连接状态（批次 3 · 能力预检只读下发） ----------
app.get('/api/models/capabilities', async (req, res) => {
  try {
    res.json(await modelCapability.describe());
  } catch (e) {
    res.status(500).json({ error: '能力清单读取失败：' + e.message });
  }
});

// ---------- 模型列表（真实读取本机 Ollama） ----------
app.get('/api/models', async (req, res) => {
  const st = await ollama.status(true);
  const list = st.models.map((m) => {
    const caps = m.capabilities || [];
    const kind = caps.includes('embedding') ? 'embedding' : /rerank/i.test(m.name) ? 'rerank' : 'chat';
    return {
      id: m.name,
      label: m.name,
      desc:
        kind === 'embedding'
          ? `向量化模型 · ${m.details?.parameter_size || ''} · ${m.details?.quantization_level || ''}`
          : kind === 'rerank'
          ? `重排模型 · ${m.details?.parameter_size || ''}`
          : `本地对话模型 · ${m.details?.parameter_size || ''} · ${m.details?.quantization_level || ''}`,
      type: 'local',
      kind,
      size: m.size,
      paramSize: m.details?.parameter_size || '',
      quant: m.details?.quantization_level || '',
      capability: caps,
      // 工具能力：带 tools 即原生支持 Ollama 工具接口；其余由灵犀用文本 CALL 协议驱动。
      // 两种都能调工具，区别仅在是否支持原生接口，前端据此显示「支持工具调用 / 仅文本协议」。
      toolMode: caps.includes('tools') ? 'native' : 'text',
      ready: true,
    };
  });
  const chatModels = list.filter((m) => m.kind === 'chat').map((m) => {
    // 0.7.3：给每个对话模型打上编码能力档位（客观判定，前端只展示）
    m.coding = modelCodingFit.grade(m);
    return m;
  });
  let defaultModel = null;
  if (chatModels.length) {
    const saved = cfg.load().defaultModel;
    // 优先用配置里保存且仍可用的模型；否则按偏好挑选（避免默认落到推理模型导致正文为空）
    defaultModel = chatModels.some((m) => m.id === saved) ? saved : await ollama.pickChatModel();
    if (!defaultModel) defaultModel = chatModels[0].id;
  }
  const embedModels = list.filter((m) => m.kind === 'embedding');
  // 当前实际使用的向量化模型：设置里指定且仍可用 → 用它；否则自动回退挑选
  let embedModel = null;
  const embedModelSaved = cfg.load().embedModel || '';
  if (st.up) embedModel = await ollama.pickEmbedModel();
  const effNow = cfg.effective();
  // 0.7.3：云端模型也打编码能力标签（客观判定），并挑一个可一键切换的推荐模型
  const cloudModels = cloud.listPublic().map((p) => {
    p.coding = modelCodingFit.grade({ source: 'cloud', ...p });
    return p;
  });
  const codingCandidates = [
    ...chatModels.map((m) => ({
      ref: 'local:' + m.id, label: m.label || m.id, source: 'local',
      usable: m.ready !== false, params: m.coding.params, coding: m.coding,
    })),
    ...cloudModels.map((p) => ({
      ref: 'cloud:' + p.id, label: p.name || p.model || p.id, source: 'cloud',
      usable: !!p.usable, params: 0, coding: p.coding,
    })),
  ];
  const codingRecommend = modelCodingFit.recommend(codingCandidates, effNow.chatModel || '');
  res.json({
    models: list,
    chatModels,
    embedModels,
    embedModel,
    embedModelSaved,
    defaultModel,
    ollamaUp: st.up,
    ollamaBase: ollama.BASE,
    error: st.error,
    hasKey: cloud.hasKey(),
    cloud: cloud.publicView(),
    // 云端清单 + 两处默认选择：问答页与文档生成页的模型下拉都读这一份，
    // 保证「模型管理里配的」和「下拉里能选的」永远同源
    cloudModels,
    // 0.7.3 模型编码能力：选中弱模型时供前端一键切换到这个推荐
    codingRecommend,
    cloudEnabled: effNow.cloudEnabled,
    chatModel: effNow.chatModel,
    genModel: effNow.genModel,
    // 快速模式状态：前端用它初始化顶部「⚡ 快速」开关，并在开启时改写模型标签
    fastMode: !!effNow.fastMode,
    fastModel: effNow.fastModel || '',
  });
});

// ---------- 配置 ----------
// 返回 config + effective：effective 是「真正生效」的状态，避免前端显示与实际不一致
// 密钥一律抹掉再出门：前端从不需要明文（要显示时用 /api/cloud 的掩码），
// 这里不抹的话，任何读配置的代码都能把 key 拿到页面里。
function publicConfig(c) {
  const safe = JSON.parse(JSON.stringify(c));
  if (safe.cloud) safe.cloud.apiKey = '';
  if (Array.isArray(safe.cloudModels)) safe.cloudModels = safe.cloudModels.map((m) => ({ ...m, apiKey: '' }));
  return safe;
}
// 拦截记录条数随配置一起回给设置页，省掉一次额外轮询
const configPayload = () => ({
  ...publicConfig(cfg.load()),
  effective: cfg.effective(),
  safetyLogCount: safety.logCount(),
});
app.get('/api/config', (req, res) => res.json(configPayload()));
app.post('/api/config', (req, res) => {
  cfg.save(req.body || {});
  // 配置变化后重新判断云端密钥是否可用（例如刚补上 key）
  keyInvalid = !cloud.hasKey();
  keystate.set(keyInvalid);
  res.json(configPayload());
});
// 内容安全拦截记录：只读，全部留在本机，供排查误伤后加白名单
app.get('/api/safety/log', (req, res) => res.json({ items: safety.readLog(50), total: safety.logCount() }));

// ---------- 模型管理：推荐清单 / 拉取 / 设为当前 / 删除 ----------
// 常用本地模型清单（仅作为「添加模型」里的快捷选项，不依赖联网检索）
const MODEL_CATALOG = [
  { name: 'qwen2.5:1.5b', label: '通义千问 2.5 · 1.5B', size: '≈1.0 GB', kind: 'chat', tag: '推荐', desc: '极致轻量，纯 CPU / 小内存也能流畅问答，日常快问快答首选' },
  { name: 'gemma3:4b', label: 'Gemma 3 · 4B', size: '≈3.3 GB', kind: 'chat', desc: '通用能力均衡，文档撰写稳定' },
  { name: 'qwen2.5:3b', label: '通义千问 2.5 · 3B', size: '≈1.9 GB', kind: 'chat', desc: '中文表达好，8GB 内存可跑，日常问答够用' },
  { name: 'qwen2.5:7b', label: '通义千问 2.5 · 7B', size: '≈4.7 GB', kind: 'chat', desc: '中文长文更强，建议 16GB 内存' },
  { name: 'llama3.1:8b', label: 'Llama 3.1 · 8B', size: '≈4.9 GB', kind: 'chat', desc: '英文与通用任务表现好' },
  { name: 'deepseek-r1:7b', label: 'DeepSeek-R1 · 7B', size: '≈4.7 GB', kind: 'chat', desc: '带推理过程，速度偏慢' },
  { name: 'bge-m3:latest', label: 'BGE-M3', size: '≈1.2 GB', kind: 'embedding', tag: '知识库必备', desc: '知识库向量化模型，中文检索效果好' },
];

app.get('/api/models/catalog', async (req, res) => {
  const st = await ollama.status();
  const installed = new Set(st.models.map((m) => (m.name || m.model || '')));
  res.json({
    ollamaUp: st.up,
    ollamaBase: ollama.BASE,
    items: MODEL_CATALOG.map((m) => ({ ...m, installed: installed.has(m.name) })),
  });
});

// 拉取模型（SSE 进度流）
app.post('/api/models/pull', async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请填写模型名称' });
  if (!/^[A-Za-z0-9._\-/:]+$/.test(name)) {
    return res.status(400).json({ error: '模型名称只能包含字母、数字、点、横线、斜杠与冒号' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  req.setTimeout(0);
  res.setTimeout(0);

  const send = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  let aborted = false;
  // 用 res 的 close（客户端断开才触发）；req 的 close 在请求体读完就会触发，会误判为断开
  res.on('close', () => { aborted = true; });

  try {
    send({ type: 'start', name });
    const last = await ollama.pull(name, (p) => {
      if (aborted) return;
      send({ type: 'progress', ...p });
    });
    send({ type: 'done', name, status: last?.status || 'success' });
  } catch (e) {
    console.error('[models] 拉取失败:', e.message);
    send({ type: 'error', message: e.message });
  } finally {
    send({ type: 'end' });
    if (!res.writableEnded) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
});

// 设为当前对话模型（写入 config.defaultModel，问答页与文档生成都会优先用它）
app.post('/api/models/default', async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请指定模型' });
  const list = await ollama.listModels(true);
  const hit = list.find((m) => m.name === name);
  if (!hit) return res.status(404).json({ error: `本机未找到模型「${name}」，请先拉取` });
  // 「设为当前」= 真的要换模型，所以顺带清掉问答页可能选着的云端条目：
  // 否则会出现「本地列表标着当前、顶部标签却是云端」的两套状态
  const saved = cfg.save({ defaultModel: name, chatModel: '' });
  res.json({ ok: true, defaultModel: saved.defaultModel, chatModel: saved.chatModel });
});

// 设为当前向量化模型（写入 config.embedModel）
// 不同嵌入模型维度不同，旧向量会变成噪声，所以切换后立即清空向量并重建索引。
app.post('/api/models/embed', async (req, res) => {
  const name = String((req.body || {}).name || '').trim();
  const list = await ollama.listModels(true);
  const embedCands = list.filter(ollama.isEmbedModel);
  if (!embedCands.length) {
    return res.status(400).json({ error: '本机还没有任何向量化模型，请先下载（推荐 bge-m3）' });
  }
  // 空字符串 = 恢复自动挑选
  if (name && !embedCands.some((m) => m.name === name)) {
    return res.status(404).json({ error: `本机未找到向量化模型「${name}」` });
  }
  const prev = await ollama.pickEmbedModel();
  cfg.save({ embedModel: name });
  const next = await ollama.pickEmbedModel();
  const changed = prev !== next;

  let reindex = null;
  if (changed) {
    // 先清空旧向量（检索会临时退化为关键词匹配，不会报错），再把文档重新入队
    const cleared = kb.clearEmbeddings();
    let queued = 0;
    for (const d of kb.listDocs()) {
      if (!d.stored) continue;
      if (d.status === 'pending' || d.status === 'processing') continue;
      kb.saveDoc({ ...d, status: 'pending', error: undefined });
      ingestQueue.push({ id: d.id, name: d.name, ext: d.type, groupId: d.groupId || null });
      queued++;
    }
    pumpIngest();
    reindex = { cleared, queued };
  }
  res.json({ ok: true, previous: prev, current: next, changed, embedModel: next, reindex });
});

// 删除本地模型
app.delete('/api/models/:name', async (req, res) => {
  const name = decodeURIComponent(req.params.name || '');
  try {
    await ollama.removeModel(name);
    const saved = cfg.load();
    if (saved.defaultModel === name) cfg.save({ defaultModel: '' });
    res.json({ ok: true, removed: name });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 首次启动：兜底向量模型检测 + 后台下载 ----------
// 没有向量模型时知识库会退化成关键词检索，所以首次启动要主动提示一次。
// 下载是 1.2GB 级别的网络请求，必须用户点「立即下载」才发起；「稍后下载」记进配置，不再反复打扰。
const BOOTSTRAP_MODEL = 'bge-m3:latest';
const BOOTSTRAP_META = { label: 'BGE-M3', size: '≈1.2 GB', desc: '知识库向量化模型，中文检索效果好' };

// 后台任务状态：独立于 SSE 连接存在，关掉弹窗/刷新页面都不会中断下载
let bootTask = null;

function startBootDownload(model) {
  const target = String(model || BOOTSTRAP_MODEL).trim();
  // 已有同模型的进行中任务 → 直接复用，避免重复下载
  if (bootTask && !bootTask.done && !bootTask.error && bootTask.model === target) return bootTask;
  bootTask = {
    model: target,
    status: '准备中…',
    total: 0,
    completed: 0,
    percent: null,
    error: null,
    done: false,
    cancelled: false,
    startedAt: Date.now(),
    finishedAt: null,
    // 中止句柄：退出优雅停机时用它通知 Ollama 停止 pull（Ollama 自行续传/结束）
    _abort: new AbortController(),
  };
  // 不 await：下载在后台进行，进度由 bootTask 承载，SSE 端只做订阅
  ollama
    .pull(target, (p) => {
      if (!bootTask || bootTask.model !== target) return;
      bootTask.status = p.status || bootTask.status;
      if (p.total) bootTask.total = p.total;
      if (p.completed) bootTask.completed = p.completed;
      if (p.percent != null) bootTask.percent = p.percent;
    }, bootTask._abort.signal)
    .then(() => {
      if (!bootTask || bootTask.model !== target) return;
      bootTask.done = true;
      bootTask.status = '已完成';
      bootTask.percent = 100;
      bootTask.finishedAt = Date.now();
      // 下载成功后清掉「稍后下载」标记，下次不再询问
      try { cfg.save({ embedPromptDismissed: '' }); } catch (_) {}
      ollama.status(true).catch(() => {});
      console.log(`[bootstrap] 向量化模型 ${target} 下载完成`);
    })
    .catch((e) => {
      if (!bootTask || bootTask.model !== target) return;
      // 优雅停机主动中止的，标记为「已取消」而非「失败」
      if (bootTask.cancelled) {
        bootTask.status = '下载已取消';
        console.log(`[bootstrap] 向量化模型 ${target} 下载已取消`);
      } else {
        bootTask.error = e.message;
        bootTask.status = '下载失败';
        bootTask.finishedAt = Date.now();
        console.error(`[bootstrap] 下载 ${target} 失败:`, e.message);
      }
    });
  return bootTask;
}

async function bootstrapState(force = false) {
  // force=true 时绕过 ollama 的 4 秒探测缓存：向导里点了「重新检测」就得立刻看到新结果，
  // 否则用户刚装完 Ollama 点一下，还可能读到 4 秒前的「未运行」而以为没装好
  const st = await ollama.status(force);
  const list = st.up ? await ollama.listModels(force) : [];
  const embedCands = list.filter(ollama.isEmbedModel);
  const chatCands = list.filter((m) => !ollama.isEmbedModel(m));
  const c = cfg.load();
  const dismissed = (c.embedPromptDismissed || '') === BOOTSTRAP_MODEL;
  // 文件系统层面的安装探测：区分「没装」与「装了没启动」，让前端给出正确的引导
  let ollamaInstalled = null;
  try { ollamaInstalled = (await ollamaLaunch.detectInstalled()).installed; } catch (_) { ollamaInstalled = null; }
  // 首启只推一个「装上就能用」的对话模型，不把整张目录倒给用户
  const chatPick = MODEL_CATALOG.filter((m) => m.kind === 'chat').find((m) => m.tag === '推荐') ||
    MODEL_CATALOG.find((m) => m.kind === 'chat');
  return {
    ollamaUp: st.up,
    // 是否已安装（看可执行文件在不在）；null 表示探测失败，前端据此保守处理
    ollamaInstalled,
    ollamaBase: ollama.BASE,
    embedModels: embedCands.map((m) => ({ name: m.name, size: m.size })),
    hasEmbed: embedCands.length > 0,
    current: embedCands.length ? await ollama.pickEmbedModel() : null,
    saved: c.embedModel || '',
    recommended: { model: BOOTSTRAP_MODEL, ...BOOTSTRAP_META },
    // 对话模型：向导要给「本机一个都没有」的情形一个可点的下载入口
    chatModels: chatCands.map((m) => ({ name: m.name, size: m.size })),
    hasChat: chatCands.length > 0,
    chatRecommended: chatPick ? { model: chatPick.name, label: chatPick.label, size: chatPick.size } : null,
    defaultModel: c.defaultModel || '',
    dismissed,
    task: bootTask,
    // 需要弹窗的情形：Ollama 在跑、本机没有任何向量模型、且用户没点过「稍后下载」
    needPrompt: st.up && embedCands.length === 0 && !dismissed,
    // 有向量模型但存量文档是用别的模型嵌入的 → 建议重建索引
    staleDocs: embedCands.length
      ? kb.docsNeedingReindex(await ollama.pickEmbedModel()).map((d) => ({ id: d.id, name: d.name, embeddedBy: d.embeddedBy }))
      : [],
    // 切分参数漂移：文档记录的切分参数与当前设置不一致（改完设置没重建）
    chunkDrift: (() => {
      const cur = cfg.rag();
      return kb
        .listDocs()
        .filter((d) => d.chunkParams && (d.chunkParams.chunkSize !== cur.chunkSize || d.chunkParams.overlap !== cur.overlap))
        .map((d) => ({ id: d.id, name: d.name, chunkedBy: d.chunkParams }));
    })(),
    chunkParams: cfg.rag(),
  };
}

app.get('/api/bootstrap', async (req, res) => {
  try {
    // ?force=1 给向导的「重新检测」用（装完 Ollama 后不必重启应用）
    res.json(await bootstrapState(req.query.force === '1' || req.query.force === 'true'));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 立即下载：启动后台任务，立即返回；进度用 /api/bootstrap/progress 订阅
app.post('/api/bootstrap/download', async (req, res) => {
  const st = await ollama.status();
  if (!st.up) {
    return res.status(400).json({ error: `本机 Ollama 未运行（${ollama.BASE}），请先启动 Ollama 再下载模型` });
  }
  const model = String((req.body || {}).model || BOOTSTRAP_MODEL).trim();
  if (!/^[A-Za-z0-9._\-/:]+$/.test(model)) return res.status(400).json({ error: '模型名称不合法' });
  const task = startBootDownload(model);
  res.json({ ok: true, task });
});

// 稍后下载：记下模型名，之后启动不再弹窗（设置页仍可随时手动下载）
app.post('/api/bootstrap/dismiss', (req, res) => {
  const model = String((req.body || {}).model || BOOTSTRAP_MODEL).trim();
  cfg.save({ embedPromptDismissed: model });
  res.json({ ok: true, dismissed: model });
});

// 下载进度 SSE：每 400ms 读一次后台任务状态，done/error 后结束
app.get('/api/bootstrap/progress', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  req.setTimeout(0);
  res.setTimeout(0);

  const send = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  let closed = false;
  res.on('close', () => { closed = true; });

  if (!bootTask) {
    send({ type: 'error', message: '当前没有进行中的下载任务' });
    send({ type: 'end' });
    res.write('data: [DONE]\n\n');
    return res.end();
  }
  send({ type: 'start', model: bootTask.model });

  // 轮询式订阅：任务在后台跑，这里只是把快照推给前端，断开连接不影响下载
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      if (closed) {
        clearInterval(timer);
        return resolve();
      }
      const t = bootTask;
      send({ type: 'progress', ...t });
      if (t.done || t.error) {
        send({ type: t.error ? 'error' : 'done', message: t.error || '', model: t.model });
        clearInterval(timer);
        resolve();
      }
    }, 400);
  });
  send({ type: 'end' });
  if (!res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

// ---------- 云端模型接入 ----------
app.get('/api/cloud', (req, res) => res.json(cloud.publicView()));

app.post('/api/cloud', (req, res) => {
  const b = req.body || {};
  const prev = cfg.load().cloud || {};
  const next = {
    baseUrl: b.baseUrl !== undefined ? String(b.baseUrl || '').trim() : prev.baseUrl,
    model: b.model !== undefined ? String(b.model || '').trim() : prev.model,
    enabled: b.enabled !== undefined ? !!b.enabled : prev.enabled,
    apiKey: prev.apiKey,
  };
  // apiKey 留空表示“不修改”；传 clearKey=true 才清除
  const incoming = String(b.apiKey || '').trim();
  if (b.clearKey) next.apiKey = '';
  else if (incoming && !incoming.includes('•')) next.apiKey = incoming;

  cfg.save({ cloud: next });
  keyInvalid = !cloud.hasKey();
  keystate.set(keyInvalid);
  res.json(cloud.publicView());
});

app.post('/api/cloud/test', async (req, res) => {
  const b = req.body || {};
  try {
    const r = await cloud.test({
      // 传 id 时用清单里那一条的已存密钥（前端密钥框留空 = 不改）
      id: b.id,
      baseUrl: b.baseUrl,
      apiKey: String(b.apiKey || '').includes('•') ? '' : b.apiKey,
      model: b.model,
    });
    res.json(r);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ---------- 云端模型清单：增 / 改 / 删 / 单条测试 ----------
// 都走 OpenAI 兼容的 /chat/completions，所以只要给对 baseUrl，各家服务商都能接。
const CLOUD_PRESETS = [
  // DeepSeek 官方文档（2026）：base_url 就是 https://api.deepseek.com（带不带 /v1 都兼容），
  // 模型名以官方为准（deepseek-flash / deepseek-v4-pro），deepseek-chat/reasoner 为老模型名仍保留
  { key: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'] },
  { key: 'dashscope', name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: ['qwen-plus', 'qwen-max', 'qwen-turbo'] },
  { key: 'siliconflow', name: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', models: ['deepseek-ai/DeepSeek-V3', 'Qwen/Qwen2.5-72B-Instruct'] },
  { key: 'moonshot', name: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1', models: ['moonshot-v1-8k', 'moonshot-v1-32k'] },
  { key: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', models: ['glm-4-plus', 'glm-4-flash'] },
  { key: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4o-mini', 'gpt-4o'] },
];

app.get('/api/cloud/presets', (req, res) => res.json({ items: CLOUD_PRESETS }));

// 新增或修改一条。id 存在 = 改；不存在 = 新增。
app.post('/api/cloud/models', (req, res) => {
  const b = req.body || {};
  const list = (cfg.load().cloudModels || []).slice();
  const id = String(b.id || '').trim();
  const idx = id ? list.findIndex((m) => m.id === id) : -1;
  if (idx < 0 && list.length >= 12) {
    return res.status(400).json({ error: '云端模型最多 12 条，请先删掉不用的' });
  }
  const prev = idx >= 0 ? list[idx] : { apiKey: '' };
  const incomingKey = String(b.apiKey || '').trim();
  const one = cfg.normCloudModel({
    id: idx >= 0 ? list[idx].id : cfg.newCloudId(),
    name: b.name,
    baseUrl: b.baseUrl,
    // 留空 = 不修改已存密钥；带「•」的掩码串也当作没改
    apiKey: incomingKey && !incomingKey.includes('•') ? incomingKey : prev.apiKey,
    model: b.model,
    enabled: b.enabled !== false,
  });
  if (!one) return res.status(400).json({ error: '请至少填写 Base URL 或模型名称' });
  if (idx >= 0) list[idx] = one;
  else list.push(one);
  cfg.save({ cloudModels: list });
  keyInvalid = !cloud.hasKey();
  keystate.set(keyInvalid);
  res.json({ ok: true, id: one.id, ...cloud.publicView() });
});

app.delete('/api/cloud/models/:id', (req, res) => {
  const id = decodeURIComponent(req.params.id || '');
  const list = cfg.load().cloudModels || [];
  const next = list.filter((m) => m.id !== id);
  if (next.length === list.length) return res.status(404).json({ error: '未找到该云端模型' });
  cfg.save({ cloudModels: next });
  // 删掉的正好是当前选中的那条 → 选择回落「自动」，否则下次问答会指向不存在的条目
  const eff = cfg.effective();
  const patch = {};
  if (eff.chatModel === 'cloud:' + id) patch.chatModel = '';
  if (eff.genModel === 'cloud:' + id) patch.genModel = '';
  if (Object.keys(patch).length) cfg.save(patch);
  keyInvalid = !cloud.hasKey();
  keystate.set(keyInvalid);
  res.json({ ok: true, ...cloud.publicView() });
});

// 只切开关（不重填其它字段）
app.post('/api/cloud/models/:id/enable', (req, res) => {
  const id = decodeURIComponent(req.params.id || '');
  const list = cfg.load().cloudModels || [];
  const hit = list.find((m) => m.id === id);
  if (!hit) return res.status(404).json({ error: '未找到该云端模型' });
  hit.enabled = (req.body || {}).enabled !== false;
  cfg.save({ cloudModels: list });
  res.json({ ok: true, ...cloud.publicView() });
});

app.post('/api/cloud/models/:id/test', async (req, res) => {
  const id = decodeURIComponent(req.params.id || '');
  const b = req.body || {};
  try {
    const r = await cloud.test({
      id,
      baseUrl: b.baseUrl,
      apiKey: String(b.apiKey || '').includes('•') ? '' : b.apiKey,
      model: b.model,
    });
    res.json(r);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// 记录「问答 / 文档生成」各自用哪个模型。ref 形如 'local:gemma3:4b' / 'cloud:cm_xxx'，空串=自动。
app.post('/api/models/select', (req, res) => {
  const b = req.body || {};
  const scope = b.scope === 'gen' ? 'gen' : 'chat';
  const ref = cfg.normModelRef(b.ref);
  // 指向不存在的云端条目时不让落盘，否则界面上选了却永远用不到
  if (ref.startsWith('cloud:')) {
    const hit = (cfg.load().cloudModels || []).find((m) => m.id === ref.slice(6));
    if (!hit) return res.status(404).json({ error: '该云端模型已不存在，请重新选择' });
  }
  const saved = cfg.save(scope === 'gen' ? { genModel: ref } : { chatModel: ref });
  res.json({ ok: true, scope, ref, chatModel: saved.chatModel, genModel: saved.genModel });
});

// ---------- 联网搜索：状态 / 实测 ----------
app.get('/api/web/status', async (req, res) => {
  const eff = cfg.effective();
  res.json({
    enabled: eff.webEnabled,
    blocked: eff.webBlocked,
    reason: eff.webBlockReason,
    topN: eff.webTopN,
    offline: eff.offline,
  });
});

// 手动检索（问答页无法联网时的排查入口，也用于前端「联网」开关的现场验证）
app.post('/api/web/search', async (req, res) => {
  const eff = cfg.effective();
  const q = String((req.body || {}).query || '').trim();
  if (!q) return res.status(400).json({ error: 'query 不能为空' });
  if (eff.offline) {
    return res.status(409).json({ ok: false, blocked: true, reason: 'offline', error: '已开启离线优先，联网检索被禁用' });
  }
  try {
    const r = await websearch.searchVariants(q, { limit: Math.max(6, Number(eff.webTopN) || 4) });
    res.json(r);
  } catch (e) {
    res.json({ ok: false, engine: 'none', items: [], error: e.message });
  }
});

// ---------- 系统设置：真实信息 / 备份恢复 / 自检 ----------
// 版本以 package.json 为唯一数据源，避免界面显示与安装包版本漂移
let APP_VERSION = 'v0.6.6';
try { APP_VERSION = 'v' + require('./package.json').version; } catch (_) {}
const APP_BUILD = '2026.11';
const DATA_DIR = cfg.dataRoot();
const KB_DIR = path.join(DATA_DIR, 'kb');
const KB_FILES_DIR = path.join(DATA_DIR, 'kb-files');

function dirSize(dir) {
  let total = 0;
  const walk = (d) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else {
        try {
          total += fs.statSync(f).size;
        } catch (_) {}
      }
    }
  };
  walk(dir);
  return total;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function readJsonSafe(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function writeJsonSafe(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

// 真实系统信息（设置页「数据存储目录 / 关于」用的就是这些值，不再写死）
app.get('/api/system/info', async (req, res) => {
  try {
    const c = cfg.load();
    const eff = cfg.effective();
    const st = await ollama.status();
    const k = kb.stats();
    const cv = conv.stats();
    const sizes = {
      total: dirSize(DATA_DIR),
      kb: dirSize(KB_DIR),
      files: dirSize(KB_FILES_DIR),
      output: dirSize(path.join(DATA_DIR, 'output')),
    };
    res.json({
      version: APP_VERSION,
      build: APP_BUILD,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      uptime: Math.round(process.uptime()),
      dataDir: path.resolve(c.dataDir || DATA_DIR),
      dataDirExists: fs.existsSync(path.resolve(c.dataDir || DATA_DIR)),
      sizes: { ...sizes, kbText: fmtBytes(sizes.kb), filesText: fmtBytes(sizes.files), outputText: fmtBytes(sizes.output), totalText: fmtBytes(sizes.total) },
      counts: { kbDocs: k.docs, kbIndexed: k.indexed, kbPending: k.pending || 0, kbProcessing: k.processing || 0, kbFailed: k.failed || 0, kbChunks: k.chunks, conversations: cv.conversations, messages: cv.messages },
      ollama: {
        up: st.up,
        base: ollama.BASE,
        models: st.models.length,
        chatModel: st.up ? await ollama.pickChatModel() : null,
        embedModel: st.up ? await ollama.pickEmbedModel() : null,
      },
      effective: eff,
      cloud: cloud.publicView(),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 数据目录：预览当前目录 / 迁移（改目录时提示迁移）
app.get('/api/config/datadir', (req, res) => {
  const cur = cfg.dataRoot();
  const def = path.join(ROOT, 'data');
  res.json({ current: cur, default: def, custom: cur !== def, exists: fs.existsSync(cur) });
});
app.post('/api/config/datadir', (req, res) => {
  try {
    const body = req.body || {};
    const result = cfg.setDataDir(body.dataDir, { dryRun: !!body.dryRun });
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// 导出：知识库索引 + 原始文件 + 对话 + 生成记忆 + 配置（不含云端密钥）
app.get('/api/system/export', (req, res) => {
  try {
    const config = cfg.load();
    const safeConfig = JSON.parse(JSON.stringify(config));
    if (safeConfig.cloud) safeConfig.cloud.apiKey = '';
    // 清单里每一条也都有密钥：只清 cloud.apiKey 会漏，备份文件就带着明文 key 到处跑了
    if (Array.isArray(safeConfig.cloudModels)) {
      safeConfig.cloudModels = safeConfig.cloudModels.map((m) => ({ ...m, apiKey: '' }));
    }
    delete safeConfig.effective;

    const kbDocs = [];
    try {
      for (const f of fs.readdirSync(KB_DIR).filter((n) => n.endsWith('.json'))) {
        kbDocs.push({ name: f, data: readJsonSafe(path.join(KB_DIR, f), null) });
      }
    } catch (_) {}
    const kbFiles = [];
    try {
      for (const f of fs.readdirSync(KB_FILES_DIR)) {
        try {
          kbFiles.push({ name: f, b64: fs.readFileSync(path.join(KB_FILES_DIR, f)).toString('base64') });
        } catch (_) {}
      }
    } catch (_) {}

    const bundle = {
      app: 'lingxi',
      kind: 'backup',
      version: APP_VERSION,
      build: APP_BUILD,
      exportedAt: new Date().toISOString(),
      config: safeConfig,
      kbGroups: readJsonSafe(path.join(DATA_DIR, 'kb-groups.json'), []),
      kbDocs,
      kbFiles,
      conversations: readJsonSafe(path.join(DATA_DIR, 'conversations.json'), { list: [] }),
      genMemory: readJsonSafe(path.join(DATA_DIR, 'gen-memory.json'), null),
    };
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const fname = `lingxi-backup-${stamp}.json`;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.send(JSON.stringify(bundle));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 导入：覆盖式恢复（配置里的云端密钥保留当前值，避免恢复后掉 key）
app.post('/api/system/import', upload.single('file'), (req, res) => {
  let bundle;
  try {
    const raw = req.file ? req.file.buffer.toString('utf8') : JSON.stringify(req.body || {});
    bundle = JSON.parse(raw);
  } catch (e) {
    return res.status(400).json({ error: '文件不是有效的 JSON' });
  }
  if (!bundle || bundle.app !== 'lingxi' || bundle.kind !== 'backup') {
    return res.status(400).json({ error: '这不是灵犀导出的备份文件' });
  }
  try {
    const restored = { kbDocs: 0, kbFiles: 0, groups: 0, conversations: 0, config: false, genMemory: false };
    if (bundle.config && typeof bundle.config === 'object') {
      const cur = cfg.load();
      const keepKey = (cur.cloud || {}).apiKey || '';
      const inc = JSON.parse(JSON.stringify(bundle.config));
      inc.cloud = { ...(inc.cloud || {}), apiKey: keepKey };
      // 备份里不含密钥，按 id 把本机现有的 key 补回去；补不到就留空（用户可再填）
      if (Array.isArray(inc.cloudModels)) {
        const byId = new Map((cur.cloudModels || []).map((m) => [m.id, m.apiKey]));
        inc.cloudModels = inc.cloudModels.map((m) => ({
          ...m,
          apiKey: m.apiKey || byId.get(m.id) || '',
        }));
      }
      delete inc.effective;
      cfg.save(inc);
      restored.config = true;
    }
    if (Array.isArray(bundle.kbGroups)) {
      writeJsonSafe(path.join(DATA_DIR, 'kb-groups.json'), bundle.kbGroups);
      restored.groups = bundle.kbGroups.length;
    }
    for (const d of bundle.kbDocs || []) {
      if (d && d.name && d.data) {
        writeJsonSafe(path.join(KB_DIR, path.basename(String(d.name))), d.data);
        restored.kbDocs++;
      }
    }
    for (const f of bundle.kbFiles || []) {
      if (f && f.name && f.b64) {
        fs.mkdirSync(KB_FILES_DIR, { recursive: true });
        fs.writeFileSync(path.join(KB_FILES_DIR, path.basename(String(f.name))), Buffer.from(f.b64, 'base64'));
        restored.kbFiles++;
      }
    }
    if (bundle.conversations) {
      writeJsonSafe(path.join(DATA_DIR, 'conversations.json'), bundle.conversations);
      restored.conversations = (bundle.conversations.list || []).length;
    }
    if (bundle.genMemory) {
      writeJsonSafe(path.join(DATA_DIR, 'gen-memory.json'), bundle.genMemory);
      restored.genMemory = true;
    }
    keyInvalid = !cloud.hasKey();
    keystate.set(keyInvalid);
    res.json({ ok: true, restored, effective: cfg.effective() });
  } catch (e) {
    res.status(500).json({ error: '恢复失败：' + e.message });
  }
});

// 恢复默认：只重置行为开关，保留云端地址/密钥与知识库、对话数据
app.post('/api/system/reset', (req, res) => {
  const cur = cfg.load();
  const saved = cfg.save({
    offline: false,
    rerank: false,
    ragThreshold: 0.4,
    ragChunkSize: cfg.DEFAULTS.ragChunkSize,
    ragOverlap: cfg.DEFAULTS.ragOverlap,
    ragTopK: cfg.DEFAULTS.ragTopK,
    defaultModel: '内置兜底',
    kbGroup: '全部',
    cloud: { ...cur.cloud, enabled: false },
    // 窗口与退出行为随「恢复默认」一并回落：收进托盘 + 悬浮球开启
    closeAction: 'tray',
    floatyEnabled: true,
  });
  keyInvalid = !cloud.hasKey();
  keystate.set(keyInvalid);
  res.json({ ...saved, effective: cfg.effective() });
});

// 退出前优雅停机：让索引队列安全停下、向 Ollama 发起下载中止，再交还给调用方去关进程。
// 主进程（Electron 壳）在 will-quit → sidecar.stop 之前调用它，避免直接 taskkill 打断重活。
app.post('/api/system/prepare-exit', async (req, res) => {
  try {
    const body = req.body || {};
    const timeout = Math.min(60000, Math.max(2000, Number(body.timeout) || 12000));
    const info = await prepareExit(timeout);
    res.json({ ok: true, ...info });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// 打开数据目录（本地应用，直接调系统文件管理器）
app.post('/api/system/open-dir', (req, res) => {
  const dir = path.resolve(cfg.load().dataDir || DATA_DIR);
  try {
    if (!fs.existsSync(dir)) return res.status(404).json({ error: '目录不存在：' + dir });
    const { spawn } = require('child_process');
    const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [dir], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    res.json({ ok: true, dir });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 兜底链触发统计：让用户能看见「系统代查 / 接地重生成 / 兜底归纳 / 串台清理」
// 到底发生了多少次，判断弱模型是不是一直在兜底。本地文件，不上报。
app.get('/api/system/fallback-stats', (req, res) => {
  try {
    res.json(require('./lib/fallback-stats').summary());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 运行自检：逐项验证依赖与开关是否真的生效（替代原来点不动的「检查更新」）
app.post('/api/system/diagnose', async (req, res) => {
  const items = [];
  const add = (key, label, status, detail) => items.push({ key, label, status, detail });
  try {
    const st = await ollama.status(true);
    add(
      'ollama',
      '本地模型服务',
      st.up ? 'ok' : 'fail',
      st.up ? `已连接 ${ollama.BASE} · ${st.models.length} 个模型` : `未连接 ${ollama.BASE}：${st.error || '请先运行 ollama serve'}`
    );
    const chatModel = st.up ? await ollama.pickChatModel() : null;
    add('chat-model', '对话模型', chatModel ? 'ok' : 'warn', chatModel || '没有可用对话模型，问答会退化为检索/模板回答');
    const embedModel = st.up ? await ollama.pickEmbedModel() : null;
    add('embed-model', '向量模型', embedModel ? 'ok' : 'warn', embedModel || '缺少嵌入模型（如 bge-m3），知识库检索会退化为关键词匹配');

    const off = await office.ready();
    add(
      'office',
      '文档生成依赖',
      off.ok ? 'ok' : 'fail',
      off.ok ? `python-docx / openpyxl / python-pptx 可用（${off.source === 'bundled' ? '内置运行时' : off.source === 'userlibs' ? '已补装依赖' : '本机 Python'}）` : off.error || '不可用'
    );
    const ex = await extract.ready();
    add(
      'extract',
      '文档解析依赖',
      ex.ok ? 'ok' : 'warn',
      ex.ok
        ? `支持 ${[...extract.SUPPORTED].sort().join(' / ')}（${ex.source === 'bundled' ? '内置运行时' : ex.source === 'userlibs' ? '已补装依赖' : '本机 Python'}）`
        : ex.error || '不可用'
    );

    const k = kb.stats();
    add('kb', '知识库索引', k.docs === 0 ? 'warn' : k.indexed === k.docs ? 'ok' : 'warn', `${k.docs} 篇文档 · 已索引 ${k.indexed} 篇 · ${k.chunks} 个分块`);

    const eff = cfg.effective();
    const cv = cloud.publicView();
    if (eff.cloudBlocked) {
      add(
        'cloud',
        '云端 API',
        'warn',
        eff.cloudBlockReason === 'offline'
          ? '已被「离线优先」禁用（数据不出本机）'
          : `已关闭（${cv.baseUrl ? '已填地址' : '未填地址'} · ${
              cv.hasKey ? (cv.source === 'env' ? 'Key 来自环境变量' : '已存 Key') : '未填 Key'
            }）`
      );
    } else if (!cv.anyUsable) {
      // 有多条时主模型不一定可用，所以按「有没有任何一条能用」判断，别只看第一条
      add('cloud', '云端 API', 'warn', !cv.count ? '未配置云端模型' : '云端模型均不可用（检查 Key 或条目开关）');
    } else {
      add(
        'cloud',
        '云端 API',
        'ok',
        `${cv.count} 条云端模型 · 主模型 ${cv.baseUrl} · ${cv.model} · Key ${cv.keyMask}`
      );
    }

    // 文档生成引擎：把「用户选了什么」和「实际会用谁」分开说，避免选了云端却因离线/未配置而白等
    const ce = gen.cloudEngine(eff.genModel);
    if (ce.ok) {
      add('gen', '文档生成引擎', 'ok', `云端 · ${ce.model}（失败自动回退${st.up ? '本地模型' : '模板'}）`);
    } else if (ce.reason === 'local-picked') {
      add('gen', '文档生成引擎', st.up ? 'ok' : 'warn', st.up ? '已指定本地模型撰写' : '已指定本地模型，但本机模型服务不可用，将用模板生成');
    } else {
      const why = ce.reason === 'offline' ? '离线优先已阻断云端' : ce.reason === 'nokey' ? '云端未配置完整' : '云端不可用';
      add('gen', '文档生成引擎', 'warn', `${why}，实际用${st.up ? '本地模型' : '模板'}撰写`);
    }

    if (!eff.rerank) {
      add('rerank', '二阶段精排', 'skip', '当前关闭（开启后每次问答约增加 10 秒）');
    } else if (!st.up) {
      add('rerank', '二阶段精排', 'warn', '开关已开，但本地模型服务不可用，实际会回退初排');
    } else {
      const t0 = Date.now();
      let scores = null;
      try {
        scores = await require('./lib/rerank').rerank(
          '知识库怎么导入文档',
          ['知识库支持上传 PDF、Word、Excel 等文件，导入后自动分块并生成向量索引。', '今天天气不错，适合出门散步。'],
          { timeout: 20000 }
        );
      } catch (_) {}
      const ms = Date.now() - t0;
      if (scores) add('rerank', '二阶段精排', 'ok', `已生效，样例打分 ${scores.join(' / ')}（${ms} ms）`);
      else add('rerank', '二阶段精排', 'warn', `开关已开，但 ${ms} ms 内没拿到有效打分，实际会静默回退初排`);
    }

    add('threshold', '相关性门槛', 'ok', `${eff.ragThreshold}（检索最高分低于此值视为「未搜到」，问答不编造）`);

    // 联网搜索：不仅看开关，还真发一次请求确认能拿到结果
    if (!eff.webEnabled) {
      add('web', '联网搜索', 'skip', '当前关闭（问答页「联网」开关打开后可检索互联网）');
    } else if (eff.offline) {
      add('web', '联网搜索', 'warn', '开关已开，但「离线优先」会阻断联网检索');
    } else {
      const t0 = Date.now();
      const probe = await websearch.probe();
      const ms = Date.now() - t0;
      add(
        'web',
        '联网搜索',
        probe.ok ? 'ok' : 'warn',
        probe.ok
          ? `已生效 · ${probe.engine} · ${ms} ms 返回结果（样例：${probe.sample ? probe.sample.site : '—'}）`
          : `开关已开，但检索失败：${probe.error || '无结果'}`
      );
    }
    res.json({ ok: true, at: new Date().toISOString(), items });
  } catch (e) {
    res.status(500).json({ error: e.message, items });
  }
});

// 文档依赖一键补装：内置运行时被删/损坏、或系统 Python 缺库时用（需联网）
app.post('/api/system/install-deps', async (req, res) => {
  try {
    const before = await pyrt.info();
    if (before.ok) return res.json({ ok: true, already: true, ...before });
    if (pyrt.busy) return res.status(429).json({ error: '正在安装依赖，请稍候' });
    pyrt.busy = true;
    try {
      const r = await pyrt.installDeps(() => {});
      // 刷新两个模块的探测缓存
      await Promise.all([extract.ready(true), office.ready(true)]);
      res.json(r);
    } finally {
      pyrt.busy = false;
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 智能问答（流式） ----------
// 网页结果 → 前端可渲染的引用条目（编号接在知识库引用之后）
// ---------- 对话附件：抽取正文 / 组装【资料】与引用 ----------
// 单份附件注入上限：太小会答不全，太大又挤爆本地模型窗口（num_ctx 4096）
const ATTACH_PER_FILE = 5000;
const ATTACH_TOTAL = 12000;

function attachToCitations(docs) {
  return (docs || []).map((m, i) => ({
    n: i + 1,
    kind: 'file',
    docId: m.id,
    docName: m.name,
    docType: m.ext || null,
    loc: `${String(m.ext || '').toUpperCase()} 附件`,
    snippet: String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 220),
    chars: m.chars || 0,
  }));
}

function buildAttachContext(docs, startN = 1) {
  let budget = ATTACH_TOTAL;
  return (docs || [])
    .map((m, i) => {
      if (budget <= 0) return '';
      const take = Math.min(ATTACH_PER_FILE, budget);
      const body = String(m.text || '')
        .replace(/\u0000/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
        .slice(0, take);
      budget -= body.length;
      const more = (m.chars || 0) > body.length ? '（正文较长，此处为节选）' : '';
      return `[资料${startN + i}] 来源 用户上传附件《${m.name}》${
        m.ext ? `（${String(m.ext).toUpperCase()}${m.chars ? ` · ${m.chars} 字` : ''}）` : ''
      }${more}\n${body}`;
    })
    .filter(Boolean)
    .join('\n\n');
}

// 把图片挂到最后一条用户消息上（Ollama 要纯 base64；OpenAI 兼容要 data URL）
function withImages(messages, b64s) {
  if (!b64s.length) return messages;
  const out = messages.map((m) => ({ ...m }));
  let idx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === 'user') { idx = i; break; }
  }
  if (idx < 0) return out;
  out[idx] = { ...out[idx], images: b64s };
  return out;
}

function toOpenAIParts(messages, dataUrls) {
  if (!dataUrls.length) return messages;
  const out = messages.map((m) => ({ ...m }));
  let idx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === 'user') { idx = i; break; }
  }
  if (idx < 0) return out;
  const text = typeof out[idx].content === 'string' ? out[idx].content : '';
  out[idx].content = [
    { type: 'text', text: text || '请描述图片内容。' },
    ...dataUrls.map((u) => ({ type: 'image_url', image_url: { url: u } })),
  ];
  return out;
}

function webToCitations(items, startN) {
  return (items || []).map((it, i) => ({
    n: startN + i,
    kind: 'web',
    docName: it.title || it.site || '网页',
    docType: 'web',
    site: it.site || '',
    url: it.url || '',
    // 把发布日期带进引用卡片：用户能一眼看出这条是三个月前的，而不是以为是最新的
    date: it.date || '',
    ageDays: typeof it.ageDays === 'number' ? it.ageDays : null,
    loc: it.site ? `${it.site} · 联网` : '联网检索结果',
    snippet: String(it.content || it.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 220),
  }));
}

function fmtStamp(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 网页正文拼进【资料】，编号与引用卡片严格一致
function buildWebContext(items, startN, fetchedAt, query, vague, freshness, queries) {
  const stamp = fmtStamp(fetchedAt);
  const d0 = fetchedAt ? new Date(fetchedAt) : new Date();
  const todayCn = Number.isNaN(d0.getTime())
    ? ''
    : `${d0.getFullYear()}年${d0.getMonth() + 1}月${d0.getDate()}日`;
  /*
   * 模型不知道今天几号，看到标题里的「今天」就会当成真·今天。
   * 实测问「今天大盘收盘」，返回的是三个月前一条标题写着「今天A股市场收盘」的新闻，
   * 模型照答不误。所以日期必须显式给它：今天是哪天、每条资料是哪天发的、差了多少天。
   */
  const ages = (items || []).map((it) => it.ageDays).filter((n) => typeof n === 'number');
  const freshest = ages.length ? Math.min(...ages) : null;
  const staleWarn =
    freshness === 'now' && freshest != null && freshest > 3
      ? `（注意：这批资料里最新的一条也发布于 ${freshest} 天前，很可能没有「今天/现在」的数据。` +
        '如果用户问的是当前状态，只能说明资料已过时、没查到最新情况，不要拿旧数据当现在。）\n'
      : '';
  const qInfo = Array.isArray(queries) && queries.length > 1
    ? `本次系统用了 ${queries.length} 个检索词：${queries.join(' / ')}\n`
    : query
    ? `本次联网检索词：「${query}」\n`
    : '';
  const head = qInfo +
    (todayCn ? `今天是 ${todayCn}。资料里的「发布于」是这条网页的发布时间，不是内容讲的事情发生的时间；越旧的资料越不能当成现在的情况。\n` : '') +
    staleWarn +
    (vague ? '（该检索词比较宽泛，结果里可能混入了别的对象，引用前请先核对是否在讲同一件事）\n' : '') +
    /*
     * 这段约束是防幻觉的。实测问「杭州LGDnbw最近的赛程」，网页摘要里只有「2026年7月29日」，
     * 模型却答「于2026年7月29日12:06公布」——12:06 是它自己编的，源里根本没有。
     * 摘要天然不完整，模型又习惯把句子说圆，所以必须显式禁止补细节。
     */
    '（以下资料有的含网页正文、有的只有搜索摘要，都可能不完整：只能陈述资料里明确写出的事实。' +
    '这些资料是供你归纳的素材，不是回答模板：用自己的话先把结论说清楚，再补必要细节，' +
    '严禁把资料按 [资料1] [资料2] 逐条复述一遍，严禁把网页标题、导航、回复数、浏览数、站点名等网页元信息抄进答案；编号只用于在结论句末标注依据。' +
    '资料已按发布时间由近到远排列，回答「最近 / 今天 / 最新」这类问题时以日期最近的条目为准，旧条目只作背景，不要把旧闻当成当前情况。' +
    '资料里出现的网页发帖时间、抓取时间、回复时间都不是用户所问事件的发生时间；除非资料明确写出「比赛时间 / 开赛时间 / 发生于」，不要把任何时间戳当作事件时间写进答案。' +
    '资料没写的具体时间、比分、价格、数量、人名，一律不要补，也不要从标题推测；' +
    '回答确实需要但资料里没有，就直说没查到。）\n';
  return (
    head +
    (items || [])
      .map((it, i) => {
        /*
         * 搜索摘要开头常带时间，两种形态：
         *   ① 「2026年9月20日 - 正文」（搜索结果的时间戳）
         *   ② 「26-09-20 14:55 微博认证：…」（微博/资讯的**发帖时间**）
         * 两者都是「什么时候发的这条内容」，不是内容里讲的事发生在什么时候。
         * 但模型会当成后者：实测问赛程时，它把发帖时间 26-09-20 14:55 直接列成「赛程1」，
         * 用户看到会以为那是比赛时间。所以把开头时间摘进 meta，正文不出现时间就没有可套的模板。
         */
        // 新资料给足细节，靠后的旧资料只留要点：8 条全按 1400 字塞进上下文，
        // 云端模型也要多读上万字，首字延迟直接翻倍，而旧条目的细节本来就用不上。
        const budget = i < 3 ? 900 : 380;
        // 网页 UI 噪声（导航 / 回复数 / 分页 / 发帖时间）先洗掉再交给模型：
        // 原文照抄进上下文，弱模型就会连标题带这些噪声一起抄成答案。
        const raw = websearch.cleanWebText(String(it.content || it.snippet || ''), budget);
        let body = raw
          // 论坛/资讯页的模板里常带「楼主 2026-11-01 22:06:03 发布于 上海」。
          // 这是发帖时间，模型却会当成「比赛在晚上 9 点 51 分」，必须整段摘掉。
          .replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*发布于\s*\S{0,10}/g, '')
          .replace(/(?:发表于|发布于|发帖时间|发布时间)[：:]?\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?/g, '');
        let published = '';
        const mCn = /^(\d{4}年\d{1,2}月\d{1,2}日)\s*[-—–]?\s*/.exec(body);
        const mTs = /^(\d{2}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*/.exec(body);
        if (mCn) {
          published = mCn[1];
          body = body.slice(mCn[0].length);
        } else if (mTs) {
          published = mTs[1];
          body = body.slice(mTs[0].length);
        }
        // 检索层已经从链接/摘要里解出了确切日期，优先用它；「距今多少天」直接算给模型看
        if (it.date) {
          published = it.date;
          // 摘要开头的日期/相对时间（「2026年10月7日 - 」「7天前 · 」）已经从 meta 给过了，
          // 正文里再留一份，模型容易把它当成内容的一部分
          const pre =
            /^(\d{4}年\d{1,2}月\d{1,2}日|\d{4}-\d{2}-\d{2}|\d+\s*(?:分钟|小时|天|周|个?月)前|昨天|前天|刚刚)\s*[-—–·|｜]\s*/.exec(
              body
            );
          if (pre) body = body.slice(pre[0].length);
        }
        const ageCn =
          typeof it.ageDays === 'number'
            ? it.ageDays === 0
              ? '今天'
              : it.ageDays === 1
                ? '昨天'
                : `${it.ageDays} 天前`
            : '';
        const meta = [
          it.site ? `站点 ${it.site}` : '',
          published ? `这条内容发布于 ${published}${ageCn ? `（${ageCn}）` : ''}` : '',
          stamp ? `检索时间 ${stamp}` : '',
        ]
          .filter(Boolean)
          .join('，');
        return `[资料${startN + i}] 来源 网页《${it.title}》${meta ? `（${meta}）` : ''}\n${body}`;
      })
      .join('\n\n')
  );
}

// 澄清模式：把检索到的「多个主题」整理成可引用的候选清单，供模型向用户反问
function buildClarifyContext(cands, query) {
  const list = (cands || [])
    .map((c, i) => `  ${i + 1}. 《${c.title || '未知标题'}》${c.site ? `（来源：${c.site}）` : ''}`)
    .join('\n');
  return (
    `【候选主题】用户问的是「${query}」，但联网检索到的内容分属不同主题，无法确定用户具体想了解哪一个。` +
    `以下是检索到的若干结果标题，用于向用户具象化「可能想问的方向」，不要当成已确认的答案：\n` +
    (list || '（未取到具体标题）')
  );
}

// ---------- 澄清反问后的「收敛」：用户从选项里挑一个 ----------
function cjkGrams(text) {
  const cjk = (String(text || '').match(/[一-龥]+/g) || []).join('');
  const set = new Set();
  for (let i = 0; i + 1 < cjk.length; i++) set.add(cjk.slice(i, i + 2));
  return set;
}

function parseOrdinal(s) {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (s === '两' || s === '俩') return 2;
  const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 零: 0 };
  return map[s] != null ? map[s] : 0;
}

// 从一个候选标题里提炼「主题关键词」：优先带字母的专名（KPL / LGD），否则取标题主干首词
// 追问时的话题锚点：从被追问的回答里取出「在说谁」。
// 「向量数据库是一种专门用于……」→「向量数据库」。
// 追问句通常只有「它的优势是什么」，检索词里必须带上这个锚点，
// 否则搜索引擎只能按字面猜，搜回来的内容与问题完全对不上。
function followTopicOf(answerText) {
  const s = String(answerText || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const body = s
    .replace(/^\s*\d+[.、)]\s*/, '')
    .replace(/^(好的|当然|根据你(?:的)?问题|简单来说|简单说|一般来说)[，,：:]\s*/, '');
  // 定义句主语：X 是 / X 是一种 / X 指 / X：
  // 词元之间允许一个空格（「BM25 是一种……」这种英文术语才不会漏）
  const def = body.match(
    /^((?:[^\s，。；：:？?！!（）()【】\[\]"“”][ ]?){2,16}?)(?:是一种|是一类|是一个|是一组|指的是|是指|就是|是|指|：|，|。|（|\()/
  );
  let topic = def ? def[1] : '';
  topic = topic.replace(/^[的了和与及在把被对给]+/, '').trim();
  // 「在现代信息检索系统中向量数据库」这种长前缀：话题通常在最后，取「…中/上/里」之后的部分
  if (topic.length > 8) topic = topic.replace(/^.*[在中上里内]/, '').trim();
  if (topic.length < 2 || topic.length > 16) return '';
  return topic;
}

function conciseTopic(title) {
  const t = String(title || '');
  const ents = websearch.extractEntities(t).filter((e) => /[A-Za-z]/.test(e) && e.length >= 2);
  if (ents.length) return ents[0];
  const seg = t.split(/[_|｜\-—–]/)[0].replace(/[《》「」“”"]/g, '').trim();
  return seg.split(/\s+/)[0].slice(0, 16);
}

// 澄清选项的「方向名」：标题里最能指认对象的那一小段。
// 优先英文实体（KPL / FIFA），其次「××赛 / ××杯」这类赛事名词，最后退回标题首个词组。
function topicKeyOf(c, qToks) {
  const title = String((c && c.title) || '');
  const ents = websearch.extractEntities(title).filter((e) => /[A-Za-z]/.test(e) && e.length >= 2);
  if (ents.length) return ents[0].toUpperCase();
  // 「××赛 / ××杯」这类名词比「年度总决赛」更能说明是哪个对象；
  // 但标题里第一处命中的往往就是原问法本身（「年度总决赛」），所以逐个看，跳过被问法覆盖的
  const re = /([\u4e00-\u9fa5]{2,4}(?:赛|杯|联赛|锦标赛|大会|峰会|论坛|发布会))/g;
  for (const m of title.matchAll(re)) {
    if (![...cjkGrams(m[1])].every((g) => qToks.has(g))) return m[1];
  }
  return conciseTopic(title);
}

// 同一个方向常常搜回好几条（虎牙的 KPL、新浪的 KPL、百度的 kpl），合成一个选项，
// 否则用户面对的五个胶囊里有三个是同一件事。
function clusterCands(list, query) {
  const qToks = new Set(websearch.queryTokens(query || ''));
  const out = [];
  const seen = new Map();
  for (const c of list || []) {
    const key = topicKeyOf(c, qToks);
    const k = String(key || '').toLowerCase().replace(/\s+/g, '');
    if (!k) continue;
    const hit = seen.get(k);
    if (hit) {
      hit.more = (hit.more || 0) + 1;
      continue;
    }
    const item = { title: c.title || '', site: c.site || '', docId: c.docId || '', key };
    seen.set(k, item);
    out.push(item);
  }
  return out;
}

// 澄清选项做成可点的胶囊：文案要短到能排在一行里，又要能让人分清是哪一个。
function buildPicks(cands) {
  const used = new Set();
  return (cands || []).map((c, i) => {
    const title = String((c && c.title) || '').trim();
    let label = String((c && c.key) || '').trim();
    if (!label) label = c && c.docId ? title.replace(/\.[A-Za-z0-9]{2,5}$/, '').trim() : conciseTopic(title);
    if (!label) label = title.slice(0, 16) || `选项 ${i + 1}`;
    // 两个候选抽出同一个词（都很泛）时退回完整标题，避免出现两个一模一样的胶囊
    if (used.has(label)) {
      const alt = title.replace(/[《》「」“”"]/g, '').slice(0, 16);
      label = used.has(alt) ? `${alt} ${i + 1}` : alt;
    }
    label = label.slice(0, 18);
    used.add(label);
    return { index: i, title, site: (c && c.site) || '', docId: (c && c.docId) || '', label };
  });
}

// 判断用户本轮回复是不是在「从上轮的澄清选项里做选择」，若是则返回选中的主题
// 返回 { topic: 完整标题, key: 检索关键词, index }
function matchClarifySelection(userMsg, clarify) {
  const cands = (clarify && clarify.candidates) || [];
  if (!cands.length) return null;
  const s = String(userMsg || '').trim();
  if (!s) return null;

  // 1) 序数：「第一 / 第2 / 1」
  const ord = s.match(/第?\s*([0-9]+|[一二三四五六七八九十两]+)\s*个?/);
  if (ord) {
    const n = parseOrdinal(ord[1]);
    if (n >= 1 && n <= cands.length) {
      const c = cands[n - 1];
      const title = c.title || '';
      return { topic: title, key: conciseTopic(title), index: n - 1, docId: c.docId || '', site: c.site || '' };
    }
  }

  // 2) 关键词 / 实体命中：用户的话里出现了某个候选的显著词
  const userEnts = new Set(websearch.extractEntities(s).map((e) => e.toLowerCase()));
  const userGrams = cjkGrams(s);
  let best = null;
  let bestScore = 0;
  cands.forEach((c, i) => {
    const t = String(c.title || '');
    const rawEnts = websearch.extractEntities(t);
    const tEnts = new Set(rawEnts.map((e) => e.toLowerCase()));
    const tGrams = cjkGrams(t);
    let score = 0;
    let hitEnt = '';
    for (const e of userEnts) {
      if (tEnts.has(e)) {
        score += 3;
        if (!hitEnt) hitEnt = rawEnts.find((x) => x.toLowerCase() === e) || e;
      }
    }
    for (const g of userGrams) if (tGrams.has(g)) score += 1;
    if (t && s.includes(t.slice(0, Math.min(8, t.length)))) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = { topic: t, key: hitEnt || conciseTopic(t), index: i, docId: c.docId || '', site: c.site || '' };
    }
  });
  if (best && bestScore >= 2) return best;
  return null;
}

// 把选中的主题拼回检索词：原来的问法太宽（「年度总决赛的」），补上用户点名的方向（「KPL」）
function buildConcreteQuery(vagueQuery, picked) {
  const v = String(vagueQuery || '').replace(/[的吗呢吧啊和跟与在是把被对给]+$/, '');
  const key = String((picked && (picked.key || picked.topic)) || '').trim();
  if (!v) return key;
  if (!key) return v;
  // 关键词已被原问法覆盖，就不重复拼接（避免「年度总决赛 年度总决赛」）
  if (v.includes(key) || key.includes(v)) return v.length >= key.length ? v : key;
  return `${v} ${key}`;
}

// 资料使用规范：知识库 / 联网结果 / 用户附件一起交代清楚，重点压制「无中生有」
function relRules({ ragUsed, webUsed, attachUsed, imageUsed, webVague, clarify, clarifyCands }) {
  const parts = [];
  if (attachUsed) parts.push('用户本次上传的附件');
  if (ragUsed) parts.push('用户知识库文档');
  if (webUsed) parts.push('本次联网检索到的网页');
  const src = parts.length ? parts.join('与') : '用户提供的资料';
  const lines = [
    '',
    `请严格依据下方【资料】回答，资料里没有的信息不要编造；资料不足以回答时，如实说明缺少什么。`,
    `【资料】来自${src}。引用规范：正文里只写方括号加序号，例如 [1]、[2][3]（与【资料】编号一致）；不要写成「资料1」「【资料1】」这种形式。不要在末尾罗列来源列表，系统会自动展示可溯源的来源卡片。`,
  ];
  if (attachUsed) {
    lines.push('编号在前的「附件」是用户随问题上传的文件，通常就是问题的重点，优先据此回答。');
  }
  if (imageUsed) {
    lines.push('用户还上传了图片，图片已随消息一起提供给你，请直接观察图片内容作答，不要声称看不到图片或无法处理图片。');
  }
  if (webUsed) {
    lines.push(
      '你自身无法主动上网，下方网页内容是在回答前为用户实时检索到的，直接引用即可，不要声称「我无法访问互联网」。',
      '第一句就给出用户要的结论，再补必要细节；不要写「以下是检索结果 / 根据资料」这类开场，不要把资料按编号逐条罗列成清单，也不要复制任何一整行资料原文。',
      '不要给网页内容补写它本身没有的日期、数字或结论；网页与自己印象冲突时，以网页为准。',
      /*
       * 这一段是本次事故的直接教训。用户问「杭州LGDnbw最近的赛程」，摘要里是两条官方微博：
       *   「26-09-20 14:55 微博认证：…【杭州LGD.NBW 擂台赛赛程】…我们广州见！」
       *   「26-07-29 12:06 …夏季赛第三轮赛程…」
       * 这两个时间是**发帖时间**，摘要里根本没有比赛时间。
       * 模型却把它俩列成「1. 26-09-20 14:55 赛程 / 2. 26-07-29 12:06 赛程」——
       * 用户看到会直接理解成比赛时间，比编造更难察觉，因为数字看着都很真。
       */
      '摘要开头的时间（如「26-09-20 14:55」「2026年9月20日」）是这条内容**被发布的时间**，' +
        '不是内容里讲的事（比赛/活动/开售）发生的时间，绝不能拿它当事件时间列出来。',
      '如果资料只提到「赛程已公布」「XX 日公布」而没有具体的对阵和时间，就直接说没查到具体赛程，' +
        '不要用发布时间凑成一张看起来像赛程表的列表。',
      `当前时间：${fmtStamp()}。涉及「最新 / 今天 / 近期」的信息时，以网页内容为准；若网页时间较早，请在回答中点明信息的时间点。`,
      '作答前先核对：这些网页讲的对象（赛事 / 战队 / 人物 / 产品）是否与用户问的是同一个。若其中有网页与问题无关，直接忽略它们，绝不可把无关网页里的比分、名次、数字当成用户所问对象的答案。',
      '如果所有网页都与问题无关，就明确回答「没有检索到与问题相关的资料」，并说明检索词还可以怎么补充，不要自行推测或拼凑。'
    );
    if (webVague) {
      lines.push(
        '本次检索词偏宽泛（用户问题本身信息不足），网页里很可能混入了别的赛事 / 产品 / 人物。回答前逐条核对对象是否一致，只采用同一对象的内容；若无法确定用户问的是哪一个，直接说明「找到的是A和B两类资料，你要问哪一个」，不要合并成一个答案。'
      );
    }
  }
  if (webUsed && ragUsed) {
    lines.push('用户知识库是他的私有业务资料：问题涉及其中内容时以知识库为主，网页用于补充背景与最新动态。');
  }
  if (clarify) {    const list = (clarifyCands || [])
      .map((c, i) => `${i + 1}. 《${c.title || '未知标题'}》${c.site ? `（来源：${c.site}）` : ''}`)
      .join('；');
    lines.push(
      '用户的问题表述不够清楚，检索到的内容分属不同主题，无法确定用户具体想了解哪一个。',
      '绝对不要替用户做决定，也不要把不同主题的内容拼成一条答案——那会给出错误结论。',
      '请直接用中文向用户提出一个澄清问题：先说明「我理解到几个可能的方向」，再用一句话概括是哪几类，最后请用户点选界面上给出的选项、或补充具体对象 / 时间范围 / 想看的角度。',
      '界面已自动列出可点击的候选项，你不必把候选标题逐条抄写一遍，也不要让用户觉得你已经替他选好了。',
      '回答必须以问句结尾，全程不给出任何确定结论。',
      list ? `候选主题（仅用于让你知道有哪些方向，供概括用，不要原样罗列）：${list}` : ''
    );
  }
  return lines.join('\n');
}

/**
 * 知识库是否处于启用状态。
 * 分诊（要不要联网）与检索（要不要查库）都要用到这个判定，
 * 抽成一处，避免两处各写一遍、日后改出分歧。
 */
function useKbEffective(kbMode, kbIds, kbId) {
  if (kbMode === 'off') return false;
  if (kbMode === 'all') return true;
  if (kbMode === 'pick') return Array.isArray(kbIds) && kbIds.filter(Boolean).length > 0;
  if (kbId) return true;
  if (Array.isArray(kbIds)) return kbIds.filter(Boolean).length > 0;
  return false;
}

// 用户自定义人设：两条链路共用的补充设定片段（空串 = 不加）
function personaSuffix() {
  const p = String((cfg.effective().persona || '')).trim();
  return p ? `\n【用户自定义人设】在不违反「必须遵守」规则的前提下，尽量按此设定作答：\n${p}` : '';
}

function baseSysForCloud() {
  return (
    '你是「灵犀智能助手」，一款本地优先的 AI 桌面应用。' +
    '你具备的能力仅有：智能问答（可结合知识库与联网搜索结果作答并标注来源）、文档生成（Word/PPT/Excel）、知识库管理、模型管理、系统设置。' +
    '回答简洁、准确、用中文；不确定时如实说明。' +
    '回答区是纯文本渲染，不要使用 Markdown 标记（如 ** 加粗、# 标题、表格）。' +
    '只在确实有多个并列要点时才用「1. 2. 3.」分点；如果答案就是一句话、一个数字或一个结论，直接给出，不要为了排版硬套编号。' +
    personaSuffix()
  );
}

// ---------- 对话附件（问答时随问题发送的图片 / 文档） ----------
app.post('/api/chat/attach', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '未收到文件' });
    const meta = await attach.save({
      buffer: req.file.buffer,
      name: req.file.originalname,
      mime: req.file.mimetype,
    });
    res.json({ ok: true, attachment: meta });
  } catch (e) {
    res.status(400).json({ error: e.message || '附件解析失败' });
  }
});

app.get('/api/chat/attach/:id', (req, res) => {
  const m = attach.get(req.params.id);
  if (!m) return res.status(404).json({ error: '附件不存在或已过期' });
  res.json({ attachment: attach.publicView(m) });
});

// 原文件（图片预览 / 文档「打开原文件」）
app.get('/api/chat/attach/:id/raw', (req, res) => {
  const m = attach.get(req.params.id);
  const p = attach.filePath(req.params.id);
  if (!m || !p) return res.status(404).send('附件不存在或已过期');
  res.setHeader('Content-Type', m.mime || attach.guessMime(m.ext));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(m.name)}`);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  fs.createReadStream(p).pipe(res);
});

app.delete('/api/chat/attach/:id', (req, res) => {
  res.json({ ok: attach.remove(req.params.id) });
});

// ---------- MCP 自动工具调用：规划 → 执行 ----------
// 用一次轻量模型调用判断是否需要调用工具，输出严格 JSON。模型不返回可解析结果时按「不调用」处理。
/*
 * 确定性主题门控：规划提示词已经明令「无关就别凑」，但 4B 级小模型仍会失手——
 * 实测问「杭州LGDnbw最近的赛程」，它挑中了 weather 服务的 search_location，
 * 只因为工具名里有个 search、问题里有城市名。
 * 光靠提示词治不住，所以再加一道硬门控：天气这类排他性极强的主题，
 * 问题里连一个相关词都没有时，直接拒绝该工具调用。
 * 误杀代价很小（少一次工具调用，联网/常识照常作答），
 * 而错误调用的代价是整段回答跑偏，所以判定偏保守是对的。
 */
const WEATHER_WORDS = /天气|气温|温度|多少度|下雨|降雨|降雪|下雪|台风|风力|风速|湿度|紫外线|空气质量|预报|冷不冷|热不热|穿什么|带伞|暴雨|冰雹|雾霾|晴天|阴天|多云|weather|forecast|temperature|rain|snow|wind|humid|climate/i;
const WEATHER_TOOL_HINT = /weather|forecast|天气|气象|气候/i;

function toolDomainMismatch(query, tool) {
  const hay = [tool.serverName, tool.name, tool.title, tool.description].filter(Boolean).join(' ');
  if (WEATHER_TOOL_HINT.test(hay) && !WEATHER_WORDS.test(query)) return true;
  return false;
}

// 规划用工具小抄：只保留参数名/类型/必填，去掉冗长描述，
// 否则一个服务的 schema 就能把 4k 上下文吃满，规划会变得又慢又容易缺参数
function compactSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const out = {};
  for (const [k, v] of Object.entries(props).slice(0, 14)) {
    const t = v && v.type ? String(v.type) : 'any';
    const d = v && v.description ? String(v.description).replace(/\s+/g, ' ').slice(0, 50) : '';
    out[k] = d ? { type: t, description: d } : { type: t };
  }
  const req = Array.isArray(schema.required) ? schema.required.slice(0, 14) : [];
  return { type: 'object', properties: out, ...(req.length ? { required: req } : {}) };
}

async function planToolUse({ query, messages, tools, prior = [], model, webOk = false }) {
  const catalog = tools.slice(0, 24).map((t) => ({
    name: t.key,
    // 服务名一并给出：weather-mcp 这类服务的整体用途比单个工具名更能说明它能干什么
    server: String(t.serverName || ''),
    description: String(t.description || '').replace(/\s+/g, ' ').slice(0, 160),
    parameters: compactSchema(t.inputSchema),
  }));
  const history = (messages || [])
    .slice(-4)
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content || '').slice(0, 200)}`)
    .join('\n');
  const priorText = prior.length
    ? '\n\n已调用的工具及结果（如需继续可再选工具，否则返回 null）：\n' +
      prior.map((p, i) => `${i + 1}. ${String(p.text || '').slice(0, 800)}`).join('\n')
    : '';
  /*
   * 这段提示词的每一句都是踩坑换来的，改之前先看反例：
   * 用户问「杭州LGDnbw最近的赛程」，weather-mcp 的 search_location 因为名字里带 search
   * 被当成「通用搜索」选中，工具返回地点/天气后模型据此回「根据工具返回的天气信息，无法提供赛程」。
   * 小模型（4B）的通病是「宁可凑一个最接近的工具，也不肯返回 null」，
   * 所以这里必须显式禁止「凑」，并给出具体反例，光说「无关时不要调用」它听不懂。
   */
  const sys =
    '你是「工具调度器」，唯一职责是判断：用户问题能否用下面某个工具**直接**回答。\n' +
    '规则（按优先级，冲突时上面优先）：\n' +
    '1. 工具必须与问题所问的**信息类型**对得上。工具名里的 search / get / query 只代表它自己那一小块能力，' +
    '不代表通用搜索。\n' +
    '2. 反例（必须返回 {"tool":null}）：问「赛事赛程 / 比赛结果 / 新闻 / 股价 / 政策 / 商品价格」时，' +
    '查地点坐标、查天气、查服务状态的工具都不适用，哪怕问题里出现了城市名。\n' +
    '3. 答不了就必须返回 null。禁止「凑一个最接近的工具」——选错工具比不选更糟：' +
    '无关数据会被当成依据塞进上下文，让回答跑偏，用户会看到「根据天气信息无法提供赛程」这类莫名其妙的话。\n' +
    '4. 能凭常识或已有信息直接回答的，返回 null。\n' +
    '5. 确实要调用时，参数必须符合该工具的 parameters schema。';
  const user =
    `可用工具（JSON）：\n${JSON.stringify(catalog)}\n\n` +
    (history ? `最近对话：\n${history}\n\n` : '') +
    // 联网已经拿到相关网页时，绝大多数问题到此为止，再调一个不相干的工具只会污染上下文
    (webOk
      ? '注意：联网检索已返回与问题相关的内容。除非用户明确需要业务系统、本地文件、数据库这类联网拿不到的东西，' +
        '否则一律返回 {"tool":null}。\n\n'
      : '') +
    `用户问题：${query}${priorText}\n\n` +
    '只输出一行 JSON：需要调用时输出 {"tool":"<工具名>","arguments":{...}}；不需要时输出 {"tool":null}。不要输出任何解释或代码围栏。';
  const { content } = await ollama.chat({
    model,
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ],
    options: { temperature: 0, num_predict: 220, num_ctx: 4096 },
  });
  return parseToolPlan(content);
}

function parseToolPlan(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b < a) return null;
  try {
    const j = JSON.parse(s.slice(a, b + 1));
    if (!j || typeof j !== 'object') return null;
    if (j.tool == null || j.tool === 'null' || j.tool === '') return { tool: null };
    const name = String(j.tool).trim();
    let args = j.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (_) { args = {}; }
    }
    if (!args || typeof args !== 'object') args = {};
    return { tool: name, arguments: args };
  } catch (_) {
    return null;
  }
}

// 工具返回常是华氏度（海外气象源），本地小模型多半不会主动换算。
// 直接在数据里补上摄氏度，模型照抄即可，避免用户看到 90°F 这种陌生单位。
function annotateFahrenheit(text) {
  return String(text || '').replace(/(-?\d+(?:\.\d+)?)\s*°?\s*F\b/g, (m, num) => {
    const f = Number(num);
    if (!Number.isFinite(f)) return m;
    const c = Math.round(((f - 32) * 5) / 9);
    return `${num}°F（约 ${c}°C）`;
  });
}

function buildToolContext(list) {
  const rows = list.map((r, i) => {
    const argStr = r.arguments && Object.keys(r.arguments).length ? `，参数 ${JSON.stringify(r.arguments)}` : '';
    const body = r.ok ? annotateFahrenheit(String(r.text || '').slice(0, 1200)) : String(r.text || '').slice(0, 400);
    return `工具${i + 1}：${r.server} · ${r.title || r.tool}${argStr}\n${r.ok ? '返回' : '失败'}：${body}`;
  });
  /*
   * 这里不能写成「工具结果一律优先于联网搜索」。
   * 反例：问赛程却调了天气工具，返回里只有气温和坐标，若声明「以这里为准」，
   * 模型就会硬着头皮围绕天气作答（实测输出「根据工具返回的天气信息，无法提供赛程」），
   * 而明明联网已经搜到了赛程。所以优先级要加前提：工具结果得先回答得上问题。
   */
  return '【工具调用结果（本次实际调用外部工具得到的真实返回）】\n' +
    '（只有当这些内容确实回答了用户所问的问题时，才以它为准——它来自用户自己的数据源，比网页权威。' +
    '若这些内容与问题无关，不要拿它当依据，也不要围绕它组织答案：' +
    '该忽略就忽略，改用联网检索结果，或如实说明没查到。）\n' +
    '（上文的华氏度已附摄氏度换算，回答时直接用括号里的摄氏度即可。）\n' +
    rows.join('\n\n');
}

// AI 改写问题：把用户的简短/含糊/口语化问题，润色成更清晰、信息更完整、AI 更易理解的版本。
// 走本地对话模型直接生成（非 agent、不调工具），只返回改写后的问题本身。
app.post('/api/rewrite', async (req, res) => {
  try {
    const body = req.body || {};
    const text = String(body.text || '').trim();
    if (!text) return res.status(400).json({ error: '缺少要改写的问题' });
    // modelRef 是「local:模型名 / cloud:配置id」这样的引用，不是 Ollama 的模型名。
    // 之前直接把它当 model 传给 ollama.chat，Ollama 回 400 invalid model name，
    // 于是前端一直报「改写失败：模型调用失败 HTTP 400」。解析方式必须与 /api/chat 一致。
    const ref = cfg.normModelRef(body.modelRef) || cfg.normModelRef(cfg.effective().chatModel) || '';
    const messages = [
      { role: 'system', content: '你是「问题改写助手」。用户会给你一句可能简短、含糊或口语化的问题，请把它改写得更清晰、信息更完整、更便于 AI 准确理解，但不要改变原意，也不要回答问题本身。只输出改写后的问题，不要解释、不要加引号、不要加「改写：」之类前缀。' },
      { role: 'user', content: text },
    ];
    let out = null;
    // 选了云端条目就用云端；云端不可用或调用失败时回落到本机模型，
    // 改写只是辅助功能，不该因为云端没配好就完全不能用。
    if (ref.startsWith('cloud:') && cloud.usable(ref.slice(6))) {
      try {
        out = await cloud.chatOnce({
          profileId: ref.slice(6), messages, temperature: 0.3, maxTokens: 300,
        });
      } catch (e) {
        console.error('[rewrite] 云端改写失败，回落本地：', e.message);
      }
    }
    if (!out) {
      const preferred = ref.startsWith('local:') ? ref.slice(6) : '';
      const model = await ollama.pickChatModel(preferred);
      if (!model) return res.status(400).json({ error: '本机未发现可用的对话模型' });
      out = await ollama.chat({ model, messages, options: { temperature: 0.3, num_predict: 300 } });
    }
    const rewritten = (out.content || '').trim();
    if (!rewritten) return res.status(500).json({ error: '改写结果为空' });
    res.json({ text: rewritten });
  } catch (e) {
    res.status(500).json({ error: e.message || '改写失败' });
  }
});

/*
 * 前置内容安全预检命中时的整轮响应。
 * 预检放在 /api/chat 的最前面（Agent 接管之前），因此新链路、旧链路、
 * 答案复用三条路都被同一道闸门覆盖，不会出现「拦了 Agent 却漏了旧链路」。
 *
 * 拦截轮不调模型、不联网、不耗 token，但仍按正常帧序回 SSE 并落库：
 * 界面气泡、刷新后的历史、统计行看到的是同一条「已被拦截」的回答。
 * 「重新提问」被拦截时沿用原来的回答 id 覆盖，并带上 removedIds，
 * 前端不必为安全拦截单独写一套会话同步逻辑。
 */
function respondSafetyBlock(req, res, verdict, query) {
  const body = req.body || {};
  const loc = body.regenerateId ? conv.locate(body.regenerateId) : null;
  const regen = loc && loc.msg && loc.msg.role === 'assistant' ? loc : null;
  const conversation = (regen ? conv.get(regen.conv.id) : null)
    || (body.convId ? conv.get(body.convId) : null)
    || conv.create(query);
  const cid = conversation.id;
  const answerId = regen ? regen.msg.id : (body.answerId || '');
  const userMsgId = body.msgId || '';
  const t0 = Date.now();
  // 拦截轮 0 token，channel 标成 safety，前端据此不显示「约 N token」的估算
  const statsOut = {
    totalMs: 0, thinkMs: 0, genMs: 0, toolMs: 0, toolCount: 0,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, steps: 0,
    startedAt: t0, endedAt: t0, model: '', channel: 'safety', blocked: true,
  };
  const marker = {
    side: 'input', category: verdict.category, label: verdict.label, ruleId: verdict.ruleId,
  };
  let removedIds = [];
  try {
    if (regen) {
      removedIds = regen.conv.messages.slice(regen.index + 1).map((m) => m.id).filter(Boolean);
      conv.truncateAfter(cid, answerId);
      conv.replaceContent(cid, answerId, {
        content: verdict.message, model: null, stats: statsOut,
        reuse: null, safety: marker, sources: null, web: null,
      });
    } else {
      conv.append(cid, { id: userMsgId || undefined, role: 'user', content: query });
      conv.append(cid, {
        id: answerId || undefined, role: 'assistant',
        content: verdict.message, model: null, stats: statsOut,
        reuse: null, safety: marker,
      });
    }
  } catch (e) {
    console.error('[safety] 保存拦截轮失败:', e.message);
  }
  safety.record(verdict, { action: 'block', convId: cid });
  sseWrite(res, {
    type: 'meta', source: 'safety', convId: cid, userMsgId, answerId,
    ...(regen ? { regenerate: true, removedIds } : {}),
  });
  sseWrite(res, safety.frame(verdict, 'block'));
  sseWrite(res, { choices: [{ delta: { content: verdict.message } }] });
  sseWrite(res, { type: 'stats', ...statsOut });
  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

/*
 * 对话式技能安装：用户在聊天里说「装个 pdf 技能」或甩一个 git 地址就能装。
 * 不进模型、不耗 token——intents 是确定性识别，安装由 lib/skill-intent 完成。
 * 与 safety 拦截轮一样走完整 SSE 帧序并落库，前端无需特殊分支。
 */
/**
 * 对话式 MCP 工具安装：给个 git 地址说「帮我装这个工具」。
 * 复用技能安装的 SSE 帧序与落库，但目标是把服务注册进 MCP 并实际验证工具可用。
 */
async function respondMcpInstall(req, res, query, intent) {
  const body = req.body || {};
  const loc = body.regenerateId ? conv.locate(body.regenerateId) : null;
  const regen = loc && loc.msg && loc.msg.role === 'assistant' ? loc : null;
  const conversation = (regen ? conv.get(regen.conv.id) : null)
    || (body.convId ? conv.get(body.convId) : null)
    || conv.create(query);
  const cid = conversation.id;
  const answerId = regen ? regen.msg.id : (body.answerId || '');
  const userMsgId = body.msgId || '';
  const t0 = Date.now();

  sseWrite(res, {
    type: 'meta', source: 'mcp-install', convId: cid, userMsgId, answerId,
    ...(regen ? { regenerate: true } : {}),
  });
  sseWrite(res, { type: 'tool', phase: 'planning', title: '正在安装 MCP 工具' });

  let result;
  try {
    result = await mcpInstall.install(
      { url: intent.source, ref: intent.ref, subdir: intent.subdir },
      { onStep: (txt) => sseWrite(res, { type: 'thought', text: txt }) }
    );
  } catch (e) {
    console.error('[mcp-install] 安装异常:', e.message);
    result = { ok: false, needManual: false, reason: `安装过程出错：${e.message}` };
  }

  // 文案只陈述真实发生的事
  let text = '';
  if (result.ok && result.tools && result.tools.length) {
    const names = result.tools.slice(0, 12).map((x) => x.title || x.name);
    const more = result.tools.length > 12 ? ` 等 ${result.tools.length} 个` : '';
    text = `已安装并验证 MCP 工具「${result.name}」，可用工具 ${result.tools.length} 个：${names.join('、')}${more}。现在直接问相关问题，灵犀会自动调用。`;
    if (result.setupHint) text += `\n\n${result.setupHint}`;
  } else {
    text = result.reason || '没能装上这个 MCP 工具。';
  }

  sseWrite(res, { type: 'tool', phase: 'result', server: result.serverName || '', tool: 'install_mcp_tool', ok: !!result.ok, preview: text.slice(0, 200) });
  sseWrite(res, { type: 'choices', delta: { content: text } });
  sseWrite(res, { type: 'mcp_updated', ok: !!result.ok, server: result.server || null });

  const statsOut = {
    totalMs: Math.max(0, Date.now() - t0), thinkMs: 0, genMs: 0,
    toolMs: Math.max(0, Date.now() - t0), toolCount: 1,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, steps: 1,
    startedAt: t0, endedAt: Date.now(), model: '', channel: 'mcp-install',
  };
  sseWrite(res, { type: 'stats', ...statsOut });

  const payload = {
    content: text, model: null, sources: null, web: { used: false, skipped: true },
    tools: [{ key: 'install_mcp_tool', server: result.serverName || '', tool: 'install_mcp_tool', title: '安装 MCP 工具', ok: !!result.ok, at: Date.now() }],
    stopped: false, agent: { steps: 1, limit: null, channel: 'mcp-install' },
    stats: statsOut, reuse: null, safety: null,
    mcpInstall: {
      ok: !!result.ok,
      name: result.name || result.serverName || '',
      tools: (result.tools || []).map((x) => ({ key: x.key, name: x.name, title: x.title })),
    },
  };
  try {
    if (regen) {
      conv.replaceContent(cid, answerId, payload);
    } else {
      conv.append(cid, { id: userMsgId || undefined, role: 'user', content: query });
      conv.append(cid, { id: answerId || undefined, role: 'assistant', ...payload });
    }
  } catch (e) {
    console.error('[mcp-install] 保存会话失败:', e.message);
  }

  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

async function respondSkillIntent(req, res, query, intent) {
  const body = req.body || {};
  const loc = body.regenerateId ? conv.locate(body.regenerateId) : null;
  const regen = loc && loc.msg && loc.msg.role === 'assistant' ? loc : null;
  const conversation = (regen ? conv.get(regen.conv.id) : null)
    || (body.convId ? conv.get(body.convId) : null)
    || conv.create(query);
  const cid = conversation.id;
  const answerId = regen ? regen.msg.id : (body.answerId || '');
  const userMsgId = body.msgId || '';
  const t0 = Date.now();

  sseWrite(res, {
    type: 'meta', source: 'skill', convId: cid, userMsgId, answerId,
    ...(regen ? { regenerate: true } : {}),
  });
  sseWrite(res, { type: 'tool', phase: 'planning', title: '正在处理技能安装请求' });

  let result;
  const steps = [];
  try {
    result = await skillIntent.install(intent, {
      onStep: (txt) => {
        steps.push(txt);
        sseWrite(res, { type: 'thought', text: txt });
      },
    });
  } catch (e) {
    console.error('[skill-intent] 安装异常:', e.message);
    result = { ok: false, installed: [], candidates: [], reason: `安装过程出错：${e.message}` };
  }

  // 组装给用户看的结果文案：只陈述真实发生的事
  let text = '';
  if (result.ok && result.installed.length) {
    const names = result.installed.map((x) => x.name || x.id);
    text = result.reason
      ? `${result.reason}。当前可用技能：${names.join('、')}。`
      : `已安装 ${result.installed.length} 个技能：${names.join('、')}。安装后可直接问相关问题，灵犀会按技能里的做法来回答。`;
  } else {
    text = result.reason || '没能装上这个技能。';
  }

  sseWrite(res, { type: 'tool', phase: 'result', server: '', tool: 'install_skill', ok: !!result.ok, preview: text.slice(0, 200) });
  sseWrite(res, { type: 'choices', delta: { content: text } });
  // 通知前端刷新技能页（用户此刻可能在别的页）
  sseWrite(res, { type: 'skills_updated', ok: !!result.ok, installed: result.installed || [] });

  const statsOut = {
    totalMs: Math.max(0, Date.now() - t0), thinkMs: 0, genMs: 0,
    toolMs: Math.max(0, Date.now() - t0), toolCount: 1,
    promptTokens: 0, completionTokens: 0, totalTokens: 0, steps: 1,
    startedAt: t0, endedAt: Date.now(), model: '', channel: 'skill',
  };
  sseWrite(res, { type: 'stats', ...statsOut });

  const payload = {
    content: text, model: null, sources: null, web: { used: false, skipped: true },
    tools: [{ key: 'install_skill', server: '', tool: 'install_skill', title: '安装技能', ok: !!result.ok, at: Date.now() }],
    stopped: false, agent: { steps: 1, limit: null, channel: 'skill' },
    stats: statsOut, reuse: null, safety: null,
    skillInstall: { ok: !!result.ok, installed: (result.installed || []).map((x) => ({ id: x.id, name: x.name })) },
  };
  try {
    if (regen) {
      conv.replaceContent(cid, answerId, payload);
    } else {
      conv.append(cid, { id: userMsgId || undefined, role: 'user', content: query });
      conv.append(cid, { id: answerId || undefined, role: 'assistant', ...payload });
    }
  } catch (e) {
    console.error('[skill-intent] 保存会话失败:', e.message);
  }

  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

/*
 * 主 Agent 产出路由（把「文档生成」合并进智能问答的入口）。
 *
 * 需求 → 主 Agent 判断产出类型并写下游 prompt → 调用产出工具：
 *   纯文字     → 返回 false，完全不写帧，原有问答链路照常回答；
 *   文档/图/视频 → 整轮接管，产物以 artifact 卡片落在回答气泡里。
 *
 * 与答案复用的关系：产出轮永远生成新文件，不参与历史答案复用；
 * 与内容安全的关系：调用点在 screenInput 之后，违规请求根本进不到这里。
 */
async function handleOutputTurn(req, res, query) {
  const body = req.body || {};
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // 规划阶段不能写任何 SSE 帧：模型判定为「纯文字」时要干净地退回原链路
  const plan = await outputRouter.plan({ query, messages, modelRef: body.modelRef || '', body });
  if (!plan) return false;

  req.setTimeout(0);
  const t0 = Date.now();
  const send = (obj) => sseWrite(res, obj);
  const conversation = (body.convId && conv.get(body.convId)) || conv.create(query);
  const cid = conversation.id;
  const answerId = body.answerId || '';
  const userMsgId = body.msgId || '';
  const attachIds = Array.isArray(body.attachments)
    ? body.attachments.filter(Boolean).slice(0, genAttach.MAX_FILES) : [];
  // 文档撰写默认用「文档生成」的大模型（gemma3:4b），问答页模型只在用户显式选择时覆盖
  const docModelRef = cfg.normModelRef(body.modelRef) || cfg.effective().genModel || '';

  try {
    conv.append(cid, {
      id: userMsgId || undefined, role: 'user', content: query,
      ...(attachIds.length ? {
        attachments: attachIds.map((id) => {
          const m = attach.get(id);
          return m ? attach.publicView(m) : { id };
        }),
      } : {}),
    });
  } catch (e) {
    console.error('[output] 保存用户消息失败:', e.message);
  }

  send({
    type: 'meta', source: 'output', convId: cid, userMsgId, answerId,
    model: plan.planner.model || '', outputType: plan.type, tool: plan.tool,
  });
  const who = plan.planner.channel === 'cloud-llm' ? '云端主模型'
    : plan.planner.channel === 'local-llm' ? '本地主模型' : '本地规则兜底';
  send({
    type: 'thought',
    text: `主 Agent 判断：${plan.reason || '需要产出文件'} → 调用「${plan.toolTitle}」（${who}${plan.planner.ms ? ` · ${plan.planner.ms}ms` : ''}）`,
  });
  send({ type: 'artifact-progress', label: `正在调用「${plan.toolTitle}」…` });

  let artifact = null;
  let answerText = '';
  let toolMs = 0;
  try {
    const tTool = Date.now();
    const result = await outputTools.dispatch(plan, {
      send, messages, attachIds, modelRef: docModelRef,
      resolveAttach: resolveGenAttach,
      kbMode: body.kbMode || 'off',
      kbIds: Array.isArray(body.kbIds) ? body.kbIds : [],
      kbId: body.kbId || null,
      template: body.template || 'business',
      // 测试与「快速出稿」可用：false 时走模板兜底，不逐章调模型
      useAI: body.docUseAI !== false,
      recordMemory: (p, meta) => recordGenMemory(p, meta),
    });
    toolMs = Date.now() - tTool;
    artifact = {
      kind: result.kind, tool: result.tool, status: result.status,
      title: result.title, summary: result.summary, prompt: result.prompt,
      document: result.document || null, media: result.media || null,
      hint: result.hint || '', outputType: plan.type,
      planner: { channel: plan.planner.channel, model: plan.planner.model, ms: plan.planner.ms },
    };
    answerText = result.summary || '产物已生成。';
    send({ type: 'artifact', artifact });
  } catch (e) {
    console.error('[output] 产出工具失败:', e.message);
    answerText = `产出失败：${e.message}。可以换个说法重试，或到「文档生成」页手动生成。`;
    send({ type: 'tool', phase: 'result', server: '', tool: plan.tool, ok: false, preview: e.message });
  }

  send({ choices: [{ delta: { content: answerText } }] });
  const endedAt = Date.now();
  const planMs = plan.planner.ms || 0;
  const statsOut = {
    totalMs: endedAt - t0, thinkMs: planMs, genMs: Math.max(0, endedAt - t0 - planMs),
    toolMs, toolCount: 1,
    // 逐章撰写由文档引擎内部多次调用模型，这里不谎报 token 明细
    promptTokens: 0, completionTokens: 0, totalTokens: 0, steps: 2,
    startedAt: t0, endedAt, model: plan.planner.model || '', channel: 'output',
  };
  send({ type: 'stats', ...statsOut });
  try {
    conv.append(cid, {
      id: answerId || undefined, role: 'assistant', content: answerText,
      model: statsOut.model || null, stats: statsOut, artifact, reuse: null,
    });
  } catch (e) {
    console.error('[output] 保存产出轮失败:', e.message);
  }
  if (!res.destroyed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
  return true;
}

// ---------- 批次 5：编码闭环接线（work 档整轮接管） ----------
// 叫停标记：按编码项目 id 记录，编排器每步前检查。
const codingStopped = new Set();

/**
 * 是否由编码 Agent 接管本轮。条件（避免误伤普通 work 问答与批次 3 门禁 e2e）：
 *   · 前端显式 codingTask:true（编码面板发起）；或
 *   · 带 codingProjectId 且文本命中编码意图（续跑/确认也走这里）。
 */
function shouldTakeCodingTurn(modeVerdict, body, question) {
  const b = body || {};
  // work 档：优先按显式编码面板发起（codingTask/codingProjectId）接管。
  // 未显式标记时，用编码意图兜底——用户在「编码模式」下说了明确编码需求，
  // 就应该直接进编码闭环，而不是被踢回老问答链路先联网搜索、只给文字方案。
  // 这保持与 chat 档一致的行为；批次 3 的 work+taskSpec 门禁 e2e 仍由显式标记覆盖。
  if (modeVerdict && modeVerdict.mode === 'work') {
    if (b.codingTask === true || b.codingProjectId) return true;
    if (b.skipCoding) return false;
    try {
      const spec = codingIntent.detect(question, 'work');
      return !!spec && (spec.op === 'create' || spec.op === 'modify');
    } catch (_) { return false; }
  }
  // chat 档（默认）：一句话明确「从零做新东西」也自动接管——兑现「默认具备编码能力」。
  // 判定要严：必须 codingIntent 命中 create 且非 upgrade 档；普通问答/解释类不动。
  // readonly 自由度仍由编排器硬拦（零落盘），此处只决定是否进入编码面板。
  if (b.codingTask === true || b.codingProjectId) return true;
  if (modeVerdict && modeVerdict.mode === 'upgrade') return false;
  if (b.skipCoding) return false;
  try {
    const spec = codingIntent.detect(question, 'work');
    return !!spec && spec.op === 'create';
  } catch (_) { return false; }
}

/**
 * 给模型驱动 coder 用的一次性文本生成函数（非流式）。
 * 按当前选中的模型引用分派：cloud: → 云端 chatOnce；local:/其它 → 本机 Ollama。
 * 任何失败都返回 null——coder 会回退到「贴合需求的确定性模板」，闭环不会崩。
 */
async function makeCodingGenerateText(modelRef) {
  // 测试环境（E2E 关掉本地模型）与显式禁用时，直接走确定性模板，避免真实模型调用拖慢/超时
  if (process.env.LINGXI_NO_OLLAMA === '1' || process.env.LINGXI_NO_CODING_MODEL === '1') return null;
  const ref = cfg.normModelRef(String(modelRef || ''));
  const wantCloud = ref.startsWith('cloud:') && cloud.usable(ref.slice(6));
  if (wantCloud) {
    return async (prompt) => {
      const r = await cloud.chatOnce({
        profileId: ref.slice(6),
        messages: [{ role: 'system', content: '你是严谨的代码生成器，只输出要求的 JSON。' }, { role: 'user', content: prompt }],
        temperature: 0.2,
      });
      return r && r.content ? r.content : null;
    };
  }
  // 本地：探 Ollama 是否在跑，在则用它生成；不在则回 null 走模板兜底
  try {
    const st = await ollama.status(true);
    if (!st || !st.up) return null;
    const bare = ref.startsWith('local:') ? ref.slice(6) : '';
    const chosen = await ollama.pickChatModel(bare);
    if (!chosen) return null;
    return async (prompt) => {
      const r = await ollama.chat({
        model: chosen,
        messages: [{ role: 'system', content: '你是严谨的代码生成器，只输出要求的 JSON。' }, { role: 'user', content: prompt }],
        options: { temperature: 0.2 },
      });
      const c = r && (r.content || (r.message && r.message.content));
      return c ? String(c) : null;
    };
  } catch (_) { return null; }
}

async function runCodingTurn(req, res, ctxObj) {
  const b = req.body || {};
  const { q, modeVerdict, modelRef } = ctxObj;
  let pid = String(b.codingProjectId || '');
  let proj = pid ? codingWorkspace.get(pid) : null;
  if (!proj) {
    const guessed = codingIntent.detect(q, 'work');
    proj = codingWorkspace.create({
      name: String((guessed && guessed.goal) || q || '编码任务').slice(0, 40),
      stack: (guessed && guessed.stack) || 'node',
    });
    pid = proj.id;
  }
  const spec = (b.taskSpec && typeof b.taskSpec === 'object' && b.taskSpec.op)
    ? b.taskSpec
    : codingIntent.detect(q, 'work', {
      target: proj.source === 'imported' ? { id: pid, name: proj.name, source: proj.source } : null,
    });
  if (!spec) return false; // 没识别成编码任务 → 交回老链路
  codingStopped.delete(pid);

  // chat 档自动接管时，用户没显式进工作档——用「等效 work」verdict 让编码闭环有落盘权限，
  // 但保留用户声明的 freedom（默认 plan：先出计划+确认才落盘，仍是护栏）。
  let codingVerdict = modeVerdict;
  if (!modeVerdict || modeVerdict.mode !== 'work') {
    codingVerdict = modeRouter.parse({
      mode: 'work',
      freedom: (modeVerdict && modeVerdict.freedom) || 'plan',
    }, pid);
    sseWrite(res, modeRouter.modeFrame(codingVerdict)); // 告知前端已切到工作档
  }

  const generateText = await makeCodingGenerateText(modelRef);
  const chatAutoTakeover = !b.codingTask && !b.codingProjectId; // 首次：chat 档一句话自动接管
  const isResume = b.resume === true; // 续跑：确认后带 confirmToken + codingProjectId 回来
  // chat 档自动接管 或 其续跑 + create 新项目：没显式进工作档/没配模型也能用确定性模板真实交付，
  // 故跳过「必须命中清单模型」的硬预检，否则一句话编码（含确认续跑）又会被门禁挡回去。
  // work 档编码面板首发（含坏模型）、非续跑仍走严格预检，保护既有 e2e 与门禁语义。
  const softCap = (chatAutoTakeover || isResume) && spec.op === 'create';
  const effectiveSkipCap = b.skipCapability === true || softCap;

  const result = await codingAgent.run({
    projectId: pid,
    workspace: codingWorkspace.workspaceOf(pid),
    spec,
    // 渐进模式：需求确认 → 规划确认 → 逐任务编码+测试 → 整体交付，全程可见。
    // 工作档默认开启；显式关掉可用 b.stepwise === false。
    stepwise: b.stepwise !== false,
    freedom: codingVerdict.effectiveFreedom,
    verdict: codingVerdict,
    modelRef: generateText ? (modelRef || '') : '',
    generateText,
    resume: b.resume === true,
    confirmToken: b.confirmToken || '',
    // 规划确认阶段用户勾选的任务 id 列表；为空则执行全部任务。
    selectedTaskIds: Array.isArray(b.selectedTaskIds) ? b.selectedTaskIds : null,
    assumeConfirmed: b.assumeConfirmed === true,
    skipCapability: effectiveSkipCap,
    skipEnv: b.skipEnv === true,
    project: proj,
    testCmd: proj.testCmd || undefined,
    isStopped: () => codingStopped.has(pid),
    emit: (f) => sseWrite(res, f),
  });
  sseWrite(res, {
    type: 'coding_result',
    ok: result.ok, status: result.status, projectId: pid,
    reason: result.reason || '', needConfirm: !!result.needConfirm,
    blockReason: (result.state && result.state.blockReason) || null,
    reportFile: result.reportFile || null,
  });
  // 闭环整轮结束：done 帧沿用现有协议，前端忽略未知帧不受影响。
  sseWrite(res, { type: 'done', blocked: result.ok ? undefined : ((result.state && result.state.blockReason) || 'coding') });
  try { res.end(); } catch (_) {}
  return true;
}

app.post('/api/chat', async (req, res) => {
  const {
    messages, model, kbId, kbIds, kbMode, convId, attachments, projectId,
    // 模型选择：'local:模型名' / 'cloud:条目id' / 空 = 用配置里的默认选择
    modelRef,
    // 「重新提问」：要重跑并覆盖的那条回答 id
    regenerateId,
    // 「重新提问」编辑后的新问题文本（前端修改历史问题后重跑时使用）
    regenQuery,
    // 「追问」：本轮接着问的那条回答 id
    followUpOf,
    // 前端分配的消息 id，服务端沿用，保证前后端对「同一条消息」的认知一致
    msgId, answerId,
    // 二维权限闸门：权限档位(mode) + 执行自由度(freedom)。缺省由 mode-router 归一为 chat/plan。
    mode: reqMode, freedom: reqFreedom,
    // 编码任务规格（批次 3 能力预检用）：{stack, complexity, packages?}。由编码意图层/前端给出；
    // 无此字段时能力预检跳过，不改变既有问答行为（编码闭环批次 5 接入后自动供给）。
    taskSpec,
    // 批次 5 编码闭环：前端编码面板发起时显式带 codingTask/codingProjectId；
    // confirmToken/resume 用于 plan 档确认续跑；skipCapability/skipEnv 供离线 E2E 关闭外部依赖。
    codingTask, codingProjectId, confirmToken, resume, skipCapability, skipEnv,
  } = req.body || {};
  if (!Array.isArray(messages) || !messages.length) {
    return res.status(400).json({ error: 'messages 不能为空' });
  }

  /*
   * 前置内容安全预检（独立规则层，本机执行）。
   * 只看「用户这一轮真正要问的话」：重新提问编辑过问题就用编辑后的文本，
   * 否则取最后一条用户消息。附件里的正文不参与预检——那是资料不是提问意图。
   */
  const lastForSafety = [...messages].reverse().find((m) => m && m.role === 'user');
  const qForSafety = String(regenQuery || '').trim()
    || String((lastForSafety && lastForSafety.content) || '').trim();
  const inputVerdict = safety.screenInput(qForSafety);
  if (inputVerdict.blocked) {
    respondSafetyBlock(req, res, inputVerdict, qForSafety);
    return;
  }

  /*
   * 二维权限闸门：安全预检之后、一切工具与路由之前解析。
   * mode/freedom 是用户意图声明，能力由服务端矩阵决定（不信任前端提权）。
   * P0+P1 阶段：非 chat 档位先发 mode 帧让前端切 UI 状态；编码闭环在批次 5 接入后
   * 由同一份 verdict 驱动 assertAllowed() 二次校验。此阶段不改变现有问答行为。
   */
  const modeVerdict = modeRouter.parse({ mode: reqMode, freedom: reqFreedom }, codingProjectId || projectId);
  if (modeVerdict.mode !== 'chat') {
    sseWrite(res, modeRouter.modeFrame(modeVerdict));
  }

  /*
   * 批次 5 · 编码闭环整轮接管：work 档 + 编码面板发起（codingTask/codingProjectId）时，
   * 由 coding-agent 串「门禁→规划→环境→编码→测试→自修复」全流程并输出全部 SSE 帧。
   * 非 work / 普通问答原样走下面的老链路（技能→产出→Agent→问答），零回归。
   * 批次 3 的 capability_check 老逻辑保留给「未走编码闭环、仅带 taskSpec」的调用。
   */
  if (shouldTakeCodingTurn(modeVerdict, req.body || {}, qForSafety)) {
    const capRef = String(modelRef || (model ? (String(model).startsWith('local:') || String(model).startsWith('cloud:') ? model : `ollama/${model}`) : '') || '');
    try {
      const taken = await runCodingTurn(req, res, { q: qForSafety, modeVerdict, modelRef: capRef });
      if (taken) return;
    } catch (e) {
      console.error('[coding-agent] 编排异常，回退老链路:', e.message);
      if (!res.headersSent) {
        // 尚未开流才回退；已开流则如实报错收尾
        sseWrite(res, { type: 'delta', text: `\n\n编码流程异常：${e.message}` });
        sseWrite(res, { type: 'done', blocked: 'coding' });
        try { res.end(); } catch (_) {}
        return;
      }
    }
  }

  /*
   * 门禁一 · 模型能力预检（批次 3）：work 档且带 taskSpec 时，先判当前模型能不能做。
   * 判定来自外部能力清单 + 连接实测（不让模型自评）；pass:false 时服务端硬停——
   * 发 capability_check 帧 + 说明，直接结束响应，绝不调用模型生成任何代码。
   * 用户换模型后重发同一需求即可继续。无 taskSpec / 非 work 档则跳过（兼容老问答）。
   */
  if (modeVerdict.mode === 'work' && taskSpec && typeof taskSpec === 'object') {
    let cap;
    try {
      // 解析实际模型引用：优先 modelRef（local:/cloud: 前缀），否则用 model 名；空则由能力层按其默认判定。
      const capRef = String(modelRef || (model ? (String(model).startsWith('local:') || String(model).startsWith('cloud:') ? model : `ollama/${model}`) : '') || '');
      cap = await modelCapability.check(taskSpec, capRef);
    } catch (e) {
      cap = { pass: false, reason: '能力预检异常：' + e.message, suggestModels: [] };
    }
    sseWrite(res, {
      type: 'capability_check',
      pass: cap.pass,
      modelRef: String(modelRef || model || ''),
      reason: cap.reason || '',
      suggestModels: cap.suggestModels || [],
      checks: cap.checks || {},
    });
    if (!cap.pass) {
      const suggestion = (cap.suggestModels || []).map((m) => m.label || m.id).join('、');
      sseWrite(res, { type: 'delta', text: `\n\n⛔ **能力预检未通过**：当前模型不具备完成该任务的能力——${cap.reason}。${suggestion ? `建议切换模型：${suggestion}。` : ''}未生成任何代码。` });
      sseWrite(res, { type: 'done', blocked: 'capability' });
      if (typeof res.end === 'function') res.end();
      return;
    }
  }

  /*
   * 对话式技能安装：说一句「装个 pdf 技能」或甩一个 git 地址即可安装。
   * 放在安全预检之后、产出路由与模型之前——不进模型、不耗 token，
   * 也不可能被模型的自由发挥带偏（用户要的就是「确定性的安装动作」）。
   * 只识别明确的安装命令，普通问答不会被误拦截。
   */
  try {
    const installIntent = skillIntent.detect(qForSafety);
    if (installIntent) {
      if (installIntent.target === 'mcp' && installIntent.kind === 'url') {
        await respondMcpInstall(req, res, qForSafety, installIntent);
      } else {
        await respondSkillIntent(req, res, qForSafety, installIntent);
      }
      return;
    }
  } catch (e) {
    console.error('[skill-intent] 意图识别失败，回退正常问答:', e.message);
  }

  /*
   * 产出路由：先由主 Agent 判断这一轮要不要产出文件/图片/视频。
   * 只有命中候选词（或用户点了产出按钮）才启动规划，普通问答零额外模型调用。
   */
  if (outputRouter.shouldPlan(qForSafety, req.body || {})) {
    try {
      if (await handleOutputTurn(req, res, qForSafety)) return;
    } catch (e) {
      console.error('[output] 产出路由异常，回退问答链路:', e.message);
      if (res.headersSent) {
        try { res.write('data: [DONE]\n\n'); res.end(); } catch (_) {}
        return;
      }
    }
  }

  /*
   * Agent 模式：整轮接管。
   * 接管条件与「不接管的后果」都在 agent-chat.js 里判断：带图/附件、云端模型、
   * 模型不支持原生 tool_calls 时返回 false，这里继续走下面已经调好的旧链路。
   * 关键点：agentChat 在决定接管之前不写任何响应帧，所以回退是干净的。
   */
  try {
    const handled = await agentChat(req, res);
    if (handled) return;
    // Agent 链路主动让位（附件/关闭 Agent/模型不可用等）→ 走旧链路。
    // 记一条路由事件，让 /api/system/fallback-stats 能反映「两条链路各跑了多少次」。
    fallbackStats.record('legacy_route', {
      reason: (req.body && req.body.attachments && req.body.attachments.length) ? 'attachment' : 'agent_declined',
      qLen: String(((req.body && req.body.messages) || []).slice(-1)[0]?.content || '').length,
    });
  } catch (e) {
    console.error('[agent] 接管失败，回退旧链路:', e.message);
    fallbackStats.record('legacy_route', { reason: 'agent_error', qLen: 0 });
    if (res.headersSent) {
      try { res.write('data: [DONE]\n\n'); res.end(); } catch (_) {}
      return;
    }
  }

  // 用户点「停止」→ 浏览器断开连接。这里同步掐断上游生成（Ollama / 云端），
  // 否则前端虽然停了，模型还在后台白算，GPU 一直占着。
  const ac = new AbortController();
  let clientGone = false;
  res.on('close', () => {
    if (res.writableEnded) return;
    clientGone = true;
    try { ac.abort(); } catch (_) {}
  });

  // 本轮附件：图片交给多模态模型看图，文档抽正文进【资料】
  const attachIds = Array.isArray(attachments) ? attachments.filter(Boolean).slice(0, 8) : [];
  const attachDocs = [];
  const attachImgs = [];
  const seenAttach = new Set();
  for (const id of attachIds) {
    if (seenAttach.has(id)) continue;
    seenAttach.add(id);
    const m = attach.get(id);
    if (!m) continue;
    if (m.kind === 'image') attachImgs.push(m);
    else attachDocs.push({ ...m, text: attach.textOf(m.id) });
  }

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  // 只发图片 / 附件、没写文字时，给模型一个明确的默认指令
  let query =
    String((lastUser && lastUser.content) || '').trim() ||
    (attachImgs.length ? '请描述这张图片的内容。' : attachDocs.length ? '请总结这个附件的内容。' : '');
  if (!query) return res.status(400).json({ error: '问题不能为空' });

  // 「重新提问」：用同样的问题重跑一次，覆盖原回答。
  // 定位用消息 id 而不是数组下标——会话一旦被裁剪，下标必然错位，id 不会。
  let regen = null;
  if (regenerateId) {
    const loc = conv.locate(regenerateId);
    if (loc && loc.msg && loc.msg.role === 'assistant') {
      const q = [...loc.conv.messages.slice(0, loc.index)].reverse().find((m) => m.role === 'user');
      regen = {
        convId: loc.conv.id,
        msgId: loc.msg.id,
        query: q ? String(q.content || '').trim() : '',
        // 目标回答之后的轮次都建立在旧回答上，等新回答出来前它们不再成立
        removedIds: loc.conv.messages.slice(loc.index + 1).map((m) => m.id).filter(Boolean),
      };
      // 编辑后重新提问：用前端传来的新问题覆盖原问题（存储与本轮 query 同步）
      if (regenQuery && String(regenQuery).trim()) {
        regen.query = String(regenQuery).trim();
        const u = loc.conv.messages[loc.index - 1];
        if (u && u.role === 'user') conv.replaceContent(loc.conv.id, u.id, { content: regen.query });
      }
      if (regen.query) query = regen.query;
    }
  }

  // 「追问」：把被追问的那条回答取出来作本轮上下文。
  // 光靠对话历史不够——历史可能被截断，而「它 / 这个 / 上面说的」必须有着落。
  let followTarget = null;
  if (followUpOf) {
    const loc = conv.locate(followUpOf);
    if (loc && loc.msg && loc.msg.role === 'assistant') followTarget = loc.msg;
  }
  // 追问的话题锚点：检索词与一致性判断都要用它
  const followTopic = followTarget ? followTopicOf(followTarget.content) : '';
  // 被追问的那条回答是不是「查过才有」的（联网查过 / 引了资料 / 用了附件）。
  // 是的话，追问必须继承检索——上一条靠查得来，接着问的「它的比分是多少」显然还得查，
  // 否则模型只能凭记忆猜，而它恰恰记不准这些实时或专有信息。
  const followAnchorHasBasis = followTarget
    ? !!(followTarget.web && followTarget.web.used) ||
      (Array.isArray(followTarget.sources) && followTarget.sources.length > 0)
    : false;

  // 会话持久化：拿到或新建会话，并写入用户消息
  let conversation = convId ? conv.get(convId) : null;
  // 重新提问以「被重跑的那条回答所在会话」为准
  if (regen) conversation = conv.get(regen.convId);
  if (!conversation) conversation = conv.create(query, projectId);
  const cid = conversation.id;
  if (regen) {
    // 裁掉目标回答之后的轮次：旧回答被改写后，基于它的追问在语义上自相矛盾
    conv.truncateAfter(cid, regen.msgId);
  } else {
    conv.append(cid, {
      id: msgId || undefined,
      role: 'user',
      content: query,
      // 追问锚点：记下这条问题是在追问哪一条回答
      followUpOf: followUpOf || undefined,
      attachments: attachDocs.concat(attachImgs).map((m) => attach.publicView(m)),
    });
  }
  let citations = []; // 回答引用的来源（附件 / 文档 / 网页），随回答一起落库
  let webMeta = null; // 本轮联网检索元信息，随回答落库，历史还原时能看到「当时搜的是什么」
  let toolResults = []; // 本轮自动调用的 MCP 工具及结果，随回答一起落库（历史还原时展示）
  // 落库助手消息：重新提问时覆盖原回答（id 不变，追问锚点不断链），否则追加新消息
  const saveAssistant = (payload) => {
    if (regen) return conv.replaceContent(cid, regen.msgId, payload);
    return conv.append(cid, { id: answerId || undefined, role: 'assistant', ...payload });
  };
  // 消息 id 随首帧发给前端：前端据此锚定「追问 / 重新提问」，两端指向同一条消息
  const streamMeta = {
    convId: cid,
    userMsgId: msgId || '',
    answerId: regen ? regen.msgId : answerId || '',
    ...(regen ? { regenerate: true, removedIds: regen.removedIds } : {}),
  };
  const persist = (acc) => {
    try {
      let text = String(acc.content || '');
      // 一个字都没生成就被停止：不写一条空回答占位
      if (acc.stopped && !text.trim()) return;
      /*
       * 二次内容安全审核（旧链路）。onDone 在写 [DONE] 之前调用，
       * 所以这里还能补一帧 answer_replace：界面与落库同时换成提示文本，
       * 不会出现「气泡被替换了、历史里还留着原文」。
       */
      const verdict = safety.reviewOutput(text);
      if (verdict.blocked) {
        safety.record(verdict, { action: 'replace', model: acc.model || '' });
        sseWrite(res, safety.frame(verdict, 'replace'));
        sseWrite(res, { type: 'answer_replace', text: verdict.message });
        text = verdict.message;
      }
      saveAssistant({
        content: text,
        reasoning: acc.thinking || null,
        model: acc.model || null,
        tokPerSec: acc.tokPerSec || null,
        sources: citations.length ? citations : null,
        web: webMeta,
        tools: toolResults.length ? toolResults : null,
        stopped: !!acc.stopped,
        // 「重新查询」若由旧链路接管（如带附件 / 关掉 Agent），覆盖复用回答时
        // 也要把来源标记与复用的 stats 清掉，避免历史还原继续显示复用条。
        reuse: null,
        stats: null,
        // 澄清反问那一轮：把候选主题也存下来，用户后续一句「就问 KPL 那个」才能收敛
        clarify: clarifyMode
          ? {
              query,
              candidates: clarifyCands.map((c) => ({
                title: c.title || '',
                site: c.site || '',
                docId: c.docId || '',
                key: c.key || '',
              })),
            }
          : undefined,
      });
    } catch (e) {
      console.error('[conv] 保存回答失败:', e.message);
    }
  };

  // 「反问后收敛」：上一轮助手做了澄清反问，这一轮用户多半是在几个选项里挑一个。
  // 命中就把选中的主题拼回检索词、重新检索作答，省去用户重复打字。
  // 注意：只改「检索用的 query」，messages 仍保留真实对话（「就问 KPL 那个」），模型据此理解上下文。
  let convergePrompt = '';
  let convergeKbId = ''; // 知识库澄清收敛：锁定到用户选中的那一篇文档
  // 前端把候选做成可点的胶囊，点第几个直接带序号过来；此时不必再猜用户在说什么
  const pickRaw = req.body.pick;
  const pickIndex =
    Number.isInteger(pickRaw) && pickRaw >= 0
      ? pickRaw
      : typeof pickRaw === 'string' && /^\d+$/.test(pickRaw.trim())
      ? Number(pickRaw.trim())
      : null;
  if (conversation) {
    // 只在「最近一条助手消息就是澄清」时收敛：更早的澄清早已过期，按它收敛会把问题带偏
    const lastAsst = [...conversation.messages].reverse().find((m) => m.role === 'assistant');
    const lastClarify =
      lastAsst && lastAsst.clarify && Array.isArray(lastAsst.clarify.candidates) && lastAsst.clarify.candidates.length
        ? lastAsst
        : null;
    if (lastClarify) {
      const cands = lastClarify.clarify.candidates;
      let picked = null;
      if (pickIndex !== null && cands[pickIndex]) {
        const c = cands[pickIndex];
        const title = c.title || '';
        picked = {
          topic: title,
          key: c.key || conciseTopic(title),
          index: pickIndex,
          docId: c.docId || '',
          site: c.site || '',
        };
      } else {
        picked = matchClarifySelection(query, lastClarify.clarify);
      }
      if (picked) {
        if (picked.docId) {
          // 知识库文档：直接把检索范围锁到这篇，比拼文档名更能命中原文
          convergeKbId = picked.docId;
          convergePrompt = `（用户上一轮在几份文档中选择了《${picked.topic}》，本次只从这篇文档检索作答，不要再次反问。）`;
        } else {
          query = buildConcreteQuery(lastClarify.clarify.query, picked);
          convergePrompt = `（用户上一轮在几个可能方向中选择了「${picked.topic}」，本次检索已针对该方向，请据此作答，不要再次反问。）`;
        }
      }
    }
  }

  // 联网开关：问答页传参优先，其次读配置；离线优先时强制关闭（数据不出本机）
  const eff = cfg.effective();
  const webWanted = typeof req.body.web === 'boolean' ? req.body.web : eff.webEnabled;
  const webOn = webWanted && !eff.offline;
  const webLimit = Math.max(1, Math.min(6, Number(eff.webTopN) || 4));

  // ---- 检索必要性分诊 ----
  // 在检索之前先判断：这个问题到底需不需要外部事实？
  //   compute  —— 纯算术，服务器直接算（1+1=2），不检索也不调模型
  //   direct   —— 通用常识，模型自身知识足够作答（仅在未开知识库时落到这里）
  //   kb       —— 知识库已开启，优先从资料检索作答，联网跳过
  //   retrieve —— 确实需要查（时效性 / 具体实体），联网检索照常进行
  //   retrieve —— 确实需要查（时效性 / 具体实体），照常检索
  // 意义：像「1+1=?」这种问题，检索不但没用，搜回来的无关网页还会污染上下文，
  //       把本来能答对的答案带偏（实测会被套上「1. 2.」编号，看起来像小数 1.2）。
  //
  // 联网与知识库分开处理：
  //   免联网 —— 常识问题联网只会引入噪声，一律跳过
  //   知识库 —— 用户开了就该照查，查不到片段自然当没查到，不妨碍模型直接作答
  const smartSkip = eff.smartSkip !== false;
  // 知识库是否启用（分诊与检索两处要用同一套判定，避免各说各话）
  const kbActive = useKbEffective(kbMode, kbIds, kbId);
  const triagePlan = smartSkip
    ? triage.decide(query, { kbMode, kbIds, kbActive, followAnchorHasBasis })
    : { mode: 'retrieve', reason: '已关闭简单问题免检索' };
  // 仅 compute / direct / kb 三种模式免联网：知识库问题不需要上网搜（资料里已有答案），
  // 但 kb 模式仍会查知识库；retrieve 模式才真正联网。
  const skipWeb = triagePlan.mode === 'retrieve' ? false : true;

  // 纯算术：直接给结果。这条路不碰模型也不碰检索，答案确定、零延迟。
  if (triagePlan.mode === 'compute') {
    const answer = triagePlan.answer || '';
    try {
      // 走 saveAssistant 而不是 conv.append：重新提问时需要覆盖原回答，
      // 直接 append 会变成追加一条新消息，原回答还在（前端也会显示成两条）
      saveAssistant({ content: answer, model: null, sources: null });
    } catch (e) {
      console.error('[conv] 保存计算结果失败:', e.message);
    }
    ensureSSE(res);
    res.write(`data: ${JSON.stringify({ type: 'meta', source: 'compute', ...streamMeta })}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        type: 'web',
        used: false,
        skipped: true,
        reason: '纯算术，直接计算',
      })}\n\n`
    );
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // 知识库检索与联网检索并行：两者互不依赖，串行会白白多等一次网络往返
  let retrieved = [];
  let ragUsed = false;
  // 知识库范围：off=不检索；all=整个知识库；pick=指定若干文档（null 表示不做文档过滤）
  let kbIdsToUse = null;
  let useKb = kbActive;
  if (kbMode === 'pick') {
    kbIdsToUse = Array.isArray(kbIds) ? kbIds.filter(Boolean) : [];
  } else if (kbMode === 'all') {
    kbIdsToUse = null;
  } else if (kbId) {
    kbIdsToUse = [kbId];
  } else if (Array.isArray(kbIds)) {
    kbIdsToUse = kbIds.filter(Boolean);
  }
  // 澄清收敛：用户已从知识库选项里挑定一篇，检索只锁这篇，避免又被别的文档干扰
  if (convergeKbId) {
    useKb = true;
    kbIdsToUse = [convergeKbId];
  }
  // 纯算术：知识库也用不上（用户问的是算式，不是文档里的内容）
  if (triagePlan.mode === 'compute') {
    useKb = false;
    kbIdsToUse = null;
  }

  const useRerank = cfg.load().rerank !== false;
  const [kbOut, webOut] = await Promise.all([
    useKb
      ? kb
          .retrieve(query, { kbIds: kbIdsToUse, rerank: useRerank })
          .catch((e) => {
            console.error('RAG 检索失败:', e.message);
            return [];
          })
      : Promise.resolve(null),
    webOn && !skipWeb
      ? websearch
          .searchVariants(query, {
            // 时效问题用多个检索词并发召回：单词检索常常只拿到几个月前的旧闻，
            // 云端模型走的就是这条链路，不升级的话换成什么模型都会照着旧资料答。
            limit: Math.max(8, webLimit),
            // 这条链路自己会在下面 enrich 前 3 条正文，检索层不重复抓
            enrichTop: 0,
            // 带上前面几轮对话：像「年度总决赛的」这种半截问句，
            // 要靠上文里的实体（LGD / KPL）补全检索词，否则只能搜出一堆泛结果
            history: messages.slice(0, -1).slice(-6),
            // 追问时用被追问的话题做锚点：「它的优势是什么」得搜「向量数据库 优势」
            anchor: followTopic,
          })
          .catch((e) => ({
            ok: false,
            engine: 'none',
            items: [],
            error: e.message,
          }))
      : Promise.resolve(null),
  ]);
  if (kbOut) {
    retrieved = kbOut;
    ragUsed = retrieved.length > 0;
    // 引用编号：附件在前，知识库从「附件数 + 1」开始
    citations = kb.toCitations(retrieved).map((c) => ({ ...c, n: c.n + attachDocs.length }));
  }

  // 知识库已启用但「检索不到相关内容」：相关性不足的片段一律不参与作答，
  // 否则会把无关段落塞给模型、诱导它硬凑答案。
  // 注意：向量检索总会返回最近的若干块，所以必须按「相关性得分」判定，而非只看命中条数。
  const relThreshold = typeof cfg.load().ragThreshold === 'number' ? cfg.load().ragThreshold : 0.4;
  const bestRel = retrieved.length
    ? Math.max(
        ...retrieved.map((h) => (typeof h.rerankScore === 'number' ? h.rerankScore / 10 : Number(h.score) || 0))
      )
    : 0;
  const kbNoHit = useKb && (retrieved.length === 0 || bestRel < relThreshold);
  if (kbNoHit) {
    retrieved = [];
    citations = [];
    ragUsed = false;
  }

  // 联网检索结果
  const webRes = webOut || null;
  const webItems = webRes && webRes.ok ? webRes.items.slice(0, 8) : [];
  let webUsed = webOn && webItems.length > 0;
  let webFailNote = '';
  // 'incoherent'：搜到了，但结果主题互不相干（问得太宽泛），不能当资料
  let webFailKind = '';
  if (webOn && !webUsed) {
    webFailNote = (webRes && webRes.error) || '未检索到相关网页';
    webFailKind = (webRes && webRes.reason) || 'none';
  }

  // 「澄清模式」：查询本身模糊（如「年度总决赛的」），但检索到的内容横跨多个主题。
  // 这时不硬答、也不空回绝，而是把候选主题交给模型，让它反问用户到底想问哪一个。
  // 触发来源有两种，二者都只在「没有更可靠的单一上下文」时进入：
  //   ① 联网检索结果主题互不相干（webRes.clarify）；
  //   ② 知识库命中多份无关文档、且问法模糊（kbCoherent 判为分散）。
  const kbClarify = useKb && ragUsed && websearch.isVagueQuery(query) && !kb.isCoherent(retrieved);
  const webClarify = webOn && webRes && !!webRes.clarify;
  const clarifyMode =
    (kbClarify || webClarify) && attachDocs.length === 0 && attachImgs.length === 0 && !webUsed;
  // 同一方向的多条网页先合并成一个选项，再交给模型概括与前端做胶囊
  const clarifyCands = [
    ...(webClarify && Array.isArray(webRes.candidates)
      ? clusterCands(webRes.candidates, webRes.query || query)
      : []),
    ...(kbClarify
      ? kb.docsForClarify(retrieved).map((c) => ({
          ...c,
          key: String(c.title || '').replace(/\.[A-Za-z0-9]{2,5}$/, '').trim(),
        }))
      : []),
  ].slice(0, 5);

  // 进入澄清后，绝不把「分散的命中片段」当资料喂给模型，否则它仍可能锚定到其中一条乱答；
  // 只保留候选主题清单（见 clarifyCtx），让模型专注反问。
  if (clarifyMode) {
    retrieved = [];
    citations = [];
    ragUsed = false;
    webUsed = false;
  }

  // 联网状态随回答一起告知前端（回答上方会显示「已联网检索」、结果条数与实际检索词）。
  // 放在这里而不是后面，是为了让「检索不到/不相关」的提示也能带上这个状态条。
  const webFrame = skipWeb
    ? // 免联网：但知识库已启用且真正命中了资料时，要明确告诉用户「基于知识库回答」，
      // 而不是误导成「通用常识问题」——那样会让用户以为没用他的资料、答案是模型瞎编的。
      kbActive && ragUsed
      ? {
          type: 'web',
          used: false,
          skipped: true,
          kbGrounded: true,
          reason: '已基于本地知识库回答',
        }
      : {
          type: 'web',
          used: false,
          skipped: true,
          reason: triagePlan.reason,
        }
    : clarifyMode
    ? {
        type: 'web',
        used: true,
        clarify: true,
        engine: webRes ? webRes.engine : 'kb',
        count: clarifyCands.length,
        // 实际送去搜索引擎的词（可能经过上下文补全），让用户看得见「搜的是什么」
        query: webRes ? webRes.query : query,
        vague: true,
        ms: webRes ? webRes.ms : 0,
        // 可点选的方向：点一下直接收敛，用户不用再打字
        picks: buildPicks(clarifyCands),
      }
    : webUsed
    ? {
        type: 'web',
        used: true,
        engine: webRes.engine,
        count: webItems.length,
        // 实际送去搜索引擎的词（可能经过上下文补全），让用户看得见「搜的是什么」
        query: webRes.query,
        queries: webRes.queries || null,
        rewritten: !!webRes.rewritten,
        vague: !!webRes.vague,
        ms: webRes.ms,
      }
    : webOn
    ? {
        type: 'web',
        used: false,
        error: webFailNote,
        kind: webFailKind,
        query: (webRes && webRes.query) || '',
      }
    : null;
  if (webFrame) {
    webMeta = webFrame.used
      ? {
          used: true,
          engine: webFrame.engine,
          count: webFrame.count,
          query: webFrame.query,
          ms: webFrame.ms,
          clarify: !!webFrame.clarify,
          // 候选项一起落库：刷新后还能看到当时给出的可点方向
          ...(Array.isArray(webFrame.picks) && webFrame.picks.length ? { picks: webFrame.picks } : {}),
        }
      : {
          // 免检索（含知识库已作答）也要落库，刷新后状态条才能正确还原
          used: false,
          skipped: true,
          kbGrounded: !!webFrame.kbGrounded,
          reason: webFrame.reason || null,
        };
  }

  // ---------- MCP 工具：自动规划与调用 ----------
  // 放在「是否有上下文」判定之前：工具结果本身就是有效上下文。
  // 工具失败不阻断回答，仅作为附带说明交给模型。
  let toolCtx = '';
  if (!clarifyMode && eff.toolsAuto !== false && mcp.hasEnabledServers({ allowNetwork: webOn })) {
    try {
      const st0 = await ollama.status();
      // 寒暄类消息不值得多跑一次「工具规划」模型调用（省几秒延迟）
      const trivial = /^(你好|您好|hi|hello|在吗|谢谢|多谢|好的|ok|嗯+|哈+|早安|晚安|收到)[\s!！。.~～,，?？]*$/i.test(String(query || '').trim());
      if (st0.up && !trivial) {
        // 联网关闭时把「联网型」服务整批摘掉：开关要真的管住工具的出网能力
        const agg = await mcp.listAllTools({ allowNetwork: webOn });
        if (agg.skipped && agg.skipped.length) {
          sseWrite(res, {
            type: 'tool', phase: 'skipped',
            title: `联网已关闭，已停用 ${agg.skipped.length} 个联网型工具服务：${agg.skipped.map((s) => s.name).join('、')}`,
          });
        }
        const tools = agg.tools || [];
        if (tools.length) {
          const prior = [];
          const used = [];
          // 规划要跑一次模型（十几秒），先把「正在判断」告诉前端，别让用户以为没动静
          sseWrite(res, { type: 'tool', phase: 'planning', title: '正在判断是否需要调用工具' });
          for (let step = 0; step < 2; step++) {
            if (clientGone) break;
            const plan = await planToolUse({ query, messages, tools, prior, model, webOk: webUsed });
            if (!plan || !plan.tool) break;
            const target = tools.find((t) => t.key === plan.tool);
            if (!target) {
              console.warn('[mcp] 模型给出的工具名不存在:', plan.tool);
              break;
            }
            // 主题门控：小模型「凑工具」靠不住，光靠提示词约束不够（见 toolDomainMismatch 注释）
            if (toolDomainMismatch(query, target)) {
              console.warn('[mcp] 工具主题与问题无关，已跳过:', target.key, '| 问题:', String(query).slice(0, 40));
              break;
            }
            // 同一工具成功调用过一次就够了：模型常给微调的坐标再要一遍，白等一轮
            if (used.some((u) => u.key === target.key && u.ok)) break;
            // 同一工具 + 同参数连续重复，视为空转，停止
            const sig = target.key + JSON.stringify(plan.arguments || {});
            if (prior.length && prior[prior.length - 1].sig === sig) break;
            const callArgs = plan.arguments || {};
            sseWrite(res, {
              type: 'tool', phase: 'call',
              server: target.serverName || '', tool: target.name, title: target.title || target.name,
              arguments: callArgs,
            });
            const r = await mcp.callTool(target.key, callArgs, { allowNetwork: webOn });
            const rec = {
              key: target.key,
              server: r.serverName || target.serverName,
              tool: target.name,
              title: target.title || target.name,
              arguments: callArgs,
              ok: !!(r.ok && !r.isError),
              isError: !!r.isError,
              preview: String(r.text || '').slice(0, 400),
              text: String(r.text || ''),
            };
            used.push(rec);
            sseWrite(res, {
              type: 'tool', phase: 'result',
              server: rec.server, tool: rec.tool, ok: rec.ok, preview: rec.preview,
            });
            prior.push({ sig, text: r.text });
            if (r.isError) break;
          }
          if (used.length) {
            toolResults = used;
            toolCtx = buildToolContext(used);
          }
        }
      }
    } catch (e) {
      console.error('[mcp] 自动工具调用失败:', e.message);
    }
  }
  // 工具结果已拿到、模型还在组织答案（本地模型可能跑几十秒），先给个明确进度
  if (toolResults.length) {
    sseWrite(res, {
      type: 'tool', phase: 'organizing',
      title: `已获取 ${toolResults.length} 项工具结果，正在整理回答`,
    });
  }

  // 知识库和联网都没拿到可用内容、也没带附件：仍然不编造，直接把「查过但没查到」说清楚
  const attachCount = attachDocs.length;
  const anyContext = ragUsed || webUsed || attachCount > 0 || attachImgs.length > 0 || toolResults.length > 0;
  // 一轮下来什么外部依据都没有。
  // 这有两种截然不同的下场，别混为一谈：
  //   问题本就需要外部事实（时效性 / 具体实体）→ 查不到就该如实说查不到，不许编
  //   问题本就是常识（分诊判为无需检索）        → 模型自己的知识就够，照常作答
  const noContext = !anyContext;
  if (noContext && (useKb || webOn) && !clarifyMode && !skipWeb) {
    const why = [];
    if (useKb) {
      why.push(
        retrieved.length === 0 && !kbOut
          ? '当前知识库（或所选文档）中没有任何可检索的内容'
          : '当前知识库（或所选文档）中检索到的内容与您的问题相关性不足'
      );
    }
    if (webOn) why.push(`联网检索也没有找到可用结果${webFailNote ? `（${webFailNote}）` : ''}`);
    else if (webWanted) why.push('联网检索被「离线优先」禁用');
    else why.push('联网检索当前是关闭的');
    const notice = (() => {
      // 检索词太宽泛、结果主题互不相干：直接说清楚，不要用无关网页拼答案
      if (webFailKind === 'incoherent') {
        const qShown = (webRes && webRes.query) || query;
        return (
          `抱歉，这个问题我暂时没法给出可靠答案。\n\n` +
          `我按「${qShown}」去联网检索了，但${webFailNote}，说明这个问法还缺少能定位主题的关键信息。` +
          `我没有拿这些不相关的网页去拼一个答案，避免给你错的信息。\n\n` +
          `补充一点线索我就能准确查到：\n` +
          `• 具体对象：赛事 / 战队 / 产品 / 文档的完整名称；\n` +
          `• 时间范围：例如「2026 赛季」「最近的」；\n` +
          `• 想看的角度：赛程、战绩、门票、规则，还是新闻报道。\n\n` +
          `例如：「2026 KPL 年度总决赛 杭州LGD.NBW 的战绩」比「年度总决赛的」更容易搜到结果。`
        );
      }
      return (
        `抱歉，${why.join('，')}，因此无法基于资料作答，我也不会凭空编造回答。\n\n` +
        '你可以尝试：\n' +
        '• 调整或简化问题中的关键词；\n' +
        (useKb ? '• 确认相关文档已成功导入并在知识库中完成索引；\n' : '') +
        (useKb ? '• 若文档是扫描件 PDF（无文本层），请先做 OCR 提取文本；\n' : '') +
        (webOn
          ? '• 换个更具体的问法，或稍后再试（搜索引擎可能暂时限流）。'
          : '• 打开问答页的「联网」开关，让我去互联网上查一下。')
      );
    })();
    try {
      // 未命中提示不是模型生成，model 存 null，避免历史里显示成“模型名”
      saveAssistant({ content: notice, model: null, sources: null });
    } catch (e) {
      console.error('[conv] 保存无命中提示失败:', e.message);
    }
    ensureSSE(res);
    // 不带 model 字段：前端据此不改动模型标签
    res.write(
      `data: ${JSON.stringify({
        type: 'meta',
        source: webFailKind === 'incoherent' ? 'web-incoherent' : 'kb-nohit',
        ...streamMeta,
      })}\n\n`
    );
    // 把「检索了什么词、为什么不相关」也告诉前端，避免用户以为随便搜了几条就作答了
    if (webFrame) res.write(`data: ${JSON.stringify(webFrame)}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: notice } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  // 检索期间用户可能已经点了「停止」，别再往下走模型
  if (clientGone) {
    try { res.end(); } catch (_) {}
    return;
  }

  // 联网结果是主要依据时，抓取前几条网页正文，让模型有足够细节可引用
  if (webUsed && !ragUsed) {
    try {
      await websearch.enrich(webItems, { top: 3, max: 1500, timeout: 4000 });
    } catch (e) {
      console.error('[web] 正文抓取失败:', e.message);
    }
  }

  // 引用编号：附件 → 知识库 → 网页，正文里的 [n] 与来源卡片一一对应
  const attachCites = attachToCitations(attachDocs);
  const kbCount = citations.length;
  const webStart = attachCount + kbCount + 1;
  const webCites = webUsed ? webToCitations(webItems, webStart) : [];
  const attachCtx = attachCount ? buildAttachContext(attachDocs, 1) : '';
  const kbCtx = ragUsed ? kb.buildContext(retrieved, attachCount + 1) : '';
  const webCtx = webUsed ? buildWebContext(webItems, webStart, webRes.fetchedAt, webRes.query, webRes.vague, webRes.freshness, webRes.queries) : '';
  const clarifyCtx = clarifyMode ? buildClarifyContext(clarifyCands, webRes ? webRes.query : query) : '';
  // 追问上下文单独成段，不混进【资料】：它是「上一条回答」而不是检索到的资料，
  // 混进去会让模型误以为要按引用编号作答。
  const followCtx = followTarget ? String(followTarget.content || '').trim().slice(0, 2000) : '';
  const followBlock = followCtx
    ? `【用户正在追问你上面这条回答】\n${followCtx}\n\n（用户是在就这条回答继续提问，请结合它作答；「它 / 这个 / 上面说的 / 你刚才提到的」等指代都指这条回答。）`
    : '';
  // 工具已经拿到实时数据：联网摘要不再参与作答、也不计为来源。
  // 两路信息并存时模型容易被网页快照带偏，而且上下文翻倍会明显拖慢本地模型。
  const toolAuthoritative = toolResults.some((r) => r.ok);
  const useWebCtx = webUsed && !toolAuthoritative;
  if (toolAuthoritative && webFrame && webFrame.used) {
    const why = '已通过工具获取实时数据，本轮不再采用联网结果';
    webFrame.used = false;
    webFrame.skipped = true;
    webFrame.count = 0;
    webFrame.reason = why;
    if (webMeta) {
      webMeta.used = false;
      webMeta.skipped = true;
      webMeta.reason = why;
    }
  }

  // 澄清模式下把分散的命中片段全部剔除，只留候选主题清单，避免模型锚定到无关内容
  const contextText = [
    convergePrompt ? `【说明】${convergePrompt}` : '',
    attachCtx,
    clarifyMode ? '' : kbCtx,
    // 工具结果是实时、结构化的，排在联网摘要之前，避免被网页快照带偏
    toolCtx,
    clarifyMode || !useWebCtx ? '' : webCtx,
    clarifyCtx,
  ].filter(Boolean).join('\n\n');
  const ctxUsed = !!contextText;
  citations = attachCites.concat(citations, useWebCtx ? webCites : []);

  const st = await ollama.status();
  const config = cfg.load();

  /*
   * 模型选择解析。三种情况：
   *   选了云端条目 → 云端优先，失败再回落本地（用户明确点了云端，不能又悄悄走本地就当没选）
   *   选了本地模型 → 用它，云端仍作兜底（与改造前一致）
   *   没选（空/非法）→ 用配置里的默认选择，再不行就是原来的「本地优先」
   */
  const wantRef = cfg.normModelRef(modelRef) || eff.chatModel || '';
  let cloudProfileId = '';
  let preferCloud = false;
  let localModel = model;
  if (wantRef.startsWith('cloud:')) {
    cloudProfileId = wantRef.slice(6);
    preferCloud = true;
  } else if (wantRef.startsWith('local:')) {
    localModel = wantRef.slice(6);
  }
  // 选了云端但那条配置已失效（被删 / 关掉 / 没 key）：说明白，并回落到自动
  let cloudPickNote = '';
  if (preferCloud && !cloud.usable(cloudProfileId)) {
    const p = cloud.findProfile(cloudProfileId);
    cloudPickNote = p
      ? `云端模型「${p.name}」当前不可用（${!p.baseUrl ? '缺少 Base URL' : !p.apiKey ? '缺少 API Key' : '已停用'}），本轮改用本地模型`
      : '所选云端模型已不存在，本轮改用本地模型';
    preferCloud = false;
    cloudProfileId = '';
  }

  const chosen = st.up ? await ollama.pickChatModel(localModel) : null;

  // 图片交给模型看的前提是它真支持视觉；不支持就如实说，而不是假装看了
  let visionOk = false;
  if (attachImgs.length) {
    if (preferCloud) visionOk = true; // 云端按多模态能力尝试
    else if (chosen) visionOk = await ollama.hasVision(chosen);
    else if (!eff.cloudBlocked && cloud.usable()) visionOk = true;
  }
  const imgB64 = visionOk ? attachImgs.map((m) => attach.imageBase64(m.id)).filter(Boolean) : [];
  const imgDataUrls = visionOk ? attachImgs.map((m) => attach.dataUrl(m.id)).filter(Boolean) : [];

  // 附件状态随回答告知前端（回答上方显示「已附加 N 张图片 / M 个文件」）
  const attachFrame =
    attachCount || attachImgs.length
      ? {
          type: 'attach',
          docs: attachDocs.map((m) => ({ name: m.name, ext: m.ext, chars: m.chars || 0 })),
          images: attachImgs.map((m) => ({ name: m.name, url: `/api/chat/attach/${m.id}/raw` })),
          vision: attachImgs.length ? visionOk : null,
          note:
            attachImgs.length && !visionOk
              ? `当前模型${chosen ? `「${chosen}」` : ''}不支持读取图片，图片未参与作答`
              : '',
        }
      : null;

  const prelude = [
    citations.length ? { type: 'citations', items: citations } : null,
    attachFrame,
    webFrame,
  ].filter(Boolean);

  // 只有图片、当前模型又看不了图：直接说明，别让模型瞎猜
  if (attachImgs.length && !visionOk && !ctxUsed) {
    const notice =
      `当前使用的模型${chosen ? `「${chosen}」` : ''}不支持图片理解，读不出你上传的图片，我也不会凭空猜测图片内容。\n\n` +
      '你可以：\n' +
      '• 到「模型管理」切换到多模态模型（如 gemma3、qwen2.5vl、llava、minicpm-v）；\n' +
      '• 或把图片里的关键信息用文字描述一下，我基于文字作答。';
    try {
      saveAssistant({ content: notice, model: null, sources: null });
    } catch (e) {
      console.error('[conv] 保存图片不可读提示失败:', e.message);
    }
    ensureSSE(res);
    res.write(`data: ${JSON.stringify({ type: 'meta', source: 'vision-unsupported', ...streamMeta })}\n\n`);
    if (attachFrame) res.write(`data: ${JSON.stringify(attachFrame)}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: notice } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  /*
   * 用本地模型作答。抽成函数是为了让「本地优先」和「云端失败回落」两处复用同一段逻辑：
   * 之前只写了一处，选了云端后一旦云端挂掉就直接掉到检索模式，用户会莫名其妙拿到一段模板话术。
   * 返回 true 表示这一轮已经处理完（正文已写完或用户已中断），false 表示可以继续往下走。
   */
  async function serveLocalModel() {
    if (!st.up || !chosen) return false;
    const baseSys =
      '你是「灵犀智能助手」，一款本地优先（数据不出本机）的 AI 桌面应用。' +
      '你具备的能力仅有：智能问答（可结合用户导入的知识库、上传的附件图片与联网搜索结果作答并标注来源）、文档生成（Word/PPT/Excel）、知识库管理（上传与检索）、模型管理（本地 Ollama 模型）、系统设置。' +
      '回答简洁、准确、用中文；不要声称具备上述以外的功能（例如日程安排、控制硬件设备），不确定时如实说明。' +
      '回答区是纯文本渲染，不要使用 Markdown 标记（如 ** 加粗、# 标题、表格）。' +
      '只在确实有多个并列要点时才用「1. 2. 3.」分点；如果答案就是一句话、一个数字或一个结论，直接给出，不要为了排版硬套编号。' +
      personaSuffix();
    // 只有工具结果、没有文档/网页/附件时不要套「引用 [n]」那套规则，否则模型会给工具数据瞎编号
    const onlyToolsCtx = toolResults.length > 0 && !ragUsed && !useWebCtx && attachCount === 0 && imgB64.length === 0;
    const rules = onlyToolsCtx ? '' : relRules({
      ragUsed,
      // 工具结果已定论时联网摘要不参与作答，别在提示词里再宣称「有网页资料」
      webUsed: useWebCtx,
      attachUsed: attachCount > 0,
      imageUsed: imgB64.length > 0,
      clarify: clarifyMode,
      clarifyCands,
    });
    const sys = [
      baseSys,
      // 图片也算「有上下文」：没有资料段时也要保留「图片已随消息给你」的规则
      ctxUsed || imgB64.length ? rules : '',
      toolResults.length
        ? '本轮已调用外部工具，工具返回的内容是权威事实，请优先据此作答，不要编造工具未返回的信息，也不要声称调用了其它工具。' +
          '工具数据不要加 [1] 这类引用序号（那是给文档/网页来源用的），直接陈述即可。'
        : '',
      followBlock,
      ctxUsed ? '\n\n【资料】\n' + contextText : '',
      // 手上没有任何外部依据：让模型用自己的知识直接答，
      // 别学「查不到资料」的口气——那会让常识问题莫名其妙地变成拒答。
      noContext
        ? '本轮问题属于可以直接回答的常识性问题，系统已判定无需检索资料。' +
          '请依据你自身的知识直接给出准确、简洁的回答，不要提及「未检索」「查不到资料」「根据资料」等说法，' +
          '也不要在答案里添加引用编号或来源列表。'
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    try {
      await ollama.streamToSSE(
        {
          model: chosen,
          messages: [{ role: 'system', content: sys }, ...withImages(messages, imgB64)],
          options: {
            num_predict: 700,
            // 有资料时降温度：0.6 是闲聊/创作的手感，但事实型问答上它会让 4B 模型
            // 把摘要里的日期「说圆」（补出原文没有的时分）。资料在场就按检索场景处理。
            temperature: ctxUsed ? 0.3 : 0.6,
            num_ctx: 4096,
          },
          meta: { ...streamMeta },
          prelude,
          onDone: persist,
          signal: ac.signal,
        },
        res
      );
      return true;
    } catch (e) {
      // 用户主动停止导致的失败：不算降级原因，直接收尾
      if (clientGone || ac.signal.aborted) {
        try { res.end(); } catch (_) {}
        return true;
      }
      console.error('[chat] 本地模型失败，尝试降级:', e.message);
      return false;
    }
  }

  // 1) 本地模型优先；用户明确选了云端模型时跳过这一步，先走云端
  if (!preferCloud && (await serveLocalModel())) return;

  // 2) 云端：用户指定了条目就用那一条，否则用主模型
  const cloudBlocked = eff.cloudBlocked;
  let cloudNote = ''; // 云端为什么没参与回答（要如实告诉用户，否则开关看起来「没反应」）
  if (!cloudBlocked && !keyInvalid && cloud.usable(cloudProfileId || undefined)) {
    try {
      let finalMessages = messages.slice();
      if (ctxUsed || attachCount || imgDataUrls.length || followBlock || noContext) {
        finalMessages = [
          {
            role: 'system',
            content: [
              baseSysForCloud(),
              ctxUsed
                ? relRules({ ragUsed, webUsed, attachUsed: attachCount > 0, imageUsed: imgDataUrls.length > 0, webVague: !!(webRes && webRes.vague), clarify: clarifyMode, clarifyCands })
                : '',
              followBlock,
              ctxUsed ? '\n\n【资料】\n' + contextText : '',
              noContext
                ? '本轮问题属于可以直接回答的常识性问题，系统已判定无需检索资料。' +
                  '请依据你自身的知识直接给出准确、简洁的回答，不要提及「未检索」「查不到资料」「根据资料」等说法，' +
                  '也不要在答案里添加引用编号或来源列表。'
                : '',
            ]
              .filter(Boolean)
              .join('\n'),
          },
          ...messages,
        ];
      }
      finalMessages = toOpenAIParts(finalMessages, imgDataUrls);
      // 云端模型的 name 必须用「这条配置里的模型名」，不能用本地模型名：
      // 之前把 body.model（如 gemma3:4b）原样发给云端，多数服务商会直接 400
      const cloudResolved = cloud.resolve(cloudProfileId || undefined);
      const upstream = await cloud.chatStream({
        profileId: cloudProfileId || undefined,
        model: cloudResolved.model,
        messages: finalMessages,
        signal: ac.signal,
      });
      if (upstream.ok) {
        ensureSSE(res);
        res.write(`data: ${JSON.stringify({ type: 'meta', source: 'cloud', ...streamMeta })}\n\n`);
        for (const frame of prelude) res.write(`data: ${JSON.stringify(frame)}\n\n`);
        // 边转发边累积正文，结束后归档到会话
        const reader = upstream.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let content = '';
        let stopped = false;
        while (true) {
          if (ac.signal.aborted) {
            stopped = true;
            try { await reader.cancel(); } catch (_) {}
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const d = JSON.parse(payload)?.choices?.[0]?.delta?.content;
              if (d) content += d;
            } catch (_) {}
          }
          if (!res.destroyed && !res.writableEnded) res.write(chunk);
        }
        persist({ content, model: cloudResolved.model || 'cloud', stopped });
        if (!res.destroyed && !res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          try { res.end(); } catch (_) {}
        }
        return;
      }
    } catch (e) {
      if (clientGone || ac.signal.aborted) {
        try { res.end(); } catch (_) {}
        return;
      }
      // 仅鉴权错误才标记为“密钥不可用”，网络波动不永久禁用云端
      if (/401|403/.test(e.message)) {
        keyInvalid = true;
        keystate.set(true);
      }
      const rawMsg = String(e.message || '');
      const code = (rawMsg.match(/云端\s*(\d{3})/) || [])[1];
      cloudNote = code
        ? /401|403/.test(code)
          ? `云端 ${code}（API Key 无效或无权限）`
          : `云端 ${code}（调用被拒绝）`
        : '云端调用失败：' + rawMsg.replace(/\s+/g, ' ').slice(0, 60);
      console.error('[chat] 云端失败:', e.message);
    }
  }

  // 2.5) 用户明确选了云端，但云端没成：回落本地模型，别直接掉到检索模式
  if (preferCloud && !clientGone && !ac.signal.aborted) {
    if (await serveLocalModel()) return;
  }

  // 3) 最终降级：本地检索式回答
  // 把「云端为什么没用」说清楚，避免用户以为开关无效
  if (!cloudNote) {
    if (cloudPickNote) {
      cloudNote = cloudPickNote;
    } else if (cloudBlocked) {
      cloudNote = eff.cloudBlockReason === 'offline' ? '已开启离线优先，云端不参与' : '云端 API 未启用';
    } else if (keyInvalid) {
      cloudNote = '云端密钥无效，已跳过';
    } else if (!cloud.usable()) {
      cloudNote = '云端配置不完整，已跳过';
    }
  }
  const noteText = cloudNote ? `[本地检索模式 · ${cloudNote}] ` : null;
  // 降级为检索式回答时，附件与网页结果也一并摘录，避免东西都传了却白查一趟
  const fallbackHits = attachDocs
    .map((m) => ({
      docName: m.name,
      text: String(m.text || '').replace(/\s+/g, ' ').slice(0, 400),
      loc: `${String(m.ext || '').toUpperCase()} 附件`,
      score: 0.9,
      attach: true,
    }))
    .concat(
      retrieved,
      webItems.map((it) => ({
        docName: it.title,
        text: String(it.content || it.snippet || '').replace(/\s+/g, ' ').slice(0, 400),
        loc: it.site || '联网结果',
        score: 0.5,
        web: true,
      }))
    );
  return local.streamAnswer(res, {
    query,
    retrieved: fallbackHits,
    ragUsed: ragUsed || webUsed || attachCount > 0,
    // 手上没有外部依据时不要走「检索片段摘录」那套话术：没有资料可摘，
    // 直说当前没有可用模型，比编一段不存在的资料要诚实
    direct: noContext,
    meta: { ...streamMeta },
    citations,
    prelude: prelude.filter((f) => f.type !== 'citations'),
    onDone: persist,
    noteText,
    signal: ac.signal,
  });
});

// ---------- 追问建议（类豆包「猜你想问」） ----------
// 在主回答流结束后由前端异步调用：根据本轮对话推测用户接下来最想问/想做的事，
// 返回 3 条可点的短句，降低「接下来该问什么」的思考成本。
// 用本机模型非流式生成（短输出），失败（模型离线等）就返回空数组，前端不显示。
function parseSuggestions(text) {
  if (!text) return [];
  let s = String(text).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const tryArr = (cand) => {
    try {
      const arr = JSON.parse(cand);
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean).slice(0, 4);
    } catch (_) {}
    return null;
  };
  let r = tryArr(s);
  if (r) return r;
  const m = s.match(/\[[\s\S]*?\]/);
  if (m) { r = tryArr(m[0]); if (r) return r; }
  // 退路：按行取，去掉序号 / 引号 / 标点
  return s.split(/\n+/)
    .map((l) => l.replace(/^[\s\d.、)）\-–—]*["'「【(（]?/, '').replace(/["'」】)）]?[\s。.]*$/, '').trim())
    .filter(Boolean)
    .slice(0, 4);
}

app.post('/api/suggest', async (req, res) => {
  const { messages, modelRef } = req.body || {};
  // 允许只有 1 条：前端在回答还在生成时就并行来要推荐，此时上下文里只有当前这一问
  if (!Array.isArray(messages) || messages.length < 1) return res.json({ suggestions: [] });
  // 前端在发 /api/chat 的同时就并行来要推荐，所以这里也要过同一道预检：
  // 被拦截的问题不该再消耗一次模型调用去生成追问建议。
  const lastAsk = [...messages].reverse().find((m) => m && m.role === 'user');
  if (safety.screenInput(String((lastAsk && lastAsk.content) || '')).blocked) {
    return res.json({ suggestions: [] });
  }
  const sys = [
    '你是「灵犀」智能助手的追问推荐模块。根据下面的对话，推测用户接下来最可能想问的问题、或想让你帮忙做的事。',
    '要求：',
    '1. 输出恰好 3 条，按可能性从高到低排列。',
    '2. 每条不超过 18 个字，口语化、具体、可执行，像用户在输入框里会直接打出来的短句。',
    '3. 不要重复用户已经问过的内容；要有延伸性（下一步操作、相关任务、深入某个细节、换个角度）。',
    '4. 不写任何解释；只返回一个 JSON 字符串数组，例如 ["明天还会下雨吗","把天气整理成周末出行建议","查北京未来一周气温"]。',
    '5. 【关键】只针对对话中「最后一条用户问题」生成追问；更早的对话只是背景，绝不能作为追问的依据。',
    '   若最后一条用户问题没有对应有效回答（例如回答失败/出错），就以该问题本身为核心生成延伸追问，不要去追问更早的话题。',
  ].join('\n');
  /*
   * 锚定到「最后一条用户问题」：只取它及其之后的内容作为当前轮上下文，
   * 丢弃更早的历史。否则当上一段是有实质内容的问答、而当前问题回答失败时，
   * 模型会回锚到上题，生成一堆与上题相关的推荐（用户已多次反馈）。
   * 找不到最后一条用户消息时（理论不会），回退到末尾 8 条，保证不空。
   */
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') { lastUserIdx = i; break; }
  }
  const windowMsgs = lastUserIdx >= 0 ? messages.slice(lastUserIdx) : messages.slice(-8);
  const recent = windowMsgs.map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 400) }));
  const ask = [
    { role: 'system', content: sys },
    { role: 'user', content: '对话记录：\n' + JSON.stringify(recent) + '\n\n请返回 3 条追问建议的 JSON 数组。' },
  ];
  /*
   * 追问建议只是 3 条短句，绝不能为了它去等 gemma3:4b 这类 30 秒级大模型
   * （exe 默认模型就是它，历史上表现为「推荐问题一直不出现」）。
   * 有云端密钥就云端优先（快、能稳定吐 JSON 数组），本地只作兜底，两路都加硬超时。
   */
  const ref = String(modelRef || cfg.effective().chatModel || '');
  const cloudId = ref.startsWith('cloud:') && cloud.usable(ref.slice(6))
    ? ref.slice(6)
    : (cloud.hasKey() ? (cloud.listPublic().find((p) => p.usable) || {}).id : '');
  const askCloud = async () => (await withTimeout(
    cloud.chatOnce({ messages: ask, temperature: 0.7, maxTokens: 220, timeout: 12000, profileId: cloudId }),
    14000
  )).content;
  const askLocal = async () => (await withTimeout(
    ollama.chat({ messages: ask, options: { temperature: 0.7, num_predict: 220 } }),
    14000
  )).content;

  let text = '';
  for (const fn of (cloudId ? [askCloud, askLocal] : [askLocal])) {
    try {
      text = await fn();
      if (text && String(text).trim()) break;
    } catch (_) { /* 这一路失败/超时就换下一路 */ }
  }

  const question = lastUserIdx >= 0 ? String(messages[lastUserIdx].content || '') : '';
  res.json({ suggestions: fillSuggestions(parseSuggestions(text), question) });

  // Promise.race 硬超时：慢模型不能把推荐接口拖到几十秒
  function withTimeout(p, ms) {
    let t;
    return Promise.race([
      Promise.resolve(p).finally(() => clearTimeout(t)),
      new Promise((_, rej) => { t = setTimeout(() => rej(new Error('suggest timeout')), ms); }),
    ]);
  }
  // 模型只吐 1~2 条、超时或输出不合 JSON 时补齐到 3 条：
  // 界面上永远有可点的追问胶囊，而不是一片空白。
  function fillSuggestions(base, q0) {
    const out = (Array.isArray(base) ? base : []).filter(Boolean).slice(0, 3);
    const q = String(q0 || '').replace(/[？?。！!，,、]/g, '').trim().slice(0, 8);
    const presets = [
      q ? `关于${q}还有哪些规定` : '再展开讲讲',
      q ? `帮我整理${q}的要点` : '帮我整理成要点',
      '还有哪些需要注意的',
    ];
    const key = (s) => String(s).replace(/[\s，,。？?！!]/g, '');
    const seen = new Set(out.map(key));
    for (const p of presets) {
      if (out.length >= 3) break;
      if (seen.has(key(p))) continue;
      seen.add(key(p));
      out.push(p);
    }
    return out.slice(0, 3);
  }
});

// ---------- 对话历史 ----------
app.get('/api/conv', (req, res) => {
  res.json({ list: conv.list(), stats: conv.stats() });
});

app.get('/api/conv/latest', (req, res) => {
  const c = conv.latest();
  res.json({ conversation: c || null });
});

app.post('/api/conv', (req, res) => {
  const body = req.body || {};
  const c = conv.create(body.title, body.projectId);
  res.json({ conversation: c });
});

// 单条会话导出 Markdown：给一份能直接归档/贴进文档的纯文本
app.get('/api/conv/:id/export', (req, res) => {
  const c = conv.get(req.params.id);
  if (!c) return res.status(404).json({ error: '会话不存在' });
  let md = '';
  try {
    md = conv.toMarkdown(c);
  } catch (e) {
    return res.status(500).json({ error: '导出失败：' + e.message });
  }
  const fname = conv.toFileName(c);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  // 中文文件名走 RFC 5987，同时留一个 ASCII 兜底名，老浏览器也不会拿到乱码文件名
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="conversation.md"; filename*=UTF-8''${encodeURIComponent(fname)}`
  );
  res.send(md);
});

app.get('/api/conv/:id', (req, res) => {
  const c = conv.get(req.params.id);
  if (!c) return res.status(404).json({ error: '会话不存在' });
  res.json({ conversation: c });
});

// 把一条历史答案标记为「不再复用」：用户点「重新查询」或「踩」后调用。
// 前端在下一次发送里带 blockReuseIds，由 /api/chat 落库；这个接口供纯标记场景使用。
app.post('/api/conv/block-reuse', (req, res) => {
  const ids = (req.body || {}).ids || [];
  res.json({ ok: true, blocked: conv.blockReuse(ids) });
});

app.patch('/api/conv/:id', (req, res) => {
  const body = req.body || {};
  // 移到项目：只带 projectId 时不改标题（老前端只带 title，行为不变）
  if (Object.prototype.hasOwnProperty.call(body, 'projectId')) {
    const c = conv.setProject(req.params.id, body.projectId);
    if (!c) return res.status(404).json({ error: '会话不存在' });
    if (body.title === undefined) return res.json({ conversation: c });
  }
  const c = conv.rename(req.params.id, body.title);
  if (!c) return res.status(404).json({ error: '会话不存在' });
  res.json({ conversation: c });
});

// ---------- 编码项目工作区（P0 建地基） ----------
// 与上面的「会话分组」是两套索引，用 projectId 关联、互不改动对方文件。
// 写操作统一经 mode-router 的 workspaceRoot 锚点；本批只提供 CRUD 与代码地图读取，
// 实际的文件编辑/命令执行在批次 5 的编码 Agent 里接 assertAllowed() 二次校验后才开放。
app.get('/api/coding/projects', (req, res) => res.json({ list: codingWorkspace.list() }));

app.post('/api/coding/projects', (req, res) => {
  const b = req.body || {};
  const p = codingWorkspace.create({ name: b.name, stack: b.stack, projectId: b.projectId });
  res.json({ project: p });
});

app.get('/api/coding/projects/:id', (req, res) => {
  const p = codingWorkspace.get(req.params.id);
  if (!p) return res.status(404).json({ error: '编码项目不存在' });
  res.json({ project: p });
});

app.delete('/api/coding/projects/:id', (req, res) => {
  const r = codingWorkspace.remove(req.params.id);
  if (!r.ok) return res.status(404).json({ error: r.reason });
  res.json({ ok: true });
});

// 代码地图：首次读取时按需生成（map 幂等，按哈希跳过未变文件）。
app.get('/api/coding/projects/:id/tree', (req, res) => {
  const info = codingWorkspace.tree(req.params.id);
  if (!info) return res.status(404).json({ error: '编码项目不存在' });
  try {
    const map = codebase.getMap(info.root) || codebase.map(info.root);
    res.json({ id: info.id, stack: info.stack, root: info.root, tree: map.tree, symbols: map.symbols, deps: map.deps, entry: map.entry, generatedAt: map.generatedAt });
  } catch (e) {
    res.status(500).json({ error: '代码地图生成失败：' + e.message });
  }
});

// ---------- 项目文件只读查看 / 内置预览（0.7.2） ----------
// 右侧项目抽屉专用：只有 GET，没有任何写接口；路径硬闸在 coding-files 内统一处理。
app.get('/api/coding/projects/:id/file', (req, res) => {
  const r = codingFiles.inspect(req.params.id, req.query.path);
  if (!r.ok) return res.status(r.code || 400).json({ error: r.reason });
  res.setHeader('Cache-Control', 'no-store');
  // 下载请求或二进制文件：流式回传，不把内容塞进 JSON
  if (req.query.download === '1' || r.binary) {
    const name = path.basename(r.path).replace(/["\r\n]/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    return res.sendFile(r.abs);
  }
  res.json({
    ok: true, projectId: r.projectId, path: r.path, content: r.content,
    language: r.language, size: r.size, totalLines: r.totalLines, stack: r.stack,
  });
});

// 内置预览挂在 /preview 下，剩余路径由 req.path 给出，生成页里的相对资源才能正确解析。
// 脚本可执行但被 iframe sandbox + 下面的 CSP 双重隔离，且只放行静态资产扩展名。
app.use('/api/coding/projects/:id/preview', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const t = codingFiles.previewTarget(req.params.id, req.path || '');
  if (!t.ok) return res.status(t.code || 400).json({ error: t.reason });
  res.setHeader('Content-Security-Policy', [
    "default-src 'self' data: blob:",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'self'",
    "base-uri 'self'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'inline');
  return res.sendFile(t.abs);
});

// ---------- 环境准备 API（批次 3 · 默认自动装 + 护栏） ----------
// 所有写类接口先经 mode-router 二次校验：work 档 + 非 readonly 才放行；
// mode/freedom 由请求体声明（前端切换器状态随请求带上），服务端不信任前端只判一次。
function envVerdict(req, id, tool) {
  const b = req.body || {};
  const v = modeRouter.parse({ mode: b.mode, freedom: b.freedom }, id);
  const gate = modeRouter.assertAllowed(v, tool, codingWorkspace.workspaceOf(id));
  return { v, gate };
}

// 探测 + 推导，生成告知性 env_plan（不执行安装；readonly 下仅返回跳过策略）
app.post('/api/coding/projects/:id/env/plan', async (req, res) => {
  const id = req.params.id;
  const proj = codingWorkspace.get(id);
  if (!proj) return res.status(404).json({ error: '编码项目不存在' });
  const b = req.body || {};
  const freedom = modeRouter.parse({ mode: b.mode, freedom: b.freedom }, id).effectiveFreedom;
  try {
    const detected = await envSetup.detect(proj.stack, {
      cwd: codingWorkspace.workspaceOf(id), packages: b.packages || [],
    });
    const p = envSetup.plan(id, { stack: proj.stack, packages: b.packages || [] }, { detected, freedom });
    res.json({ plan: p });
  } catch (e) {
    res.status(500).json({ error: '环境探测失败：' + e.message });
  }
});

// 系统级提权项的一次性确认：签发令牌（仅对给定项有效、5 分钟、用后即焚）
app.post('/api/coding/projects/:id/env/elevated-confirm', (req, res) => {
  const id = req.params.id;
  const { gate } = envVerdict(req, id, 'env.install');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  const item = String((req.body || {}).item || '').slice(0, 120);
  if (!item) return res.status(400).json({ error: '缺少提权项名称 item' });
  res.json(envSetup.issueElevatedToken(id, item, {}));
});

// 默认自动安装：普通项直接装；提权项需带 elevatedTokens[项名] 一次性令牌（无令牌跳过该项）
app.post('/api/coding/projects/:id/env/install', async (req, res) => {
  const id = req.params.id;
  const { v, gate } = envVerdict(req, id, 'env.install');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  const b = req.body || {};
  const envPlan = b.plan || null;
  if (!envPlan || !Array.isArray(envPlan.required)) return res.status(400).json({ error: '缺少 plan（先调用 /env/plan）' });
  try {
    // 安装逐步结果在 result.steps 里返回（本接口为 JSON；SSE env_progress 帧在批次 5 编码闭环内播报）。
    const r = await envSetup.install(id, envPlan, {
      freedom: v.effectiveFreedom,
      elevatedTokens: b.elevatedTokens || {},
      cwd: codingWorkspace.workspaceOf(id),
    });
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: '安装执行失败：' + e.message });
  }
});

// 复检：装完再探，ready 才放行编码
app.post('/api/coding/projects/:id/env/verify', async (req, res) => {
  const id = req.params.id;
  const proj = codingWorkspace.get(id);
  if (!proj) return res.status(404).json({ error: '编码项目不存在' });
  const b = req.body || {};
  const envPlan = b.plan || null;
  try {
    const r = await envSetup.verify(id, envPlan, {
      stack: proj.stack, cwd: codingWorkspace.workspaceOf(id), packages: b.packages || [],
      elevatedTokens: b.elevatedTokens || {},
    });
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: '复检失败：' + e.message });
  }
});

app.get('/api/coding/projects/:id/env/status', (req, res) => {
  if (!codingWorkspace.get(req.params.id)) return res.status(404).json({ error: '编码项目不存在' });
  res.json({ status: envSetup.status(req.params.id) });
});

// 按卸载日志撤销已装软件（同样经闸门校验）
app.post('/api/coding/projects/:id/env/uninstall', async (req, res) => {
  const id = req.params.id;
  const { gate } = envVerdict(req, id, 'env.uninstall');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  try {
    const r = await envSetup.uninstall(id, { cwd: codingWorkspace.workspaceOf(id) });
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: '卸载失败：' + e.message });
  }
});

// ---------- 本机 GUI 操作 API（批次 3B · 受控屏幕代理） ----------
// 全部经 modeRouter 二次校验；物理后端 venv 未就绪时 gui-driver 返回"需自举"指引，不乱点。
app.get('/api/coding/projects/:id/gui/availability', (req, res) => res.json(guiDriver.availability()));

// 敏感操作的一次性确认令牌（前端弹窗确认后调用）
app.post('/api/coding/projects/:id/gui/confirm', (req, res) => {
  const id = req.params.id;
  const b = req.body || {};
  const v = modeRouter.parse({ mode: b.mode, freedom: b.freedom }, id);
  if (v.mode !== 'work' || v.effectiveFreedom === 'readonly') {
    return res.status(403).json({ error: 'GUI 确认仅 work 档非 readonly 可用' });
  }
  const op = String(b.op || 'click').slice(0, 40);
  res.json(guiDriver.issueConfirm(id, op, b.text || ''));
});

app.post('/api/coding/projects/:id/gui/act', async (req, res) => {
  const id = req.params.id;
  if (!codingWorkspace.get(id)) return res.status(404).json({ error: '编码项目不存在' });
  const b = req.body || {};
  const v = modeRouter.parse({ mode: b.mode, freedom: b.freedom }, id);
  let s = guiDriver.getSession(id);
  if (!s || b.newSession) s = guiDriver.newSession(id);
  try {
    const r = await guiDriver.act(s, v, { ...(b.intent || {}), app: b.app });
    // 权限/护栏拒绝 ← 403；物理执行失败（含 venv 未就绪）← 200 携带原因，便于前端展示
    if (!r.ok && /work 档|仅预览|拒绝操作|白名单|叫停|熔断|步数|需.*确认令牌/.test(r.reason || '')) {
      return res.status(403).json({ result: r });
    }
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: 'GUI 执行异常：' + e.message });
  }
});

app.get('/api/coding/projects/:id/gui/shots', (req, res) => {
  if (!codingWorkspace.get(req.params.id)) return res.status(404).json({ error: '编码项目不存在' });
  res.json(guiDriver.listShots(req.params.id));
});

app.post('/api/coding/projects/:id/gui/stop', (req, res) => {
  res.json(guiDriver.stop(req.params.id));
});

// ---------- 读旧项目护栏 API（批次 4 · 复制副本 + 基线 + 回滚） ----------
// 写类接口（import/rollback）经 mode-router 二次校验：work 档 + 非 readonly 才放行。
function existingVerdict(req, id, tool) {
  // GET 无 body 时读 query；编码项目专属元数据接口缺省按 work/plan（非问答链路）。
  const src = (req.body && Object.keys(req.body).length) ? req.body : (req.query || {});
  const fallback = req.method === 'GET' ? { mode: 'work', freedom: 'plan' } : { mode: 'chat', freedom: 'plan' };
  const v = modeRouter.parse({ mode: src.mode || fallback.mode, freedom: src.freedom || fallback.freedom }, id);
  const gate = modeRouter.assertAllowed(v, tool, codingWorkspace.workspaceOf(id));
  return { v, gate };
}
// 注入给 existing-project 的测试执行器：复用 shell-sandbox（白名单 + 固定 cwd + 截断）。
function baselineRunner(cmd, args, opts) {
  return sandbox.run({ cmd, args, cwd: opts && opts.cwd, allowedRoot: opts && opts.cwd,
    network: false, timeoutMs: 120000, maxOutput: 20000 })
    .then((r) => ({ ok: !!r.ok, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, reason: r.reason }));
}

// 导入外部目录：复制副本到工作区，原目录只读。需显式授权（请求体 confirmImport=true）。
app.post('/api/coding/projects/import', (req, res) => {
  const b = req.body || {};
  const sourcePath = String(b.sourcePath || '');
  // 导入是写操作但尚无项目 id，用一个临时判定向 workspace 根校验（work 档 + 非 readonly）
  const v = modeRouter.parse({ mode: b.mode, freedom: b.freedom }, null);
  const gate = modeRouter.assertAllowed(v, 'existing.import', codingWorkspace.workspaceOf('__import__'));
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  if (!b.confirmImport) return res.status(403).json({ error: '导入外部目录需显式确认（confirmImport=true）' });
  try {
    const proj = codingWorkspace.create({ name: b.name || path.basename(sourcePath), stack: 'node' });
    const r = existingProject.importCopy(sourcePath, proj.id, {
      freedom: v.effectiveFreedom,
    });
    if (!r.ok) { codingWorkspace.remove(proj.id); return res.status(400).json({ error: r.reason }); }
    codingWorkspace.patchMeta(proj.id, {
      source: 'imported', originPath: r.originPath, importedAt: Date.now(),
    });
    codingWorkspace.update(proj.id, { stack: r.stack.stack, testCmd: r.stack.testCmd, buildCmd: r.stack.buildCmd, startCmd: r.stack.startCmd });
    res.json({ project: codingWorkspace.get(proj.id), result: r });
  } catch (e) {
    res.status(500).json({ error: '导入失败：' + e.message });
  }
});

// 加载：代码地图 + 配置反推 + 改前基线快照 + 基线测试
app.post('/api/coding/projects/:id/load', async (req, res) => {
  const id = req.params.id;
  const { v, gate } = existingVerdict(req, id, 'existing.load');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  if (!codingWorkspace.get(id)) return res.status(404).json({ error: '编码项目不存在' });
  try {
    const r = await existingProject.load(id, {
      freedom: v.effectiveFreedom,
      mapFn: (root) => codebase.map(root),
      runner: baselineRunner,
    });
    if (!r.ok) return res.status(400).json({ error: r.reason });
    if (r.baseline && r.baseline.dir) {
      codingWorkspace.patchMeta(id, { lastBaseline: r.baseline.dir });
    }
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: '加载项目失败：' + e.message });
  }
});

// 基线报告
app.get('/api/coding/projects/:id/baseline', (req, res) => {
  const id = req.params.id;
  const { gate } = existingVerdict(req, id, 'existing.baseline');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  const dir = codingWorkspace.projectDir(id);
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8'));
    let testReport = null;
    if (meta && meta.baselineTestFile) {
      try { testReport = JSON.parse(fs.readFileSync(meta.baselineTestFile, 'utf8')); } catch (_) {}
    }
    res.json({ baseline: meta, testReport });
  } catch (e) {
    res.status(404).json({ error: '尚无基线：' + e.message });
  }
});

// 影响范围（骨架，批次 5 接 coding-planner 增强）
app.post('/api/coding/projects/:id/impact', (req, res) => {
  const id = req.params.id;
  const { gate } = existingVerdict(req, id, 'existing.impact');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  res.json({ impact: existingProject.analyzeImpact({}, id, req.body || {}) });
});

// 一键回滚到改前基线
app.post('/api/coding/projects/:id/rollback', (req, res) => {
  const id = req.params.id;
  const { v, gate } = existingVerdict(req, id, 'existing.rollback');
  if (!gate.allowed) return res.status(403).json({ error: gate.reason });
  const b = req.body || {};
  try {
    const r = existingProject.rollback(id, { freedom: v.effectiveFreedom, snapshotDir: b.snapshotDir });
    if (!r.ok) return res.status(400).json({ error: r.reason });
    res.json({ result: r });
  } catch (e) {
    res.status(500).json({ error: '回滚失败：' + e.message });
  }
});

// ---------- 编码 Agent 闭环 API（批次 5 · 状态 / 叫停 / 确认） ----------
// 状态机落盘在 <dataRoot>/coding/<id>/agent-state.json，叫停/续跑/门禁阻塞都从这里读。
app.get('/api/coding/projects/:id/state', (req, res) => {
  const id = req.params.id;
  if (!codingWorkspace.get(id)) return res.status(404).json({ error: '编码项目不存在' });
  res.json({ state: agentState.read(id, { fs, path, dataRootFn: cfg.dataRoot }) });
});

app.post('/api/coding/projects/:id/stop', (req, res) => {
  const id = req.params.id;
  if (!codingWorkspace.get(id)) return res.status(404).json({ error: '编码项目不存在' });
  codingStopped.add(id);
  const s = agentState.pause(id, { fs, path, dataRootFn: cfg.dataRoot });
  res.json({ ok: true, status: s && s.status, note: '已请求叫停，当前步结束后生效；下次对话带 resume:true 续跑' });
});

// plan 档：为已暂停的任务签发一次性确认令牌（前端「确认并继续」按钮调用）。
app.post('/api/coding/projects/:id/agent/confirm', (req, res) => {
  const id = req.params.id;
  if (!codingWorkspace.get(id)) return res.status(404).json({ error: '编码项目不存在' });
  const b = req.body || {};
  const v = modeRouter.parse({ mode: b.mode || 'work', freedom: b.freedom || 'plan' }, id);
  if (v.mode !== 'work') return res.status(403).json({ error: '仅工作档可确认编码计划' });
  const s = agentState.read(id, { fs, path, dataRootFn: cfg.dataRoot });
  if (!s || (s.status !== 'paused' && s.status !== 'blocked')) {
    return res.status(400).json({ error: '当前没有待确认的编码计划' });
  }
  // 渐进模式两道闸门：需求确认过（requirementConfirmed=true）→ 这次是 plan 确认；
  // 否则 → requirement 确认。旧任务没有该字段且 plan 已完成时按 plan 处理，保持兼容。
  const isStepwise = s.requirementConfirmed === true || Array.isArray(s.completedTasks);
  const phase = isStepwise
    ? (s.requirementConfirmed === true ? 'plan' : 'requirement')
    : 'plan';
  const ticket = codingAgent.issueConfirm(id, s.taskId, { phase });
  res.json({ ...ticket, phase, note: `带上该 confirmToken 与 resume:true 重发 /api/chat 即续跑（阶段：${phase}）` });
});

// ---------- 项目（会话分组） ----------
// 项目只管分组名与可选的知识库分组，会话仍独立存 projectId；删项目不动会话。
app.get('/api/projects', (req, res) => {
  const list = projects.list();
  const counts = {};
  for (const c of conv.list()) if (c.projectId) counts[c.projectId] = (counts[c.projectId] || 0) + 1;
  res.json({ list: list.map((p) => ({ ...p, count: counts[p.id] || 0 })) });
});

app.post('/api/projects', (req, res) => {
  const body = req.body || {};
  const p = projects.create(body.name, { kbGroupId: body.kbGroupId });
  res.json({ project: p });
});

app.patch('/api/projects/:id', (req, res) => {
  const body = req.body || {};
  let p = projects.get(req.params.id);
  if (!p) return res.status(404).json({ error: '项目不存在' });
  if (body.name !== undefined) p = projects.rename(req.params.id, body.name);
  if (Object.prototype.hasOwnProperty.call(body, 'kbGroupId')) p = projects.setKbGroup(req.params.id, body.kbGroupId);
  res.json({ project: p });
});

app.delete('/api/projects/:id', (req, res) => {
  // 会话解绑为「未分组」，不删除任何会话
  const db = conv.list();
  for (const c of db) if (c.projectId === req.params.id) conv.setProject(c.id, '');
  res.json({ ok: projects.remove(req.params.id), unlinked: true });
});

// ---------- 版本升级说明 ----------
// 前端首开新版本时拉一次弹窗（只弹一次由前端 localStorage 记住），
// 设置页「查看更新日志」也用这个接口渲染全部历史。
app.get('/api/changelog', (req, res) => {
  res.json({ ...changelog.all(), seen: changelog.getSeen() });
});
// 前端首开弹窗后回写，标记这个版本已看（写盘，跨随机端口稳定）
app.post('/api/changelog/seen', (req, res) => {
  const v = String((req.body && req.body.version) || '').trim();
  if (!v) return res.status(400).json({ error: 'version 不能为空' });
  changelog.setSeen(v);
  res.json({ ok: true, version: v });
});

// ---------- 技能（从 git 安装） ----------
// 技能只是「写给模型的说明书」，安装过程不执行技能里的任何代码；
// 装完默认启用，问答时按问题匹配后注入系统提示（见 lib/agent-chat.js）。
app.get('/api/skills', (req, res) => {
  res.json({ list: skills.list() });
});

app.get('/api/skills/:id', (req, res) => {
  const d = skills.detail(req.params.id);
  if (!d) return res.status(404).json({ error: '技能不存在' });
  res.json({ skill: d });
});

app.post('/api/skills/install', async (req, res) => {
  const b = req.body || {};
  const url = String(b.url || '').trim();
  if (!url) return res.status(400).json({ error: '请填写 git 仓库地址' });
  try {
    const r = await skills.install({ url, ref: b.ref, subdir: b.subdir, replace: !!b.replace });
    if (!r.ok) return res.status(400).json({ error: r.error || '安装失败' });
    res.json({ ok: true, installed: r.installed, list: skills.list() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/skills/:id', (req, res) => {
  const b = req.body || {};
  if (!skills.get(req.params.id)) return res.status(404).json({ error: '技能不存在' });
  const s = skills.setEnabled(req.params.id, b.enabled !== false);
  res.json({ skill: s });
});

app.post('/api/skills/:id/update', async (req, res) => {
  if (!skills.get(req.params.id)) return res.status(404).json({ error: '技能不存在' });
  try {
    const r = await skills.update(req.params.id);
    if (!r.ok) return res.status(400).json({ error: r.error || '更新失败' });
    res.json({ ok: true, skill: r.skill, list: skills.list() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/skills/:id', (req, res) => {
  res.json({ ok: skills.remove(req.params.id) });
});

// ---------- 定时任务 ----------
app.get('/api/tasks', (req, res) => {
  res.json({ list: tasks.list() });
});
app.post('/api/tasks', (req, res) => {
  const b = req.body || {};
  if (!String(b.prompt || '').trim()) return res.status(400).json({ error: '请填写要定时执行的问题' });
  res.json({ task: tasks.create(b) });
});
app.patch('/api/tasks/:id', (req, res) => {
  const t = tasks.update(req.params.id, req.body || {});
  if (!t) return res.status(404).json({ error: '任务不存在' });
  res.json({ task: t });
});
app.delete('/api/tasks/:id', (req, res) => {
  res.json({ ok: tasks.remove(req.params.id) });
});

// 到点执行任务：走一次性模型调用（与追问建议同款，不启 SSE、不占 Agent 工具循环），
// 把「问题 + 回答」存成一条独立会话，用户下次打开历史就能看到。
async function runScheduledTask(task) {
  const eff = cfg.effective();
  const sys = eff.persona
    ? `你是「灵犀智能助手」。${eff.persona}`
    : '你是「灵犀智能助手」，一款本地优先的 AI 桌面应用。回答简洁、准确、用中文；不确定时如实说明。回答区是纯文本渲染，不要用 Markdown 标记。';
  const ask = [
    { role: 'system', content: sys },
    { role: 'user', content: task.prompt },
  ];
  const timeout = (p, ms) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error('超时')), ms)),
  ]);
  const ref = String(eff.chatModel || '');
  const cloudId = ref.startsWith('cloud:') && cloud.usable(ref.slice(6))
    ? ref.slice(6)
    : (cloud.hasKey() ? (cloud.listPublic().find((p) => p.usable) || {}).id : '');
  const runners = [];
  if (cloudId) runners.push(() => timeout(cloud.chatOnce({ messages: ask, temperature: 0.7, timeout: 60000, profileId: cloudId }), 65000));
  runners.push(() => timeout(ollama.chat({ messages: ask, options: { temperature: 0.7 } }), 65000));
  let text = '';
  for (const fn of runners) {
    try {
      const out = await fn();
      text = String((out && out.content) || '').trim();
      if (text) break;
    } catch (e) {
      console.warn(`[tasks] 任务「${task.name}」某一路生成失败：${e.message}`);
    }
  }
  if (!text) {
    console.error(`[tasks] 任务「${task.name}」未生成回答（模型不可用？）`);
    return false;
  }
  const c = conv.create(task.name, task.projectId || undefined);
  conv.append(c.id, { role: 'user', content: task.prompt });
  conv.append(c.id, { role: 'assistant', content: text, taskRun: true });
  tasks.markRun(task.id);
  console.log(`[tasks] 任务「${task.name}」已执行，结果存入会话 ${c.id}`);
  return true;
}

let taskTimer = null;
function startTaskScheduler() {
  if (taskTimer) return;
  taskTimer = setInterval(async () => {
    let due = [];
    try { due = tasks.takeDue(); } catch (e) { console.error('[tasks] 扫描失败:', e.message); return; }
    for (const t of due) {
      try { await runScheduledTask(t); } catch (e) { console.error(`[tasks] 执行任务「${t.name}」异常:`, e.message); }
    }
  }, 30000);
  if (taskTimer.unref) taskTimer.unref();
  console.log('  [定时任务] 调度器已启动（每 30 秒扫描一次）');
}

app.delete('/api/conv/:id', (req, res) => {
  res.json({ ok: conv.remove(req.params.id) });
});

app.delete('/api/conv', (req, res) => {
  conv.clear();
  res.json({ ok: true });
});

// ---------- 知识库：列表 ----------
app.get('/api/kb/list', (req, res) => {
  const docs = kb.listDocs().map((d) => ({
    id: d.id,
    name: d.name,
    type: d.type,
    size: d.size,
    status: d.status,
    chunkCount: d.chunkCount || (d.chunks ? d.chunks.length : 0),
    error: d.error || null,
    createdAt: d.createdAt,
    groupId: d.groupId || null,
    embeddedBy: d.embeddedBy || null,
    embDims: d.embDims || null,
    extract: d.extract || null,
    stored: d.stored || null,
    source: d.source || null,
  }));
  const g = kb.listGroups();
  res.json({ docs, stats: kb.stats(), groups: g.groups, ungrouped: g.ungrouped });
});

// ---------- 知识库：分组 ----------
app.get('/api/kb/groups', (req, res) => {
  try {
    res.json(kb.listGroups());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/kb/groups', (req, res) => {
  try {
    res.json(kb.addGroup((req.body || {}).name));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.patch('/api/kb/groups/:id', (req, res) => {
  try {
    res.json(kb.renameGroup(req.params.id, (req.body || {}).name));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete('/api/kb/groups/:id', (req, res) => {
  try {
    res.json(kb.removeGroup(req.params.id));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
// 把某篇文档移动到分组（groupId 为空表示移出分组）
app.post('/api/kb/:id/group', (req, res) => {
  try {
    res.json(kb.setDocGroup(req.params.id, (req.body || {}).groupId));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

const TEXT_EXT = extract.TEXT_EXT;
function extOf(name) {
  return extract.extOf(name);
}

// ---------- 知识库：上传 → 正文提取 → 分块 → 向量化 ----------
// ---------- 知识库：抽文件 → 分块 → 建索引（上传与生成产物复用） ----------
// ---------- 知识库：异步上传队列（状态机 pending → processing → ready | failed） ----------
// 上传只负责落盘 + 建 pending 文档 + 入队，立即返回；重活（抽取/分块/向量化）由队列异步执行，
// 前端轮询 /api/kb/list 即可看到状态推进。进程重启时，残留的 pending/processing 会被恢复重跑。
const ingestQueue = [];
let ingestRunning = false;
// 优雅停机标记：置 true 后，pumpIngest 会在「当前文档处理完」后停下，不再拿新任务。
// 已排队的文档仍停留在 pending/processing 状态（落盘），下次启动由 recoverIngest 重新入队，不丢数据。
let ingestShutdown = false;
// 当前正在处理的文档（供退出自检与状态查询使用）
let ingestCurrent = null;

function enqueueIngest(buffer, name, { groupId = null, source = null } = {}) {
  const ext = extOf(name);
  const id = kb.newId();
  const base = { id, name, type: ext || 'unknown', size: buffer.length, createdAt: Date.now(), groupId };
  // URL 导入：文档记下原始地址，列表里可回看来源
  if (source) base.source = source;
  // 先留存原文件，worker 稍后从磁盘重新读取做抽取
  let stored = null;
  try {
    kb.saveFile(id, ext, buffer);
    stored = ext;
  } catch (e) {
    console.error('[kb] 原文件留存失败:', e.message);
  }
  const doc = { ...base, status: 'pending', stored, chunkCount: 0, chunks: [], images: [], extract: null };
  kb.saveDoc(doc);
  ingestQueue.push({ id, name, ext, groupId });
  pumpIngest();
  return doc;
}

async function processIngest(job) {
  const { id, name, ext, groupId } = job;
  let doc = kb.getDoc(id);
  if (!doc) return;
  doc = { ...doc, status: 'processing' };
  kb.saveDoc(doc);
  // 图片落盘目录：抽取时 Python 直接往里写
  let imgDir = null;
  try {
    imgDir = kb.ensureImageDir(id);
  } catch (e) {
    console.error('[kb] 图片目录创建失败:', e.message);
  }
  try {
    const buffer = fs.readFileSync(kb.filePath(id, ext));
    if (!extract.SUPPORTED.has(ext)) throw new Error(`暂不支持 .${ext || '未知'} 格式（支持 PDF / Word / Excel / PPT / 文本）`);
    // 1) 提取正文
    const r = await extract.extract(buffer, name, { imgDir, id });
    const text = r.text;
    const units = r.units || [];
    const meta = r.meta || {};
    const rawImages = r.images || [];
    if (!text || !text.trim()) throw new Error('未提取到正文内容');

    // 2) 逐页/逐节分块：每块带上来源位置（第 3 页 / 章节标题 / 工作表），供回答溯源
    if (!units.length) units.push({ label: null, text });
    const chunks = [];
    for (let ui = 0; ui < units.length; ui++) {
      const u = units[ui];
      const loc = u.label || null;
      const page = Number.isFinite(u.index) ? u.index : null;
      const unitIndex = page != null ? page : ui + 1;
      for (const piece of kb.chunkText(u.text || '')) {
        if (!piece || !piece.trim()) continue;
        if (/目\s*录/.test(piece.slice(0, 40)) && piece.replace(/\s/g, '').length < 300) continue;
        if (loc === '文档开头' && !piece.includes('#') && piece.replace(/\s/g, '').length < 200) continue;
        chunks.push({ text: piece, loc, page, unitIndex });
      }
    }
    if (!chunks.length) chunks.push({ text, loc: null, page: null, unitIndex: 1 });

    // 2.5) 把抽到的图片挂到对应分块：PDF/PPTX 按页码、DOCX/XLSX 按节序
    const docImages = [];
    for (const img of rawImages) {
      if (!img || !img.file) continue;
      const rec = { file: img.file, page: img.page != null ? img.page : null, unitIndex: img.unitIndex != null ? img.unitIndex : null, w: img.w || null, h: img.h || null };
      docImages.push(rec);
      if (rec.page == null && rec.unitIndex == null) continue;
      const targets = rec.page != null
        ? chunks.filter((c) => c.page === rec.page)
        : chunks.filter((c) => c.unitIndex === rec.unitIndex);
      if (targets.length) {
        for (const t of targets) (t.images = t.images || []).push(rec);
      } else if (rec.page != null) {
        chunks.push({ text: '（本页含配图，见下方引用来源配图）', loc: `第 ${rec.page} 页`, page: rec.page, unitIndex: rec.page, images: [rec] });
      }
    }
    const MAX_DOC_IMG = 60;
    const trimmedImages = docImages.slice(0, MAX_DOC_IMG);

    // 3) 建索引（状态推进到 ready；Ollama 不可用时抛错，由下方捕获标记为 failed）
    doc = {
      ...doc,
      status: 'processing',
      chunkCount: chunks.length,
      chunks,
      images: trimmedImages,
      stored: doc.stored || ext,
      // 记住这份文档是用哪套切分参数切出来的：改设置后能识别「存量文档是旧参数」，提示重建
      chunkParams: cfg.rag(),
      extract: { ...meta, chars: text.length, images: trimmedImages.length },
    };
    kb.saveDoc(doc);
    doc = await kb.indexDoc(doc);
  } catch (e) {
    doc = { ...doc, status: 'failed', error: e.message };
    kb.saveDoc(doc);
  }
}

async function pumpIngest() {
  if (ingestRunning) return;
  ingestRunning = true;
  try {
    // 优雅停机：一旦 ingestShutdown 置位，跑完手头这份就不再拿新文档。
    // 不强行打断正在进行的抽取/向量化，避免留下半截索引。
    while (ingestQueue.length && !ingestShutdown) {
      const job = ingestQueue.shift();
      ingestCurrent = job;
      try {
        await processIngest(job);
      } catch (e) {
        console.error('[kb] 入库任务异常', job && job.id, e.message);
      } finally {
        ingestCurrent = null;
      }
    }
  } finally {
    ingestRunning = false;
    ingestCurrent = null;
  }
}

// 重启后把残留的 pending/processing 重新入队，避免卡死
function recoverIngest() {
  let n = 0;
  for (const d of kb.listDocs()) {
    if (d.status === 'pending' || d.status === 'processing') {
      ingestQueue.push({ id: d.id, name: d.name, ext: d.type, groupId: d.groupId || null });
      n++;
    }
  }
  if (n) {
    console.log(`[kb] 恢复 ${n} 个未完成入库任务`);
    pumpIngest();
  }
}

// ---------- 优雅停机（退出前先安全停掉重活） ----------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 让索引队列在「当前文档处理完」后停下，并向 Ollama 发起下载中止。
// 不强行打断正在进行的抽取/向量化，避免留下半截索引；已排队的文档保持 pending 状态，
// 下次启动由 recoverIngest 重新入队。
// 返回时若 ingestIdle 仍为 false，说明重活在超时内没跑完，调用方应继续硬停（数据不丢）。
async function prepareExit(timeoutMs = 12000) {
  ingestShutdown = true;
  const start = Date.now();
  while (ingestRunning && Date.now() - start < timeoutMs) {
    await sleep(200);
  }
  // 下载任务：发起中止。Ollama 的 pull 由 Ollama 进程承载，断开连接后它会自行续传/结束，
  // 这里只是让本进程不再持有这个进行中的任务句柄。
  let downloadAborted = false;
  if (bootTask && !bootTask.done && !bootTask.error && bootTask._abort && !bootTask._abort.signal.aborted) {
    try {
      bootTask._abort.abort();
      bootTask.cancelled = true;
      downloadAborted = true;
    } catch (_) {}
  }
  const info = {
    ingestIdle: !ingestRunning,
    pendingDocs: ingestQueue.length,
    currentDoc: ingestCurrent ? ingestCurrent.name : null,
    downloadAborted,
  };
  console.log(`[system] 优雅停机准备完成：`, JSON.stringify(info));
  return info;
}

// ---------- 知识库：上传 ----------
app.post('/api/kb/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '未收到文件' });
  // 浏览器 multipart 的中文文件名按 latin1 传，这里还原成 UTF-8
  let name = req.file.originalname || '未命名文件';
  try {
    const fixed = Buffer.from(name, 'latin1').toString('utf8');
    if (!fixed.includes('\uFFFD')) name = fixed;
  } catch (_) {}
  // 在某个分组页签下导入时，文档直接归入该分组
  let groupId = null;
  if (req.body && req.body.groupId) {
    try {
      groupId = kb.listGroups().groups.some((g) => g.id === req.body.groupId) ? req.body.groupId : null;
    } catch (_) {
      groupId = null;
    }
  }
  const doc = enqueueIngest(req.file.buffer, name, { groupId });
  res.json(doc);
});

// 批量导入（本地文件夹）：multer 先把文件收进内存，再逐个走与单文件完全相同的入库队列。
// 前端传的是「文件夹里筛出来的文件列表」，不是递归同步：不记录目录路径、不做增量，
// 因此不改文档结构、不影响老数据。隐藏文件 / 不支持的类型 / 超大文件跳过并计数回报。
app.post('/api/kb/upload-batch', upload.array('files', 100), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: '未收到文件' });
  let groupId = null;
  if (req.body && req.body.groupId) {
    try {
      groupId = kb.listGroups().groups.some((g) => g.id === req.body.groupId) ? req.body.groupId : null;
    } catch (_) { groupId = null; }
  }
  const docs = [];
  const skipped = [];
  for (const f of files) {
    let name = f.originalname || '未命名文件';
    try {
      const fixed = Buffer.from(name, 'latin1').toString('utf8');
      if (!fixed.includes('\uFFFD')) name = fixed;
    } catch (_) {}
    const base = name.split(/[\\/]/).pop();
    if (!base || base.startsWith('.')) { skipped.push({ name: base || name, why: '隐藏或空文件名' }); continue; }
    const ext = extOf(base);
    if (!ext || !extract.SUPPORTED.has(ext)) { skipped.push({ name: base, why: '类型不支持' }); continue; }
    if (f.size > 40 * 1024 * 1024) { skipped.push({ name: base, why: '超过 40MB' }); continue; }
    try {
      docs.push(enqueueIngest(f.buffer, base, { groupId }));
    } catch (e) {
      skipped.push({ name: base, why: e.message });
    }
  }
  res.json({ docs, accepted: docs.length, skipped });
});

// ---------- 知识库：URL 导入 ----------
// 抓网页正文 → 落成一个 .md 文档 → 走同一条异步队列（抽取/分块/向量化）
// 这样 URL 文档与上传文档在后续检索、引用、重建索引里完全一致，不必单独一套逻辑。
app.post('/api/kb/import-url', async (req, res) => {
  const body = req.body || {};
  const raw = String(body.url || '').trim();
  if (!raw) return res.status(400).json({ error: '请填写网页地址' });
  let u = null;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch (_) {
    return res.status(400).json({ error: '网址格式不正确' });
  }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ error: '只支持 http / https 网页' });
  let groupId = null;
  if (body.groupId) {
    try {
      groupId = kb.listGroups().groups.some((g) => g.id === body.groupId) ? body.groupId : null;
    } catch (_) {
      groupId = null;
    }
  }
  const target = u.toString();
  try {
    const r = await websearch.httpGet(target, { timeout: 15000 });
    if (!r.ok || !r.body) {
      return res.status(400).json({ error: r.error || `抓取失败（HTTP ${r.status || 0}）` });
    }
    const rawTitle = (r.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    // 正文上限放到 20 万字：长文（规范/白皮书）不必截断，超长仍由分块处理
    const text = websearch.htmlToText(r.body, { max: 200000 });
    if (!text || text.length < 80) {
      return res.status(400).json({ error: '未抓到可读正文：页面可能需要登录，或正文由 JS 动态渲染' });
    }
    const title =
      String(rawTitle)
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80) || u.hostname;
    // 把标题与来源写进正文首行：分块后每块都能看出这份文档讲什么、从哪来
    const md = `# ${title}\n\n来源：${target}\n\n${text}\n`;
    const doc = enqueueIngest(Buffer.from(md, 'utf8'), `${title}.md`, { groupId, source: target });
    return res.json({ ...doc, url: target, chars: text.length });
  } catch (e) {
    return res.status(500).json({ error: '导入失败：' + e.message });
  }
});

// 支持的文件类型（前端用来渲染 accept 与提示）
app.get('/api/kb/formats', (req, res) => {
  res.json({ supported: [...extract.SUPPORTED].sort(), text: [...extract.TEXT_EXT].sort() });
});

// ---------- 知识库：删除 ----------
app.delete('/api/kb/:id', (req, res) => {
  const d = kb.getDoc(req.params.id);
  if (!d) return res.status(404).json({ error: '文档不存在' });
  try {
    fs.unlinkSync(path.join(kb.DATA_DIR, `${d.id}.json`));
    if (d.stored) kb.removeFile(d.id, d.stored);
    // 一并清理文档内嵌图片目录
    const imgDir = path.join(kb.IMAGE_DIR, d.id);
    if (fs.existsSync(imgDir)) fs.rmSync(imgDir, { recursive: true, force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 知识库：打开原文件（回答引用可跳转到原文具体页） ----------
const RAW_MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  docm: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pptm: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  markdown: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

app.get('/api/kb/:id/raw', (req, res) => {
  const d = kb.getDoc(req.params.id);
  if (!d) return res.status(404).json({ error: '文档不存在' });
  if (!d.stored) return res.status(404).json({ error: '该文档未留存原文件，重新导入后即可打开' });
  const full = kb.filePath(d.id, d.stored);
  if (!fs.existsSync(full)) return res.status(404).json({ error: '原文件已丢失' });
  // PDF 浏览器可内联渲染并支持 #page=N 定位；其余格式作为附件下载
  const inline = d.stored === 'pdf' || d.stored === 'txt' || d.stored === 'md';
  res.setHeader('Content-Type', RAW_MIME[d.stored] || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(d.name)}`
  );
  fs.createReadStream(full).pipe(res);
});

// ---------- 知识库：文档内嵌图片（回答引用卡里的配图） ----------
const IMG_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  bmp: 'image/bmp',
  webp: 'image/webp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};
app.get('/api/kb/:id/image/:name', (req, res) => {
  const d = kb.getDoc(req.params.id);
  if (!d) return res.status(404).json({ error: '文档不存在' });
  const p = kb.imagePath(req.params.id, req.params.name);
  if (!p || !fs.existsSync(p)) return res.status(404).json({ error: '图片不存在' });
  const ext = String(req.params.name.split('.').pop() || '').toLowerCase();
  res.setHeader('Content-Type', IMG_MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(p).pipe(res);
});

// ---------- 知识库：重新索引（重新向量化） ----------
app.post('/api/kb/:id/reindex', async (req, res) => {
  const d = kb.getDoc(req.params.id);
  if (!d) return res.status(404).json({ error: '文档不存在' });
  const texts = (d.chunks || []).map((c) => c.text).filter(Boolean);
  if (!texts.length) return res.status(400).json({ error: '文档无可索引文本' });
  try {
    // 不传 texts，直接复用已有 chunk（保留 loc 等溯源信息）
    const next = await kb.indexDoc({ ...d, status: 'processing' });
    res.json(next);
  } catch (e) {
    const bad = { ...d, status: 'failed', error: e.message };
    kb.saveDoc(bad);
    res.json(bad);
  }
});

// ---------- 知识库：按当前切分参数重建全部索引 ----------
// chunk_size / overlap 只影响「重新切分」，已入库文档仍是旧切分；
// 想让新参数对存量文档生效，就用这个接口把留存的原始文件重新走一遍入库队列。
app.post('/api/kb/reindex-all', (req, res) => {
  const docs = kb.listDocs();
  let queued = 0;
  let skipped = 0;
  for (const d of docs) {
    if (!d.stored) { skipped++; continue; }                                  // 没有留存原文件，无法重切
    if (d.status === 'pending' || d.status === 'processing') { skipped++; continue; } // 已在队列里
    const next = { ...d, status: 'pending', error: undefined };
    kb.saveDoc(next);
    ingestQueue.push({ id: d.id, name: d.name, ext: d.type, groupId: d.groupId || null });
    queued++;
  }
  pumpIngest();
  res.json({ ok: true, queued, skipped, total: docs.length, params: cfg.rag() });
});

// ---------- 知识库：检索 ----------
app.post('/api/kb/search', async (req, res) => {
  const { query, kbId, kbIds, topK, rerank } = req.body || {};
  if (!query) return res.status(400).json({ error: 'query 不能为空' });
  try {
    const useRerank = rerank === undefined ? cfg.load().rerank !== false : !!rerank;
    const hits = await kb.retrieve(query, { kbId, kbIds, topK, rerank: useRerank });
    res.json({ hits, mode: hits[0]?.mode || 'none' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 文档生成：大纲 ----------
app.post('/api/gen/outline', async (req, res) => {
  const { theme, docType, useAI = true, modelRef, attachIds } = req.body || {};
  if (!theme || !theme.trim()) return res.status(400).json({ error: '请填写文档主题' });
  try {
    // 记忆：把写作偏好与既往文档作为上下文注入大纲规划
    const mem = genmem.getContext({ theme: theme.trim(), docType });
    const pick = cfg.normModelRef(modelRef) || cfg.effective().genModel || '';
    // 有附件时按资料内容规划章节，而不是按通用模板泛泛分章
    const at = await resolveGenAttach(attachIds, pick);
    const outline = await gen.buildOutline({ theme: theme.trim(), docType, useAI, mem, modelRef: pick, attachCtx: at.text });
    // 引擎以实际产出为准（云端失败会自动回退，不能按「开关打开」就报云端）
    const info = gen.lastOutlineInfo();
    res.json({ outline, engine: useAI ? info.engine : 'template', model: info.model || null, attachments: at.meta });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 文档生成：记忆与历史 ----------
app.get('/api/gen/memory', (req, res) => {
  try {
    res.json(genmem.snapshot());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/gen/memory/profile', (req, res) => {
  try {
    res.json({ profile: genmem.setProfile(req.body || {}) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/gen/memory/history/:id', (req, res) => {
  try {
    res.json({ ok: genmem.removeHistory(req.params.id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/gen/memory/history', (req, res) => {
  try {
    res.json({ ok: genmem.clearHistory() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 生成成功后写入记忆：自动记住本次偏好 + 追加一条历史（供跨会话沿用/作为下次上下文）
function recordGenMemory(p, meta) {
  try {
    if (!meta || !meta.file) return;
    if (genmem.getProfile().enabled === false) return;
    genmem.setProfile({ docType: p.docType, template: p.template, useAI: p.useAI });
    genmem.addHistory({
      theme: p.theme,
      docType: p.docType,
      template: p.template,
      outline: (meta.sections || []).map((s) => s.title),
      sectionCount: meta.sectionCount,
      file: meta.file,
      ext: meta.ext,
      downloadUrl: meta.downloadUrl,
      engine: meta.engine,
      refs: (meta.references || []).length,
      gist: String(((meta.sections && meta.sections[0] && meta.sections[0].body) || '')).replace(/\s+/g, ' ').slice(0, 160),
    });
  } catch (e) {
    console.error('[genmem] 记录生成失败:', e.message);
  }
}

function pickGenParams(body) {
  const { theme, docType, outline, kbId, kbIds, kbMode, template, useAI, modelRef, attachIds } = body || {};
  return {
    // 模型选择：'cloud:<id>' / 'local:<模型名>' / 空 = 按设置自动（云端优先→本地→模板）
    modelRef: cfg.normModelRef(modelRef) || cfg.effective().genModel || '',
    theme: (theme || '').trim(),
    docType: docType || 'word',
    outline: Array.isArray(outline) && outline.length ? outline : undefined,
    kbId: kbId || null,
    // 引用范围：off=不引用；all=整个知识库；pick=指定若干文档（多选）
    kbMode: kbMode || (kbId ? 'pick' : Array.isArray(kbIds) && kbIds.length ? 'pick' : 'off'),
    kbIds: Array.isArray(kbIds) ? kbIds.filter(Boolean) : [],
    template: template || 'business',
    useAI: useAI !== false,
    attachIds: Array.isArray(attachIds) ? attachIds.filter(Boolean).slice(0, genAttach.MAX_FILES) : [],
  };
}

// 文档生成附件：整轮只解析一次。图片读图摘要有缓存，大纲与正文两次请求不会重复调模型。
async function resolveGenAttach(ids, modelRef, send) {
  if (!Array.isArray(ids) || !ids.length) {
    return { text: '', refs: [], ids: [], meta: null };
  }
  const r = await genAttach.resolve(ids, {
    modelRef,
    onProgress: (ev) => send?.({ type: 'attach-progress', ...ev }),
  });
  return {
    text: r.text,
    refs: r.refs,
    ids: r.attachIds,
    meta: {
      count: r.count,
      docs: r.docs,
      images: r.images,
      vision: r.vision,
      note: r.note || '',
      usedParts: r.usedParts,
    },
  };
}

// ---------- 文档生成：一次性生成（非流式） ----------
app.post('/api/gen/generate', async (req, res) => {
  const p = pickGenParams(req.body);
  if (!p.theme) return res.status(400).json({ error: '请填写文档主题' });
  req.setTimeout(0);
  try {
    const mem = genmem.getContext({ theme: p.theme, docType: p.docType });
    const at = await resolveGenAttach(p.attachIds, p.modelRef);
    const meta = await gen.generateDocument({
      ...p, mem,
      attachCtx: at.text, attachRefs: at.refs, attachIds: at.ids, attachMeta: at.meta,
    });
    recordGenMemory(p, meta);
    res.json(meta);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 文档生成：SSE 进度流（前端使用） ----------
app.post('/api/gen/generate-stream', async (req, res) => {
  const p = pickGenParams(req.body);
  if (!p.theme) return res.status(400).json({ error: '请填写文档主题' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  res.on('close', () => { closed = true; });
  const send = (obj) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { closed = true; }
  };

  try {
    // 记忆：写作偏好 + 既往文档上下文（跨会话）
    const mem = genmem.getContext({ theme: p.theme, docType: p.docType });
    // 附件在正式撰写前统一解析一次；读图进度会逐张发给前端
    const at = await resolveGenAttach(p.attachIds, p.modelRef, send);
    // 先把「这一轮会用哪个引擎」如实告诉前端：按用户选中的模型算（云端→本地→模板）
    const ce = gen.cloudEngine(p.modelRef);
    const st = ce.ok ? { up: false } : await ollama.status();
    send({
      type: 'stage',
      stage: 'outline',
      engine: ce.ok ? 'cloud-llm' : st.up ? 'local-llm' : 'template',
      // 文档生成本地默认用较大的 gemma3:4b（长文质量更稳）；用户显式选了小模型或本机未装时再回退。
      model: ce.ok ? ce.model : st.up ? await ollama.pickChatModel(gen.localModelOf(p.modelRef) || 'gemma3:4b') : null,
      cloudReason: ce.ok ? '' : ce.reason,
      memory: { used: !!(mem && (mem.prefText || mem.priorText)), prior: (mem && mem.prior && mem.prior.length) || 0 },
      attachments: at.meta,
    });
    // 大纲已由前端确认（用户可改过章节名）→ 直接沿用，不再重新规划
    const locked = Array.isArray(p.outline) && p.outline.length > 0;
    const outline = locked
      ? p.outline
      : await gen.buildOutline({ theme: p.theme, docType: p.docType, useAI: p.useAI, mem, modelRef: p.modelRef });
    send({ type: 'outline', outline, locked });

    const meta = await gen.generateDocument({
      ...p,
      outline,
      mem,
      attachCtx: at.text, attachRefs: at.refs, attachIds: at.ids, attachMeta: at.meta,
      onProgress: (ev) => send({ type: ev.phase, index: ev.index, total: ev.total, title: ev.title, preview: ev.preview, label: ev.label }),
    });
    recordGenMemory(p, meta);
    send({ type: 'done', meta });
  } catch (e) {
    send({ type: 'error', message: e.message });
  } finally {
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

// ---------- 生成产物：一键存入知识库 ----------
app.post('/api/gen/:file/to-kb', async (req, res) => {
  const name = path.basename(req.params.file);
  const full = path.join(gen.OUT_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).json({ error: '生成文件不存在或已被清理' });
  let groupId = null;
  if (req.body && req.body.groupId) {
    try {
      groupId = kb.listGroups().groups.some((g) => g.id === req.body.groupId) ? req.body.groupId : null;
    } catch (_) { groupId = null; }
  }
  try {
    const buffer = fs.readFileSync(full);
    const doc = enqueueIngest(buffer, name, { groupId });
    res.json(doc);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 文档生成：下载 ----------
app.get('/api/gen/download/:file', (req, res) => {
  const name = path.basename(req.params.file);
  const full = path.join(gen.OUT_DIR, name);
  if (!fs.existsSync(full)) return res.status(404).json({ error: '文件不存在' });
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  const mime = MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';
  // 下载文件名尽量用主题命名（从生成状态取），更直观
  let dlName = name;
  const docId = name.replace(/\.[^.]+$/, '');
  const st = gen.loadState(docId);
  if (st && st.theme) dlName = (st.theme + path.extname(name)).replace(/[\\/:*?"<>|]/g, '_');
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', fs.statSync(full).size);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(dlName)}`);
  fs.createReadStream(full).pipe(res);
});

// ---------- 生成产物：自然语言修改（SSE 进度流）----------
app.post('/api/gen/modify-stream', async (req, res) => {
  const { docId, instruction, modelRef, attachIds } = req.body || {};
  if (!docId) return res.status(400).json({ error: '缺少 docId' });
  if (!instruction || !instruction.trim()) return res.status(400).json({ error: '请输入修改意见' });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  res.on('close', () => { closed = true; });
  const send = (obj) => {
    if (closed || res.writableEnded || res.destroyed) return;
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { closed = true; }
  };

  try {
    const st = gen.loadState(docId);
    const mem = st ? genmem.getContext({ theme: st.theme, docType: st.docType }) : null;
    const up = (await ollama.status()).up;
    // 修改沿用「文档生成」那一处的模型选择，用户不必再选一次
    const pick = cfg.normModelRef(modelRef) || cfg.effective().genModel || '';
    const mce = gen.cloudEngine(pick);
    // 修订仍以初稿的附件为依据；前端显式传空数组表示用户主动移除了附件
    const at = await resolveGenAttach(
      Array.isArray(attachIds) ? attachIds : ((st && st.attachIds) || []),
      pick, send
    );
    send({
      type: 'stage',
      stage: 'modify',
      engine: mce.ok ? 'cloud-llm' : up ? 'local-llm' : 'template',
      model: mce.ok ? mce.model : up ? await ollama.pickChatModel(gen.localModelOf(pick) || 'gemma3:4b') : null,
    });
    const meta = await gen.modifyDocument({
      docId, instruction: instruction.trim(), useAI: true, mem, modelRef: pick,
      attachCtx: at.text, attachRefs: at.refs,
      onProgress: (ev) => send({ type: ev.phase, label: ev.label }),
    });
    send({ type: 'done', meta });
  } catch (e) {
    send({ type: 'error', message: e.message });
  } finally {
    res.write('data: [DONE]\n\n');
    res.end();
  }
});

// ---------- 生成产物：回退到指定历史版本 ----------
app.post('/api/gen/revert', async (req, res) => {
  const { docId, v } = req.body || {};
  if (!docId) return res.status(400).json({ error: '缺少 docId' });
  try {
    const meta = await gen.revertDocument({ docId, v: Number(v) });
    res.json(meta);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 生成产物：查询版本历史（供前端回退下拉）----------
app.get('/api/gen/state/:docId', (req, res) => {
  const v = gen.getVersions(req.params.docId);
  if (!v) return res.status(404).json({ error: '未找到文档状态' });
  res.json(v);
});

// ---------- MCP 工具：服务管理与工具调用 ----------
app.get('/api/mcp/servers', async (req, res) => {
  try {
    res.json({ servers: await mcp.statusAll() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/mcp/servers', (req, res) => {
  try {
    const s = mcp.addServer(req.body || {});
    res.json(s);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/mcp/servers/:id', (req, res) => {
  try {
    mcp.removeServer(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/mcp/servers/:id/toggle', (req, res) => {
  try {
    const s = mcp.setEnabled(req.params.id, !!(req.body && req.body.enabled));
    res.json(s);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- MCP：JSON 配置导入 / 导出 ----------
// 兼容常见写法：{"mcpServers":{"name":{command,args,env}|{url,headers,type}}}、
// {servers:[...]}、单个服务对象、服务对象数组。
function normalizeMcpJsonConfig(raw) {
  let src = raw;
  if (typeof src === 'string') {
    let s = src.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    if (!s) throw new Error('JSON 内容为空');
    try {
      src = JSON.parse(s);
    } catch (e) {
      throw new Error('JSON 解析失败：' + e.message);
    }
  }
  if (!src || typeof src !== 'object') throw new Error('JSON 内容格式不正确');

  const list = [];
  const pushOne = (name, cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    const isHttp = !!(cfg.url || cfg.serverUrl || cfg.endpoint) || /^(http|sse|streamable)/i.test(String(cfg.type || cfg.transport || ''));
    const item = {
      name: String(name || cfg.name || cfg.id || '').trim() || '未命名服务',
      transport: isHttp ? 'http' : 'stdio',
      enabled: cfg.disabled === true || cfg.enabled === false ? false : true,
    };
    if (isHttp) {
      item.url = String(cfg.url || cfg.serverUrl || cfg.endpoint || '').trim();
      const hd = cfg.headers || cfg.httpHeaders;
      if (hd && typeof hd === 'object') item.headers = hd;
    } else {
      item.command = String(cfg.command || '').trim();
      const args = cfg.args ?? cfg.arguments;
      if (Array.isArray(args)) item.args = args.map(String);
      else if (typeof args === 'string' && args.trim()) item.args = args.trim().split(/\s+/);
      else item.args = [];
      const env = cfg.env || cfg.environment;
      if (env && typeof env === 'object') {
        const o = {};
        Object.keys(env).forEach((k) => { o[k] = String(env[k]); });
        item.env = o;
      }
    }
    list.push(item);
  };

  if (Array.isArray(src)) {
    src.forEach((cfg, i) => pushOne(cfg && (cfg.name || cfg.id) || `服务${i + 1}`, cfg));
  } else if (src.mcpServers && typeof src.mcpServers === 'object') {
    Object.keys(src.mcpServers).forEach((k) => pushOne(k, src.mcpServers[k]));
  } else if (Array.isArray(src.servers)) {
    src.servers.forEach((cfg, i) => pushOne(cfg && (cfg.name || cfg.id) || `服务${i + 1}`, cfg));
  } else if (src.command || src.url || src.serverUrl || src.endpoint) {
    pushOne(src.name || src.id, src);
  } else {
    throw new Error('未识别到服务配置（需包含 mcpServers / servers / command / url）');
  }
  if (!list.length) throw new Error('JSON 里没有可导入的服务');
  return list;
}

app.post('/api/mcp/import', (req, res) => {
  const body = req.body || {};
  try {
    const items = normalizeMcpJsonConfig(body.json != null ? body.json : body.config);
    const ok = [];
    const failed = [];
    for (const it of items) {
      try {
        ok.push(mcp.addServer(it));
      } catch (e) {
        failed.push({ name: it.name, error: e.message });
      }
    }
    if (!ok.length) return res.status(400).json({ error: failed[0] ? failed[0].error : '导入失败', failed });
    res.json({ imported: ok, failed, count: ok.length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 导出为标准 mcpServers 结构，便于复制到其他客户端或备份
app.get('/api/mcp/export', (req, res) => {
  try {
    const out = {};
    mcp.listServers().forEach((s) => {
      if (s.transport === 'http') {
        out[s.name] = {
          type: 'http',
          url: s.url,
          ...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}),
        };
      } else {
        out[s.name] = {
          command: s.command,
          args: s.args || [],
          ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}),
        };
      }
    });
    res.json({ mcpServers: out });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 聚合所有启用服务的工具（含每个服务的连接状态与错误）
// offline=1 时排除联网型服务，与问答链路的门控保持一致
app.get('/api/mcp/tools', async (req, res) => {  try {
    const allowNetwork = !cfg.effective().offline;
    res.json(await mcp.listAllTools({ allowNetwork }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 直接调用一个工具（调试 / 手动触发用）
app.post('/api/mcp/tools/call', async (req, res) => {
  const { name, arguments: args } = req.body || {};
  if (!name) return res.status(400).json({ error: '缺少工具名' });
  try {
    res.json(await mcp.callTool(name, args || {}, { allowNetwork: !cfg.effective().offline }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== 文档模板：用户上传 PPT 作为母版复用（不要求占位符，直接复用版式/配色/字体）=====
const TPL_DIR = path.join(DATA_DIR, 'templates');
const TPL_JSON = path.join(DATA_DIR, 'templates.json');
function ensureTplDir() { try { fs.mkdirSync(TPL_DIR, { recursive: true }); } catch (_) {} }
function readTpls() {
  try { return JSON.parse(fs.readFileSync(TPL_JSON, 'utf8')).list || []; } catch (_) { return []; }
}
function writeTpls(list) {
  ensureTplDir();
  fs.writeFileSync(TPL_JSON, JSON.stringify({ list }, null, 2), 'utf8');
}
// 轻量校验：pptx 本质是 zip（PK\x03\x04），配合扩展名
function looksLikePptx(buf, name) {
  if (!name || !name.toLowerCase().endsWith('.pptx')) return false;
  if (!buf || buf.length < 4) return false;
  return buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04;
}
function genTplId() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

app.get('/api/templates', (req, res) => {
  res.json({ user: readTpls() });
});

app.post('/api/templates', upload.single('file'), async (req, res) => {
  try {
    const f = req.file;
    if (!f) return res.status(400).json({ error: '未收到文件' });
    if (!looksLikePptx(f.buffer, f.originalname)) {
      return res.status(400).json({ error: '仅支持 .pptx 文件（PowerPoint 演示文稿）' });
    }
    ensureTplDir();
    const id = genTplId();
    fs.writeFileSync(path.join(TPL_DIR, id + '.pptx'), f.buffer);
    const name = (req.body.name || f.originalname || '未命名模板').replace(/\.pptx$/i, '');
    const meta = { id, name, originalName: f.originalname, createdAt: Date.now(), size: f.size };
    const list = readTpls();
    list.push(meta);
    writeTpls(list);
    res.json({ ok: true, template: meta });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/templates/:id', (req, res) => {
  try {
    const { id } = req.params;
    const list = readTpls();
    const idx = list.findIndex((t) => t.id === id);
    if (idx < 0) return res.status(404).json({ error: '模板不存在' });
    const [removed] = list.splice(idx, 1);
    writeTpls(list);
    const fp = path.join(TPL_DIR, id + '.pptx');
    if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (_) {} }
    res.json({ ok: true, removed });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 进程退出时关闭所有 MCP 子进程，避免僵尸进程
process.on('exit', () => { try { mcp.closeAll(); } catch (_) {} });
process.on('SIGINT', () => { try { mcp.closeAll(); } catch (_) {} process.exit(0); });

const server = app.listen(PORT, async () => {
  const actualPort = server.address().port;
  // 桌面壳（Electron sidecar）通过这一行拿到真实端口：PORT=0 时由系统分配随机端口，
  // 避免用户机器上 8080 被别的程序占用。这行是 sidecar 与后端之间的握手协议，勿删改格式。
  console.log(`[lingxi-ready] ${JSON.stringify({ port: actualPort, pid: process.pid })}`);
  const st = await ollama.status(true);
  console.log(`灵犀后端已启动: http://localhost:${actualPort}`);
  console.log(`  本地模型: ${st.up ? `可用 (${st.models.length} 个)` : '不可用 ' + (st.error || '')}`);
  if (st.up) console.log(`  对话模型: ${await ollama.pickChatModel()} / 嵌入模型: ${await ollama.pickEmbedModel()}`);
  console.log(`  云端密钥: ${cloud.hasKey() ? '已配置' : '缺失'}`);
  // 附件只为当前对话服务，过期自动清理，避免磁盘慢慢被撑满
  const swept = attach.sweep();
  if (swept) console.log(`  清理过期附件: ${swept} 个`);
  // 知识库状态机迁移（旧中文状态 → pending/processing/ready/failed），并恢复未完成的入库任务
  kb.migrateStatuses();
  recoverIngest();
  startTaskScheduler();
  // 首启检测：本机没有向量化模型时提示一次（前端会弹「立即下载 / 稍后下载」）
  ollama
    .status(true)
    .then(async (st) => {
      if (!st.up) return;
      const list = await ollama.listModels();
      if (list.some(ollama.isEmbedModel)) return;
      const c = cfg.load();
      if ((c.embedPromptDismissed || '') === BOOTSTRAP_MODEL) {
        console.log('  [提示] 未发现向量化模型：知识库检索退化为关键词匹配（已选择稍后下载）');
      } else {
        console.log(`  [提示] 未发现向量化模型：知识库检索退化为关键词匹配（可一键下载 ${BOOTSTRAP_MODEL}）`);
      }
    })
    .catch(() => {});
  // 预热 MCP：npx 类服务冷启动要几秒，先连好，避免开机后第一个提问静默用不上工具
  mcp.warmup()
    .then((rs) => {
      if (!rs.length) return;
      const ok = rs.filter((r) => r.ok);
      const bad = rs.filter((r) => !r.ok);
      if (ok.length) console.log(`  MCP 就绪: ${ok.map((r) => `${r.name}(${r.tools} 个工具)`).join('、')}`);
      if (bad.length) console.log(`  MCP 未就绪: ${bad.map((r) => `${r.name}（${r.error}）`).join('、')}`);
    })
    .catch(() => {});
});
