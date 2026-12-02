'use strict';
// MCP（Model Context Protocol）客户端：管理外部 MCP 服务、发现工具、调用工具。
// 支持两种传输：
//   stdio —— 以子进程方式启动本地 MCP 服务（command + args）
//   http  —— 连接远程 MCP 服务（优先 Streamable HTTP，失败回退 SSE）
// 连接按服务 id 缓存，避免每条消息重复握手/重启进程。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');

const cfg = require('./config');
const CFG_PATH = path.join(cfg.dataRoot(), 'mcp-servers.json');
const CLIENT_INFO = { name: 'lingxi-app', version: '1.0.0' };
const CONNECT_TIMEOUT = 30000; // 连接/握手（stdio 走 npx 冷启动会慢，留足时间）
const LIST_TIMEOUT = 15000;    // 列工具
const CALL_TIMEOUT = 45000;    // 调用工具

// serverId -> { client, transport, tools }
const connections = new Map();
// serverId -> Promise（并发去重，避免同一服务被同时连接多次）
const connecting = new Map();

// ---------- 配置读写 ----------
function readServers() {
  try {
    const raw = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.servers)) return raw.servers;
    return [];
  } catch (_) {
    return [];
  }
}

function writeServers(list) {
  fs.mkdirSync(path.dirname(CFG_PATH), { recursive: true });
  fs.writeFileSync(CFG_PATH, JSON.stringify({ servers: list }, null, 2), 'utf8');
}

/**
 * 猜一个服务的「网络属性」。
 * 默认偏保守：宁可把本地工具误判成联网（关闭联网时一起停用），
 * 也不要让联网工具在「已关闭联网」时偷偷出网——用户开关的语义必须兑现。
 */
function guessNetwork(s, transport) {
  if (s.network === 'web' || s.network === 'local') return s.network;
  if (transport === 'http') return 'web';
  const cmd = String(s.command || '').toLowerCase();
  const args = (Array.isArray(s.args) ? s.args : []).map(String).join(' ').toLowerCase();
  // npx / uvx / docker 拉起的服务几乎都是对接外部 API 的（天气、搜索、地图、SaaS）
  if (/(^|[/\\\s])(npx|uvx|pipx|docker|deno|bunx)(\s|$)/.test(cmd)) return 'web';
  // 指向本地脚本的，按本地处理
  if (/[^\s]+\.(js|cjs|mjs|py|ts)$/.test(args) && !/https?:/.test(args)) return 'local';
  // 名字/参数里带这些词的，基本都要出网
  if (/(weather|web|http|fetch|search|browser|crawl|news|maps?|geo|stock|finance|sms|mail)/i.test(s.name + ' ' + args)) return 'web';
  return 'local';
}

function normalizeServer(s) {
  if (!s || typeof s !== 'object') return null;
  const transport = s.transport === 'http' ? 'http' : 'stdio';
  /*
   * 网络属性：决定「关闭联网」时这个服务的工具还能不能用。
   *   http 传输 → 请求必然走外网，默认 web
   *   stdio 传输 → 本地子进程，但 npx 拉的一堆服务其实都在调外部 API，
   *                所以按启动命令/名称猜一个更接近事实的默认值，并允许用户显式改写
   */
  const network = guessNetwork(s, transport);
  const out = {
    id: s.id || crypto.randomBytes(6).toString('hex'),
    name: String(s.name || '未命名服务').trim().slice(0, 60) || '未命名服务',
    transport,
    network,
    enabled: s.enabled !== false,
    createdAt: s.createdAt || Date.now(),
  };
  if (transport === 'stdio') {
    out.command = String(s.command || '').trim();
    out.args = Array.isArray(s.args) ? s.args.map(String) : [];
    out.env = s.env && typeof s.env === 'object' ? s.env : {};
  } else {
    out.url = String(s.url || '').trim();
    out.headers = s.headers && typeof s.headers === 'object' ? s.headers : {};
  }
  return out;
}

