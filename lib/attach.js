'use strict';
// 对话附件：问答时随问题一起发送的图片 / 文档
// 存储：data/attachments/<id>/{meta.json, raw.<ext>, text.txt}
// - 图片保留原文件，交给多模态模型看图（不落文本）
// - 文档复用知识库的解析器抽正文，作为【资料】注入提示词，并生成可溯源引用

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const extract = require('./extract');

const cfg = require('./config');
const DATA_DIR = cfg.dataRoot();
const DIR = path.join(DATA_DIR, 'attachments');

const MAX_BYTES = 40 * 1024 * 1024;
const KEEP_MS = 7 * 24 * 3600 * 1000; // 附件保留 7 天，避免无限增长
const MAX_TEXT_STORE = 400000;        // 落盘上限（注入提示词时会再截断）

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']);
const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json; charset=utf-8',
};

function ensure() {
  fs.mkdirSync(DIR, { recursive: true });
}

function newId() {
  return Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

function dirOf(id) {
  return path.join(DIR, String(id || '').replace(/[^\w-]/g, ''));
}

function metaPath(id) {
  return path.join(dirOf(id), 'meta.json');
}

function guessMime(ext) {
  return MIME[String(ext || '').toLowerCase()] || 'application/octet-stream';
}

// 原始文件名（浏览器 multipart 按 latin1 传中文，还原成 UTF-8）
function decodeName(raw) {
  const s = String(raw || '').trim() || '未命名文件';
  try {
    const fixed = Buffer.from(s, 'latin1').toString('utf8');
    if (!fixed.includes('\uFFFD')) return fixed;
  } catch (_) {}
  return s;
}

async function save({ buffer, name, mime }) {
  if (!buffer || !buffer.length) throw new Error('文件内容为空');
  if (buffer.length > MAX_BYTES) throw new Error('单个附件不能超过 40MB');
  ensure();

  const id = newId();
  const cleanName = decodeName(name);
  const ext = extract.extOf(cleanName);
  const kind = IMAGE_EXT.has(ext) ? 'image' : 'doc';

  const dir = dirOf(id);
  fs.mkdirSync(dir, { recursive: true });

  const meta = {
    id,
    name: cleanName,
    ext,
    kind,
    mime: mime || guessMime(ext),
    size: buffer.length,
    createdAt: Date.now(),
    chars: 0,
    pages: 0,
  };

  // 原文件始终落盘：图片要给模型看，文档要能「打开原文件」
  fs.writeFileSync(path.join(dir, `raw.${ext || 'bin'}`), buffer);

  if (kind === 'doc') {
    if (!extract.SUPPORTED.has(ext)) {
      throw new Error(`暂不支持 .${ext || '未知'} 格式（支持图片、PDF、Word、Excel、PPT、文本）`);
    }
    const r = await extract.extract(buffer, cleanName);
    const text = String(r.text || '');
    meta.chars = text.length;
    meta.pages = (r.units || []).filter((u) => u.page || u.kind === 'page').length;
    fs.writeFileSync(path.join(dir, 'text.txt'), text.slice(0, MAX_TEXT_STORE), 'utf8');
    if (!meta.pages && (r.meta && r.meta.pages)) meta.pages = r.meta.pages;
  }

  fs.writeFileSync(metaPath(id), JSON.stringify(meta, null, 1), 'utf8');
  return publicView(meta);
}

function get(id) {
  if (!id) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), 'utf8'));
  } catch (_) {
    return null;
  }
}

function filePath(id) {
  const m = get(id);
  if (!m) return null;
  const p = path.join(dirOf(id), `raw.${m.ext || 'bin'}`);
  return fs.existsSync(p) ? p : null;
}

function textOf(id) {
  try {
    return fs.readFileSync(path.join(dirOf(id), 'text.txt'), 'utf8');
  } catch (_) {
    return '';
  }
}

// 图片 → base64（Ollama 要纯 base64，不带 data: 前缀）
function imageBase64(id) {
  try {
    return fs.readFileSync(filePath(id)).toString('base64');
  } catch (_) {
    return '';
  }
}

function dataUrl(id) {
  const m = get(id);
  if (!m) return '';
  const b = imageBase64(id);
  return b ? `data:${m.mime || guessMime(m.ext)};base64,${b}` : '';
}

function remove(id) {
  try {
    fs.rmSync(dirOf(id), { recursive: true, force: true });
    return true;
  } catch (_) {
    return false;
  }
}

// 附件只服务于对话，过期自动清掉，避免磁盘被慢慢撑满
function sweep(keepMs = KEEP_MS) {
  let n = 0;
  try {
    ensure();
    const now = Date.now();
    for (const d of fs.readdirSync(DIR)) {
      const p = path.join(DIR, d);
      try {
        const st = fs.statSync(p);
        if (now - st.mtimeMs > keepMs) {
          fs.rmSync(p, { recursive: true, force: true });
          n++;
        }
      } catch (_) {}
    }
  } catch (_) {}
  return n;
}

// 给前端/对话历史用的精简结构（不含正文，避免把历史撑大）
function publicView(m) {
  return {
    id: m.id,
    name: m.name,
    ext: m.ext,
    kind: m.kind,
    size: m.size,
    chars: m.chars || 0,
    pages: m.pages || 0,
    previewUrl: `/api/chat/attach/${m.id}/raw`,
  };
}

module.exports = {
  save, get, filePath, textOf, imageBase64, dataUrl, remove, sweep, publicView,
  guessMime, IMAGE_EXT, DIR, MAX_BYTES,
};
