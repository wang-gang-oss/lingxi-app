'use strict';
/**
 * 模型能力预检（批次 3 · 两道门禁之一）
 * ---------------------------------------------------------------------------
 * 核心原则：不让模型自评能不能做——判定来自「外部能力清单 + 连接实测」，
 * 判定失败时服务端硬停，模型与前端都绕不过。
 *
 * 判定流程 check(taskSpec, modelRef, deps):
 *   1. 清单命中：模型 id 存在且 status==='active'
 *   2. 连接实测：本地探 ollama 是否在跑且模型在位；云端探 cloud 是否有可用 Key
 *   3. 技术栈：stacks[stack] >= 2
 *   4. 复杂度：complexity <= maxComplexity
 *   5. 建议：筛出能胜任该任务的其他 active 模型
 *
 * 设计上刻意做成依赖注入（deps.ollama / deps.cloud / deps.dataRoot）：
 *   单测注入假对象即可，不需要真实 Ollama 或云端 Key。
 *
 * 能力清单随包放 assets/model-capabilities.json（data/** 被打包排除），
 * 首次读取时复制到 data/coding/model-capabilities.json，之后以 data 副本为准（用户可编辑）。
 */

const fs = require('fs');
const path = require('path');
const cfg = require('./config');

const TEMPLATE = path.join(__dirname, '..', 'assets', 'model-capabilities.json');
const DATA_FILE = () => path.join(cfg.dataRoot(), 'coding', 'model-capabilities.json');

let auditSink = null;
function setAuditSink(fn) { auditSink = typeof fn === 'function' ? fn : null; }
function audit(event) { if (auditSink) { try { auditSink(event); } catch (_) {} } }

/** 读能力清单：data 副本不存在则从 assets 模板复制（首次运行）。 */
function loadManifest(opts = {}) {
  const dataFile = (opts && opts.dataFile) || DATA_FILE();
  const template = (opts && opts.template) || TEMPLATE;
  try {
    if (!fs.existsSync(dataFile)) {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      if (fs.existsSync(template)) fs.copyFileSync(template, dataFile);
    }
    const j = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    return { ok: true, models: Array.isArray(j.models) ? j.models : [], source: dataFile };
  } catch (e) {
    return { ok: false, models: [], source: dataFile, reason: e.message };
  }
}

/** 把前端/modelRef 各种写法归一成清单里的 id 前缀匹配用。 */
function normalizeRef(ref) {
  if (!ref || typeof ref !== 'string') return '';
  return ref.trim()
    .replace(/^local:/i, 'ollama/')
    .replace(/^ollama:/i, 'ollama/')
    .replace(/^cloud:/i, 'cloud/');
}