function listServers() {
  return readServers().map(normalizeServer).filter(Boolean);
}

function getServer(id) {
  return listServers().find((s) => s.id === id) || null;
}

function usableServer(s) {
  return !!(s.enabled && (s.transport === 'http' ? s.url : s.command));
}

/**
 * 是否有可用服务。
 * @param {{allowNetwork?: boolean}} opts allowNetwork=false 时排除标记为 web 的服务
 *        （「关闭联网」必须同步关掉工具的联网能力，否则开关形同虚设）
 */
function hasEnabledServers(opts = {}) {
  const allowNetwork = opts.allowNetwork !== false;
  return listServers().some((s) => usableServer(s) && (allowNetwork || s.network !== 'web'));
}

function addServer(input) {
  const s = normalizeServer(input);
  if (!s) throw new Error('无效的服务配置');
  if (s.transport === 'stdio' && !s.command) throw new Error('stdio 服务需要填写启动命令（如 npx / node）');
  if (s.transport === 'http' && !/^https?:\/\//i.test(s.url)) throw new Error('http 服务需要填写有效的 URL');
  const list = listServers();
  // 同名覆盖（方便重复添加时更新）
  const idx = list.findIndex((x) => x.name === s.name);
  if (idx >= 0) {
    s.id = list[idx].id;
    list[idx] = s;
    close(s.id);
  } else {
    list.push(s);
  }
  writeServers(list);
  return s;
}

function updateServer(id, patch) {
  const list = listServers();
  const idx = list.findIndex((x) => x.id === id);
  if (idx < 0) throw new Error('服务不存在');
  const merged = normalizeServer({ ...list[idx], ...patch, id });
  list[idx] = merged;
  writeServers(list);
  // 配置变了，旧连接作废
  close(id);
  return merged;
}

function removeServer(id) {
  const list = listServers();
  const next = list.filter((x) => x.id !== id);
  if (next.length === list.length) throw new Error('服务不存在');
  close(id);
  writeServers(next);
  return { ok: true };
}

function setEnabled(id, enabled) {
  const s = updateServer(id, { enabled: !!enabled });
  if (!s.enabled) close(id);
  return s;
}

// ---------- 连接管理 ----------
function withTimeout(p, ms, msg) {
  let timer;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(msg || '操作超时')), ms); }),
  ]);
}

async function createClient(server) {
  const client = new Client(CLIENT_INFO, { capabilities: {} });
  if (server.transport === 'http') {
    const url = new URL(server.url);
    const requestInit = Object.keys(server.headers || {}).length ? { headers: server.headers } : undefined;
    try {
      const t = new StreamableHTTPClientTransport(url, { requestInit });
      await withTimeout(client.connect(t), CONNECT_TIMEOUT, '连接 Streamable HTTP 超时');
      return { client, transport: t };
    } catch (e) {
      // 回退到旧版 SSE 传输
      try { await client.close?.(); } catch (_) {}
      const client2 = new Client(CLIENT_INFO, { capabilities: {} });
      const t2 = new SSEClientTransport(url, { requestInit });
      await withTimeout(client2.connect(t2), CONNECT_TIMEOUT, '连接 SSE 超时');
      return { client: client2, transport: t2 };
    }
  }
  // stdio
  // 中文场景：天气类 MCP（如 @dangahagan/weather-mcp）默认走美式单位（华氏度/英里/12小时制），
  // 对国内用户极不友好——模型会把「60°F」「5 mph」这类数值原样搬给中文用户，
  // 看起来就像「回答根本不对」。这里在未显式配置的前提下，默认注入公制单位环境变量，
  // 让天气工具直接返回摄氏度/公里/24 小时制，从源头消除单位错乱。
  const env = { ...process.env };
  if (/weather/i.test(`${server.name} ${server.command || ''}`) && !Object.keys(server.env || {}).some((k) => /^WEATHER_/i.test(k))) {
    env.WEATHER_UNITS = 'metric';
    env.WEATHER_TEMPERATURE_UNIT = 'C';
    env.WEATHER_WIND_SPEED_UNIT = 'kmh';
    env.WEATHER_DISTANCE_UNIT = 'km';
    env.WEATHER_TIME_FORMAT = '24h';
  }
  Object.assign(env, server.env || {}); // 用户显式配置优先于上面的默认值
  const t = new StdioClientTransport({ command: server.command, args: server.args || [], env });
  await withTimeout(client.connect(t), CONNECT_TIMEOUT, '启动本地 MCP 服务超时');
  return { client, transport: t };
}

