'use strict';
// 真·Office 文件生成：调用本地 Python（python-docx / openpyxl / python-pptx）
// 不可用时由调用方回退到 md / csv / html。

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const py = require('./python-runtime');

const SCRIPT = path.join(__dirname, 'office.py');

let probe = null; // { bin, ok, error }

function run(bin, args, input, timeout = 120000, env) {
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

// 探测可用的 Python 解释器（只做一次），统一走 python-runtime（优先内置运行时）
async function ready(force = false) {
  if (!force && probe) return probe;
  const st = await py.ready(force);
  probe = { bin: st.bin, pre: st.pre || [], ok: st.ok, error: st.error, env: st.env, source: st.source };
  return probe;
}

async function build({ kind, title, subtitle, sections, references, theme, out, templatePath }) {
  const st = await ready();
  if (!st.ok) throw new Error(st.error);
  const payload = JSON.stringify({
    kind, title, subtitle, sections,
    references: Array.isArray(references) ? references : [],
    theme: theme || {}, out,
    template_path: templatePath || '',
  });
  const r = await run(st.bin, [...(st.pre || []), SCRIPT], payload, 180000, st.env);
  let parsed = null;
  try {
    parsed = JSON.parse(String(r.out).trim().split('\n').pop());
  } catch (_) {}
  if (!parsed || !parsed.ok) {
    const msg = (parsed && parsed.error) || r.err || r.out || `退出码 ${r.code}`;
    throw new Error(String(msg).slice(0, 400));
  }
  return parsed;
}

module.exports = { ready, build, SCRIPT };
