'use strict';
/**
 * 通过 GitHub REST API 推送当前仓库内容（适用于 github.com 被网络封锁、仅 api.github.com 可达的环境）。
 *
 * 用法：
 *   node scripts/push-to-github.js                     # 推送本地 HEAD 到 main
 *   node scripts/push-to-github.js "升级说明"           # 自定义 commit message
 *
 * 原理：读取本地 git 跟踪的文件 → 创建 blob（相同内容复用远端 sha）→ 建 tree → 建 commit → 更新分支引用。
 * 凭据来自 git credential helper（Windows 凭据管理器 / GCM），需先在本机登录 GitHub。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');

const OWNER = 'wang-gang-oss';
const REPO = 'lingxi-app';
const BRANCH = 'main';
const ROOT = path.join(__dirname, '..');
const API = 'api.github.com';

function getToken() {
  const out = execFileSync('git', ['credential', 'fill'], {
    cwd: ROOT,
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const m = /^password=(.+)$/m.exec(out);
  if (!m) throw new Error('无法获取 GitHub token，请先在本机登录 GitHub（git credential manager）');
  return m[1].trim();
}

function api(method, endpoint, token, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: API,
      path: endpoint,
      method,
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'lingxi-api-push',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        let parsed;
        try { parsed = buf ? JSON.parse(buf) : {}; } catch (_) { parsed = buf; }
        if (res.statusCode >= 400) reject(new Error(`${method} ${endpoint} -> ${res.statusCode}: ${JSON.stringify(parsed).slice(0, 400)}`));
        else resolve(parsed);
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  const message = process.argv[2] || `update: ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
  const token = getToken();
  console.log('✓ 已获取 GitHub token');

  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
    cwd: ROOT, encoding: 'utf8',
  }).trim().split('\n').filter(Boolean);
  console.log(`✓ 本地 ${files.length} 个文件待同步`);

  // 空仓库初始化
  try {
    await api('PUT', `/repos/${OWNER}/${REPO}/contents/.gitignore`, token, {
      message: 'chore: initialize repository',
      content: fs.readFileSync(path.join(ROOT, '.gitignore')).toString('base64'),
    });
    console.log('✓ 仓库已初始化');
  } catch (e) {
    if (!/422|already exists/.test(e.message)) throw e;
  }

  // 获取远端已有 tree（用于复用未变更文件的 blob sha，减少上传量）
  let remoteSha = new Map();
  try {
    const ref = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`, token);
    const ct = await api('GET', `/repos/${OWNER}/${REPO}/git/commits/${ref.object.sha}`, token);
    const rt = await api('GET', `/repos/${OWNER}/${REPO}/git/trees/${ct.tree.sha}?recursive=1`, token);
    for (const item of rt.tree || []) if (item.type === 'blob') remoteSha.set(item.path, item.sha);
    console.log(`✓ 远端已有 ${remoteSha.size} 个文件`);
  } catch (_) {}

  // 创建 blob：用「实际上传内容」计算 git blob sha（SHA-1("blob <len>\0"+content)），
  // 与远端 tree 的 sha 直接比对。注意不能用 `git hash-object file`——它默认应用
  // CRLF→LF 过滤器，与这里上传的原始字节不一致，会把改动文件误判为未变而跳过。
  const crypto = require('crypto');
  const gitBlobSha = (buf) => crypto.createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
  const tree = [];
  let reused = 0, uploaded = 0;
  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const content = fs.readFileSync(path.join(ROOT, rel));
    const localSha = gitBlobSha(content);
    if (remoteSha.has(rel) && remoteSha.get(rel) === localSha) {
      tree.push({ path: rel, mode: '100644', type: 'blob', sha: remoteSha.get(rel) });
      reused++;
    } else {
      const blob = await api('POST', `/repos/${OWNER}/${REPO}/git/blobs`, token, {
        content: content.toString('base64'), encoding: 'base64',
      });
      tree.push({ path: rel, mode: '100644', type: 'blob', sha: blob.sha });
      uploaded++;
    }
    if ((i + 1) % 20 === 0 || i === files.length - 1) {
      console.log(`  处理 ${i + 1}/${files.length}（新上传 ${uploaded}，复用 ${reused}）`);
    }
  }

  const treeObj = await api('POST', `/repos/${OWNER}/${REPO}/git/trees`, token, { tree });
  console.log('✓ tree:', treeObj.sha.slice(0, 8));

  let parent = null;
  try {
    const ref = await api('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`, token);
    parent = ref.object.sha;
  } catch (_) {}
  const commit = await api('POST', `/repos/${OWNER}/${REPO}/git/commits`, token, {
    message, tree: treeObj.sha, ...(parent ? { parents: [parent] } : {}),
  });
  console.log('✓ commit:', commit.sha.slice(0, 8), '-', message);

  if (parent) {
    await api('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, token, { sha: commit.sha, force: false });
  } else {
    await api('POST', `/repos/${OWNER}/${REPO}/git/refs`, token, { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  }
  console.log(`\n✓ 完成: https://github.com/${OWNER}/${REPO}`);
}

main().catch((e) => { console.error('✗ 失败:', e.message); process.exit(1); });