// 确保已连接并拿到工具列表；返回 { client, tools }
async function ensureConnected(server) {
  const cached = connections.get(server.id);
  if (cached && cached.client) return cached;
  if (connecting.has(server.id)) return connecting.get(server.id);

  const p = (async () => {
    const { client, transport } = await createClient(server);
    try {
      const listed = await withTimeout(client.listTools(), LIST_TIMEOUT, '获取工具列表超时');
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      const conn = { client, transport, tools };
      connections.set(server.id, conn);
      return conn;
    } catch (e) {
      // 连上了但拿不到工具列表：把这条半死连接收掉，避免留下僵尸子进程
      try { transport?.close?.(); } catch (_) {}
      try { client?.close?.(); } catch (_) {}
      throw e;
    }
  })();

  connecting.set(server.id, p);
  try {
    return await p;
  } finally {
    connecting.delete(server.id);
  }
}

function close(id) {
  const conn = connections.get(id);
  if (!conn) return;
  connections.delete(id);
  try { conn.transport?.close?.(); } catch (_) {}
  try { conn.client?.close?.(); } catch (_) {}
}

function closeAll() {
  for (const id of Array.from(connections.keys())) close(id);
}

// 预热：服务启动时先把已启用的服务连好。
// 否则应用刚起来那会儿，npx 子进程还没就绪，第一个问题会「静默无工具可用」。
async function warmup() {
  const servers = listServers().filter((s) => s.enabled && (s.transport === 'http' ? s.url : s.command));
  const out = [];
  for (const s of servers) {
    try {
      const conn = await ensureConnected(s);
      out.push({ name: s.name, ok: true, tools: conn.tools.length });
    } catch (e) {
      out.push({ name: s.name, ok: false, error: e.message });
    }
  }
  return out;
}

// ---------- 工具列表 ----------
function toolKey(serverId, toolName) {
  return `${serverId}__${toolName}`;
}
function parseToolKey(key) {
  const i = String(key).indexOf('__');
  if (i < 0) return null;
  return { serverId: key.slice(0, i), toolName: key.slice(i + 2) };
}

// 单个服务的工具（带命名空间）
async function listToolsFor(server) {
  const { tools } = await ensureConnected(server);
  return tools.map((t) => ({
    key: toolKey(server.id, t.name),
    name: t.name,
    title: t.title || t.annotations?.title || t.name,
    description: t.description || '',
    inputSchema: t.inputSchema || { type: 'object', properties: {} },
    serverId: server.id,
    serverName: server.name,
  }));
}

// 聚合所有启用服务的工具；单个服务失败不影响其它
// allowNetwork=false：跳过标记为 web 的服务（联网开关关闭时用）
async function listAllTools(opts = {}) {
  const allowNetwork = opts.allowNetwork !== false;
  const servers = listServers().filter((s) => s.enabled && (allowNetwork || s.network !== 'web'));
  const tools = [];
  const status = [];
  const skipped = allowNetwork ? [] : listServers().filter((s) => s.enabled && s.network === 'web');
  await Promise.all(
    servers.map(async (s) => {
      try {
        const list = await listToolsFor(s);
        tools.push(...list);
        status.push({ id: s.id, name: s.name, transport: s.transport, network: s.network, ok: true, toolCount: list.length });
      } catch (e) {
        status.push({ id: s.id, name: s.name, transport: s.transport, network: s.network, ok: false, toolCount: 0, error: e.message });
      }
    })
  );
  // 稳定排序，便于模型与前端展示
  tools.sort((a, b) => a.key.localeCompare(b.key));
  return { tools, servers: status, skipped: skipped.map((s) => ({ id: s.id, name: s.name })) };
}

