/* 批次6 UI 实测：用 Chrome CDP 验证编码面板可点、能发起闭环、帧能渲染。
 * 需先启动：node server.js（8080）与带 --remote-debugging-port=9222 的 Chrome 打开应用。
 */
const http = require('http');

function getJson(path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 9222, path }, (r) => {
      let b = ''; r.on('data', (c) => b += c); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tabs = await getJson('/json');
  const page = tabs.find((t) => t.type === 'page' && t.url.includes('8080'));
  if (!page) throw new Error('未找到应用页面 tab：' + tabs.map((t) => t.url).join(','));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0; const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  await new Promise((r) => ws.onopen = r);
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
    return r.result && r.result.result && r.result.result.value;
  };
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

  await send('Page.enable');
  await send('Runtime.enable');
  await wait(600);

  // 1) 档位切换器可点（回归之前的 TDZ bug）
  await evalJs(`document.querySelector('.ms-btn[data-mode="work"]').click()`);
  await wait(150);
  const mode = await evalJs(`document.querySelector('.ms-btn[data-mode="work"]').classList.contains('active')`);
  check('工作档切换器可点且生效', mode === true);

  // 2) work 档露出编码项目入口
  const cpVisible = await evalJs(`!document.getElementById('coding-proj-ctrl').hidden`);
  check('工作档显示编码项目入口', cpVisible === true);

  // 3) 打开下拉、新建项目
  await evalJs(`document.getElementById('coding-proj-pill').click()`);
  await wait(300);
  const menuOpen = await evalJs(`!document.getElementById('coding-proj-menu').hidden`);
  check('编码项目下拉可打开', menuOpen === true);
  await evalJs(`document.getElementById('coding-proj-name').value='CDP测试CLI'; document.getElementById('coding-proj-add').click()`);
  await wait(700);
  const projText = await evalJs(`document.getElementById('coding-proj-text').textContent`);
  check('新建并选中编码项目', /CDP测试CLI/.test(projText || ''), projText);

  // 4) 发一条编码需求，等待面板出现（skipCapability/skipEnv 由前端默认不带——用真实链路可能硬停，
  //    这里只验证面板渲染与闭环接管，不要求测试全绿）
  await evalJs(`(()=>{const f=document.getElementById('qa-field');f.value='写个把字符串转大写的命令行工具';f.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('btn-send').click();})()`);
  let panelInfo = null;
  for (let i = 0; i < 40; i++) {
    await wait(500);
    panelInfo = await evalJs(`(()=>{const p=document.querySelector('.msg.bot:last-of-type .coding-panel');return p?{hidden:p.hidden,stages:p.querySelectorAll('.cp-stage').length,status:(p.querySelector('.cp-status')||{}).textContent,text:p.textContent.slice(0,200)}:null;})()`);
    if (panelInfo && !panelInfo.hidden) break;
  }
  check('编码面板在回答气泡中渲染', !!(panelInfo && !panelInfo.hidden), panelInfo ? `stages=${panelInfo.stages} status=${panelInfo.status}` : '无面板');
  check('阶段进度条渲染（含至少5段）', !!(panelInfo && panelInfo.stages >= 5), panelInfo && String(panelInfo.stages));

  // 5) readonly 档水印
  await evalJs(`(()=>{document.getElementById('free-pill').click();document.querySelector('.fs-btn[data-freedom="readonly"]').click();})()`);
  await wait(150);
  const wm = await evalJs(`getComputedStyle(document.querySelector('.ro-watermark')).display`);
  check('仅预览水印在 readonly 下显示', wm === 'flex', wm);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  ws.close();
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e.message); process.exit(2); });