/** 在清单中定位模型：先精确 id，再按裸模型名（去掉 source 前缀与 :tag）匹配。 */
function findModel(models, ref) {
  const r = normalizeRef(ref);
  if (!r) return null;
  const exact = models.find((m) => m.id === r);
  if (exact) return exact;
  const bare = r.replace(/^(ollama|cloud)\//i, '').split(':')[0].toLowerCase();
  return models.find((m) => {
    const mb = String(m.id || '').replace(/^(ollama|cloud)\//i, '').split(':')[0].toLowerCase();
    return mb === bare;
  }) || null;
}

/** 连接实测：本地探 ollama，云端探 cloud。返回 {up, reason}。可注入假实现。 */
async function probeConnection(model, deps = {}) {
  const ollama = deps.ollama || require('./ollama');
  const cloud = deps.cloud || require('./cloud');
  if (model.source === 'cloud') {
    try {
      const pub = typeof cloud.listPublic === 'function' ? cloud.listPublic() : [];
      const usable = Array.isArray(pub) ? pub.some((m) => m && m.usable) : false;
      const hasKey = typeof cloud.hasKey === 'function' && cloud.hasKey();
      return usable || hasKey
        ? { up: true, reason: '' }
        : { up: false, reason: '云端模型未配置可用密钥/地址（见设置页）' };
    } catch (e) {
      return { up: false, reason: '云端连接探测失败：' + e.message };
    }
  }
  // 本地
  try {
    const st = await ollama.status(true);
    if (!st || !st.up) return { up: false, reason: '本机 Ollama 未运行' };
    const bare = String(model.id || '').replace(/^ollama\//i, '').split(':')[0].toLowerCase();
    if (bare) {
      const list = await ollama.listModels(true);
      const got = (Array.isArray(list) ? list : []).some((m) => String(m.name || '').split(':')[0].toLowerCase() === bare);
      if (!got) return { up: false, reason: `本机未安装模型 ${bare}（请先拉取）` };
    }
    return { up: true, reason: '' };
  } catch (e) {
    return { up: false, reason: '本地连接探测失败：' + e.message };
  }
}

/**
 * 能力预检主判定。
 * @param {{stack:string, complexity:number}} taskSpec 任务规格（由 coding-intent / 调用方给出）
 * @param {string} modelRef 当前模型引用
 * @param {object} [deps] {models, ollama, cloud, dataFile, template} 可注入，便于单测
 * @returns {Promise<{pass:boolean, reason:string, model:object|null, suggestModels:Array, checks:object}>}
 */
async function check(taskSpec, modelRef, deps = {}) {
  const spec = taskSpec || {};
  const stack = String(spec.stack || '').toLowerCase();
  const complexity = Math.max(1, Math.min(5, Number(spec.complexity) || 1));

  const manifest = Array.isArray(deps.models)
    ? { ok: true, models: deps.models }
    : loadManifest(deps);
  const models = manifest.models.filter((m) => m && m.status === 'active');

  const checks = { foundInManifest: false, connected: false, stackOk: false, complexityOk: false };
  const fail = (reason, extra = {}) => {
    const out = {
      pass: false, reason, model: null, suggestModels: suggest(models, stack, complexity), checks,
      manifestOk: manifest.ok, ...extra,
    };
    audit({ type: 'capability_block', stack, complexity, modelRef: normalizeRef(modelRef), reason });
    return out;
  };

  const model = findModel(models, modelRef);
  if (!model) {
    return fail(manifest.ok
      ? `模型未在能力清单启用或未找到：${normalizeRef(modelRef) || '(未指定)'}`
      : `能力清单读取失败：${manifest.reason || '未知原因'}`);
  }
  checks.foundInManifest = true;

  const conn = await probeConnection(model, deps);
  if (!conn.up) return fail(`模型当前不可达：${conn.reason}`, { model });
  checks.connected = true;

  const stackScore = Number((model.stacks || {})[stack] || 0);
  if (stackScore < 2) {
    return fail(`当前模型对技术栈 ${stack || '(未指定)'} 的能力不足（评分 ${stackScore}/3，需 >=2）`, { model });
  }
  checks.stackOk = true;

  const maxC = Number(model.maxComplexity) || 1;
  if (complexity > maxC) {
    return fail(`当前模型可处理复杂度 <=${maxC}，本任务为 ${complexity}`, { model });
  }
  checks.complexityOk = true;

  audit({ type: 'capability_pass', stack, complexity, modelId: model.id });
  return { pass: true, reason: '', model, suggestModels: suggest(models, stack, complexity, model.id), checks, manifestOk: manifest.ok };
}

/** 筛出能胜任该任务的其它 active 模型。 */
function suggest(models, stack, complexity, excludeId) {
  return (Array.isArray(models) ? models : [])
    .filter((m) => m && m.status === 'active' && m.id !== excludeId)
    .filter((m) => Number((m.stacks || {})[stack] || 0) >= 2 && (Number(m.maxComplexity) || 0) >= complexity)
    .map((m) => ({ id: m.id, label: m.label || m.id, source: m.source, contextWindow: m.contextWindow }));
}

/** 供 GET /api/models/capabilities：清单 + 每条连接状态（仅展示，不判定）。 */
async function describe(deps = {}) {
  const manifest = loadManifest(deps);
  const models = [];
  for (const m of manifest.models) {
    const active = m.status === 'active';
    const conn = active ? await probeConnection(m, deps) : { up: false, reason: '未启用' };
    models.push({ ...m, reachable: conn.up, reachReason: conn.reason });
  }
  return { ok: manifest.ok, source: manifest.source, models };
}

module.exports = {
  check, describe, loadManifest, findModel, normalizeRef, probeConnection, suggest, setAuditSink,
  TEMPLATE, DATA_FILE,
};