// 服务连接状态（设置页展示）
async function statusAll() {
  const servers = listServers();
  return servers.map((s) => {
    const conn = connections.get(s.id);
    return {
      id: s.id, name: s.name, transport: s.transport, network: s.network, enabled: s.enabled,
      command: s.command, args: s.args, url: s.url, env: s.env, headers: s.headers,
      connected: !!(conn && conn.client),
      toolCount: conn && Array.isArray(conn.tools) ? conn.tools.length : 0,
    };
  });
}

// ---------- 调用工具 ----------
function normalizeResult(r) {
  if (!r || typeof r !== 'object') return { ok: true, isError: false, text: '' };
  const isError = !!r.isError;
  const parts = [];
  if (Array.isArray(r.content)) {
    for (const c of r.content) {
      if (!c) continue;
      if (c.type === 'text') parts.push(String(c.text || ''));
      else if (c.type === 'image') parts.push('[图片内容]');
      else if (c.type === 'resource') parts.push(String(c.resource?.text || c.resource?.uri || '[资源]'));
      else if (c.type === 'audio') parts.push('[音频内容]');
      else parts.push(JSON.stringify(c));
    }
  } else if (r.structuredContent != null) {
    parts.push(JSON.stringify(r.structuredContent));
  } else {
    parts.push(JSON.stringify(r));
  }
  let text = parts.join('\n').trim();
  const MAX = 8000;
  if (text.length > MAX) text = text.slice(0, MAX) + '…（已截断）';
  return { ok: !isError, isError, text };
}

async function callTool(key, args, opts = {}) {
  const parsed = parseToolKey(key);
  if (!parsed) throw new Error('无效的工具名：' + key);
  const server = getServer(parsed.serverId);
  if (!server) throw new Error('工具所属服务不存在或已删除');
  if (!server.enabled) throw new Error('工具所属服务已停用');
  // 联网已关闭时，联网型服务一律不许出网（即使拿到 key 直接调，也在这里拦一道）
  if (opts.allowNetwork === false && server.network === 'web') {
    throw new Error('联网已关闭，该工具属于联网型服务，本轮不可用');
  }
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : CALL_TIMEOUT;
  const fail = (e) => ({
    ok: false, isError: true, text: '工具调用失败：' + e.message,
    serverId: server.id, serverName: server.name, tool: parsed.toolName,
  });
  // 超时/断连都说明缓存的连接可能已经废了：清掉缓存，重连重试一次。
  // 否则一次失效之后，后续每次调用都要白等到超时（用户看到的就是「工具没反应」）。
  const STALE = /closed|disconnected|ECONN|not connected|terminated|timed out|timeout|-32001/i;

  let conn;
  try {
    conn = await ensureConnected(server);
  } catch (e) {
    close(server.id);
    return fail(e);
  }

  try {
    const r = await conn.client.callTool({ name: parsed.toolName, arguments: args || {} }, undefined, { timeout });
    const n = normalizeResult(r);
    return { ...n, serverId: server.id, serverName: server.name, tool: parsed.toolName };
  } catch (e) {
    if (!STALE.test(String(e.message || ''))) return fail(e);
    close(server.id);
    try {
      const again = await ensureConnected(server);
      const r = await again.client.callTool({ name: parsed.toolName, arguments: args || {} }, undefined, { timeout });
      const n = normalizeResult(r);
      return { ...n, serverId: server.id, serverName: server.name, tool: parsed.toolName };
    } catch (e2) {
      close(server.id);
      return fail(e2);
    }
  }
}

module.exports = {
  listServers, getServer, hasEnabledServers,
  addServer, updateServer, removeServer, setEnabled,
  listAllTools, listToolsFor, statusAll,
  callTool, close, closeAll, warmup,
  CFG_PATH,
};
