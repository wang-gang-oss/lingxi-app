'use strict';
/*
 * 代码地图离线自测（批次 2）。
 * 覆盖索引生成、符号/依赖/入口提取、按需读（含行范围）、越界拒绝、检索、哈希缓存。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cb = require('../lib/codebase');

let pass = 0;
const ok = (n, f) => { f(); pass++; console.log('  ✓', n); };
console.log('# 代码地图自测');

let root;
function fresh() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-map-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'index.js'), [
    'const express = require("express");',
    'function getWeather(city) {',
    '  return city;',
    '}',
    'class Cache {}',
    'module.exports = { getWeather };',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ dependencies: { express: '^4' }, devDependencies: { jest: '^29' } }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'skip.js'), 'should not be indexed');
  return root;
}

ok('map 生成索引：tree 排除 node_modules/隐藏文件', () => {
  fresh();
  const idx = cb.map(root);
  assert.ok(idx.tree.includes('src/index.js'));
  assert.ok(idx.tree.includes('package.json'));
  assert.ok(!idx.tree.some((f) => f.startsWith('node_modules')));
  assert.ok(!idx.tree.includes(cb.INDEX_NAME));
});

ok('提取符号：函数/类带文件与行号', () => {
  const idx = cb.getMap(root);
  const fn = idx.symbols.find((s) => s.name === 'getWeather');
  assert.ok(fn);
  assert.strictEqual(fn.kind, 'function');
  assert.strictEqual(fn.line, 2);
  assert.ok(idx.symbols.find((s) => s.name === 'Cache' && s.kind === 'class'));
});

ok('提取依赖与入口', () => {
  const idx = cb.getMap(root);
  assert.ok(idx.deps.includes('express'));
  assert.ok(idx.deps.includes('jest'));
  assert.ok(idx.entry.includes('src/index.js'));
});

ok('read 读全文与行范围', () => {
  const full = cb.read(root, 'src/index.js');
  assert.strictEqual(full.ok, true);
  assert.match(full.content, /getWeather/);
  const part = cb.read(root, 'src/index.js', { start: 2, end: 4 });
  assert.strictEqual(part.start, 2);
  assert.strictEqual(part.end, 4);
  assert.strictEqual(part.content.split('\n').length, 3);
});

ok('read 拒绝工作区外路径', () => {
  const r = cb.read(root, '../outside.js');
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /越界/);
});

ok('search 关键词命中 file:line', () => {
  const hits = cb.search(root, 'getWeather');
  assert.ok(hits.length >= 1);
  assert.strictEqual(hits[0].file, 'src/index.js');
  assert.strictEqual(hits[0].line, 2);
});

ok('symbolsOf 按名定位', () => {
  const syms = cb.symbolsOf(root, 'getWeather');
  assert.ok(syms.length >= 1);
  assert.strictEqual(syms[0].file, 'src/index.js');
});

ok('哈希缓存：未变文件被跳过（sig 不变）', () => {
  const before = cb.getMap(root);
  const sigBefore = before.files.find((f) => f.path === 'src/index.js').sig;
  cb.map(root);
  const after = cb.getMap(root);
  const sigAfter = after.files.find((f) => f.path === 'src/index.js').sig;
  assert.strictEqual(sigAfter, sigBefore);
});

ok('索引 hash 反映内容变化', () => {
  const h1 = cb.getMap(root).hash;
  fs.appendFileSync(path.join(root, 'src', 'index.js'), '\n// changed\n');
  const h2 = cb.map(root).hash;
  assert.notStrictEqual(h2, h1);
});

console.log(`总计：${pass} passed, 0 failed`);
