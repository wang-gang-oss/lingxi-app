/* UI 实测：默认聊天档一句话「用tree.js做一个鹅骑骑自行车html」→ 编码面板出现并跑到完成。
 * 需先启动：node server.js（8080）+ 带 --remote-debugging-port=9222 的 Chrome 打开应用。
 */
const http = require('http');
const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: 9222, path: p }, (r) => {
    let b = ''; r.on('data', (c) => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const tabs = await getJson('/json');
  const page = tabs.find((t) => t.type === 'page' && t.url.includes('8080'));
  if (!page) throw new Error('未找到应用 tab');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  await new Promise((r) => ws.onopen = r);
  const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
    return r.result && r.result.result && r.result.result.value;
  };
  let pass = 0; const ok = (n, c, d) => { if (c) pass++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? ' — ' + d : ''}`); };

  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.reload', { ignoreCache: true });
  await wait(1200);

  // 确认默认在聊天档（用户截图的状态）
  const defMode = await evalJs(`document.querySelector('.ms-btn.active') ? document.querySelector('.ms-btn.active').dataset.mode : (window.currentMode||'')`);
  ok('默认聊天档', defMode === 'chat' || !defMode, 'mode=' + defMode);

  // 在聊天档直接发一句话（不切档、不建项目）
  await evalJs(`(()=>{const f=document.getElementById('qa-field');f.value='用tree.js做一个鹅骑骑自行车html';f.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('btn-send').click();})()`);

  // 等待编码面板出现并推进
  let info = null;
  for (let i = 0; i < 60; i++) {
    await wait(600);
    info = await evalJs(`(()=>{const ps=[...document.querySelectorAll('.coding-panel')];const p=ps[ps.length-1];if(!p)return null;const st=p.querySelector('.cp-status');return {hidden:p.hidden,stages:p.querySelectorAll('.cp-stage').length,doneStages:p.querySelectorAll('.cp-stage.done').length,status:st?st.textContent:'',text:p.textContent.slice(0,120)};})()`);
    if (info && !info.hidden && /完成|done|成功/.test(info.status || '')) break;
  }
  ok('聊天档一句话触发编码面板（非普通问答）', !!(info && !info.hidden), info ? `status=${info.status}` : '无面板');
  ok('阶段进度条渲染', !!(info && info.stages >= 5), info && String(info.stages));

  // 档位被自动切到工作档（服务端 mode 帧驱动）
  const nowMode = await evalJs(`document.querySelector('.ms-btn.active') ? document.querySelector('.ms-btn.active').dataset.mode : ''`);
  ok('自动切到工作档', nowMode === 'work', 'mode=' + nowMode);

  // 默认先确认：点「确认并继续」后续跑应落盘到完成
  const hasConfirm = await evalJs(`(()=>{const b=document.querySelector('.coding-panel [data-cp-act="confirm"]'); if(!b)return false; b.click(); return true;})()`);
  ok('确认按钮可点击', hasConfirm === true);
  let done = false;
  for (let i = 0; i < 60; i++) {
    await wait(700);
    done = await evalJs(`(()=>{const ps=[...document.querySelectorAll('.coding-panel')];const p=ps[ps.length-1];if(!p)return false;const st=p.querySelector('.cp-status');return /完成|done|成功/.test(st?st.textContent:'');})()`);
    if (done) break;
  }
  ok('确认后落盘到完成态', done === true);

  console.log(`\n总计：${pass}/5 passed`);
  process.exit(pass === 5 ? 0 : 1);
})().catch((e) => { console.error('ERR', e.stack || e.message); process.exit(1); });
