'use strict';
// 知识库存储 + 分块 + 真语义向量检索
// 索引：分块 → bge-m3 生成 embedding → 本地 JSON 落盘（无外部向量库依赖）
// 检索：向量余弦 + 关键词重叠的混合打分；嵌入不可用时回退 TF-IDF

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ollama = require('./ollama');
const reranker = require('./rerank');
const cfg = require('./config');

const DATA_DIR = path.join(cfg.dataRoot(), 'kb');
const FILES_DIR = path.join(cfg.dataRoot(), 'kb-files');
const IMAGE_DIR = path.join(cfg.dataRoot(), 'kb-images');

// 文档状态机：pending(排队) → processing(处理中) → ready(已就绪/可检索) | failed(失败)
// 上传改为异步队列后，状态由队列推进；检索只认 ready 的文档。
const STATE = { PENDING: 'pending', PROCESSING: 'processing', READY: 'ready', FAILED: 'failed' };
function isReady(d) { return !!d && (d.status === STATE.READY || d.status === '已索引'); }
function isFailed(d) { return !!d && (d.status === STATE.FAILED || d.status === '索引失败'); }

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}
function docPath(id) {
  return path.join(DATA_DIR, `${id}.json`);
}

// ---------- 原始文件留存（供回答引用跳转原文） ----------
function ensureFiles() {
  if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });
}
function filePath(id, ext) {
  return path.join(FILES_DIR, `${id}.${String(ext || 'bin').toLowerCase()}`);
}
function saveFile(id, ext, buffer) {
  ensureFiles();
  const p = filePath(id, ext);
  fs.writeFileSync(p, buffer);
  return p;
}
function removeFile(id, ext) {
  try {
    const p = filePath(id, ext);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (_) {}
}

// ---------- 文档内嵌图片留存（供回答引用卡展示） ----------
function ensureImageDir(id) {
  const dir = path.join(IMAGE_DIR, String(id));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function imagePath(id, name) {
  // 防目录穿越：只接受纯文件名
  const base = String(name || '').replace(/[\/\\]/g, '');
  if (!base || base === '.' || base === '..') return null;
  return path.join(IMAGE_DIR, String(id), base);
}

// 按段落/句子切分，控制单块长度并保留少量重叠
// 取上一块结尾的完整句子做重叠，避免把半句话拼到下一块开头（会显著干扰检索与精排）
function tailSentence(txt, max) {
  const m = String(txt || '').match(/[^。！？!?；;\n]*[。！？!?；;]\s*$/);
  if (!m) return '';
  const s = m[0].trim();
  return s.length <= max ? s : '';
}

// 分块参数默认值来自系统设置（chunk_size / overlap），调用方仍可显式覆盖。
// 每次调用都重新读配置，改完设置后新导入的文档立即按新参数切分。
function chunkText(text, { size = null, overlap = null } = {}) {
  const rc = cfg.rag();
  const SZ = Number(size) > 0 ? Math.round(Number(size)) : rc.chunkSize;
  const OV = overlap == null ? rc.overlap : Math.max(0, Math.round(Number(overlap)) || 0);
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n{1,}/).map((s) => s.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  for (const p of paras) {
    if (buf.length + p.length + 1 <= SZ) {
      buf = buf ? `${buf}\n${p}` : p;
    } else {
      if (buf) chunks.push(buf);
      if (p.length > SZ) {
        const sentences = p.match(/[^。！？\n]*[。！？\n]?/g) || [p];
        let sb = '';
        for (const s of sentences) {
          if ((sb + s).length > SZ) {
            if (sb) chunks.push(sb);
            sb = s;
          } else sb += s;
        }
        if (sb) chunks.push(sb);
        buf = '';
      } else {
        buf = p;
      }
    }
  }
  if (buf) chunks.push(buf);
  const out = [];
  for (let i = 0; i < chunks.length; i++) {
    let c = chunks[i];
    if (i > 0 && OV > 0) {
      const prev = tailSentence(chunks[i - 1], OV);
      if (prev && !c.startsWith(prev)) c = `${prev}\n${c}`;
    }
    out.push(c.trim());
  }
  return out.filter(Boolean);
}

// ---------- 关键词（TF-IDF 回退用） ----------
function tokenize(text) {
  const t = String(text || '').toLowerCase();
  const ascii = t.match(/[a-z0-9]+/g) || [];
  const cjk = t.match(/[一-鿿]/g) || [];
  // 中文补二元组，提升关键词召回
  const bigrams = [];
  for (let i = 0; i < cjk.length - 1; i++) bigrams.push(cjk[i] + cjk[i + 1]);
  return ascii.concat(cjk, bigrams);
}

function cosineSparse(a, b) {
  let dot = 0, na = 0;
  for (const k in a) {
    if (b[k]) dot += a[k] * b[k];
    na += a[k] * a[k];
  }
  let nb = 0;
  for (const k in b) nb += b[k] * b[k];
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function cosineDense(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// 关键词重叠率（0..1），用于混合打分
function keywordScore(queryTokens, text) {
  if (!queryTokens.length) return 0;
  const tset = new Set(tokenize(text));
  let hit = 0;
  for (const t of new Set(queryTokens)) if (tset.has(t)) hit++;
  return hit / new Set(queryTokens).size;
}

function newId() {
  return crypto.randomBytes(6).toString('hex');
}
function saveDoc(doc) {
  ensureDir();
  fs.writeFileSync(docPath(doc.id), JSON.stringify(doc), 'utf8');
}
function getDoc(id) {
  try {
    return JSON.parse(fs.readFileSync(docPath(id), 'utf8'));
  } catch {
    return null;
  }
}
function listDocs() {
  ensureDir();
  const files = fs.readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'));
  const docs = files
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  docs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return docs;
}

// ---------- 建索引：分块 + 向量化 ----------
// 真实调用 bge-m3；失败时抛错，由调用方标记「索引失败」
// 注意：chunk 上的 loc（页码/章节）必须原样保留，回答溯源依赖它
async function indexDoc(doc, { texts } = {}) {
  const base = texts
    ? texts.map((t) => ({ text: typeof t === 'string' ? t : t.text, loc: (t && t.loc) || null }))
    : (doc.chunks || []).filter((c) => c && c.text);
  const list = base.map((c) => c.text).filter(Boolean);
  if (!list.length) throw new Error('无可索引文本');
  const vectors = await ollama.embed(list);
  const embModel = await ollama.pickEmbedModel();
  const next = {
    ...doc,
    chunks: base.map((c, i) => ({ ...c, embedding: vectors[i] })),
    chunkCount: base.length,
    status: STATE.READY,
    embeddedBy: embModel,
    embDims: vectors[0] ? vectors[0].length : 0,
    indexedAt: Date.now(),
  };
  delete next.error;
  saveDoc(next);
  return next;
}

// 惰性补嵌入：历史文档（无 embedding）在首次检索时补上
async function ensureEmbeddings(docs) {
  const st = await ollama.status();
  if (!st.up) return docs;
  const pending = docs.filter((d) => (d.chunks || []).some((c) => c.text && !c.embedding));
  if (!pending.length) return docs;
  for (const d of pending) {
    try {
      const texts = (d.chunks || []).map((c) => c.text).filter(Boolean);
      if (!texts.length) continue;
      const upgraded = await indexDoc(d, { texts });
      const i = docs.findIndex((x) => x.id === d.id);
      if (i >= 0) docs[i] = upgraded;
    } catch (e) {
      console.error(`[kb] 补嵌入失败 ${d.name}: ${e.message}`);
    }
  }
  return docs;
}

// ---------- 检索：混合打分（向量 + 关键词） → 可选二阶段精排 ----------
async function retrieve(query, { kbId = null, kbIds = null, topK = null, vectorWeight = 0.78, rerank = true } = {}) {
  // top_k 默认取系统设置；调用方显式传入时以调用方为准（如生成链路固定取少量片段）
  const rc = cfg.rag();
  const kRaw = Number(topK);
  topK = Number.isFinite(kRaw) && kRaw > 0 ? Math.min(12, Math.round(kRaw)) : rc.topK;
  let docs = listDocs().filter(isReady);
  // kbIds 为数组时按集合过滤（多选文档）；null/undefined 表示整个知识库
  const ids = Array.isArray(kbIds) ? kbIds.filter(Boolean) : kbId ? [kbId] : null;
  if (ids) {
    if (!ids.length) return [];
    const set = new Set(ids);
    docs = docs.filter((d) => set.has(d.id));
  }
  if (!docs.length) return [];

  const st = await ollama.status();
  if (st.up) docs = await ensureEmbeddings(docs);

  // 收集候选块（带来源位置，供回答溯源）
  const pool = [];
  for (const d of docs) {
    (d.chunks || []).forEach((ch, idx) => {
      if (!ch.text) return;
      pool.push({
        docId: d.id,
        docName: d.name,
        docType: d.type || null,
        loc: ch.loc || null,
        page: ch.page || null,
        chunkIndex: idx,
        text: ch.text,
        embedding: ch.embedding || null,
        // 命中块自身挂载的配图（PDF/PPTX 按页精确挂接）
        images: Array.isArray(ch.images) && ch.images.length ? ch.images : null,
        // 整篇文档的配图（DOCX/XLSX 无可靠页码，按文档归集），块无图时兜底
        docImages: Array.isArray(d.images) && d.images.length ? d.images : null,
      });
    });
  }
  if (!pool.length) return [];

  const qTokens = tokenize(query);
  const hasVec = pool.some((p) => p.embedding);
  let qEmb = null;
  if (st.up && hasVec) {
    try {
      qEmb = (await ollama.embed(query))[0];
    } catch (e) {
      console.error('[kb] 查询向量化失败，回退关键词:', e.message);
    }
  }

  // 无向量可用 → 纯关键词排序
  if (!qEmb) {
    const scored = pool.map((p) => ({ ...p, score: keywordScore(qTokens, p.text) }))
      .sort((a, b) => b.score - a.score);
    return diversify(scored, topK).map(({ embedding, ...rest }) => ({ ...rest, mode: 'keyword' }));
  }

  const scored = pool.map((p) => {
    const vs = p.embedding ? cosineDense(qEmb, p.embedding) : 0;
    const ks = keywordScore(qTokens, p.text);
    return {
      docId: p.docId,
      docName: p.docName,
      docType: p.docType,
      loc: p.loc,
      page: p.page,
      chunkIndex: p.chunkIndex,
      text: p.text,
      images: p.images,
      docImages: p.docImages,
      score: Number((vs * vectorWeight + ks * (1 - vectorWeight)).toFixed(4)),
      vectorScore: Number(vs.toFixed(4)),
      keywordScore: Number(ks.toFixed(4)),
    };
  });
  scored.sort((a, b) => b.score - a.score);

  // 二阶段精排：用本地模型对初排候选重新打分，再与混合分融合
  if (rerank && scored.length >= 3 && String(query).length >= 4) {
    try {
      const poolSize = Math.min(8, Math.max(topK * 2, 6));
      const pool = scored.slice(0, poolSize);
      const scores = await reranker.rerank(query, pool.map((p) => p.text));
      if (scores) {
        pool.forEach((p, i) => {
          p.hybridScore = p.score;
          p.rerankScore = scores[i];
          p.score = reranker.fuse(p.hybridScore, scores[i]);
        });
        pool.sort((a, b) => b.score - a.score);
        return diversify(pool, topK).map((s) => ({ ...s, mode: 'hybrid+rerank' }));
      }
    } catch (e) {
      console.error('[kb] 精排失败，使用初排结果:', e.message);
    }
  }

  return diversify(scored, topK).map((s) => ({ ...s, mode: 'hybrid' }));
}

// 检索范围覆盖多篇文档时，保证每个文档先占一个名额，避免名额被单篇吃光
function diversify(list, topK) {
  if (topK <= 1 || list.length <= topK) return list.slice(0, topK);
  const heads = new Map();
  for (const s of list) if (!heads.has(s.docId)) heads.set(s.docId, s);
  if (heads.size < 2) return list.slice(0, topK);

  const picked = [];
  const used = new Set();
  const key = (s) => s.docId + ':' + s.chunkIndex;
  // 各文档的最高分块（最多占 topK-1 席，留一席给全局最高分兜底）
  const headList = [...heads.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(heads.size, topK - 1));
  for (const h of headList) {
    picked.push(h);
    used.add(key(h));
  }
  // 剩余名额按全局分数补齐
  for (const s of list) {
    if (picked.length >= topK) break;
    if (used.has(key(s))) continue;
    picked.push(s);
    used.add(key(s));
  }
  return picked.sort((a, b) => b.score - a.score).slice(0, topK);
}

// 组装 RAG 上下文（带来源与位置，模型可直接引用编号）
function buildContext(retrieved, startN = 1) {
  if (!retrieved.length) return '';
  return retrieved
    .map((r, i) => {
      const where = r.loc ? ` · ${r.loc}` : '';
      const imgCount = (r.images && r.images.length) || (r.docImages && r.docImages.length) || 0;
      const imgNote = imgCount
        ? `\n（该段落所在文档含 ${imgCount} 张配图，可在回答中提示用户查看引用来源里的「配图」，不要凭空描述图片内容）`
        : '';
      return `[资料${startN + i}] 来源《${r.docName}》${where}${imgNote}\n${r.text}`;
    })
    .join('\n\n');
}

// 把命中块整理成前端可渲染的「引用条目」
function toCitations(hits) {
  return (hits || []).map((h, i) => {
    // 优先用命中块自身挂载的配图（PDF/PPTX 按页精确）；否则用整篇文档的配图兜底（DOCX/XLSX）
    const rawImgs = (h.images && h.images.length ? h.images : h.docImages || []).slice(0, 4);
    const images = rawImgs
      .filter((im) => im && im.file)
      .map((im) => ({
        url: `/api/kb/${encodeURIComponent(h.docId)}/image/${encodeURIComponent(im.file)}`,
        page: im.page != null ? im.page : null,
        w: im.w || null,
        h: im.h || null,
      }));
    return {
      n: i + 1,
      docId: h.docId,
      docName: h.docName,
      docType: h.docType || null,
      loc: h.loc || null,
      page: h.page || null,
      // 展示用片段：去掉解析阶段加的 markdown 标题符，压平空白
      snippet: String(h.text || '')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220),
      images,
      score: h.score,
    };
  });
}

function stats() {
  const docs = listDocs();
  return {
    docs: docs.length,
    indexed: docs.filter(isReady).length,
    pending: docs.filter((d) => d.status === STATE.PENDING).length,
    processing: docs.filter((d) => d.status === STATE.PROCESSING).length,
    failed: docs.filter(isFailed).length,
    chunks: docs.reduce((n, d) => n + (d.chunkCount || (d.chunks ? d.chunks.length : 0)), 0),
  };
}

// ---------- 文档分组 ----------
// 分组只是文档上的一个标签（groupId），单独落一个 json，删除分组时文档回到「未分组」
const GROUPS_FILE = path.join(cfg.dataRoot(), 'kb-groups.json');

function loadGroups() {
  try {
    const list = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
    return Array.isArray(list) ? list.filter((g) => g && g.id && g.name) : [];
  } catch (_) {
    return [];
  }
}
function saveGroups(list) {
  try {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (e) {
    throw new Error('分组保存失败：' + e.message);
  }
  return list;
}
function listGroups() {
  const counts = {};
  let ungrouped = 0;
  for (const d of listDocs()) {
    if (d.groupId) counts[d.groupId] = (counts[d.groupId] || 0) + 1;
    else ungrouped++;
  }
  const groups = loadGroups()
    .map((g) => ({ id: g.id, name: g.name, createdAt: g.createdAt || 0, count: counts[g.id] || 0 }))
    .sort((a, b) => a.createdAt - b.createdAt);
  return { groups, ungrouped };
}
function normGroupName(name) {
  const n = String(name == null ? '' : name).replace(/\s+/g, ' ').trim();
  if (!n) throw new Error('分组名称不能为空');
  if (n.length > 20) throw new Error('分组名称不超过 20 个字');
  return n;
}
function addGroup(name) {
  const n = normGroupName(name);
  const list = loadGroups();
  if (list.some((g) => g.name === n)) throw new Error(`分组「${n}」已存在`);
  if (list.length >= 30) throw new Error('分组数量已达上限（30 个）');
  const g = { id: crypto.randomBytes(4).toString('hex'), name: n, createdAt: Date.now() };
  list.push(g);
  saveGroups(list);
  return { id: g.id, name: g.name, createdAt: g.createdAt, count: 0 };
}
function renameGroup(id, name) {
  const n = normGroupName(name);
  const list = loadGroups();
  const g = list.find((x) => x.id === id);
  if (!g) throw new Error('分组不存在');
  if (list.some((x) => x.id !== id && x.name === n)) throw new Error(`分组「${n}」已存在`);
  g.name = n;
  saveGroups(list);
  return { id: g.id, name: g.name, createdAt: g.createdAt };
}
function removeGroup(id) {
  const list = loadGroups();
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) throw new Error('分组不存在');
  const [removed] = list.splice(idx, 1);
  saveGroups(list);
  // 组内文档退回到「未分组」，不删文档
  let moved = 0;
  for (const d of listDocs()) {
    if (d.groupId === id) {
      d.groupId = null;
      saveDoc(d);
      moved++;
    }
  }
  return { id: removed.id, name: removed.name, moved };
}
function setDocGroup(docId, groupId) {
  const d = getDoc(docId);
  if (!d) throw new Error('文档不存在');
  const gid = groupId ? String(groupId) : null;
  if (gid && !loadGroups().some((g) => g.id === gid)) throw new Error('分组不存在');
  d.groupId = gid;
  saveDoc(d);
  return { id: d.id, name: d.name, groupId: gid };
}

// 中文高频虚词 / 通用词：它们几乎每篇文档都有，不能用来证明「主题相同」
const CJK_STOP = new Set([
  '我们', '你们', '他们', '什么', '怎么', '如何', '可以', '需要', '一个', '这个', '那个',
  '以及', '或者', '如果', '因为', '所以', '但是', '然后', '进行', '通过', '的是', '不是',
  '没有', '这些', '那些', '其中', '对于', '关于', '由于', '时候', '问题', '也是', '还有',
  '就是', '可能', '应该', '不能', '已经', '并且', '而且', '虽然', '他的', '她的', '这里',
  '那里', '一下', '是否', '以上', '以下', '方面', '情况', '用于', '用来', '能够', '必须',
]);
function cjkBigrams(text) {
  const cjk = (String(text || '').match(/[一-龥]+/g) || []).join('');
  const set = new Set();
  for (let i = 0; i + 1 < cjk.length; i++) {
    const g = cjk.slice(i, i + 2);
    if (!CJK_STOP.has(g)) set.add(g);
  }
  return set;
}

// 知识库命中片段是否「主题一致」：模糊问句可能同时命中多份不相关文档。
// 按「文档」聚合（同一文档的多段合起来算一份），判断是否存在跨文档共享的关键词：
//   · 多份文档共享同一批关键词 → 同主题，可直接作答；
//   · 彼此毫无交集（询价手册 vs 世界杯）→ 主题分散，需要澄清。
function isCoherent(retrieved) {
  const rs = (retrieved || []).filter(Boolean);
  if (!rs.length) return true;
  const { extractEntities } = require('./websearch');
  const byDoc = new Map(); // docKey -> Set(tokens)
  for (const r of rs) {
    const key = r.docName || r.docId || '?';
    if (!byDoc.has(key)) byDoc.set(key, new Set());
    const bucket = byDoc.get(key);
    const text = String(r.text || '').slice(0, 400);
    for (const g of cjkBigrams(text)) bucket.add(g);
    for (const e of extractEntities(text)) if (/[A-Za-z]/.test(e)) bucket.add(e.toLowerCase());
  }
  const docs = [...byDoc.values()];
  if (docs.length <= 1) return true; // 只有一份文档，主题是确定的
  const cnt = new Map();
  for (const s of docs) for (const t of s) cnt.set(t, (cnt.get(t) || 0) + 1);
  const need = Math.max(2, Math.ceil(docs.length * 0.5));
  // 2 份文档时要求至少 2 个共享词，避免一个泛词就误判为同主题
  const shared = [...cnt.values()].filter((n) => n >= need).length;
  return shared >= (docs.length >= 3 ? 1 : 2);
}

// 把命中的文档名整理成候选主题，供模型具象化反问
function docsForClarify(retrieved) {
  const seen = new Set();
  const out = [];
  for (const r of retrieved || []) {
    const name = r.docName;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    // 带上 docId：用户选中后可直接把检索范围锁到这篇文档
    out.push({ title: name, site: '知识库文档', docId: r.docId || '' });
  }
  return out;
}

// ---------- 切换向量化模型后的向量维护 ----------
// 不同嵌入模型维度不同，旧向量留着比没有更糟（相似度算出来是噪声），
// 所以切换模型时统一清空向量并让文档回到 pending，交给入库队列重建。
function clearEmbeddings() {
  let n = 0;
  for (const d of listDocs()) {
    const chunks = (d.chunks || []).map((c) => {
      const { embedding, ...rest } = c;
      return rest;
    });
    saveDoc({
      ...d,
      chunks,
      embDims: 0,
      embeddedBy: '',
      status: d.status === STATE.READY ? STATE.PENDING : d.status,
      error: undefined,
    });
    n++;
  }
  return n;
}

// 找出「向量由别的模型生成」的文档，供切换模型后提示需要重建
function docsNeedingReindex(model) {
  if (!model) return [];
  return listDocs().filter((d) => d.embeddedBy && d.embeddedBy !== model);
}

// 启动迁移：把旧版中文状态（已索引/索引中/索引失败）标准化为状态机枚举，避免存量文档掉出检索
function migrateStatuses() {
  const map = { '已索引': STATE.READY, '索引中': STATE.PROCESSING, '索引失败': STATE.FAILED };
  let n = 0;
  for (const d of listDocs()) {
    const next = map[d.status];
    if (!next) continue;
    const doc = { ...d, status: next };
    if (next === STATE.READY) delete doc.error;
    saveDoc(doc);
    n++;
  }
  if (n) console.log(`[kb] 状态机迁移完成：${n} 篇文档已标准化为 pending/processing/ready/failed`);
  return n;
}

module.exports = {
  chunkText,
  isCoherent,
  docsForClarify,
  saveDoc,
  getDoc,
  listDocs,
  indexDoc,
  retrieve,
  buildContext,
  toCitations,
  newId,
  stats,
  listGroups,
  addGroup,
  renameGroup,
  removeGroup,
  setDocGroup,
  DATA_DIR,
  FILES_DIR,
  IMAGE_DIR,
  filePath,
  saveFile,
  removeFile,
  ensureImageDir,
  imagePath,
  STATE,
  isReady,
  isFailed,
  migrateStatuses,
  clearEmbeddings,
  docsNeedingReindex,
};
