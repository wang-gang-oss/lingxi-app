'use strict';
// 知识库文档正文提取：调用本地 Python（pypdfium2 / python-docx / openpyxl / python-pptx）。
// 老格式 doc/xls/ppt 由 Python 侧调用 LibreOffice 转换后再解析。

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const py = require('./python-runtime');

const SCRIPT = path.join(__dirname, 'extract.py');

// 支持索引的扩展名（文本类原样读）
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log', 'text', 'xml', 'html', 'htm']);
const OFFICE_EXT = new Set(['pdf', 'docx', 'docm', 'doc', 'wps', 'rtf', 'odt', 'xlsx', 'xlsm', 'xls', 'et', 'ods', 'pptx', 'pptm', 'ppt', 'dps', 'odp']);
const SUPPORTED = new Set([...TEXT_EXT, ...OFFICE_EXT]);

let probe = null;

function run(bin, args, input, timeout = 180000, env) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(env || {}) },
    });
    let out = '';
    let err = '';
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
    if (input) child.stdin.write(input);
    child.stdin.end();
  });
}

async function ready(force = false) {
  if (!force && probe) return probe;
  const st = await py.ready(force);
  probe = { bin: st.bin, pre: st.pre || [], ok: st.ok, pdf: st.pdf, error: st.error, env: st.env, source: st.source };
  return probe;
}

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

function tmpPath(name) {
  const dir = path.join(os.tmpdir(), 'lingxi-kb');
  fs.mkdirSync(dir, { recursive: true });
  const safe = String(name || 'file').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80);
  return path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safe}`);
}

/**
 * 提取文档正文。返回的分段（units）带有页码/章节等位置标签，用于回答溯源。
 * @param {Buffer} buffer 文件内容
 * @param {string} name 原始文件名（决定解析器）
 * @param {object} [opts]
 * @param {string} [opts.imgDir] 图片落盘目录；传入后抽取文档内嵌图片
 * @param {string} [opts.id] 文档 id，用于命名图片文件
 * @returns {Promise<{text:string, units:Array, images:Array, meta:object}>}
 */
async function extract(buffer, name, opts = {}) {
  const ext = extOf(name);
  if (!SUPPORTED.has(ext)) throw new Error(`暂不支持 .${ext || '未知'} 格式`);
  if (!buffer || !buffer.length) throw new Error('文件内容为空');

  // 纯文本直接在 Node 侧解码，省一次进程开销；文本类无内嵌图片
  if (TEXT_EXT.has(ext)) {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    return {
      text,
      units: [{ label: '正文', text, kind: 'text' }],
      images: [],
      meta: { kind: ext, chars: text.length, blocks: 1, native: 'node' },
    };
  }

  const st = await ready();
  if (!st.ok) throw new Error(st.error);

  const tmp = tmpPath(name);
  fs.writeFileSync(tmp, buffer);
  try {
    const input = { path: tmp, name };
    if (opts.imgDir) input.imgDir = opts.imgDir;
    if (opts.id) input.id = opts.id;
    const r = await run(st.bin, [...(st.pre || []), SCRIPT], JSON.stringify(input), 240000, st.env);
    let parsed = null;
    try {
      parsed = JSON.parse(String(r.out).trim().split('\n').pop());
    } catch (_) {}
    if (!parsed) {
      throw new Error((r.err || r.out || `解析器退出码 ${r.code}`).slice(0, 300));
    }
    if (!parsed.ok) throw new Error(parsed.error || '解析失败');
    const units = Array.isArray(parsed.units) && parsed.units.length
      ? parsed.units
      : [{ label: '正文', text: parsed.text || '', kind: 'text' }];
    return {
      text: parsed.text || '',
      units,
      images: Array.isArray(parsed.images) ? parsed.images : [],
      meta: parsed.meta || {},
    };
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

module.exports = { extract, ready, extOf, SUPPORTED, TEXT_EXT, OFFICE_EXT };
