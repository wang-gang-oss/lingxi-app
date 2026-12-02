/* 0.7.2 UI 实测：用 Chrome CDP 验证右侧项目抽屉的项目选择、文件树、源码展示、页签切换与预览。
 * 需先启动：node server.js（8080）与带 --remote-debugging-port=9223 的 Chrome 打开应用。
 */
const http = require('http');
const PORT = Number(process.env.CDP_PORT || 9223);

function getJson(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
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
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result && r.result.result && r.result.result.value;
  };
  const results = [];
  const check = (name, ok, detail) => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url: 'http://127.0.0.1:8080/' });
  await wait(1200);

  // 0) 前置：应用正常加载
  const title = await evalJs(`document.title`);
  check('应用页面加载', /灵犀/.test(title || ''), title);

  // 1) 抽屉默认隐藏
  const hiddenAtStart = await evalJs(`document.getElementById('project-drawer').hidden`);
  check('抽屉默认隐藏', hiddenAtStart === true);

  // 2) 通过代码里的 openProjectDrawer 打开（用已建好的测试项目）
  const pid = 'cmwoprel8c9c8b6';
  await evalJs(`openProjectDrawer('${pid}', 'code')`);
  await wait(900);
  const shown = await evalJs(`!document.getElementById('project-drawer').hidden`);
  check('openProjectDrawer 能打开抽屉', shown === true);

  // 3) 项目选择器列出项目并选中
  const selOpts = await evalJs(`document.getElementById('pd-project').options.length`);
  const selVal = await evalJs(`document.getElementById('pd-project').value`);
  check('项目选择器列出项目', selOpts >= 1, '选项数=' + selOpts);
  check('项目选择器选中目标项目', selVal === pid, selVal);

  // 4) 文件树渲染出文件
  const treeText = await evalJs(`document.getElementById('pd-tree').innerText`);
  check('文件树渲染出 index.html', /index\.html/.test(treeText || ''), (treeText || '').slice(0, 80).replace(/\n/g, '|'));

  // 5) 源码展示带行号与高亮
  const codeText = await evalJs(`document.getElementById('pd-code').innerText`);
  const lnCount = await evalJs(`document.querySelectorAll('#pd-code .pd-code-line').length`);
  check('源码区展示文件内容', /Hello Drawer/.test(codeText || ''), (codeText || '').slice(0, 60));
  check('源码带行号', lnCount >= 1, '行数=' + lnCount);

  // 6) 点击树里的 index.html 能定位
  await evalJs(`(()=>{const r=[...document.querySelectorAll('.pd-tree-row')].find(x=>x.title==='index.html'); if(r) r.click();})()`);
  await wait(500);
  const activeFile = await evalJs(`document.getElementById('pd-filepath').textContent`);
  check('点击文件树定位源码', /index\.html/.test(activeFile || ''), activeFile);

  // 7) 切到网页预览页签，iframe src 指向 preview 路由
  await evalJs(`document.querySelector('[data-pd-tab="preview"]').click()`);
  await wait(600);
  const prevShown = await evalJs(`!document.getElementById('pd-pane-preview').hidden`);
  const frameSrc = await evalJs(`document.getElementById('pd-frame').getAttribute('src')`);
  check('网页预览页签可切换', prevShown === true);
  check('预览 iframe 指向 preview 路由', /\/preview\/index\.html/.test(frameSrc || ''), frameSrc);

  // 8) iframe 内真实渲染出页面内容（跨源访问需通过 CDP 的 frame 树，这里用 fetch 校验同源内容）
  const pvHtml = await evalJs(`fetch('/api/coding/projects/${pid}/preview/index.html').then(r=>r.text())`);
  check('预览内容可被加载', /Hello Drawer/.test(pvHtml || ''), (pvHtml || '').slice(0, 50));

  // 9) 关闭抽屉
  await evalJs(`document.getElementById('pd-close').click()`);
  await wait(200);
  const closed = await evalJs(`document.getElementById('project-drawer').hidden`);
  check('关闭按钮可收起抽屉', closed === true);

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n# 通过 ${passed}/${results.length}`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error('CDP 实测异常:', e.message); process.exit(2); });
