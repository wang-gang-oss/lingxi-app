// 灵犀智能助手 · 交互逻辑
// 导航/开关/分段/模板等为视觉交互；智能问答与知识库管理已接通真实后端接口。

document.addEventListener('DOMContentLoaded', () => {

  // ============ 0. 桌面模式（Electron 无边框窗口） ============
  // 页面本身是按"展示稿"排的：浅灰底 + 居中卡片 + 投影。装进窗口后这层外壳
  // 会在四周留出一圈灰边，所以这里切掉外壳并接管窗口按钮。
  const desk = window.lingxiDesktop;
  if (desk && desk.isDesktop) {
    document.documentElement.classList.add('is-desktop');

    const winControls = document.getElementById('winControls');
    if (winControls) {
      winControls.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-win]');
        if (btn) desk.winControl(btn.dataset.win);
      });
    }

    // 最大化状态由主进程推过来，用于切换"最大化 / 还原"图标
    const maxBtn = winControls && winControls.querySelector('[data-win="maximize"]');
    if (maxBtn && desk.onWinState) {
      desk.onWinState(({ maximized }) => {
        maxBtn.classList.toggle('is-max', !!maximized);
        maxBtn.title = maximized ? '还原' : '最大化';
        maxBtn.setAttribute('aria-label', maxBtn.title);
        // 最大化时窗口铺满屏幕，圆角必须收掉，否则四角会露出桌面
        document.documentElement.classList.toggle('is-max', !!maximized);
      });
    }
    // 双击标题栏最大化交给系统处理：标题栏是 -webkit-app-region: drag，
    // 这块区域的鼠标事件不会派发给页面，写 JS 监听只会是死代码。
  }

  // ============ 0.1 外观主题（浅色 / 深色 / 跟随时间） ============
  // 首屏配色由服务端在 <head> 注入，这里负责三件事：
  //   ① 自动模式的时间判定与跨边界切换；② 设置页读写；③ 把结果告诉桌面壳。
  const THEME_NAME = { light: '浅色', dark: '深色', auto: '跟随时间' };
  let themeMode = document.documentElement.dataset.themeMode || 'light';
  let themeLightStart = '07:00';
  let themeLightEnd = '18:30';
  let themeTimer = null;

  // 与 lib/config.js 的 resolveTheme 保持同一规则：
  // 浅色时段按 [start, end) 左闭右开，且允许跨午夜（20:00 → 06:00 也成立）。
  function toMin(hhmm) {
    const parts = String(hhmm || '').split(':').map(Number);
    return (parts[0] || 0) * 60 + (parts[1] || 0);
  }
  function resolveTheme(mode, start, end, now) {
    if (mode !== 'auto') return mode === 'dark' ? 'dark' : 'light';
    const d = now instanceof Date ? now : new Date();
    const cur = d.getHours() * 60 + d.getMinutes();
    const a = toMin(start || '07:00');
    const b = toMin(end || '18:30');
    const inLight = a <= b ? cur >= a && cur < b : cur >= a || cur < b;
    return inLight ? 'light' : 'dark';
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    // 桌面壳的窗口底色跟着走：拖拽改窗口大小时不会从边缘漏出另一种颜色
    if (desk && desk.setWindowTheme) desk.setWindowTheme(theme);
    return theme;
  }

  // ============ 0.2 时间 / 时长 / token 格式化（对话时间体系） ============
  const p2 = (n) => String(n).padStart(2, '0');
  /** 「今天 13:42」/「昨天 09:05」/「11-07 18:20」——日历日变化时一目了然 */
  function fmtClock(ts) {
    const d = new Date(ts || Date.now());
    const now = new Date();
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const yest = new Date(now.getTime() - 86400000);
    const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
    if (sameDay(d, now)) return `今天 ${hm}`;
    if (sameDay(d, yest)) return `昨天 ${hm}`;
    return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${hm}`;
  }
  /** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 —— 复用条给「这条答案多旧」一个直觉提示 */
  function fmtAgo(ts) {
    const diff = Date.now() - Number(ts || 0);
    if (!Number.isFinite(diff) || diff < 0) return '';
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return `${min} 分钟前`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} 小时前`;
    const day = Math.floor(hr / 24);
    if (day < 30) return `${day} 天前`;
    const mon = Math.floor(day / 30);
    if (mon < 12) return `${mon} 个月前`;
    return `${Math.floor(mon / 12)} 年前`;
  }
  /** 日期分隔条：今天 / 昨天 / 2026-11-07 */
  function fmtDay(ts) {
    const d = new Date(ts || Date.now());
    const now = new Date();
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(d, now)) return '今天';
    if (sameDay(d, new Date(now.getTime() - 86400000))) return '昨天';
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  }

  /**
   * 会话列表右侧的时间标签（对齐豆包侧栏的层级）：
   *   今天 →「今天」；昨天 →「昨天」；一周内 →「3天前」；
   *   同年 →「11月12日」；跨年 →「2025年8月3日」。
   * 列表宽度有限，用「几月几日」而不是完整时间戳，避免把标题挤没。
   */
  function histTimeLabel(ts) {
    const t = Number(ts) || 0;
    if (!t) return '';
    const d = new Date(t);
    const now = new Date();
    const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((startOf(now) - startOf(d)) / 86400000);
    if (days <= 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 7) return `${days}天前`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  /** 1560 →「1 分 7 秒」；820 →「0.8 秒」；3661000 →「1 时 1 分」 */
  function fmtDur(ms) {
    const n = Math.max(0, Number(ms) || 0);
    if (n < 1000) return `${n} 毫秒`;
    const s = n / 1000;
    if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} 秒`;
    const m = Math.floor(s / 60);
    const rs = Math.round(s % 60);
    if (m < 60) return rs ? `${m} 分 ${rs} 秒` : `${m} 分`;
    const h = Math.floor(m / 60);
    return `${h} 时 ${m % 60} 分`;
  }
  function fmtTok(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (!v) return '';
    return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : String(v);
  }

  function scheduleThemeTick() {
    if (themeTimer) { clearInterval(themeTimer); themeTimer = null; }
    if (themeMode !== 'auto') return;
    // 30 秒足够：最多晚半分钟过界，没必要每秒重算
    themeTimer = setInterval(() => {
      applyTheme(resolveTheme(themeMode, themeLightStart, themeLightEnd));
    }, 30000);
  }

  function syncTheme(opts) {
    const o = opts || {};
    if (o.mode !== undefined) themeMode = o.mode;
    if (o.start) themeLightStart = o.start;
    if (o.end) themeLightEnd = o.end;
    document.documentElement.dataset.themeMode = themeMode;
    applyTheme(resolveTheme(themeMode, themeLightStart, themeLightEnd));
    scheduleThemeTick();
  }

  if (window.__LINGXI_THEME__) {
    themeLightStart = window.__LINGXI_THEME__.lightStart || themeLightStart;
    themeLightEnd = window.__LINGXI_THEME__.lightEnd || themeLightEnd;
  }
  // 首屏已经是对的颜色，这里只补上"是否到了该切换的时刻"的定时器
  syncTheme({});
  // 页面从后台切回来时立刻校正一次（定时器在后台可能被浏览器节流）
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && themeMode === 'auto') {
      applyTheme(resolveTheme(themeMode, themeLightStart, themeLightEnd));
    }
  });


  // ============ 账户显示（左下角） ============
  // 昵称/角色只影响显示，落盘在 config.json，与账号体系无关。
  // 左下角首屏已由服务端内联的同步脚本填好（见 index.html aside 之后），
  // 这里只负责：设置页回填、输入时实时预览、改完落盘。
  const sideAvatar = document.getElementById('side-avatar');
  const sidePname = document.getElementById('side-pname');
  const sideProle = document.getElementById('side-prole');
  const setAvatar = document.getElementById('set-avatar');
  const setUserNameEl = document.getElementById('set-user-name');
  const setUserRoleEl = document.getElementById('set-user-role');
  const setUserSub = document.getElementById('set-user-sub');
  const setUserMsg = document.getElementById('set-user-msg');
  const setPersonaEl = document.getElementById('set-persona');
  const setPersonaMsg = document.getElementById('set-persona-msg');
  // 后端解析出的兜底值：输入框清空时要回退到它，预览才不会显示空白
  let userFallback = { name: '本机用户', role: '本地账户' };
  let userSaveTimer = 0;

  // 头像文字：昵称首个字符。用 Array.from 而非 [0]，否则 emoji 昵称会被截成半个代理对
  function initialOf(name) {
    const s = String(name || '').trim();
    if (!s) return '·';
    const ch = Array.from(s)[0];
    return /[a-zA-Z]/.test(ch) ? ch.toUpperCase() : ch;
  }
  function paintAvatar(el, name) {
    if (!el) return;
    el.textContent = initialOf(name);
    el.style.setProperty('--avatar-h', window.__avatarHue ? window.__avatarHue(name) : 174);
  }
  // 一份数据同时刷左下角和设置页头像，保证两处永远一致
  function paintUser(name, role) {
    if (sidePname) sidePname.textContent = name;
    if (sideProle) sideProle.textContent = role;
    paintAvatar(sideAvatar, name);
    paintAvatar(setAvatar, name);
  }
  // 回填设置页。输入框放「自定义值」而不是解析后的值：
  // 昵称留空 = 正在用系统账户名，用 placeholder 把这个真实值透出来，避免用户以为自己没设过。
  function syncUserForm(eff) {
    const u = eff || {};
    userFallback = { name: u.userName || '本机用户', role: u.userRole || '本地账户' };
    // 焦点还在框内时只更新 placeholder、不回写 value：
    // 回写会把光标顶到末尾，边打字边跳位是很明显的坏手感
    const focused = document.activeElement;
    if (setUserNameEl) {
      if (focused !== setUserNameEl) setUserNameEl.value = u.userNameCustom ? u.userName : '';
      setUserNameEl.placeholder = u.userName || '昵称';
    }
    if (setUserRoleEl) {
      if (focused !== setUserRoleEl) setUserRoleEl.value = u.userRoleCustom ? u.userRole : '';
      setUserRoleEl.placeholder = u.userRole || '角色';
    }
    if (setUserSub) {
      setUserSub.textContent = u.userNameCustom
        ? '已自定义，仅保存在本机'
        : '当前使用本机系统账户名，可改成你的名字或岗位';
    }
    if (setPersonaEl && document.activeElement !== setPersonaEl) setPersonaEl.value = u.persona || '';
    paintUser(userFallback.name, userFallback.role);
  }

  async function saveProfile() {
    const name = setUserNameEl ? setUserNameEl.value.trim() : '';
    const role = setUserRoleEl ? setUserRoleEl.value.trim() : '';
    const persona = setPersonaEl ? setPersonaEl.value : '';
    try {
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userName: name, userRole: role, persona }),
      });
      const j = await r.json();
      const eff = j.effective || {};
      // 用后端解析后的值回填：清空昵称时会落到系统账户名，
      // 若继续显示输入框的原始值，会出现「输入框空着、侧边栏却是 Administrator」的割裂
      syncUserForm(eff);
      setMsg(setUserMsg, '已保存', 'ok');
      setMsg(setPersonaMsg, '已保存，下一轮对话生效', 'ok');
    } catch (e) {
      setMsg(setUserMsg, '保存失败：' + e.message, 'err');
      setMsg(setPersonaMsg, '保存失败：' + e.message, 'err');
    }
  }
  function onUserEdit() {
    // 输入时先用当前值（空则回退兜底值）即时预览，视觉反馈不等网络
    const name = (setUserNameEl && setUserNameEl.value.trim()) || userFallback.name;
    const role = (setUserRoleEl && setUserRoleEl.value.trim()) || userFallback.role;
    paintUser(name, role);
    clearTimeout(userSaveTimer);
    userSaveTimer = setTimeout(saveProfile, 600);
  }
  setUserNameEl?.addEventListener('input', onUserEdit);
  setUserRoleEl?.addEventListener('input', onUserEdit);
  // 人设单独防抖保存（内容较长，暂停时才写盘），不触发头像预览
  setPersonaEl?.addEventListener('input', () => {
    clearTimeout(userSaveTimer);
    userSaveTimer = setTimeout(saveProfile, 900);
  });
  // 失焦立即落盘，不必等防抖计时器（用户可能马上关窗口）
  setUserNameEl?.addEventListener('blur', () => { clearTimeout(userSaveTimer); saveProfile(); });
  setUserRoleEl?.addEventListener('blur', () => { clearTimeout(userSaveTimer); saveProfile(); });
  setPersonaEl?.addEventListener('blur', () => { clearTimeout(userSaveTimer); saveProfile(); });

  // 首屏：左下角已由内联脚本填好，这里同步设置页头像与兜底值
  if (window.__LINGXI_USER__) {
    const u = window.__LINGXI_USER__;
    userFallback = { name: u.name || '本机用户', role: u.role || '本地账户' };
    paintAvatar(setAvatar, u.name);
  }

  // ============ 1. 侧边栏导航 ============
  // 抽成函数：除了点导航，历史记录 / 新建对话也要能把界面带到问答页
  const navItems = document.querySelectorAll('.nav-item');
  const screens = document.querySelectorAll('.screen');
  function goToScreen(target) {
    if (!target) return;
    navItems.forEach(n => n.classList.toggle('active', n.dataset.target === target));
    screens.forEach(s => s.classList.toggle('active', s.id === target));
    if (target === 'screen-kb') refreshKb();
    // 回到问答页时同步知识库范围（期间可能导入/删除了文档）
    if (target === 'screen-qa' && kbSelectedIds.length) loadKbMenu();
    // 进入问答 / 文档生成页时重新拉取模型清单：Ollama 往往是在桌面壳启动后才就绪的，
    // 若只在启动时拉一次，会拿到「未检测到 Ollama」的过期结果，导致这两页下拉里没有可选模型
    if (target === 'screen-qa' || target === 'screen-doc') initModels();
    if (target === 'screen-model') { refreshModels(); loadCloud(); }
    if (target === 'screen-set') syncSettingToggles();
    if (target === 'screen-mcp') syncMcpPage();
    if (target === 'screen-skills') refreshSkills();
    if (target === 'screen-tasks') loadTasks();
  }
  navItems.forEach(item => {
    item.addEventListener('click', () => goToScreen(item.dataset.target));
  });

  // ============ 二维权限闸门切换器（P0+P1） ============
  // 权限档位(能不能)在页头左侧、执行自由度(要不要先问)在右侧下拉，两个维度刻意分开。
  // 状态存会话变量，随每次 /api/chat 发送；服务端矩阵才是能力依据，这里只管 UI 与意图声明。
  // 注意：这两个变量必须先于绑定区声明，否则 applyModeUI() 首屏调用会踩 let 暂时性死区。
  let currentMode = 'chat';
  let currentFreedom = 'plan';
  const modeSeg = document.getElementById('mode-seg');
  const freeSeg = document.getElementById('free-seg');
  const freeCtrl = document.getElementById('free-ctrl');
  const freePill = document.getElementById('free-pill');
  const freePillText = document.getElementById('free-pill-text');
  const FREEDOM_LABEL = { auto: '直接执行', plan: '先确认', readonly: '仅预览' };
  function applyModeUI() {
    if (modeSeg) modeSeg.querySelectorAll('.ms-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === currentMode));
    if (freeSeg) freeSeg.querySelectorAll('.fs-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.freedom === currentFreedom);
      // 自我升级档位禁用 auto：服务端也会强制回退，这里置灰防误选
      b.disabled = currentMode === 'upgrade' && b.dataset.freedom === 'auto';
    });
    if (freePillText) freePillText.textContent = FREEDOM_LABEL[currentFreedom] || currentFreedom;
    if (freeCtrl) {
      freeCtrl.classList.toggle('is-upgrade', currentMode === 'upgrade');
      freeCtrl.classList.toggle('is-readonly', currentFreedom === 'readonly');
    }
    const qa = document.getElementById('screen-qa');
    if (qa) qa.classList.toggle('screen-qa-preview', currentFreedom === 'readonly');
    // 编码项目入口仅工作档显示；与档位切换同步，避免首屏/切档后状态不同步
    if (typeof applyCodingProjUI === 'function') applyCodingProjUI();
  }
  if (modeSeg) modeSeg.addEventListener('click', (e) => {
    const b = e.target.closest('.ms-btn');
    if (!b) return;
    currentMode = b.dataset.mode;
    // 自我升级禁用 auto：切过去时若当前是 auto，自动落到 plan，与服务端回退保持一致
    if (currentMode === 'upgrade' && currentFreedom === 'auto') currentFreedom = 'plan';
    applyModeUI();
  });
  // 自由度下拉：点 pill 开合，选中项更新后自动收起
  if (freePill && freeSeg) {
    freePill.addEventListener('click', (e) => {
      e.stopPropagation();
      freeSeg.hidden = !freeSeg.hidden;
    });
    freeSeg.addEventListener('click', (e) => {
      const b = e.target.closest('.fs-btn');
      if (!b || b.disabled) return;
      currentFreedom = b.dataset.freedom;
      freeSeg.hidden = true;
      applyModeUI();
    });
    // 点击控件外部关闭下拉
    document.addEventListener('click', (e) => {
      if (!freeCtrl?.contains(e.target)) freeSeg.hidden = true;
    });
  }
  // 首屏同步默认态放在编码控制器初始化之后（applyModeUI 会调 applyCodingProjUI，
  // 需等 codingProjects 等变量声明完，避免 TDZ）。见下方 applyModeUI() 调用。

  // ============ 编码项目控制器（P0+P1 编码 Agent 前端入口） ============
  // 选中项目后，工作档下发送消息带 codingTask + codingProjectId，服务端整轮接管编码闭环。
  // 项目列表来自 /api/coding/projects；新建走同端点。状态存会话变量，不动历史记录。
  const cpCtrl = document.getElementById('coding-proj-ctrl');
  const cpPill = document.getElementById('coding-proj-pill');
  const cpMenu = document.getElementById('coding-proj-menu');
  const cpList = document.getElementById('coding-proj-list');
  const cpName = document.getElementById('coding-proj-name');
  const cpStack = document.getElementById('coding-proj-stack');
  const cpAdd = document.getElementById('coding-proj-add');
  const cpText = document.getElementById('coding-proj-text');
  let codingProjects = [];       // [{id,name,stack,source,...}]
  let selectedCodingProject = ''; // 当前选中的项目 id（空=不选，走普通问答）
  let isCodingTurn = false;       // 本轮是否编码闭环（决定请求体带不带 codingTask）

  function applyCodingProjUI() {
    // 仅工作档露出编码项目入口；聊天/升级档隐藏（服务端也不会接管）
    if (cpCtrl) cpCtrl.hidden = currentMode !== 'work';
    const qa = document.getElementById('screen-qa');
    if (qa) qa.classList.toggle('screen-qa-coding', currentMode === 'work' && !!selectedCodingProject);
    if (cpText) {
      const p = codingProjects.find((x) => x.id === selectedCodingProject);
      cpText.textContent = p ? p.name : '选择项目';
      if (cpPill) cpPill.title = p
        ? `当前编码项目：${p.name}${p.stack ? ` · ${p.stack}` : ''}（点击切换）`
        : '编码项目：工作档下选中项目即可让它写代码、跑测试、自修复；不选则本轮按普通问答处理';
    }
    if (cpPill) cpPill.classList.toggle('selected', !!selectedCodingProject);
  }
  async function loadCodingProjects() {
    try {
      const r = await fetch('/api/coding/projects');
      const j = await r.json();
      codingProjects = Array.isArray(j.list) ? j.list : [];
      if (selectedCodingProject && !codingProjects.some((x) => x.id === selectedCodingProject)) selectedCodingProject = '';
      renderCodingProjList();
      applyCodingProjUI();
    } catch (_) { /* 后端未就绪时静默，不打断问答 */ }
  }
  function renderCodingProjList() {
    if (!cpList) return;
    cpList.innerHTML = '';
    if (!codingProjects.length) {
      const empty = document.createElement('div');
      empty.className = 'cpm-empty';
      empty.textContent = '还没有编码项目，用下方输入框新建一个';
      cpList.appendChild(empty);
      return;
    }
    codingProjects.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cpm-item' + (p.id === selectedCodingProject ? ' active' : '');
      b.innerHTML = `<span class="cpm-name"></span><span class="cpm-meta"></span>`;
      b.querySelector('.cpm-name').textContent = p.name || p.id;
      b.querySelector('.cpm-meta').textContent = [p.stack, p.source === 'imported' ? '已导入' : ''].filter(Boolean).join(' · ');
      b.addEventListener('click', () => {
        selectedCodingProject = p.id;
        cpMenu.hidden = true;
        applyCodingProjUI();
        // 右侧抽屉若开着，跟着切到同一个项目（双向同步）
        if (pdDrawer && !pdDrawer.hidden) pdSetProject(p.id);
      });
      cpList.appendChild(b);
    });
  }
  if (cpPill && cpMenu) {
    cpPill.addEventListener('click', (e) => {
      e.stopPropagation();
      loadCodingProjects();
      cpMenu.hidden = !cpMenu.hidden;
    });
    cpMenu.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', (e) => {
      if (cpCtrl && !cpCtrl.contains(e.target)) cpMenu.hidden = true;
    });
  }
  if (cpAdd) cpAdd.addEventListener('click', async () => {
    const name = (cpName && cpName.value.trim()) || '';
    if (!name) { toast('请填写项目名称'); return; }
    cpAdd.disabled = true;
    try {
      const r = await fetch('/api/coding/projects', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, stack: (cpStack && cpStack.value) || 'node' }),
      });
      const j = await r.json();
      if (!j.project || !j.project.id) throw new Error(j.error || '创建失败');
      selectedCodingProject = j.project.id;
      if (cpName) cpName.value = '';
      await loadCodingProjects();
      cpMenu.hidden = true;
      toast('已创建编码项目：' + name);
    } catch (e) { toast('创建失败：' + e.message); }
    finally { cpAdd.disabled = false; }
  });
  applyModeUI(); // 首屏同步默认态（此时编码项目变量已声明完毕，applyCodingProjUI 可安全调用）

  // ============ 项目抽屉（0.7.2 · 右侧文件查看 / 内置浏览器预览） ============
  // 与顶部编码项目下拉共用同一个 selectedCodingProject，任意一边切换另一边同步。
  // 只读：只调用 /file、/tree、/preview 三个 GET，不触碰任何写接口。
  const pdDrawer = document.getElementById('project-drawer');
  const pdSelect = document.getElementById('pd-project');
  const pdStatus = document.getElementById('pd-status');
  const pdTreeEl = document.getElementById('pd-tree');
  const pdCodeEl = document.getElementById('pd-code');
  const pdFilebar = document.getElementById('pd-filebar');
  const pdFilepath = document.getElementById('pd-filepath');
  const pdUrlEl = document.getElementById('pd-url');
  const pdFrame = document.getElementById('pd-frame');
  const pdEmpty = document.getElementById('pd-empty');
  // 0.7.4：操作按钮 DOM
  const pdSearchBar = document.getElementById('pd-searchbar');
  const pdSearchInput = document.getElementById('pd-search-input');
  const pdSearchCount = document.getElementById('pd-search-count');
  const pdViewerRight = document.getElementById('pd-viewer-right');
  const pdCodeRight = document.getElementById('pd-code-r');
  const pdFilepathR = document.getElementById('pd-filepath-r');
  const pdState = {
    pid: '', tab: 'code', projects: [], tree: [], entry: [], stack: '',
    file: '', content: '', collapsed: new Set(), reqSeq: 0,
    // 0.7.4：右侧分栏文件、全文高亮、搜索状态
    fileR: '', contentR: '', split: false,
    filter: '', hits: [], hitIndex: 0,
  };

  const pdEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  // 轻量离线高亮：先esc每段原文，再给 token 包 span，避免生成页代码注入进查看器。
  function pdHighlight(src, lang) {
    let re;
    if (lang === 'html' || lang === 'xml') {
      re = /(<!--[\s\S]*?-->)|(<\/?[A-Za-z][\w-]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(>)/g;
    } else if (lang === 'python') {
      re = /(#.*$)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\b(def|class|return|if|elif|else|for|while|import|from|as|with|try|except|finally|pass|None|True|False|and|or|not|in|is|lambda|yield|async|await|raise|del|global|assert|break|continue)\b|\b(\d+(?:\.\d+)?)\b/gm;
    } else {
      re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(const|let|var|function|return|if|else|for|while|class|new|async|await|import|export|from|default|try|catch|finally|throw|typeof|instanceof|this|null|undefined|true|false|def|public|private|static|void|int|string|boolean|interface|type|extends|implements|package|fn|match|use|struct|impl)\b|\b(\d+(?:\.\d+)?)\b/g;
    }
    let out = '', last = 0, m;
    while ((m = re.exec(src))) {
      out += pdEsc(src.slice(last, m.index));
      let cls = '';
      if (m[1]) cls = (lang === 'html' || lang === 'xml') ? (m[1].startsWith('<!--') ? 'pd-k-com' : 'pd-k-tag') : 'pd-k-com';
      else if (m[2]) cls = 'pd-k-str';
      else if (m[3]) cls = 'pd-k-kw';
      else if (m[4]) cls = (lang === 'html' || lang === 'xml') ? 'pd-k-tag' : 'pd-k-num';
      out += cls ? `<span class="${cls}">${pdEsc(m[0])}</span>` : pdEsc(m[0]);
      last = m.index + m[0].length;
    }
    return out + pdEsc(src.slice(last));
  }

  function pdSetStatus(text, kind) {
    if (!pdStatus) return;
    pdStatus.textContent = text || '';
    pdStatus.className = 'pd-status' + (kind ? ' ' + kind : '');
  }

  function pdBuildTree(paths) {
    const root = { dirs: {}, files: [] };
    (paths || []).forEach((p) => {
      const parts = String(p).split('/');
      let cur = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const name = parts[i];
        if (!cur.dirs[name]) cur.dirs[name] = { dirs: {}, files: [] };
        cur = cur.dirs[name];
      }
      cur.files.push({ name: parts[parts.length - 1], path: p });
    });
    return root;
  }

  function pdRenderTree(node, container, prefix) {
    Object.keys(node.dirs).sort().forEach((name) => {
      const full = prefix ? prefix + '/' + name : name;
      const row = document.createElement('div');
      row.className = 'pd-tree-row folder';
      row.innerHTML = `<span class="pd-tree-caret">${pdState.collapsed.has(full) ? '▸' : '▾'}</span><span class="pd-tree-name"></span>`;
      row.querySelector('.pd-tree-name').textContent = name;
      row.title = full;
      row.addEventListener('click', () => {
        if (pdState.collapsed.has(full)) pdState.collapsed.delete(full);
        else pdState.collapsed.add(full);
        pdRenderTreeRoot();
      });
      container.appendChild(row);
      if (!pdState.collapsed.has(full)) {
        const wrap = document.createElement('div');
        pdRenderTree(node.dirs[name], wrap, full);
        container.appendChild(wrap);
      }
    });
    node.files.sort((a, b) => a.name.localeCompare(b.name)).forEach((f) => {
      const row = document.createElement('div');
      row.className = 'pd-tree-row' + (f.path === pdState.file ? ' active' : '');
      row.innerHTML = '<span class="pd-tree-caret"></span><span class="pd-tree-name"></span>';
      row.querySelector('.pd-tree-name').textContent = f.name;
      row.title = f.path;
      row.addEventListener('click', () => {
        // 分栏开启时：点文件填入右侧对比，左侧保持不变（再点可换右侧文件）
        if (pdState.split) pdSelectFileRight(f.path);
        else pdSelectFile(f.path);
      });
      container.appendChild(row);
    });
  }

  function pdRenderTreeRoot() {
    if (!pdTreeEl) return;
    pdTreeEl.innerHTML = '';
    if (!pdState.tree.length) {
      const e = document.createElement('div');
      e.className = 'pd-tree-empty';
      e.textContent = '项目目录为空，生成代码后会显示在这里。';
      pdTreeEl.appendChild(e);
      return;
    }
    // 0.7.4：搜索时按文件名过滤，构建树时自动保留含匹配文件的目录
    let paths = pdState.tree;
    const q = pdState.filter.trim().toLowerCase();
    if (q) paths = paths.filter((p) => p.toLowerCase().includes(q));
    if (q && !paths.length) {
      const e = document.createElement('div');
      e.className = 'pd-tree-empty';
      e.textContent = '没有匹配「' + q + '」的文件';
      pdTreeEl.appendChild(e);
      return;
    }
    pdRenderTree(pdBuildTree(paths), pdTreeEl, '');
  }

  function pdPickDefaultFile() {
    for (const p of ['index.html', 'index.js', 'main.js', 'app.py', 'package.json', 'README.md']) {
      if (pdState.tree.includes(p)) return p;
    }
    for (const p of pdState.entry) if (pdState.tree.includes(p)) return p;
    return pdState.tree[0] || '';
  }

  function pdPickPreviewEntry() {
    for (const p of ['index.html', 'index.htm']) if (pdState.tree.includes(p)) return p;
    for (const p of pdState.entry) if (/\.html?$/i.test(p) && pdState.tree.includes(p)) return p;
    return pdState.tree.find((p) => /\.html?$/i.test(p)) || '';
  }

  function pdUpdatePreview() {
    const entry = pdPickPreviewEntry();
    if (!entry) {
      if (pdUrlEl) pdUrlEl.textContent = '该项目没有可预览的网页';
      return;
    }
    const parts = entry.split('/').map(encodeURIComponent).join('/');
    const url = `/api/coding/projects/${encodeURIComponent(pdState.pid)}/preview/${parts}`;
    if (pdUrlEl) pdUrlEl.textContent = url;
    if (pdFrame) pdFrame.src = url;
  }

  function pdShowEmpty(text) {
    if (!pdEmpty) return;
    pdEmpty.textContent = text || '';
    pdEmpty.hidden = !text;
  }

  // 0.7.4：把搜索命中包进 <mark>，再在该段内做语法高亮；命中带上全局序号 data-hit
  function pdHighlightWithHits(line, lang, query, hitState) {
    const q = (query || '').trim();
    if (!q) return pdHighlight(line, lang);
    const lower = line.toLowerCase(), ql = q.toLowerCase();
    let out = '', pos = 0, idx;
    while ((idx = lower.indexOf(ql, pos)) !== -1) {
      out += pdHighlight(line.slice(pos, idx), lang);
      const n = hitState.n++;
      out += `<mark class="pd-hit" data-hit="${n}">${pdHighlight(line.slice(idx, idx + q.length), lang)}</mark>`;
      pos = idx + q.length;
    }
    out += pdHighlight(line.slice(pos), lang);
    return out;
  }

  // 渲染代码到指定容器；统计命中数。返回可见行数组供跳转定位
  function pdRenderCodeInto(container, content, language, query) {
    if (!container) return [];
    if (!content) { container.innerHTML = ''; return []; }
    const hitState = { n: 0 };
    const lines = content.split('\n');
    container.innerHTML = lines.map((line, i) =>
      `<div class="pd-code-line" data-line="${i + 1}"><span class="pd-ln">${i + 1}</span><span class="pd-src">${pdHighlightWithHits(line, language, query, hitState) || ' '}</span></div>`
    ).join('');
    return { count: hitState.n, lines: lines.length };
  }

  function pdUpdateSearchCount() {
    if (!pdSearchCount) return;
    if (!pdState.filter.trim()) { pdSearchCount.textContent = ''; return; }
    const n = pdState.hits.length;
    pdSearchCount.textContent = n ? `${pdState.hitIndex + 1}/${n}` : '无匹配';
  }

  function pdJumpHit(step) {
    const n = pdState.hits.length;
    if (!n || !pdCodeEl) return;
    pdState.hitIndex = (pdState.hitIndex + step + n) % n;
    pdCodeEl.querySelectorAll('.pd-hit').forEach((m) => m.classList.remove('cur'));
    const cur = pdCodeEl.querySelector('.pd-hit[data-hit="' + pdState.hitIndex + '"]');
    if (cur) {
      cur.classList.add('cur');
      const line = cur.closest('.pd-code-line');
      if (line) {
        const top = line.offsetTop - pdCodeEl.clientHeight / 2;
        pdCodeEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      }
    }
    pdUpdateSearchCount();
  }

  // 重新应用搜索：性能考虑，搜索时直接重渲染已加载的左右文件内容
  function pdApplySearch() {
    const q = pdState.filter;
    pdRenderTreeRoot();
    pdState.hitIndex = 0;
    pdState.hits = [];
    if (pdCodeEl && pdState.content) {
      const j = { language: pdGuessLang(pdState.file) };
      const res = pdRenderCodeInto(pdCodeEl, pdState.content, j.language, q);
      pdState.hits = Array.from({ length: res.count }, (_, i) => i);
    }
    if (pdCodeRight && pdState.contentR) {
      pdRenderCodeInto(pdCodeRight, pdState.contentR, pdGuessLang(pdState.fileR), q);
    }
    pdUpdateSearchCount();
    if (pdState.hits.length) pdJumpHit(0);
  }

  function pdGuessLang(file) {
    const f = String(file || '').toLowerCase();
    if (/\.html?$/.test(f)) return 'html';
    if (/\.xml$/.test(f)) return 'xml';
    if (/\.py$/.test(f)) return 'python';
    return 'js';
  }

  function pdOpenSearch() {
    if (!pdSearchBar) return;
    pdSearchBar.hidden = false;
    if (pdSearchInput) { pdSearchInput.focus(); pdSearchInput.select(); }
  }
  function pdCloseSearch() {
    if (pdSearchBar) pdSearchBar.hidden = true;
    pdState.filter = '';
    pdState.hits = [];
    pdState.hitIndex = 0;
    if (pdSearchInput) pdSearchInput.value = '';
    pdUpdateSearchCount();
    pdRenderTreeRoot();
    // 去掉高亮：重渲染左右
    if (pdCodeEl && pdState.content) pdRenderCodeInto(pdCodeEl, pdState.content, pdGuessLang(pdState.file), '');
    if (pdCodeRight && pdState.contentR) pdRenderCodeInto(pdCodeRight, pdState.contentR, pdGuessLang(pdState.fileR), '');
  }

  async function pdSelectFile(rel) {
    if (!rel || !pdState.pid) return;
    const seq = ++pdState.reqSeq;
    try {
      const r = await fetch(`/api/coding/projects/${encodeURIComponent(pdState.pid)}/file?path=${encodeURIComponent(rel)}`);
      const j = await r.json();
      if (seq !== pdState.reqSeq) return; // 快速切换时丢弃过期响应
      if (!j.ok) throw new Error(j.error || '读取失败');
      pdState.file = j.path;
      pdState.content = j.content || '';
      if (pdFilebar) pdFilebar.hidden = false;
      if (pdFilepath) pdFilepath.textContent = j.path + (j.size ? ` · ${j.size} B` : '');
      if (pdCodeEl) {
        if (j.binary) {
          pdCodeEl.innerHTML = `<div class="pd-placeholder">二进制或大文件，无法在查看器中展示。<br>可用右侧「下载」保存到本机。</div>`;
          pdState.hits = [];
        } else {
          const res = pdRenderCodeInto(pdCodeEl, pdState.content, j.language, pdState.filter);
          pdState.hits = Array.from({ length: res.count }, (_, i) => i);
          pdState.hitIndex = 0;
          pdUpdateSearchCount();
          if (pdState.hits.length) pdJumpHit(0);
        }
      }
      pdRenderTreeRoot();
      pdShowEmpty('');
    } catch (e) {
      if (seq === pdState.reqSeq) pdShowEmpty('读取文件失败：' + e.message);
    }
  }

  // 0.7.4：右侧分栏加载文件（独立于左侧请求序号，避免互相顶掉）
  async function pdSelectFileRight(rel) {
    if (!rel || !pdState.pid || !pdViewerRight) return;
    try {
      const r = await fetch(`/api/coding/projects/${encodeURIComponent(pdState.pid)}/file?path=${encodeURIComponent(rel)}`);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || '读取失败');
      pdState.fileR = j.path;
      pdState.contentR = j.content || '';
      if (pdFilepathR) pdFilepathR.textContent = j.path + (j.size ? ` · ${j.size} B` : '');
      if (pdCodeRight) {
        if (j.binary) pdCodeRight.innerHTML = '<div class="pd-placeholder">二进制或大文件，无法在查看器中展示。</div>';
        else pdRenderCodeInto(pdCodeRight, pdState.contentR, j.language, pdState.filter);
      }
    } catch (e) {
      if (pdCodeRight) pdCodeRight.innerHTML = '<div class="pd-placeholder">读取失败：' + pdEsc(e.message) + '</div>';
    }
  }

  function pdToggleSplit(force) {
    if (!pdViewerRight) return;
    const on = typeof force === 'boolean' ? force : !pdState.split;
    pdState.split = on;
    pdViewerRight.hidden = !on;
    if (pdDrawer) pdDrawer.classList.toggle('pd-split', on);
    const btn = document.getElementById('pd-split-btn');
    if (btn) btn.classList.toggle('active', on);
    if (on) {
      // 右侧默认放一个与左侧不同的文件，方便对比
      const others = pdState.tree.filter((p) => p !== pdState.file);
      pdSelectFileRight(others[0] || pdState.file);
    } else {
      pdState.fileR = ''; pdState.contentR = '';
    }
  }

  function pdToggleFull(force) {
    if (!pdDrawer) return;
    const on = typeof force === 'boolean' ? force : !pdDrawer.classList.contains('pd-full');
    pdDrawer.classList.toggle('pd-full', on);
    const btn = document.getElementById('pd-full-btn');
    if (btn) {
      btn.classList.toggle('active', on);
      btn.title = on ? '还原（退出全屏）' : '全屏查看';
    }
  }

  function pdOpenNewWindow() {
    if (!pdState.pid) { toast('请先选择一个项目'); return; }
    const entry = pdPickPreviewEntry();
    if (!entry) { toast('该项目没有可预览的网页'); return; }
    const parts = entry.split('/').map(encodeURIComponent).join('/');
    const url = `/api/coding/projects/${encodeURIComponent(pdState.pid)}/preview/${parts}`;
    const w = window.open(url, '_blank');
    if (!w) toast('新窗口被拦截，请允许弹出窗口');
  }

  async function pdLoadTree(pid, file) {
    if (!pid) return;
    try {
      const r = await fetch(`/api/coding/projects/${encodeURIComponent(pid)}/tree`);
      if (!r.ok) throw new Error('项目不存在');
      const j = await r.json();
      pdState.tree = Array.isArray(j.tree) ? j.tree : [];
      pdState.entry = Array.isArray(j.entry) ? j.entry : [];
      pdState.stack = j.stack || '';
      pdRenderTreeRoot();
      pdUpdatePreview();
      const target = file && pdState.tree.includes(file) ? file : pdPickDefaultFile();
      if (target) await pdSelectFile(target);
      else {
        if (pdFilebar) pdFilebar.hidden = true;
        if (pdCodeEl) pdCodeEl.innerHTML = '';
        pdShowEmpty('项目目录为空，生成代码后会显示在这里。');
      }
    } catch (e) { pdShowEmpty('加载项目文件失败：' + e.message); }
    // 运行状态交给状态接口，失败就留空，不影响文件查看
    try {
      const sr = await fetch(`/api/coding/projects/${encodeURIComponent(pid)}/state`);
      if (sr.ok) {
        const sj = await sr.json();
        const st = sj.state || sj;
        const status = String(st.status || '');
        pdSetStatus(status === 'done' ? '已完成' : status === 'running' ? '运行中' : status === 'blocked' ? '已阻塞' : status || '就绪',
          status === 'done' ? 'done' : status === 'running' ? 'running' : status === 'blocked' ? 'blocked' : '');
      }
    } catch (_) { pdSetStatus('就绪'); }
  }

  function pdRenderSelect() {
    if (!pdSelect) return;
    pdSelect.innerHTML = '';
    if (!pdState.projects.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '还没有编码项目';
      pdSelect.appendChild(o);
      return;
    }
    pdState.projects.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name + (p.stack ? ` · ${p.stack}` : '') + (p.source === 'imported' ? ' · 已导入' : '');
      pdSelect.appendChild(o);
    });
    pdSelect.value = pdState.pid;
  }

  async function pdRefreshProjects(preferPid) {
    try {
      const r = await fetch('/api/coding/projects');
      const j = await r.json();
      pdState.projects = Array.isArray(j.list) ? j.list : [];
      const next = preferPid || pdState.pid || selectedCodingProject || (pdState.projects[0] && pdState.projects[0].id) || '';
      pdSetProject(next);
    } catch (_) { pdRenderSelect(); }
  }

  function pdSetProject(pid) {
    if (pid !== pdState.pid) {
      // 切换项目：重置搜索与分栏，避免串到新项目
      if (pdState.filter) pdCloseSearch();
      if (pdState.split) pdToggleSplit(false);
    }
    pdState.pid = pid || '';
    pdState.file = '';
    pdRenderSelect();
    // 与顶部下拉双向同步
    if (pid && selectedCodingProject !== pid) {
      selectedCodingProject = pid;
      applyCodingProjUI();
      renderCodingProjList();
    }
    if (!pdDrawer || pdDrawer.hidden) return;
    if (!pid) {
      pdState.tree = []; pdState.entry = [];
      pdRenderTreeRoot();
      if (pdFilebar) pdFilebar.hidden = true;
      if (pdCodeEl) pdCodeEl.innerHTML = '';
      pdSetStatus('');
      pdShowEmpty('还没有编码项目。在聊天里说一句「做一个…」即可生成项目，或先用顶部的编码项目入口新建。');
      return;
    }
    pdShowEmpty('');
    pdLoadTree(pid);
  }

  function pdSetTab(tab) {
    pdState.tab = tab === 'preview' ? 'preview' : 'code';
    document.querySelectorAll('[data-pd-tab]').forEach((b) => {
      const on = b.dataset.pdTab === pdState.tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const code = document.getElementById('pd-pane-code');
    const prev = document.getElementById('pd-pane-preview');
    if (code) code.hidden = pdState.tab !== 'code';
    if (prev) prev.hidden = pdState.tab !== 'preview';
    if (pdState.tab === 'preview') pdUpdatePreview();
  }

  async function openProjectDrawer(pid, tab, file) {
    if (!pdDrawer) return;
    pdDrawer.hidden = false;
    if (pid) pdState.pid = pid;
    if (!pdState.projects.length) await pdRefreshProjects(pdState.pid);
    else if (pid) { pdSetProject(pid); }
    else if (!pdState.pid) pdSetProject(selectedCodingProject || (pdState.projects[0] && pdState.projects[0].id) || '');
    pdSetTab(tab || 'code');
    if (file) pdSelectFile(file);
  }

  function closeProjectDrawer() {
    if (pdDrawer) pdDrawer.hidden = true;
    if (pdFrame) pdFrame.src = 'about:blank';
  }

  // 暴露到 window：供 UI 自动化/CDP 实测直接驱动抽屉，也便于外部集成调用（只读查看，无副作用）
  window.openProjectDrawer = openProjectDrawer;
  window.closeProjectDrawer = closeProjectDrawer;
  // 0.7.4：暴露操作按钮钩子供 CDP 实测
  window.pdSearch = (q) => { if (pdSearchInput) { pdSearchInput.value = q || ''; } pdOpenSearch(); pdState.filter = q || ''; pdApplySearch(); };
  window.pdToggleSplit = pdToggleSplit;
  window.pdToggleFull = pdToggleFull;
  window.pdOpenNewWindow = pdOpenNewWindow;
  window.pdSearchState = () => ({ filter: pdState.filter, hits: pdState.hits.length, split: pdState.split, full: !!(pdDrawer && pdDrawer.classList.contains('pd-full')) });

  // 抽屉事件绑定
  if (pdDrawer) {
    const closeBtn = document.getElementById('pd-close');
    if (closeBtn) closeBtn.addEventListener('click', closeProjectDrawer);
    if (pdSelect) pdSelect.addEventListener('change', () => pdSetProject(pdSelect.value));
    document.querySelectorAll('[data-pd-tab]').forEach((b) => b.addEventListener('click', () => pdSetTab(b.dataset.pdTab)));
    const refresh = document.getElementById('pd-preview-refresh');
    if (refresh) refresh.addEventListener('click', () => { if (pdFrame && pdFrame.src) pdFrame.src = pdFrame.src; });
    const copy = document.getElementById('pd-copy');
    if (copy) copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(pdState.content); toast('已复制文件代码'); }
      catch (_) { toast('复制失败，请手动选择'); }
    });
    const dl = document.getElementById('pd-download');
    if (dl) dl.addEventListener('click', () => {
      if (!pdState.pid || !pdState.file) return;
      const url = `/api/coding/projects/${encodeURIComponent(pdState.pid)}/file?path=${encodeURIComponent(pdState.file)}&download=1`;
      const a = document.createElement('a');
      a.href = url; a.download = pdState.file.split('/').pop(); document.body.appendChild(a); a.click(); a.remove();
    });

    // —— 0.7.4 四个操作按钮 ——
    const searchBtn = document.getElementById('pd-search-btn');
    if (searchBtn) searchBtn.addEventListener('click', () => {
      if (pdSearchBar && !pdSearchBar.hidden) pdCloseSearch(); else pdOpenSearch();
    });
    if (pdSearchInput) {
      pdSearchInput.addEventListener('input', () => { pdState.filter = pdSearchInput.value; pdApplySearch(); });
      pdSearchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); pdJumpHit(e.shiftKey ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); pdCloseSearch(); }
      });
    }
    const prevHit = document.getElementById('pd-search-prev');
    if (prevHit) prevHit.addEventListener('click', () => pdJumpHit(-1));
    const nextHit = document.getElementById('pd-search-next');
    if (nextHit) nextHit.addEventListener('click', () => pdJumpHit(1));
    const closeSearch = document.getElementById('pd-search-close');
    if (closeSearch) closeSearch.addEventListener('click', pdCloseSearch);
    const splitBtn = document.getElementById('pd-split-btn');
    if (splitBtn) splitBtn.addEventListener('click', () => pdToggleSplit());
    const splitClose = document.getElementById('pd-split-close');
    if (splitClose) splitClose.addEventListener('click', () => pdToggleSplit(false));
    const fullBtn = document.getElementById('pd-full-btn');
    if (fullBtn) fullBtn.addEventListener('click', () => pdToggleFull());
    const newWinBtn = document.getElementById('pd-newwin-btn');
    if (newWinBtn) newWinBtn.addEventListener('click', pdOpenNewWindow);
    const copyR = document.getElementById('pd-copy-r');
    if (copyR) copyR.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(pdState.contentR); toast('已复制文件代码'); }
      catch (_) { toast('复制失败，请手动选择'); }
    });

    // 抽屉内 Ctrl/⌘+F 唤出搜索
    pdDrawer.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); pdOpenSearch(); }
    });
    // 拖动左边缘调整宽度
    const resizer = document.getElementById('pd-resizer');
    if (resizer) resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = pdDrawer.getBoundingClientRect().width;
      const move = (ev) => {
        const w = Math.max(380, Math.min(window.innerWidth * 0.78, startW + startX - ev.clientX));
        pdDrawer.style.setProperty('--pd-width', Math.round(w) + 'px');
      };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  // ============ 编码闭环面板渲染（阶段进度 / 计划 / Diff / 测试 / 基线 / 叫停续跑） ============
  const CODING_STAGES = [
    ['intent', '需求'], ['load_existing', '加载基线'], ['capability_check', '能力预检'],
    ['plan', '规划'], ['env_setup', '环境'], ['coding', '编码'], ['test', '自测'], ['done', '完成'],
  ];
  // 每轮消息独立持有面板状态，避免并发会话串台
  function codingPanelOf(botNode) {
    return botNode && botNode.querySelector('.coding-panel');
  }
  function ensureCodingPanel(botNode, taskSpec) {
    let panel = codingPanelOf(botNode);
    if (!panel) return null;
    panel.hidden = false;
    if (!panel.dataset.init) {
      panel.dataset.init = '1';
      const create = !!taskSpec && taskSpec.op === 'create';
      const stages = CODING_STAGES.filter(([k]) => create ? k !== 'load_existing' : true);
      panel.innerHTML =
        `<div class="cp-head"><span class="cp-title">⚙️ 编码闭环</span><span class="cp-status" data-role="status">进行中</span></div>` +
        `<div class="cp-stages" data-role="stages">` +
          stages.map(([k, label], i) => `<span class="cp-stage${i === 0 ? ' active' : ''}" data-stage="${k}"><i>${i + 1}</i>${label}</span>`).join('') +
        `</div>` +
        `<div class="cp-body">` +
          `<div class="cp-spec" data-role="spec" hidden></div>` +
          `<div class="cp-cap" data-role="cap" hidden></div>` +
          `<div class="cp-load" data-role="load" hidden></div>` +
          `<div class="cp-plan" data-role="plan" hidden></div>` +
          `<div class="cp-progress" data-role="progress" hidden></div>` +
          `<div class="cp-env" data-role="env" hidden></div>` +
          `<div class="cp-diff" data-role="diff" hidden></div>` +
          `<div class="cp-test" data-role="test" hidden></div>` +
          `<div class="cp-ctrl" data-role="ctrl" hidden></div>` +
        `</div>`;
    }
    return panel;
  }
  function cpSetStage(panel, key, state) {
    const nodes = panel.querySelectorAll('.cp-stage');
    let reached = false;
    nodes.forEach((n) => {
      if (n.dataset.stage === key) reached = true;
      else if (!reached && state === 'active') return;
      n.classList.remove('active', 'done', 'blocked');
      if (reached) n.classList.add(state === 'done' ? 'done' : state === 'blocked' ? 'blocked' : (n.dataset.stage === key ? 'active' : 'done'));
      else n.classList.add('done');
    });
  }
  function cpHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m])); }

  // 面板子区写入工具
  function cpZone(panel, role, html) {
    const z = panel && panel.querySelector(`[data-role="${role}"]`);
    if (!z) return;
    z.innerHTML = html;
    z.hidden = false;
  }
  function cpStatus(panel, text, kind) {
    const el = panel && panel.querySelector('[data-role="status"]');
    if (!el) return;
    el.textContent = text;
    el.className = 'cp-status' + (kind ? ' ' + kind : '');
  }
  // 渲染一帧编码事件；返回 true 表示这是编码帧（调用方据此刷新滚动/时间戳）。
  function renderCodingFrame(json, bot, view) {
    const T = json.type;
    const CODING_TYPES = {
      task_spec: 1, capability_check: 1, project_loaded: 1, impact_scope: 1, baseline: 1,
      task_plan: 1, task_progress: 1, env_plan: 1, env_progress: 1, env_ready: 1, env_fail: 1,
      env_skip: 1, env_block: 1, env_elevated_token: 1, env_elevated_skip: 1,
      code_edit: 1, test_result: 1, rollback: 1, coding_result: 1,
      gui_step: 1, gui_confirm: 1, gui_block: 1, gui_stop: 1,
    };
    if (!CODING_TYPES[T]) return false;
    const panel = ensureCodingPanel(bot, json.op === 'create' ? { op: 'create' } : (bot.dataset.codingSpec ? JSON.parse(bot.dataset.codingSpec) : null));
    if (!panel) return true;
    if (json.projectId) bot.dataset.codingPid = json.projectId;

    if (T === 'task_spec') {
      try { bot.dataset.codingSpec = JSON.stringify(json); } catch (_) {}
      ensureCodingPanel(bot, json); // 依据 op 决定是否含「加载基线」段
      cpSetStage(panel, 'intent', 'active');
      const bits = [json.op === 'modify' ? '改造已有项目' : '从零生成', json.stack, json.complexity ? `复杂度 ${json.complexity}` : ''].filter(Boolean);
      cpZone(panel, 'spec', `<div class="cp-zlabel">任务单</div><div class="cp-goal">${cpHtml(json.goal || '')}</div><div class="cp-chips">${bits.map((b) => `<span>${cpHtml(b)}</span>`).join('')}</div>` +
        (json.questions && json.questions.length ? `<div class="cp-q">信息不足，已按最佳判断继续：${cpHtml(json.questions.join('；'))}</div>` : ''));
    } else if (T === 'project_loaded') {
      cpSetStage(panel, 'load_existing', 'done');
      const cm = json.codeMap || {};
      const meta = [cm.fileCount != null ? `${cm.fileCount} 个文件` : '', cm.stack ? cpHtml(cm.stack) : '', cm.entry ? `入口 ${cpHtml(cm.entry)}` : ''].filter(Boolean);
      cpZone(panel, 'load', `<div class="cp-zlabel">已读入旧项目</div><div class="cp-chips">${meta.map((m) => `<span>${m}</span>`).join('') || '<span>代码地图已生成</span>'}</div>`);
    } else if (T === 'baseline') {
      const bl = `<div class="cp-zlabel">改前基线</div><div class="cp-chips"><span class="${json.ok === false ? 'warn' : 'ok'}">${json.skipped ? '无可跑测试（跳过）' : (json.ok ? '基线通过' : '基线存在历史红灯')}</span></div>`;
      const z = panel.querySelector('[data-role="load"]');
      if (z) { z.insertAdjacentHTML('beforeend', bl); z.hidden = false; }
    } else if (T === 'capability_check') {
      cpSetStage(panel, 'capability_check', json.pass ? 'done' : 'blocked');
      const sug = (json.suggestModels || []).map((m) => m.label || m.id).join('、');
      cpZone(panel, 'cap', `<div class="cp-zlabel">能力预检</div><div class="cp-chips"><span class="${json.pass ? 'ok' : 'warn'}">${json.pass ? '通过' : '未通过'}</span></div>` +
        (json.pass ? '' : `<div class="cp-q">${cpHtml(json.reason || '')}${sug ? ` · 建议切换：${cpHtml(sug)}` : ''}</div>`));
      if (!json.pass) cpStatus(panel, '能力不足已硬停', 'blocked');
    } else if (T === 'impact_scope') {
      const files = (json.files || []).map((f) => `<span>${cpHtml(f)}</span>`).join('');
      const z = panel.querySelector('[data-role="plan"]');
      const scope = `<div class="cp-zlabel">影响范围</div><div class="cp-chips">${files || '<span>未定位到具体文件</span>'}</div>` +
        (json.risk ? `<div class="cp-q">风险：${cpHtml(typeof json.risk === 'string' ? json.risk : JSON.stringify(json.risk))}</div>` : '');
      if (z) { z.insertAdjacentHTML('beforeend', scope); z.hidden = false; }
    } else if (T === 'task_plan') {
      cpSetStage(panel, 'plan', 'done');
      const tasks = Array.isArray(json.tasks) ? json.tasks : [];
      // 只有 edit/create 这类实质编码任务可勾选；verify/baseline 是收尾必跑项，固定不可取消。
      const selectable = (t) => t.kind === 'edit' || t.kind === 'create';
      const selCount = tasks.filter(selectable).length;
      const rows = tasks.map((t, i) => {
        const canPick = selectable(t);
        const pick = canPick
          ? `<input type="checkbox" class="cp-task-check" data-task-id="${cpHtml(t.id || '')}" checked aria-label="选择任务" />`
          : `<span class="cp-task-lock" title="收尾必跑项">✓</span>`;
        return `<div class="cp-task ${canPick ? 'cp-task-pickable' : ''}" data-task-id="${cpHtml(t.id || '')}" data-status="pending" draggable="false">` +
          `<span class="cp-task-pick">${pick}</span><span class="cp-task-no">${i + 1}</span><span class="cp-task-goal">${cpHtml(t.goal || t.title || t.id || '')}</span>` +
          `<span class="cp-task-files">${cpHtml((t.files || []).join('、'))}</span><span class="cp-task-state" data-role="task-state">待执行</span></div>`;
      }).join('');
      cpZone(panel, 'plan', (panel.querySelector('[data-role="plan"]').innerHTML || '') +
        `<div class="cp-zlabel">任务计划（共 ${tasks.length} 步，可选 ${selCount} 步）</div>` +
        `<div class="cp-pick-hint">勾选要执行的任务，确认后逐个编码；收尾测试任务自动执行</div>` +
        `<div class="cp-tasks">${rows || '<div class="cp-q">无需额外子任务</div>'}</div>` +
        `<div class="cp-pick-count" data-role="pick-count">已选 ${selCount} / ${selCount} 个任务</div>` +
        (json.note ? `<div class="cp-q">${cpHtml(json.note)}</div>` : ''));
      // 同步初始化进度区（逐任务执行时在这里显示当前进度）
      const pz = panel.querySelector('[data-role="progress"]');
      if (pz) {
        pz.innerHTML = `<div class="cp-zlabel">执行进度</div><div class="cp-progress-bar"><span data-role="progress-fill"></span></div>` +
          `<div class="cp-progress-text" data-role="progress-text">等待开始</div>`;
        pz.hidden = false;
      }
    } else if (T === 'task_progress') {
      // 逐任务进度：更新任务行状态 + 进度条（全程可见）
      if (json.phase === 'task' && json.step) {
        const pz = panel.querySelector('[data-role="progress"]');
        if (pz) {
          pz.hidden = false;
          const fill = pz.querySelector('[data-role="progress-fill"]');
          const txt = pz.querySelector('[data-role="progress-text"]');
          const pct = json.step.total ? Math.round((json.step.current - (json.status === 'passed' ? 0 : 1)) / json.step.total * 100) : 0;
          if (fill) fill.style.width = pct + '%';
          if (txt) txt.textContent = `第 ${json.step.current}/${json.step.total} 步 · ${json.status === 'running' ? '编码中' : json.status === 'testing' ? '测试中' : json.status === 'passed' ? '通过' : json.status === 'failed' ? '失败' : json.status || ''}`;
        }
        const row = panel.querySelector(`.cp-task[data-task-id="${CSS.escape(String(json.id || ''))}"]`);
        if (row) {
          const st = row.querySelector('[data-role="task-state"]');
          const LABEL = { running: '编码中', testing: '测试中', passed: '✓ 通过', failed: '✗ 失败', blocked: '⊘ 阻断' };
          if (st) { st.textContent = LABEL[json.status] || json.status || ''; st.dataset.status = json.status || ''; }
          // 完成态改为圆圈打勾 + 行级状态标记，与未完成任务明显区分
          const no = row.querySelector('.cp-task-no');
          if (json.status === 'passed' && no) no.textContent = '✓';
          row.dataset.status = json.status || 'pending';
        }
        if (json.status === 'running') cpSetStage(panel, 'coding', 'active');
        if (json.status === 'testing') cpSetStage(panel, 'test', 'active');
        if (json.status === 'passed') cpSetStage(panel, 'coding', 'done');
      }
      if (json.phase === 'delivery') {
        const pz = panel.querySelector('[data-role="progress"]');
        const fill = pz && pz.querySelector('[data-role="progress-fill"]');
        const txt = pz && pz.querySelector('[data-role="progress-text"]');
        if (fill) fill.style.width = '100%';
        if (txt) txt.textContent = json.note || '全部任务完成';
        cpSetStage(panel, 'done', 'done');
      }
      if (json.status === 'paused' && json.needConfirm) {
        const isReq = json.phase === 'requirement';
        cpStatus(panel, isReq ? '待确认需求' : '待确认计划', 'wait');
        if (isReq) cpSetStage(panel, 'intent', 'active');
        const pid = bot.dataset.codingPid || '';
        const planTasks = panel.querySelectorAll('.cp-task-pickable');
        const planCount = planTasks.length;
        const confirmLabel = isReq ? '确认需求，开始规划'
          : `确认计划，开始编码${planCount ? `（已选 ${panel.querySelectorAll('.cp-task-check:checked').length} / ${planCount} 个任务）` : ''}`;
        cpZone(panel, 'ctrl', `<button type="button" class="cp-btn primary" data-cp-act="confirm">${confirmLabel}</button>` +
          `<button type="button" class="cp-btn" data-cp-act="stop">叫停</button>` +
          `<span class="cp-ctrl-note">${cpHtml(json.note || (isReq ? '需求已梳理，请确认' : '请勾选要执行的任务后确认'))}</span>`);
      } else if (json.status === 'blocked') {
        cpStatus(panel, '已阻塞', 'blocked');
        cpZone(panel, 'ctrl', `<span class="cp-ctrl-note">${cpHtml(json.note || '已阻塞')}</span>` +
          (pidOf(bot) ? `<button type="button" class="cp-btn" data-cp-act="rollback">回滚到基线</button>` : ''));
      }
    } else if (T === 'env_plan') {
      cpSetStage(panel, 'env_setup', 'active');
      const items = (json.plan && json.plan.items) || (json.items) || [];
      const rows = items.map((it) => `<div class="cp-env-item"><span>${cpHtml(it.name || it.cmd || '')}</span><span class="cp-meta">${cpHtml([it.version, it.action || it.reason, it.elevated ? '需提权' : ''].filter(Boolean).join(' · '))}</span></div>`).join('');
      cpZone(panel, 'env', `<div class="cp-zlabel">环境准备（默认自动装）</div><div class="cp-envs">${rows || '<div class="cp-q">环境已就绪，无需安装</div>'}</div>`);
    } else if (T === 'env_progress') {
      const z = panel.querySelector('[data-role="env"]');
      if (z) { z.insertAdjacentHTML('beforeend', `<div class="cp-env-item ${json.ok === false ? 'warn' : 'ok'}"><span>${cpHtml(json.item || json.action || '')}</span><span class="cp-meta">${cpHtml(json.action || '')} ${json.ok === false ? '✗' : '✓'}</span></div>`); z.hidden = false; }
    } else if (T === 'env_ready') {
      cpSetStage(panel, 'env_setup', 'done');
    } else if (T === 'env_fail' || T === 'env_block') {
      cpSetStage(panel, 'env_setup', 'blocked');
      cpStatus(panel, '环境准备失败', 'blocked');
      const z = panel.querySelector('[data-role="env"]');
      if (z) { z.insertAdjacentHTML('beforeend', `<div class="cp-q">${cpHtml(json.reason || '')}</div>`); z.hidden = false; }
    } else if (T === 'env_skip') {
      cpSetStage(panel, 'env_setup', 'done');
    } else if (T === 'env_elevated_token' || T === 'env_elevated_skip') {
      const z = panel.querySelector('[data-role="env"]');
      if (z) { z.insertAdjacentHTML('beforeend', `<div class="cp-q">系统级提权项：${json.token ? '确认后继续安装' : '已跳过'}（可撤销）</div>`); z.hidden = false; }
    } else if (T === 'code_edit') {
      cpSetStage(panel, 'coding', 'done');
      const edits = Array.isArray(json.edits) ? json.edits : [];
      const rows = edits.map((e) => {
        const p = e.path || e.from || '';
        // 0.7.2：文件名可点，直接定位到右侧抽屉里的源码
        return `<div class="cp-diff-row"><span class="cp-diff-op ${cpHtml(e.op || '')}">${cpHtml(e.op || '')}</span>` +
          `<button type="button" class="cp-diff-path cp-diff-link" data-cp-act="file" data-cp-file="${cpHtml(p)}" title="在右侧查看该文件">${cpHtml(p)}</button></div>`;
      }).join('');
      const note = json.previewOnly ? '<div class="cp-q">仅预览：本轮未落盘（Diff 如下）</div>' : '';
      const z = panel.querySelector('[data-role="diff"]');
      if (z) {
        const head = `<div class="cp-zlabel">代码改动${json.repairRound ? ` · 第 ${json.repairRound} 轮自修复` : ''}</div>`;
        if (json.repairRound) z.innerHTML = head; // 自修复轮次替换展示，避免重复堆叠
        else if (!z.dataset.init) { z.innerHTML = head; z.dataset.init = '1'; }
        z.insertAdjacentHTML('beforeend', rows + note + (json.diff ? `<pre class="cp-diff-text">${cpHtml(String(json.diff).slice(0, 4000))}</pre>` : ''));
        z.hidden = false;
      }
    } else if (T === 'test_result') {
      cpSetStage(panel, 'test', json.ok ? 'done' : 'blocked');
      const layers = Array.isArray(json.layers) ? json.layers : [];
      const LABEL = { static: '静态检查', unit: '单元测试', integration: '集成测试', smoke: '冒烟测试' };
      const rows = layers.map((l) => `<div class="cp-test-row ${l.skipped ? 'skip' : (l.ok ? 'ok' : 'fail')}"><span>${cpHtml(LABEL[l.name] || l.name)}</span><span class="cp-meta">${l.skipped ? '未配置·跳过' : (l.ok ? '通过' : '失败')}${l.ms ? ` · ${l.ms}ms` : ''}</span></div>`).join('');
      let reg = '';
      if (json.regression) reg = `<div class="cp-reg ${json.regression.regression ? 'bad' : 'good'}">${cpHtml(json.regression.note || '')}${json.round != null ? ` · 修复轮次 ${json.round}` : ''}</div>`;
      cpZone(panel, 'test', `<div class="cp-zlabel">四层测试</div><div class="cp-tests">${rows}</div>${reg}`);
      if (!json.ok) cpStatus(panel, '测试未通过' + (json.round >= 2 ? '（已尝试修复）' : ''), 'blocked');
    } else if (T === 'rollback') {
      cpStatus(panel, json.ok ? '已回滚' : '回滚失败', json.ok ? 'wait' : 'blocked');
      const z = panel.querySelector('[data-role="test"]');
      if (z) { z.insertAdjacentHTML('beforeend', `<div class="cp-reg ${json.ok ? 'good' : 'bad'}">${cpHtml(json.note || '')}${json.reason ? ' · ' + cpHtml(json.reason) : ''}</div>`); z.hidden = false; }
    } else if (T === 'gui_step' || T === 'gui_confirm' || T === 'gui_block' || T === 'gui_stop') {
      const z = panel.querySelector('[data-role="env"]');
      const label = { gui_step: 'GUI 步骤', gui_confirm: 'GUI 待确认', gui_block: 'GUI 已拦截', gui_stop: 'GUI 已停止' }[T];
      if (z) { z.insertAdjacentHTML('beforeend', `<div class="cp-env-item ${T === 'gui_block' ? 'warn' : ''}"><span>${cpHtml(label)}</span><span class="cp-meta">${cpHtml(json.action || json.text || json.reason || '')}</span></div>`); z.hidden = false; }
    } else if (T === 'coding_result') {
      const pid = json.projectId || '';
      if (pid) bot.dataset.codingPid = pid;
      if (json.status === 'done') {
        cpSetStage(panel, 'done', 'done');
        cpStatus(panel, '完成 · 测试通过', 'ok');
        cpZone(panel, 'ctrl', `<span class="cp-ctrl-note">代码已落盘，四层测试通过${json.reportFile ? ' · 报告已生成' : ''}</span>` +
          (pid ? `<button type="button" class="cp-btn primary" data-cp-act="files">查看项目文件</button>` +
            `<button type="button" class="cp-btn" data-cp-act="preview">预览网页</button>` : '') +
          (pid ? `<button type="button" class="cp-btn" data-cp-act="rollback">回滚到基线</button>` : ''));
        // 完成时自动打开右侧抽屉定位到本项目（0.7.3：编码产物直接可见，不必再手动点按钮）；
        // 抽屉已开着且就是该项目时只刷新文件树，避免打断用户正在看的文件。
        if (pid && pdDrawer) {
          if (!pdDrawer.hidden && pdState.pid === pid) {
            pdLoadTree(pid);
          } else {
            openProjectDrawer(pid, 'code');
          }
        }
      } else if (json.status === 'preview_done') {
        cpSetStage(panel, 'plan', 'done');
        cpStatus(panel, '仅预览完成', 'wait');
        cpZone(panel, 'ctrl', '<span class="cp-ctrl-note">仅预览：未落盘、未安装、未执行写命令</span>' +
          (pid ? `<button type="button" class="cp-btn" data-cp-act="files">查看预览 Diff 对应项目</button>` : ''));
      } else if (json.status === 'blocked') {
        cpStatus(panel, '已阻塞', 'blocked');
        cpZone(panel, 'ctrl', `<span class="cp-ctrl-note">${cpHtml(json.reason || '流程已阻塞')}</span>` +
          (pid ? `<button type="button" class="cp-btn" data-cp-act="rollback">回滚到基线</button>` : ''));
      }
    }
    bindCodingPanelActions(bot, panel);
    return true;
  }
  function pidOf(bot) { return (bot && bot.dataset && bot.dataset.codingPid) || selectedCodingProject || ''; }
  function bindCodingPanelActions(bot, panel) {
    if (!panel || panel.dataset.bound) return;
    panel.dataset.bound = '1';
    // 任务勾选变化：实时更新「已选 N/M」计数与确认按钮文案（事件委托，面板只绑定一次）
    panel.addEventListener('change', (e) => {
      if (!e.target.classList || !e.target.classList.contains('cp-task-check')) return;
      const all = panel.querySelectorAll('.cp-task-check');
      const checked = panel.querySelectorAll('.cp-task-check:checked');
      const cnt = panel.querySelector('[data-role="pick-count"]');
      if (cnt) cnt.textContent = `已选 ${checked.length} / ${all.length} 个任务`;
      const confirmBtn = panel.querySelector('[data-cp-act="confirm"]');
      if (confirmBtn && all.length) {
        const label = confirmBtn.textContent.replace(/（已选 \d+ \/ \d+ 个任务）/, `（已选 ${checked.length} / ${all.length} 个任务）`);
        confirmBtn.textContent = label;
      }
    });
    panel.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-cp-act]');
      if (!btn) return;
      const act = btn.dataset.cpAct;
      const pid = pidOf(bot);
      if (act === 'files') {
        if (pid) openProjectDrawer(pid, 'code');
        else toast('本轮还没有关联的项目 id');
      } else if (act === 'preview') {
        if (pid) openProjectDrawer(pid, 'preview');
        else toast('本轮还没有关联的项目 id');
      } else if (act === 'file') {
        const fp = btn.dataset.cpFile || '';
        if (pid) openProjectDrawer(pid, 'code', fp);
        else toast('本轮还没有关联的项目 id');
      } else if (act === 'confirm') {
        // 先向服务端取一次性确认令牌，再带令牌与 resume 重发同一问题续跑
        btn.disabled = true;
        try {
          const cr = await fetch(`/api/coding/projects/${encodeURIComponent(pid)}/agent/confirm`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'work', freedom: currentFreedom }),
          });
          const cj = await cr.json();
          if (!cr.ok || !cj.token) throw new Error(cj.error || '无法获取确认令牌');
          const question = field.value.trim() || (bot.closest('.msg') && bot.closest('.msg').dataset.text) || lastCodingQuestion || '';
          // 计划确认阶段：收集用户勾选的任务 id；一个都没勾则拦截，避免空跑。
          // 需求确认阶段面板里没有复选框，selectedTaskIds 自然为空 → 服务端执行全部。
          const allChecks = panel.querySelectorAll('.cp-task-check');
          let selectedTaskIds = null;
          if (allChecks.length) {
            selectedTaskIds = Array.from(panel.querySelectorAll('.cp-task-check:checked')).map((c) => c.dataset.taskId);
            if (!selectedTaskIds.length) { toast('请至少勾选一个任务'); btn.disabled = false; return; }
          }
          // 带上 pid：聊天档自动接管的编码项目不会成为 selectedCodingProject，
          // 若不带，服务端续跑会误新建项目（确认令牌与状态都对不上）。
          sendMessage({ text: question || '继续', resume: true, confirmToken: cj.token, codingProjectId: pid, selectedTaskIds });
        } catch (er) { toast('确认失败：' + er.message); btn.disabled = false; }
      } else if (act === 'stop') {
        if (pid) fetch(`/api/coding/projects/${encodeURIComponent(pid)}/stop`, { method: 'POST' }).catch(() => {});
        if (view && view.ctrl) view.ctrl.abort();
        cpStatus(panel, '已叫停', 'wait');
      } else if (act === 'rollback') {
        if (!pid) return;
        if (!window.confirm('确定回滚到改前基线？当前改动将被覆盖。')) return;
        btn.disabled = true;
        try {
          const rr = await fetch(`/api/coding/projects/${encodeURIComponent(pid)}/rollback`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
          });
          const rj = await rr.json();
          toast(rr.ok ? '已回滚到改前基线' : ('回滚失败：' + (rj.error || '')));
          if (rr.ok) cpStatus(panel, '已回滚', 'wait');
        } catch (er) { toast('回滚失败：' + er.message); }
        finally { btn.disabled = false; }
      }
    });
  }
  // 记住最近一次编码问题，供「确认并继续」复用（普通问题不记）
  let lastCodingQuestion = '';

  // ============ 定时任务（到点自动提问并存会话） ============
  const taskListEl = document.getElementById('task-list');
  const taskCountEl = document.getElementById('task-count');
  const taskMsgEl = document.getElementById('task-msg');
  const taskNameEl = document.getElementById('task-name');
  const taskPromptEl = document.getElementById('task-prompt');
  const taskTypeEl = document.getElementById('task-type');
  const taskValueEl = document.getElementById('task-value');
  const taskValueLabel = document.getElementById('task-value-label');

  function taskDesc(t) {
    const when = t.type === 'interval' ? `每 ${t.value} 分钟` : `每天 ${t.value}`;
    const last = t.lastRunAt ? ` · 上次 ${fmtAgo(t.lastRunAt)}` : ' · 尚未执行';
    const next = t.nextRunAt ? ` · 下次 ${new Date(t.nextRunAt).toLocaleString('zh-CN', { hour12: false })}` : '';
    return when + last + next;
  }
  function renderTasks(list) {
    if (!taskListEl) return;
    taskListEl.innerHTML = '';
    if (taskCountEl) taskCountEl.textContent = `${list.length} 个任务`;
    if (!list.length) {
      const e = document.createElement('div');
      e.className = 'task-empty';
      e.textContent = '还没有任务。上面填好问题与时间，点「添加任务」即可。';
      taskListEl.appendChild(e);
      return;
    }
    list.forEach((t) => {
      const row = document.createElement('div');
      row.className = 'task-row' + (t.enabled === false ? ' task-off' : '');
      const main = document.createElement('div');
      main.className = 'task-main';
      const nm = document.createElement('div');
      nm.className = 'task-name';
      nm.textContent = t.name + (t.enabled === false ? '（已停用）' : '');
      const de = document.createElement('div');
      de.className = 'task-desc';
      de.textContent = taskDesc(t) + '\n问题：' + t.prompt;
      de.style.whiteSpace = 'pre-line';
      main.append(nm, de);
      const tog = document.createElement('button');
      tog.className = 'task-toggle';
      tog.type = 'button';
      tog.textContent = t.enabled === false ? '启用' : '停用';
      tog.addEventListener('click', async () => {
        try {
          const r = await fetch('/api/tasks/' + encodeURIComponent(t.id), {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: t.enabled === false }),
          });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          loadTasks();
        } catch (e) { setMsg(taskMsgEl, '操作失败：' + e.message, 'err'); }
      });
      const del = document.createElement('button');
      del.className = 'task-del';
      del.type = 'button';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        if (!confirm(`删除任务「${t.name}」？已生成的会话不会被删除。`)) return;
        try {
          await fetch('/api/tasks/' + encodeURIComponent(t.id), { method: 'DELETE' });
          loadTasks();
        } catch (e) { setMsg(taskMsgEl, '删除失败：' + e.message, 'err'); }
      });
      row.append(main, tog, del);
      taskListEl.appendChild(row);
    });
  }
  function loadTasks() {
    if (!taskListEl) return;
    fetch('/api/tasks').then((r) => r.json()).then((j) => renderTasks(j.list || [])).catch(() => {});
  }
  if (taskTypeEl) taskTypeEl.addEventListener('change', () => {
    const interval = taskTypeEl.value === 'interval';
    if (taskValueLabel) taskValueLabel.firstChild.textContent = interval ? '间隔分钟（1~10080）' : '时间（24 小时制）';
    taskValueEl.value = interval ? '60' : '09:00';
    taskValueEl.placeholder = interval ? '60' : '09:00';
  });
  document.getElementById('task-add')?.addEventListener('click', async () => {
    const name = (taskNameEl && taskNameEl.value.trim()) || '定时任务';
    const prompt = (taskPromptEl && taskPromptEl.value.trim()) || '';
    if (!prompt) { setMsg(taskMsgEl, '请先填写要问的问题', 'err'); return; }
    const body = { name, prompt, type: taskTypeEl ? taskTypeEl.value : 'daily', value: taskValueEl ? taskValueEl.value.trim() : '09:00' };
    try {
      const r = await fetch('/api/tasks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
      setMsg(taskMsgEl, '任务已添加', 'ok');
      if (taskNameEl) taskNameEl.value = '';
      if (taskPromptEl) taskPromptEl.value = '';
      loadTasks();
    } catch (e) { setMsg(taskMsgEl, '添加失败：' + e.message, 'err'); }
  });

  // ============ 2. 开关 / 分段 / 模板 / 分组页签 ============
  document.querySelectorAll('[data-toggle]').forEach(t => {
    t.addEventListener('click', () => {
      // 设置页开关带 data-key：必须落盘成功才算切换，不能只改视觉
      if (t.dataset.key) {
        onSettingToggle(t);
        return;
      }
      t.classList.toggle('on');
    });
  });
  // 深度思考三档：点击即落盘，成功后由 applySettingState 以服务端值回填选中态
  document.querySelectorAll('[data-thinking-opt]').forEach(b => {
    b.addEventListener('click', async () => {
      const level = b.dataset.thinkingOpt;
      if (!level || b.classList.contains('on')) return;
      b.classList.add('on'); // 先给即时反馈
      document.querySelectorAll('[data-thinking-opt]').forEach(o => {
        if (o !== b) o.classList.remove('on');
      });
      try {
        const r = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ thinkingLevel: level }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        toast(`深度思考已设为${{ off: '关闭', normal: '标准', deep: '深想' }[level]}`);
      } catch (e) {
        toast('保存失败：' + e.message);
      }
    });
  });
  document.querySelectorAll('.seg button').forEach(btn => {
    btn.addEventListener('click', () => {
      btn.parentElement.querySelectorAll('button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
  document.querySelectorAll('.tpl').forEach(tpl => {
    tpl.addEventListener('click', () => {
      document.querySelectorAll('.tpl').forEach(t => t.classList.remove('sel'));
      tpl.classList.add('sel');
    });
  });
  const newchat = document.querySelector('.newchat');
  if (newchat) newchat.addEventListener('click', resetChat);

  // 推理过程框：点击标题栏展开/收起。用事件委托，覆盖所有动态生成的消息气泡。
  // 默认流式中展开（让用户实时看见思考），回答收口后自动收起为一行摘要（豆包式）。
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.rh-toggle');
    if (!btn) return;
    const box = btn.closest('.reasoning');
    if (box) box.classList.toggle('expanded');
  });

  // ============ 3. 智能问答（真实流式调用） ============
  const chat = document.getElementById('chat-area');
  const field = document.getElementById('qa-field') || document.querySelector('.input-bar .field');
  const sendBtn = document.getElementById('btn-send') || document.querySelector('.send');

  // ============ 3.0 产出方式：主 Agent 判断类型 → 调用产出工具 ============
  // 不选 = 纯文字（原有问答链路）；选了 Word/PPT/Excel/图片/视频 = 本轮显式指定产物类型。
  // 不选时，用户用自然语言说「写份报告 / 画张图」也会由后端的主 Agent 自动判定。
  const btnOutput = document.getElementById('btn-output');
  const outputBar = document.getElementById('output-bar');
  const btnOutputTxt = document.getElementById('btn-output-txt');
  const OUTPUT_LABEL = { word: 'Word 文档', ppt: 'PPT 演示文稿', excel: 'Excel 表格', image: '图片', video: '视频' };
  const defaultFieldPlaceholder = field ? field.placeholder : '';
  let outputMode = '';
  function setOutputMode(mode) {
    outputMode = mode || '';
    if (btnOutput) btnOutput.classList.toggle('on', !!outputMode);
    if (btnOutputTxt) btnOutputTxt.textContent = outputMode ? `产出：${OUTPUT_LABEL[outputMode]} ×` : '产出方式';
    if (outputBar) outputBar.hidden = true;
    if (field) field.placeholder = outputMode
      ? `输入主题或要求，主 Agent 将为你生成${OUTPUT_LABEL[outputMode]}…`
      : defaultFieldPlaceholder;
    document.querySelectorAll('.output-chip').forEach((c) => c.classList.toggle('on', c.dataset.out === outputMode));
  }
  if (btnOutput) {
    btnOutput.addEventListener('click', () => {
      if (outputBar) outputBar.hidden = !outputBar.hidden;
    });
  }
  document.querySelectorAll('.output-chip').forEach((c) => {
    c.addEventListener('click', () => setOutputMode(c.dataset.out === 'text' ? '' : c.dataset.out));
  });
  let messages = [];
  let kbSelectedIds = [];   // 问答检索范围：空 = 不启用；否则为选中的文档 id
  let kbAllIntent = false;  // 用户选了「整个知识库」：新导入的文档自动纳入
  let kbDocsCache = [];     // 最近一次拉取到的已索引文档（用于判断“整个知识库”）
  let selectedModel = null;
  // 当前选择的模型引用：'' = 自动（本地优先），'local:模型名'，'cloud:条目id'
  let selectedModelRef = '';
  // 快速模式（本地问答切小模型）：状态由 /api/models 初始化，开关在顶部「⚡ 快速」
  let fastModeOn = false;
  // 文档生成当前选的模型（'' = 自动）。必须在这里就声明：
  // initModels() 在文档页那几个 DOM 常量之前执行，函数里会读写它。
  let docModelRef = '';
  let modelCatalog = { chatModels: [], defaultModel: null, ollamaUp: false, cloudModels: [] };
  // 用户已经动过手（新建对话 / 发出消息）后，就不再自动恢复上次会话，避免把人正在写的内容顶掉
  let userTouched = false;

  // 每条消息的稳定 id：后端沿用它落库，前端靠它锚定「追问」「重新提问」的具体目标。
  // 必须用 id 而不是数组下标——会话一旦被裁剪，下标必然错位，id 不会。
  const mid = () => 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  // 正在追问的那条回答：{ id, snippet }
  let followUp = null;
  let editingUserId = ''; // 正在「重新提问」编辑的历史问题 id：发送即在原处用新问题重新提问
  const DEFAULT_PLACEHOLDER = field ? field.placeholder : '';

  function resetChat() {
    userTouched = true;
    // 新建对话同样要回到问答页：在其他页面点「新建对话」时，输入框得跟着出来
    goToScreen('screen-qa');
    // 让在途的会话加载作废：否则用户点了「新建对话」，慢一步返回的历史还会盖上来
    convLoadToken++;
    // 正在生成的回答不中断：它留在自己的视图容器里继续后台输出（点「停止」才真正停）
    pending = [];
    renderAttachStrip();
    setOutputMode('');
    // 新建对话 = 开一个全新的视图容器，旧会话容器保留可随时切回
    const view = createView();
    views.push(view);
    activateView(view);
    addGreeting(view.el);
    evictViews();
    // 知识库检索范围属于用户的长期偏好，新建对话时保留
    updateKbPill();
    loadHistory();
  }

  // ---- 对话历史（后端持久化到 data/conversations.json） ----
  let currentConvId = null;
  // 会话加载的版本号：每次加载/重置都会 +1，旧的加载结果回来后发现版本过期就丢弃，
  // 避免「新建对话」之后，慢一步的历史又把旧内容盖回来
  let convLoadToken = 0;

  // ---- 会话视图缓存：切换会话/功能页时输出不中断 ----
  // 每个会话一个容器 div，切换只隐藏不销毁、更不断流：
  // 在途回答继续往（可能已隐藏的）容器里写，切回来时原样接着看；
  // 只有用户点「停止」（或 Esc）才真正 abort 断流。
  const GREETING_HTML = '<span class="ava"><img class="ava-img" src="/assets/logo.png" alt="灵犀"></span><div><div class="bubble" id="qa-greeting">你好，我是灵犀智能助手，由本机模型驱动，对话数据不出本机。到「知识库管理」导入文档后，我就能基于你的资料作答；也可以直接提问。</div></div>';
  let views = [];        // 所有会话视图 { el, convId, ctx, ctrl }
  let activeView = null; // 当前显示的视图
  let viewSeq = 0;

  function createView() {
    const el = document.createElement('div');
    el.className = 'conv-view';
    el.style.display = 'none';
    chat.appendChild(el);
    return { el, convId: null, ctx: [], ctrl: null, seq: viewSeq++ };
  }

  function findView(convId) {
    if (!convId) return null;
    return views.find((v) => v.convId === convId) || null;
  }

  function addGreeting(el) {
    const g = document.createElement('div');
    g.className = 'msg bot';
    g.innerHTML = GREETING_HTML;
    el.appendChild(g);
  }

  function activateView(view) {
    views.forEach((v) => { v.el.style.display = v === view ? '' : 'none'; });
    activeView = view;
    currentConvId = view.convId || null;
    messages = view.ctx;
    convLoadToken++;
    setStreaming(!!view.ctrl);
    chat.scrollTop = chat.scrollHeight;
    scheduleRuler();
  }

  // 控制上下文长度：原地裁剪，保持 messages 与视图 ctx 的引用关系
  function trimCtx(arr, n) {
    if (arr.length > n) arr.splice(0, arr.length - n);
  }

  // 视图数量封顶：淘汰最旧的、非当前且没有在途流的视图，防止长会话占内存
  function evictViews() {
    const MAX = 8;
    while (views.length > MAX) {
      const i = views.findIndex((v) => v !== activeView && !v.ctrl);
      if (i < 0) break;
      const v = views.splice(i, 1)[0];
      v.el.remove();
    }
  }

  const histList = document.getElementById('hist-list');
  const histClear = document.getElementById('hist-clear');
  const histSearch = document.getElementById('hist-search');
  let histKeyword = '';

  function renderHistory(list) {
    if (!histList) return;
    histList.innerHTML = '';
    // 标题搜索：本地按标题过滤，不额外请求后端
    const kw = histKeyword.trim().toLowerCase();
    const shown = kw ? (list || []).filter(c => (c.title || '').toLowerCase().includes(kw)) : (list || []);
    if (!shown.length) {
      const e = document.createElement('div');
      e.className = 'hist-empty';
      e.textContent = kw ? '没有匹配的对话' : '暂无历史对话';
      histList.appendChild(e);
      return;
    }
    shown.slice(0, 20).forEach(c => {
      const it = document.createElement('div');
      it.className = 'hist-item' + (c.id === currentConvId ? ' active' : '');
      it.dataset.convId = c.id;
      it.title = c.title + (c.count ? `（${c.count} 条）` : '') + (c.projectId ? ` · 项目：${(projCache.find((p) => p.id === c.projectId)?.name) || '已归档'}` : '');
      it.innerHTML = '<span class="ht"></span>' +
        '<span class="hstat"></span>' +
        '<button class="hr" type="button" title="重命名">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>' +
        '</button>' +
        '<button class="he" type="button" title="导出为 Markdown">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="m7 11 5 5 5-5"/><path d="M5 20h14"/></svg>' +
        '</button>' +
        '<button class="hx" type="button" title="删除该对话">×</button>';
      it.querySelector('.ht').textContent = c.title;

      /*
       * 右侧状态位（对齐豆包侧栏）：
       *   正在生成 → 转圈 + 「生成中」
       *   后台刚答完、还没点开 → 小圆点
       *   其余 → 时间标签（今天 / 3天前 / 11月12日）
       * 悬停时这三位让位给重命名/导出/删除，避免列表太吵。
       */
      const stat = it.querySelector('.hstat');
      const live = findView(c.id);
      const running = !!(live && live.ctrl);
      if (running) {
        it.classList.add('running');
        stat.className = 'hstat running';
        stat.innerHTML = '<span class="hspin"></span><span class="hlbl">生成中</span>';
        stat.title = '正在生成回答';
      } else if (convUnread.has(c.id)) {
        it.classList.add('unread');
        stat.className = 'hstat is-unread';
        stat.innerHTML = '<span class="hdot"></span>';
        stat.title = '已完成，点击查看';
      } else {
        const ts = Number(c.updatedAt || c.createdAt) || 0;
        const lbl = histTimeLabel(ts);
        stat.className = 'hstat time';
        stat.textContent = lbl;
        if (ts) stat.title = new Date(ts).toLocaleString('zh-CN', { hour12: false });
      }
      it.addEventListener('click', (e) => {
        if (e.target.closest('.hx') || e.target.closest('.he') || e.target.closest('.hr')) return;
        openConversation(c.id);
      });
      // 重命名：就地换成 input，回车保存 / Esc 取消 / 失焦保存
      it.querySelector('.hr').addEventListener('click', (e) => {
        e.stopPropagation();
        const ht = it.querySelector('.ht');
        if (ht.querySelector('input')) return;
        const old = c.title || '';
        const inp = document.createElement('input');
        inp.className = 'ht-input';
        inp.type = 'text';
        inp.value = old;
        inp.maxLength = 80;
        ht.textContent = '';
        ht.appendChild(inp);
        inp.focus();
        inp.select();
        let done = false;
        const finish = async (save) => {
          if (done) return;
          done = true;
          const val = inp.value.trim();
          if (!save || !val || val === old) { ht.textContent = old; return; }
          ht.textContent = val;
          c.title = val;
          try {
            const r = await fetch('/api/conv/' + encodeURIComponent(c.id), {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ title: val }),
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            toast('已重命名');
          } catch (_) {
            ht.textContent = old; c.title = old;
            toast('重命名失败');
          }
        };
        inp.addEventListener('click', ev => ev.stopPropagation());
        inp.addEventListener('keydown', ev => {
          ev.stopPropagation();
          if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
          else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
        });
        inp.addEventListener('blur', () => finish(true));
      });
      it.querySelector('.he').addEventListener('click', (e) => {
        e.stopPropagation();
        // 交给浏览器按 Content-Disposition 下载，不在前端拼字符串，避免长对话占内存
        const a = document.createElement('a');
        a.href = '/api/conv/' + encodeURIComponent(c.id) + '/export';
        a.download = '';
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已导出 Markdown');
      });
      it.querySelector('.hx').addEventListener('click', async (e) => {
        e.stopPropagation();
        // 被删会话若还在后台生成：先停流并清掉视图，否则流结束后会把半截回答写回一个已删除的会话
        const v = findView(c.id);
        if (v) {
          if (v.ctrl) { v.ctrl._userStopped = true; v.ctrl.abort(); }
          views.splice(views.indexOf(v), 1);
          if (v === activeView) activeView = null;
          v.el.remove();
        }
        try { await fetch('/api/conv/' + c.id, { method: 'DELETE' }); } catch (_) {}
        if (c.id === currentConvId || !activeView) resetChat();
        else loadHistory();
      });
      histList.appendChild(it);
    });
  }

  let histCache = [];
  // 后台答完、用户还没点开的会话：侧栏用一个小圆点提示，点开即消失
  const convUnread = new Set();
  let projCache = [];
  let activeProject = '';
  const projSelect = document.getElementById('proj-select');
  const projInput = document.getElementById('proj-input');
  const projRen = document.getElementById('proj-ren');
  const projDel = document.getElementById('proj-del');

  // 项目筛选：选中某项目时，历史列表只显示归入该项目的会话；空串=全部
  function filteredHistory() {
    return activeProject ? histCache.filter((c) => c.projectId === activeProject) : histCache;
  }
  function loadHistory() {
    if (!histList) return;
    return Promise.all([
      fetch('/api/conv').then((r) => r.json()).then((j) => { histCache = j.list || []; }).catch(() => {}),
      fetch('/api/projects').then((r) => r.json()).then((j) => { projCache = j.list || []; }).catch(() => {}),
    ]).then(() => {
      // 当前项目若已被删除，回落到「全部」
      if (activeProject && !projCache.some((p) => p.id === activeProject)) activeProject = '';
      renderProjSelect();
      renderHistory(filteredHistory());
    });
  }

  function renderProjSelect() {
    const bar = document.getElementById('proj-bar');
    if (!projSelect) return;
    if (bar) bar.hidden = projCache.length === 0 && !activeProject;
    const cur = activeProject;
    projSelect.innerHTML = '';
    const all = document.createElement('option');
    all.value = ''; all.textContent = '全部对话' + (projCache.length ? '' : '（暂无项目）');
    projSelect.appendChild(all);
    projCache.forEach((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name + (p.count ? ` (${p.count})` : '');
      projSelect.appendChild(o);
    });
    projSelect.value = cur;
    const on = !!cur;
    if (projRen) projRen.hidden = !on;
    if (projDel) projDel.hidden = !on;
  }

  // 项目名输入：新建（activeProject 为空时用临时标记）或重命名当前项目
  let projEditingNew = false;
  function openProjInput(isNew) {
    if (!projInput) return;
    projEditingNew = isNew;
    projInput.value = isNew ? '' : (projCache.find((p) => p.id === activeProject)?.name || '');
    projInput.hidden = false;
    projInput.focus();
    projInput.select();
  }
  async function commitProjInput() {
    if (!projInput || projInput.hidden) return;
    const val = projInput.value.trim();
    projInput.hidden = true;
    if (!val) return;
    try {
      if (projEditingNew) {
        const r = await fetch('/api/projects', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: val }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        activeProject = j.project.id;
        toast('项目已创建');
      } else {
        const r = await fetch('/api/projects/' + encodeURIComponent(activeProject), {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: val }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        toast('项目已重命名');
      }
      await loadHistory();
    } catch (_) { toast('项目操作失败'); }
  }

  if (projSelect) projSelect.addEventListener('change', () => { activeProject = projSelect.value; renderProjSelect(); renderHistory(filteredHistory()); });
  if (projInput) {
    projInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commitProjInput(); }
      else if (e.key === 'Escape') { e.preventDefault(); projInput.hidden = true; }
    });
    projInput.addEventListener('blur', () => commitProjInput());
  }
  const projAddBtn = document.getElementById('proj-add');
  if (projAddBtn) projAddBtn.addEventListener('click', () => openProjInput(true));
  if (projRen) projRen.addEventListener('click', () => openProjInput(false));
  if (projDel) projDel.addEventListener('click', async () => {
    if (!activeProject) return;
    const p = projCache.find((x) => x.id === activeProject);
    if (!confirm(`删除项目「${p ? p.name : ''}」？里面的对话不会被删除，只会变成未分组。`)) return;
    try {
      await fetch('/api/projects/' + encodeURIComponent(activeProject), { method: 'DELETE' });
      activeProject = '';
      toast('项目已删除，对话已保留');
      await loadHistory();
    } catch (_) { toast('删除失败'); }
  });

  // 把某条会话移到项目（历史条目右键菜单调用）
  async function setConvProject(convId, pid) {
    try {
      const r = await fetch('/api/conv/' + encodeURIComponent(convId), {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: pid }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      toast(pid ? '已移入项目' : '已移回未分组');
      await loadHistory();
    } catch (_) { toast('移动失败'); }
  }

  if (histSearch) {
    histSearch.addEventListener('input', () => {
      histKeyword = histSearch.value || '';
      renderHistory(filteredHistory());
    });
  }

  async function openConversation(id) {
    cancelEdit(); // 切换会话时退出「重新提问」编辑态，避免残留
    // 点开即视为已读，侧栏的小圆点随之消失
    convUnread.delete(id);
    // 历史列表在侧边栏常驻，任何页面点它都应该直接把对话带出来并切回问答页，
    // 否则内容已经加载到屏外的 chat 里，用户看到的还是原来的设置页。
    goToScreen('screen-qa');
    // 命中缓存的视图：直接切回去（在途的流还在这个容器里继续写），不重拉历史
    const cached = findView(id);
    if (cached) {
      convLoadToken++;
      activateView(cached);
      loadHistory();
      return;
    }
    // 正在生成时不打断：流继续写进它自己的视图容器，与本会话互不影响
    const token = ++convLoadToken;
    const r = await fetch('/api/conv/' + id);
    if (!r.ok) return;
    const { conversation } = await r.json();
    // 渲染前确认没有更新的动作发生（用户已新建对话、或打开了别的会话）
    if (token !== convLoadToken) return;
    // 拉取期间可能已经被打开过：二次确认缓存
    const again = findView(id);
    if (again) { activateView(again); return; }
    const view = createView();
    view.convId = conversation.id;
    views.push(view);
    activateView(view);
    let lastUserAtts = [];
    let lastUserId = ''; // 上一条用户消息 id：复用回答的「重新查询」要锚定它
    conversation.messages.forEach(m => {
      // 老会话里的消息可能没有 id（后端已做补齐，这里再兜一层），保证每条都能被操作
      const mId = m.id || mid();
      if (m.role === 'user') {
        addUser(m.content, m.attachments, mId, m.followUpOf, m.at);
        messages.push({
          id: mId,
          role: 'user',
          content: m.content,
          followUpOf: m.followUpOf || undefined,
          attachIds: (m.attachments || []).map((a) => a.id).filter(Boolean),
        });
        lastUserAtts = Array.isArray(m.attachments) ? m.attachments : [];
        lastUserId = mId;
      } else {
        const bot = startBot(mId, m.at);
        const rb = bot.querySelector('.reasoning');
        if (m.reasoning) {
          rb.hidden = false;
          rb.classList.remove('expanded'); // 历史推理默认收起为摘要
          bot.querySelector('.reasoning .rt').textContent = m.reasoning;
        }
        bot.querySelector('.bubble').textContent = String(m.content || '').replace(/\*\*([^*\n]+)\*\*/g, '$1');
        const ml = bot.querySelector('.bubble-meta');
        if (m.stats) {
          renderTurnStats(ml, m.stats);
          // 推理框标题上单独标出「思考过程耗时」——历史还原也要看得见
          const cost = bot.querySelector('.rh-cost');
          if (cost && m.stats.thinkMs != null) {
            cost.textContent = ` · 耗时 ${fmtDur(m.stats.thinkMs)}`;
            cost.hidden = false;
          }
          // 正文上方的共用时条也还原
          const cb = bot.querySelector('.answer-cost');
          if (cb) {
            const bits = [`⏱ 共用时 ${fmtDur(m.stats.totalMs)}`];
            if (m.stats.thinkMs != null) bits.push(`思考 ${fmtDur(m.stats.thinkMs)}`);
            if (m.stats.genMs > 0 && m.stats.genMs < m.stats.totalMs) bits.push(`生成 ${fmtDur(m.stats.genMs)}`);
            cb.textContent = bits.join(' · ');
            cb.hidden = false;
          }
          // 完成时间用落库时间（回答时刻）
          stampMessage(bot, m.stats.endedAt || m.at);
        } else if (m.model) {
          ml.textContent = m.model + (m.tokPerSec ? ` · ${m.tokPerSec} tok/s` : '');
        }
        // 上次是被「停止」截断的，历史里也标出来
        if (m.stopped) {
          ml.textContent = (ml.textContent ? ml.textContent + ' · ' : '') + '已停止生成';
          ml.classList.add('stopped');
        }
        // 内容安全拦截：刷新 / 切回会话后仍显示拦截说明，别退化成一条普通回答
        if (m.safety) {
          bot.classList.add('safety-blocked');
          const scb = bot.querySelector('.answer-cost');
          if (scb) {
            scb.classList.add('blocked');
            scb.textContent = m.safety.side === 'input'
              ? '⛔ 已被内容安全策略拦截 · 本轮未进入模型推理'
              : `⛔ 二次安全审核：${m.safety.label || '命中规则'} · 原文未展示`;
            scb.hidden = false;
          }
          if (ml && m.safety.side === 'input') {
            ml.textContent = '内容安全策略已拦截 · 未调用模型 / 未消耗 token';
          }
        }
        // 主 Agent 产出轮：刷新/切回会话后仍显示文档下载或提示词卡片
        if (m.artifact) renderArtifactCard(bot, m.artifact);
        // 复用历史答案：刷新/切回会话后仍显示来源与「重新查询」入口
        if (m.reuse) {
          renderReuseBar(
            bot.querySelector('.answer-cost'),
            { ...m.reuse, currentUserMsgId: lastUserId },
            bot
          );
        }
        // 当时带了附件：用上一条用户消息里的附件信息还原「已附加」提示
        if (lastUserAtts.length) {
          const ab = bot.querySelector('.attach-used');
          const imgs = lastUserAtts.filter((a) => a.kind === 'image').length;
          const docs = lastUserAtts.length - imgs;
          if (ab) {
            const bits = [];
            if (imgs) bits.push(`${imgs} 张图片`);
            if (docs) bits.push(`${docs} 个文件`);
            ab.innerHTML = `<span class="wb-ico">📎</span><span class="wb-txt">已附加 ${bits.join(' · ')}</span>`;
            ab.classList.add('ok');
            ab.hidden = false;
          }
        }
        lastUserAtts = [];
        // 历史消息也带回来源，保证刷新后引用可追溯
        if (Array.isArray(m.sources) && m.sources.length) {
          showAnswerSources(bot.querySelector('.sources'), bot.querySelector('.bubble'), m.sources);
        }
        // 联网 / 澄清 / 知识库状态条：澄清轮没有来源卡片，也要能还原（用户据此知道当时为什么被反问）
        if (m.web && (m.web.used || m.web.skipped)) {
          const webN = Array.isArray(m.sources)
            ? m.sources.filter((s) => s.kind === 'web' || s.docType === 'web').length
            : 0;
          const wb = bot.querySelector('.web-used');
          if (wb) {
            const meta = m.web;
            if (meta.used && meta.clarify) {
              wb.innerHTML = `<span class="wb-ico">❓</span><span class="wb-txt">检索到多个主题，请确认你想问哪一个</span>`;
              if (meta.query) {
                const qs = document.createElement('span');
                qs.className = 'wb-q';
                qs.textContent = '🔍 ' + meta.query;
                qs.title = '检索词：' + meta.query;
                wb.appendChild(qs);
              }
              wb.classList.add('clarify');
              // 当时给出的可点方向也还原出来（后端只认「最近一条助手消息就是澄清」，点了不会跑偏）
              renderClarifyPicks(bot.querySelector('.clarify-picks'), meta.picks);
            } else if (meta.used) {
              const eng = { so: '360', bing: '必应', baidu: '百度', kb: '知识库' }[meta.engine] || meta.engine || '';
              const bits = [`已联网检索 · ${meta.count || webN} 条网页`];
              if (Array.isArray(meta.queries) && meta.queries.length > 1) bits.push(`${meta.queries.length} 个检索词`);
              if (eng) bits.push(eng);
              if (meta.ms) bits.push(`${meta.ms} ms`);
              wb.innerHTML = `<span class="wb-ico">🌐</span><span class="wb-txt">${bits.join(' · ')}</span>`;
              if (meta.query) {
                const qs = document.createElement('span');
                qs.className = 'wb-q';
                qs.textContent = '🔍 ' + meta.query;
                qs.title = '检索词：' + meta.query;
                wb.appendChild(qs);
              }
              wb.classList.add('ok');
            } else if (meta.kbGrounded) {
              wb.innerHTML = `<span class="wb-ico">📚</span><span class="wb-txt">已基于本地知识库回答</span>`;
              wb.classList.add('skip');
            } else {
              wb.innerHTML = `<span class="wb-ico">⚡</span><span class="wb-txt">${escHtml(meta.reason || '简单问题') + '，未联网检索'}</span>`;
              wb.classList.add('skip');
            }
            wb.hidden = false;
          }
        }
        // 本轮自动调用过的 MCP 工具：历史里也还原，方便追溯「这个答案查了哪些系统」
        if (Array.isArray(m.tools) && m.tools.length) {
          const tb = bot.querySelector('.tool-used');
          if (tb) {
            m.tools.forEach((t) => {
              const el = document.createElement('div');
              el.className = 'tool-item ' + (t.ok ? 'ok' : 'fail');
              el.innerHTML = `<span class="ti-ico">${t.ok ? '✅' : '⚠️'}</span><span class="ti-txt"></span>`;
              el.querySelector('.ti-txt').textContent = `调用 ${t.server} · ${t.title || t.tool}`;
              const argStr = t.arguments && Object.keys(t.arguments).length ? JSON.stringify(t.arguments) : '';
              el.title = argStr ? `参数：${argStr}` : '';
              if (t.preview) el.title = (el.title ? el.title + '\n\n' : '') + `结果：${t.preview}`;
              tb.appendChild(el);
            });
            tb.hidden = false;
          }
        }
        messages.push({ id: mId, role: 'assistant', content: m.content });
      }
    });
    // 控制上下文长度，避免超出本地模型窗口（原地裁剪，保持 ctx 引用）
    trimCtx(messages, 16);
    chat.scrollTop = chat.scrollHeight;
    scheduleRuler();
    loadHistory();
    evictViews();
  }

  if (histClear) histClear.addEventListener('click', async () => {
    if (!confirm('确定清空全部对话历史？此操作不可恢复。')) return;
    // 停掉所有在途流并清空全部视图（包括当前），再重建一个空白会话
    views.forEach((v) => { if (v.ctrl) { v.ctrl._userStopped = true; v.ctrl.abort(); } v.el.remove(); });
    views = [];
    activeView = null;
    try { await fetch('/api/conv', { method: 'DELETE' }); } catch (_) {}
    resetChat();
  });


  // ---------- 对话时间体系 ----------
  // 每条消息挂时间戳（气泡下方小字）；日期变化时插入居中分隔条。
  // 时间源：实时消息用本地 Date.now()，历史消息用服务端落库的 m.at（同源，格式一致）。
  function stampMessage(node, ts) {
    if (!node) return;
    const t = Number(ts) || Date.now();
    node.dataset.at = String(t);
    let el = node.querySelector('.msg-time');
    if (!el) {
      el = document.createElement('div');
      el.className = 'msg-time';
      const body = node.querySelector('.msg-body') || node;
      body.appendChild(el);
    }
    el.textContent = fmtClock(t);
    el.title = new Date(t).toLocaleString();
  }
  function maybeDaySep(container, ts) {
    if (!container) return;
    const t = Number(ts) || Date.now();
    const day = fmtDay(t);
    // 只与「本容器最后一条分隔条」比较：同一天的连续消息不重复插
    const lastDay = container.dataset.lastDay || '';
    if (lastDay === day) return;
    const sep = document.createElement('div');
    sep.className = 'day-sep';
    sep.innerHTML = `<span>${escHtml(day)} · ${escHtml(fmtClock(t))}</span>`;
    container.appendChild(sep);
    container.dataset.lastDay = day;
  }
  /**
   * 回答下方的统计行：模型 · 完成时间 · 共用时 · 思考过程耗时 · 生成耗时 · token。
   * 优先用后端 stats（更准，含工具阶段），前端本地计时作为兜底。
   */
  function renderTurnStats(metaLine, st, fallback) {
    if (!metaLine) return;
    const s = st || {};
    // 前置安全拦截轮：不调模型、不耗 token，别显示「共用时 0 毫秒」这种没意义的行
    if (s.blocked || s.channel === 'safety') {
      metaLine.textContent = '内容安全策略已拦截 · 未调用模型 / 未消耗 token';
      metaLine.classList.remove('stopped');
      return;
    }
    // 复用轮没有模型调用、没有 token 消耗，别显示「共用时 0 毫秒」这种没意义的行
    if (s.reused) {
      metaLine.textContent = [
        s.model || metaLine.dataset.model,
        s.endedAt ? fmtClock(s.endedAt) : '',
        '复用历史答案 · 未调用模型 / 未消耗 token',
      ].filter(Boolean).join(' · ');
      metaLine.classList.remove('stopped');
      return;
    }
    // 产出轮：逐章撰写由文档引擎内部多次调用模型，token 没有统一计入，
    // 与其显示「0 tokens」造成误解，不如如实说明统计口径。
    if (s.channel === 'output') {
      metaLine.textContent = [
        s.model || metaLine.dataset.model,
        s.endedAt ? fmtClock(s.endedAt) : '',
        s.totalMs != null ? `共用时 ${fmtDur(s.totalMs)}` : '',
        '产出任务 · 逐章 token 未计入本行',
      ].filter(Boolean).join(' · ');
      metaLine.classList.remove('stopped');
      return;
    }
    const parts = [];
    if (s.model || metaLine.dataset.model) parts.push(s.model || metaLine.dataset.model);
    const endTime = s.endedAt || (fallback && fallback.endedAt);
    if (endTime) parts.push(fmtClock(endTime));
    const total = s.totalMs != null ? s.totalMs : (fallback && fallback.totalMs);
    const think = s.thinkMs != null ? s.thinkMs : (fallback && fallback.thinkMs);
    const gen = s.genMs != null ? s.genMs : (fallback && fallback.genMs);
    if (total != null) parts.push(`共用时 ${fmtDur(total)}`);
    if (think != null) parts.push(`思考 ${fmtDur(think)}`);
    if (gen != null && total != null && gen > 0 && gen < total) parts.push(`生成 ${fmtDur(gen)}`);
    const tok = s.totalTokens || (fallback && fallback.totalTokens);
    if (tok) {
      const est = s.estimated ? '约 ' : '';
      const detail = s.promptTokens || s.completionTokens
        ? `（输入 ${fmtTok(s.promptTokens)} / 输出 ${fmtTok(s.completionTokens)}）`
        : '';
      parts.push(`${est}${fmtTok(tok)} tokens${detail}`);
    }
    if (s.toolCount) parts.push(`${s.toolCount} 次工具`);
    metaLine.textContent = parts.join(' · ');
    metaLine.classList.remove('stopped');
  }

  /**
   * 复用历史答案时，把「共用时」条换成来源标记 + 重新查询入口。
   * 「重新查询」= 在这条问题上重新提问（覆盖当前回答），带 forceFresh 让后端
   * 跳过复用、按正常链路重新检索；强时效判定照常生效。
   */
  function renderReuseBar(costBar, info, bot) {
    if (!costBar || !info) return;
    const same = info.scope !== 'cross';
    // 相对时间优先（这条答案多旧一眼可见），括号里补绝对时间便于追溯
    const ago = info.at ? fmtAgo(info.at) : '';
    const when = info.at ? `${ago}${ago ? ' · ' : ''}${fmtClock(info.at)}` : '';
    const from = same
      ? '本会话历史回答'
      : `历史会话「${info.convTitle || '对话'}」的回答`;
    costBar.classList.remove('running');
    costBar.classList.add('reused');
    costBar.hidden = false;
    costBar.innerHTML =
      `<span class="reuse-tag">↩ 复用${escHtml(from)}${when ? ' · ' + escHtml(when) : ''} · 未重新检索</span>` +
      '<button type="button" class="reuse-refresh">重新查询</button>';
    const btn = costBar.querySelector('.reuse-refresh');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const q = String(info.question || '').trim() ||
        (bot && bot.dataset.text ? bot.dataset.text : '') ||
        (field ? field.value.trim() : '');
      const uid = info.currentUserMsgId || (bot && bot.dataset.userId) || '';
      if (!q || !uid) { toast('无法定位原问题，请手动重新提问'); return; }
      btn.disabled = true;
      // 用户对这条复用答案明确表示不满意：来源答案不再进入复用池，
      // 否则下次同一问法还会命中同一条旧答案，形成「越复用越错」的死循环。
      if (info.answerId) {
        fetch('/api/conv/block-reuse', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [info.answerId] }),
        }).catch(() => {});
      }
      sendMessage({ text: q, regenUserId: uid, forceFresh: true });
    }, { once: true });
  }

  // ---------- 左侧问题刻度尺（对话很长时可一键定位到某个问题） ----------
  /*
   * 每个「用户问题」在尺身上对应一个刻度，按它在整段对话里的真实位置比例分布，
   * 点击即滚到该问题；悬停显示问题摘要。滚动时高亮当前所处问题。
   * 尺子是 chat-area 的兄弟节点（绝对定位），不会随对话内容一起滚走。
   */
  let rulerEl = null;
  let rulerTicks = null;
  let rulerFrame = 0;
  function ensureRuler() {
    if (rulerEl) return rulerEl;
    const screen = document.getElementById('screen-qa');
    if (!screen) return null;
    rulerEl = document.createElement('div');
    rulerEl.className = 'chat-ruler';
    rulerEl.innerHTML = '<div class="cr-scale"></div><div class="cr-ticks"></div><div class="cr-menu" hidden></div><div class="cr-count" hidden></div>';
    screen.appendChild(rulerEl);
    rulerTicks = rulerEl.querySelector('.cr-ticks');
    const crMenu = rulerEl.querySelector('.cr-menu');
    // 滚到指定问题（按内容坐标，避开页头留 24px 余量）
    const gotoQuestion = (mid) => {
      const host = activeView ? activeView.el : chat;
      const node = host.querySelector(`.msg.me[data-mid="${mid}"]`);
      if (!node) return;
      const top = node.getBoundingClientRect().top - chat.getBoundingClientRect().top + chat.scrollTop;
      chat.scrollTo({ top: Math.max(0, top - 24), behavior: 'smooth' });
    };
    // 点击刻度：一刻度一问时直接定位；问题极多时刻度是「桶」，弹出该桶问题清单
    rulerTicks.addEventListener('click', (e) => {
      const t = e.target.closest('.cr-tick');
      if (!t) return;
      const ids = String(t.dataset.mids || t.dataset.mid || '').split(',').filter(Boolean);
      if (ids.length === 1) { crMenu.hidden = true; gotoQuestion(ids[0]); return; }
      const host = activeView ? activeView.el : chat;
      const firstNo = Number(t.dataset.from || 1);
      crMenu.innerHTML = '';
      const head = document.createElement('div');
      head.className = 'cr-menu-h';
      head.textContent = `第 ${firstNo}–${firstNo + ids.length - 1} 问`;
      crMenu.appendChild(head);
      ids.forEach((id, k) => {
        const node = host.querySelector(`.msg.me[data-mid="${id}"]`);
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cr-menu-i';
        b.textContent = `${firstNo + k}. ${((node && node.dataset.text) || '').replace(/\s+/g, ' ').slice(0, 42) || '（问题）'}`;
        b.title = ((node && node.dataset.text) || '').slice(0, 120);
        b.addEventListener('click', () => { crMenu.hidden = true; gotoQuestion(id); });
        crMenu.appendChild(b);
      });
      crMenu.style.top = `${Math.min((rulerEl.clientHeight || 400) - 160, Math.max(0, parseFloat(t.style.top) - 20))}px`;
      crMenu.hidden = false;
    });
    // 点尺身以外的地方收起清单
    document.addEventListener('click', (e) => {
      if (!crMenu.hidden && !rulerEl.contains(e.target)) crMenu.hidden = true;
    });
    // 滚动时高亮「当前所在问题」，滚到底也算最后一问
    chat.addEventListener('scroll', highlightRuler, { passive: true });
    window.addEventListener('resize', scheduleRuler);
    return rulerEl;
  }
  function scheduleRuler() {
    if (rulerFrame) return;
    rulerFrame = requestAnimationFrame(() => { rulerFrame = 0; refreshRuler(); });
  }
  function refreshRuler() {
    const r = ensureRuler();
    if (!r) return;
    const screen = document.getElementById('screen-qa');
    const host = activeView ? activeView.el : chat;
    const qs = [...host.querySelectorAll('.msg.me')];
    // 只有 1 个问题没必要占一条尺子；切到别的视图时也要隐藏
    if (qs.length < 2) { r.classList.remove('on'); rulerTicks.innerHTML = ''; return; }
    // 尺身对齐 chat-area 的可视区域（避开页头与输入栏）
    const cr = chat.getBoundingClientRect();
    const sr = screen.getBoundingClientRect();
    r.style.top = `${cr.top - sr.top}px`;
    r.style.height = `${cr.height}px`;
    r.classList.add('on');
    const H = r.clientHeight || cr.height || 1;
    const SH = Math.max(1, chat.scrollHeight);
    const GAP = 19;      // 两个刻度的最小间距，保证每个都能点中
    const TOP_PAD = 10, BOT_PAD = 12;
    const usable = Math.max(GAP, H - TOP_PAD - BOT_PAD);
    const capacity = Math.max(2, Math.floor(usable / GAP));
    rulerTicks.innerHTML = '';
    const menu = r.querySelector('.cr-menu');
    if (menu) menu.hidden = true;
    if (qs.length <= capacity) {
      // 一问一刻度：按真实位置排布，挤在一起时逐个推开（仍保留位置感）
      const raw = qs.map((node) => {
        const y = node.getBoundingClientRect().top - cr.top + chat.scrollTop;
        return Math.min(1, Math.max(0, y / SH)) * usable;
      });
      const tops = [];
      let prev = -Infinity;
      for (const v of raw) { const x = Math.max(v, prev + GAP); tops.push(x); prev = x; }
      const over = tops[tops.length - 1] - usable;
      if (over > 0) tops.forEach((v, i) => { tops[i] = Math.max(0, v - over); });
      qs.forEach((node, i) => {
        const t = document.createElement('button');
        t.type = 'button';
        t.className = 'cr-tick';
        t.dataset.mid = node.dataset.mid || '';
        t.style.top = `${TOP_PAD + tops[i]}px`;
        t.textContent = String(i + 1);
        const q = (node.dataset.text || '').replace(/\s+/g, ' ').slice(0, 60);
        t.title = `${i + 1}. ${q || '（问题）'} · 点击定位`;
        rulerTicks.appendChild(t);
      });
    } else {
      // 问题数超过尺身容量：分桶，每桶一个刻度，点击弹出该桶的问题清单，
      // 保证「问题特别多」时每个问题仍然都能被精确定位。
      const per = Math.ceil(qs.length / capacity);
      const buckets = [];
      for (let i = 0; i < qs.length; i += per) buckets.push(qs.slice(i, i + per));
      buckets.forEach((bucket, bi) => {
        const t = document.createElement('button');
        t.type = 'button';
        t.className = 'cr-tick group';
        t.dataset.mids = bucket.map((n) => n.dataset.mid || '').join(',');
        t.dataset.from = String(bi * per + 1);
        t.style.top = `${TOP_PAD + (bi / Math.max(1, buckets.length - 1)) * usable}px`;
        t.textContent = String(bi * per + 1);
        t.title = `第 ${bi * per + 1}–${Math.min(qs.length, (bi + 1) * per)} 问 · 点击展开`;
        rulerTicks.appendChild(t);
      });
    }
    const cnt = r.querySelector('.cr-count');
    cnt.textContent = `${qs.length} 问`;
    cnt.hidden = false;
    highlightRuler();
  }
  function highlightRuler() {
    if (!rulerEl || !rulerEl.classList.contains('on')) return;
    const host = activeView ? activeView.el : chat;
    const qs = [...host.querySelectorAll('.msg.me')];
    const ticks = [...rulerTicks.querySelectorAll('.cr-tick')];
    if (!qs.length || !ticks.length) return;
    const cr = chat.getBoundingClientRect();
    // 当前视口顶部往下 1/3 处落在哪一问
    const probe = cr.top + Math.min(120, cr.height / 3);
    let idx = 0;
    qs.forEach((n, i) => { if (n.getBoundingClientRect().top <= probe) idx = i; });
    // 一问一刻度：直接按下标高亮；分组刻度：按桶的起始序号区间高亮
    const grouped = ticks.length < qs.length;
    if (grouped) {
      const froms = ticks.map((t) => Number(t.dataset.from || 1));
      let bi = 0;
      froms.forEach((f, i) => { if (f <= idx + 1) bi = i; });
      ticks.forEach((t, i) => t.classList.toggle('active', i === bi));
    } else {
      ticks.forEach((t, i) => t.classList.toggle('active', i === idx));
    }
  }

  function addUser(text, attaches, id, followUpOf, at) {
    const m = document.createElement('div');
    m.className = 'msg me';
    m.dataset.mid = id || mid();
    const msgAt = Number(at) || Date.now();
    // 用户头像与左下角账户头像保持一致：同一昵称 → 同色相渐变 + 昵称首字母，
    // 让"我是谁"在对话区和侧边栏里是同一张脸。
    const u = window.__LINGXI_USER__ || { name: '本机用户' };
    const uHue = window.__avatarHue ? window.__avatarHue(u.name) : 174;
    const uInitial = u.initial || String(u.name || '·').charAt(0);
    m.innerHTML =
      `<span class="ava" style="--avatar-h:${uHue};background:linear-gradient(135deg,hsl(${uHue},56%,52%),hsl(${uHue + 34},60%,43%));color:#fff">${uInitial}</span>` +
      '<div class="msg-body"><div class="bubble"></div></div>';
    const bubble = m.querySelector('.bubble');
    // 追问标记：让用户一眼看出这一轮是在接着上面那条回答问
    if (followUpOf) {
      const tag = document.createElement('div');
      tag.className = 'msg-follow';
      tag.textContent = '↳ 追问';
      tag.title = '这一轮是在追问上一条回答';
      bubble.parentNode.insertBefore(tag, bubble);
    }
    if (Array.isArray(attaches) && attaches.length) {
      const box = document.createElement('div');
      box.className = 'msg-atts';
      attaches.forEach((a) => {
        if (a.kind === 'image' && a.previewUrl) {
          const img = document.createElement('img');
          img.className = 'msg-att-img';
          img.src = a.previewUrl;
          img.alt = a.name || '';
          img.title = a.name || '';
          img.addEventListener('click', () => window.open(a.previewUrl, '_blank'));
          box.appendChild(img);
        } else {
          const link = document.createElement('a');
          link.className = 'msg-att-file';
          link.href = a.previewUrl || '#';
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = a.name || '附件';
          link.title = a.name || '';
          box.appendChild(link);
        }
      });
      bubble.appendChild(box);
    }
    if (text) bubble.appendChild(document.createTextNode(text));
    // 单独存一份纯文本：气泡里可能还有附件名，「复制问题」只应复制问题本身
    m.dataset.text = String(text || '');
    const host = activeView ? activeView.el : chat;
    maybeDaySep(host, msgAt);
    host.appendChild(m);
    stampMessage(m, msgAt);
    m.querySelector('.msg-body').appendChild(buildActions('user', m.dataset.mid));
    chat.scrollTop = chat.scrollHeight;
    scheduleRuler();
    return m;
  }

  /**
   * 主 Agent 产出轮的卡片：文档给下载入口，图片/视频给打开或可复制的提示词。
   * 气泡正文只写「产出了什么」，文件与提示词都在这张卡片里。
   */
  function renderArtifactCard(bot, a) {
    if (!bot || !a) return;
    const bubble = bot.querySelector('.bubble');
    if (!bubble) return;
    const old = bot.querySelector('.artifact-card');
    if (old) old.remove();
    const card = document.createElement('div');
    card.className = 'artifact-card' + (a.status === 'ok' ? '' : ' warn');
    const badge = a.status === 'ok' ? '✅ 已产出'
      : a.status === 'unavailable' ? 'ℹ️ 工具未接入' : '⚠️ 未完成';
    const ico = a.kind === 'document' ? '📄' : a.kind === 'image' ? '🖼' : '🎬';
    card.innerHTML = `<div class="ac-head"><span class="ac-ico"></span><span class="ac-title"></span><span class="ac-badge"></span></div>
      <div class="ac-body"></div><div class="ac-actions"></div><div class="ac-hint" hidden></div>`;
    card.querySelector('.ac-ico').textContent = ico;
    card.querySelector('.ac-title').textContent = a.title || '产物';
    card.querySelector('.ac-badge').textContent = badge;
    const body = card.querySelector('.ac-body');
    const d = a.document;
    const media = a.media;
    if (d) {
      const meta = document.createElement('div');
      meta.className = 'ac-meta';
      meta.textContent = `${d.format || '文档'} · ${d.sectionCount || 0} 章节 · ${((d.size || 0) / 1024).toFixed(1)} KB${d.referenceCount ? ` · 参考 ${d.referenceCount} 条` : ''}`;
      body.appendChild(meta);
      if (Array.isArray(d.outline) && d.outline.length) {
        const ol = document.createElement('div');
        ol.className = 'ac-outline';
        ol.textContent = d.outline.slice(0, 8).join(' / ');
        body.appendChild(ol);
      }
    } else if (a.prompt) {
      const pre = document.createElement('div');
      pre.className = 'ac-prompt';
      pre.textContent = a.prompt;
      body.appendChild(pre);
    }
    const acts = card.querySelector('.ac-actions');
    const dl = d ? d.downloadUrl : (media && (media.downloadUrl || media.url));
    if (dl) {
      const link = document.createElement('a');
      link.className = 'ac-btn primary';
      link.href = dl;
      link.textContent = d ? '下载文档' : a.kind === 'image' ? '打开图片' : '打开视频';
      if (d) link.setAttribute('download', '');
      else link.target = '_blank';
      acts.appendChild(link);
    }
    if (a.prompt) {
      const cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'ac-btn';
      cp.textContent = '复制提示词';
      cp.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(a.prompt);
          cp.textContent = '已复制 ✓';
          setTimeout(() => { cp.textContent = '复制提示词'; }, 1600);
        } catch (_) { toast('复制失败，请手动选中提示词'); }
      });
      acts.appendChild(cp);
    }
    if (d && d.docId) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'ac-btn';
      edit.textContent = '在文档生成页继续修改';
      edit.addEventListener('click', () => openInDocPage(d));
      acts.appendChild(edit);
    }
    const hint = card.querySelector('.ac-hint');
    if (a.hint) { hint.textContent = a.hint; hint.hidden = false; }
    bubble.insertAdjacentElement('afterend', card);
    scheduleRuler();
  }

  /** 卡片跳到生成页：复用同一 docId，继续自然语言修改 / 版本回退 */
  function openInDocPage(d) {
    if (!d || !d.docId) return;
    currentDocId = d.docId;
    currentGenFile = decodeURIComponent(String(d.downloadUrl || '').split('/').pop() || d.file || '');
    if (docDl) { docDl.href = d.downloadUrl; docDl.textContent = `下载 ${d.format || '文档'}`; }
    if (docDlMeta) docDlMeta.textContent = `${d.format || '文档'} · ${d.sectionCount || 0} 章节 · ${((d.size || 0) / 1024).toFixed(1)} KB`;
    if (docDlWrap) docDlWrap.style.display = 'flex';
    if (docModWrap) docModWrap.hidden = false;
    if (docToKb) docToKb.disabled = false;
    loadVersions(d.docId);
    goToScreen('screen-doc');
    toast('已载入文档，可继续修改或回退版本');
  }

  function startBot(id, at) {
    const m = document.createElement('div');
    m.className = 'msg bot';
    m.dataset.mid = id || mid();
    m.innerHTML = `<span class="ava"><img class="ava-img" src="/assets/logo.png" alt="灵犀"></span>
      <div class="msg-body">
        <div class="reasoning expanded" hidden><div class="rh"><button class="rh-toggle" type="button" title="展开/收起推理过程"><span class="rh-label">推理过程</span><span class="rh-cost" hidden></span><svg class="rh-arrow" viewBox="0 0 12 12"><path d="m3 4.5 3 3 3-3"/></svg></button></div><div class="rt"></div></div>
        <div class="attach-used" hidden></div>
        <div class="web-used" hidden></div>
        <div class="tool-used" hidden></div>
        <div class="coding-panel" hidden></div>
        <div class="clarify-picks" hidden></div>
        <div class="answer-cost" hidden></div>
        <div class="bubble"></div>
        <div class="sources" hidden></div>
        <div class="bubble-meta"></div>
        <div class="msg-time"></div>
        <div class="suggestions" hidden></div>
        <div class="thinking" style="display:none"><span>思考中</span><span class="dots"><i></i><i></i><i></i></span></div>
      </div>`;
    (activeView ? activeView.el : chat).appendChild(m);
    m.querySelector('.msg-body').appendChild(buildActions('bot', m.dataset.mid));
    // 提问时先不写完成时间，等本轮结束（stats）再落；这里给个开始时间占位
    stampMessage(m, at || Date.now());
    scheduleRuler();
    return m;
  }

  // 助手气泡重置：重新提问时把旧内容清干净，准备接收新回答
  function resetBotNode(node) {
    const body = node && node.querySelector('.msg-body');
    if (!body) return;
    const acts = body.querySelector('.msg-actions');
    body.innerHTML = `<div class="reasoning expanded" hidden><div class="rh"><button class="rh-toggle" type="button" title="展开/收起推理过程"><span class="rh-label">推理过程</span><span class="rh-cost" hidden></span><svg class="rh-arrow" viewBox="0 0 12 12"><path d="m3 4.5 3 3 3-3"/></svg></button></div><div class="rt"></div></div>
      <div class="attach-used" hidden></div>
      <div class="web-used" hidden></div>
      <div class="tool-used" hidden></div>
      <div class="coding-panel" hidden></div>
      <div class="clarify-picks" hidden></div>
      <div class="answer-cost" hidden></div>
      <div class="bubble"></div>
      <div class="sources" hidden></div>
      <div class="bubble-meta"></div>
      <div class="msg-time"></div>
      <div class="suggestions" hidden></div>
      <div class="thinking" style="display:none"><span>思考中</span><span class="dots"><i></i><i></i><i></i></span></div>`;
    if (acts) body.appendChild(acts);
  }

  // 澄清候选做成可点的胶囊：点一下就把这个方向作为一句话发出去，后端按序号精确收敛
  function renderClarifyPicks(box, picks) {
    if (!box) return;
    if (!Array.isArray(picks) || !picks.length) {
      box.hidden = true;
      return;
    }
    box.innerHTML = '';
    picks.forEach((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cpick';
      b.title = p.title || '';
      const n = document.createElement('span');
      n.className = 'cpick-n';
      n.textContent = String((p.index || 0) + 1);
      const t = document.createElement('span');
      t.className = 'cpick-t';
      t.textContent = p.label || p.title || '';
      b.append(n, t);
      b.addEventListener('click', () => {
        if (streaming) return;
        // 带着序号发出去：后端不用再猜「用户说的是哪个」
        sendMessage({ text: p.label || p.title, pick: p.index });
      });
      box.appendChild(b);
    });
    box.hidden = false;
  }

  // 追问建议胶囊（类豆包「猜你想问」）：在一条回答下方渲染 3 个可点的短句
  function renderSuggestions(box, suggestions) {
    if (!box) return;
    box.innerHTML = '';
    const clean = (suggestions || []).map((s) => String(s).trim()).filter(Boolean).slice(0, 4);
    if (!clean.length) { box.hidden = true; return; }
    const label = document.createElement('div');
    label.className = 'sgst-label';
    label.textContent = '你可能还想问';
    box.appendChild(label);
    const wrap = document.createElement('div');
    wrap.className = 'sgst-row';
    clean.forEach((s) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sgst';
      b.textContent = s;
      b.title = s;
      b.addEventListener('click', () => {
        if (streaming) return;
        // 点建议直接作为新问题发出（沿用当前会话上下文）
        sendMessage({ text: s });
        // 发出后把这一组的建议收起，避免堆积
        box.hidden = true;
      });
      wrap.appendChild(b);
    });
    box.appendChild(wrap);
    box.hidden = false;
  }

  // 回答完成后异步拉取追问建议：失败（模型离线等）就静默不显示。
  // 关键体验点：本机 4B 模型生成这 3 条短句约需 15~25 秒，若期间下方毫无提示，
  // 用户会误以为「根本没生成」就关掉了。所以一开始就放一个可见的占位，
  // 等结果回来再替换成胶囊，拿不到结果再收起。
  async function genSuggestions(view, botNode) {
    if (!botNode || !botNode.isConnected) return;
    const box = botNode.querySelector('.suggestions');
    // 推荐与回答并行发起（发 /api/chat 时就调用一次）：本地 4B 一轮要 30 秒，
    // 等流结束再算建议，用户会以为「根本没有推荐问题」。started 防重复请求。
    if (!box || box.dataset.done === '1' || box.dataset.started === '1') return;
    box.dataset.started = '1';
    const ctx = (view && view.ctx) || [];
    // 只要求有当前这一问：回答还在生成时也能先拿推荐，后端 system 提示已支持
    // 「最后一条用户问题没有对应有效回答时，以该问题本身为核心生成延伸追问」。
    if (ctx.length < 1) { box.dataset.done = '1'; return; }
    // 先给个可见占位，明确告诉用户「推荐正在生成」
    box.innerHTML = '';
    const loading = document.createElement('div');
    loading.className = 'sgst-label';
    loading.textContent = '正在为你推荐相关问题…';
    box.appendChild(loading);
    box.hidden = false;
    try {
      const r = await fetch('/api/suggest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: ctx.map((m) => ({ role: m.role, content: String(m.content || '') })),
          // 带上当前选的模型，让建议也用同一个模型生成（选云端时不必等本地模型）
          modelRef: selectedModelRef || '',
        }),
      });
      if (!botNode.isConnected) return;
      const j = await r.json().catch(() => ({}));
      renderSuggestions(box, Array.isArray(j.suggestions) ? j.suggestions : []);
      box.dataset.done = '1';
    } catch (_) {
      // 并行那次失败：先收起，允许流结束时再试一次（那时带上完整回答，质量更好）
      box.hidden = true;
      box.dataset.started = '';
    }
  }

  // ============ 消息级操作：复制问题 / 重新提问 / 追问 / 复制回答 ============
  function buildActions(kind, msgId) {
    const bar = document.createElement('div');
    bar.className = 'msg-actions';
    const mk = (act, label, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ma';
      b.textContent = label;
      b.title = title;
      b.dataset.act = act;
      b.dataset.kind = kind;
      b.dataset.mid = msgId;
      return b;
    };
    if (kind === 'user') {
      bar.append(mk('copy', '复制问题', '复制这条问题到剪贴板'));
      bar.append(mk('regen', '重新提问', '修改这个问题后重新提问：会覆盖原回答，并清空其后的对话'));
    } else {
      bar.append(mk('follow', '追问', '针对这条回答继续提问（会自动带上它的上下文）'));
      bar.append(mk('regen-answer', '重新生成', '重跑这条问题覆盖当前回答；这条不再作为历史答案被复用'));
      bar.append(mk('copy', '复制回答', '复制这条回答到剪贴板'));
    }
    return bar;
  }

  // 操作条用事件代理：消息节点会频繁增删，绑在按钮上容易漏
  chat.addEventListener('click', (e) => {
    const btn = e.target.closest('.ma');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const act = btn.dataset.act;
    const id = btn.dataset.mid;
    if (act === 'copy') {
      const node = chat.querySelector(`.msg[data-mid="${id}"]`);
      const bubble = node && node.querySelector('.bubble');
      // 用户消息取纯文本（气泡里可能混着附件名），助手消息取正文
      const text = btn.dataset.kind === 'user'
        ? (node && node.dataset.text ? node.dataset.text : (bubble ? bubble.textContent.trim() : ''))
        : (bubble ? bubble.textContent.trim() : '');
      copyText(text, btn.dataset.kind === 'user' ? '问题已复制到剪贴板' : '回答已复制到剪贴板');
    } else if (act === 'regen') {
      beginEditQuestion(id);
    } else if (act === 'regen-answer') {
      regenAnswer(id);
    } else if (act === 'follow') {
      startFollowUp(id);
    }
  });

  // 重新提问：进入「编辑这条历史问题」状态——把原问题塞回输入框、清空其后的对话，
  // 用户改完（或在末尾追加）后发送，即在原处用新问题重新提问（覆盖原回答）。
  function beginEditQuestion(userMsgId) {
    if (streaming) {
      toast('正在生成中，请先停止');
      return;
    }
    const uNode = chat.querySelector(`.msg[data-mid="${userMsgId}"]`);
    if (!uNode) {
      toast('找不到这条问题');
      return;
    }
    const botNode = uNode.nextElementSibling;
    if (!botNode || !botNode.classList.contains('bot')) {
      toast('这条问题还没有回答，无法重新提问');
      return;
    }
    // 进入编辑态：记住要重跑的用户消息 id，并把原问题文本放回输入框（光标置于末尾，方便追加/修改）
    editingUserId = userMsgId;
    const q = uNode.dataset.text || (uNode.querySelector('.bubble') ? uNode.querySelector('.bubble').textContent.trim() : '');
    field.value = q;
    const len = field.value.length;
    field.focus();
    try { field.setSelectionRange(len, len); } catch (_) {}
    showEditBanner();
    toast('已把原问题放入输入框，修改后发送即重新提问（其后对话会清空）');
  }

  // 准备重新提问：清空目标回答、裁掉其后的轮次、裁剪上下文
  function prepareRegenerate(userMsgId) {
    const uNode = chat.querySelector(`.msg[data-mid="${userMsgId}"]`);
    if (!uNode) return null;
    const botNode = uNode.nextElementSibling;
    if (!botNode || !botNode.classList.contains('bot')) return null;
    const answerId = botNode.dataset.mid;
    // 裁掉目标回答之后的轮次
    let removed = 0;
    let n = botNode.nextElementSibling;
    while (n) {
      const nx = n.nextElementSibling;
      n.remove();
      n = nx;
      removed++;
    }
    resetBotNode(botNode);
    // 上下文裁到该问题为止（含该问题）
    const ui = messages.findIndex((m) => m.id === userMsgId);
    let cut = ui >= 0 ? messages.slice(0, ui + 1) : messages.slice();
    if (ui < 0) {
      // 上下文里已经没有这条问题了（被长度裁掉）：从气泡里兜底取出问题文本补上，
      // 否则模型这一轮根本不知道要回答什么
      const b = uNode.querySelector('.bubble');
      const q = b ? b.textContent.trim() : '';
      if (q) cut = cut.concat([{ id: userMsgId, role: 'user', content: q }]);
    }
    // 重新赋值时同步视图 ctx，保持 messages === activeView.ctx 的引用关系
    if (activeView) activeView.ctx = cut;
    messages = cut;
    const entry = ui >= 0 ? messages[ui] : null;
    return {
      bot: botNode,
      answerId,
      removed,
      attachIds: entry && Array.isArray(entry.attachIds) ? entry.attachIds.slice() : [],
    };
  }

  /**
   * 助手气泡上的「重新生成」：找到这条回答前面的用户问题，带 forceFresh 重跑，
   * 同时把旧答案标记为不可复用——否则复用来的答案重跑后又会命中同一条旧答案。
   */
  function regenAnswer(answerId) {
    if (streaming) { toast('正在生成中，请先停止'); return; }
    const node = chat.querySelector(`.msg[data-mid="${answerId}"]`);
    if (!node) { toast('找不到这条回答'); return; }
    let userMsgId = '';
    let prev = node.previousElementSibling;
    while (prev) {
      if (prev.classList.contains('user')) { userMsgId = prev.dataset.mid; break; }
      if (prev.classList.contains('bot')) break;
      prev = prev.previousElementSibling;
    }
    if (!userMsgId) { toast('找不到这条回答对应的问题'); return; }
    const uNode = chat.querySelector(`.msg[data-mid="${userMsgId}"]`);
    const bubble = uNode && uNode.querySelector('.bubble');
    const text = (uNode && uNode.dataset.text) || (bubble ? bubble.textContent.trim() : '');
    if (!text) { toast('问题内容为空，请用「重新提问」编辑后再发'); return; }
    fetch('/api/conv/block-reuse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [answerId] }),
    }).catch(() => {});
    sendMessage({ text, regenUserId: userMsgId, forceFresh: true });
  }

  // ---- 追问：引用上面那条回答继续问 ----
  function startFollowUp(answerId) {
    const node = chat.querySelector(`.msg[data-mid="${answerId}"]`);
    const bubble = node && node.querySelector('.bubble');
    const text = bubble ? bubble.textContent.trim() : '';
    if (!text) {
      toast('这条回答还没有内容');
      return;
    }
    followUp = { id: answerId, snippet: text.replace(/\s+/g, ' ').slice(0, 48) };
    renderFollowChip();
    if (field) field.focus();
  }

  function renderFollowChip() {
    const chip = document.getElementById('follow-chip');
    const txt = document.getElementById('follow-txt');
    if (!chip) return;
    if (!followUp) {
      chip.hidden = true;
      if (field) field.placeholder = DEFAULT_PLACEHOLDER;
      return;
    }
    if (txt) txt.textContent = followUp.snippet;
    chip.hidden = false;
    if (field) field.placeholder = '针对上面这条回答继续提问…';
  }

  function clearFollowUp() {
    followUp = null;
    renderFollowChip();
  }

  const followClearBtn = document.getElementById('follow-clear');
  if (followClearBtn) followClearBtn.addEventListener('click', clearFollowUp);

  // ---- 剪贴板 ----
  async function copyText(text, okMsg) {
    if (!text) {
      toast('没有可复制的内容');
      return;
    }
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (_) {}
    if (!ok) {
      // 非安全上下文下 clipboard API 不可用，退回 execCommand
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, ta.value.length);
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) {
        ok = false;
      }
    }
    toast(ok ? okMsg : '复制失败，请手动选中文本复制');
  }

  // ---- 轻提示 ----
  function toast(msg) {
    let host = document.getElementById('toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toast-host';
      host.className = 'toast-host';
      document.body.appendChild(host);
    }
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    host.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 240);
    }, 1900);
  }

  // 带一个操作按钮的轻提示（0.7.3 编码能力推荐用）：点按钮即执行，不改 toast 的通用签名。
  function toastAction(msg, actionLabel, onAction) {
    let host = document.getElementById('toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toast-host';
      host.className = 'toast-host';
      document.body.appendChild(host);
    }
    const t = document.createElement('div');
    t.className = 'toast toast-action';
    const span = document.createElement('span');
    span.textContent = msg;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ta-btn';
    btn.textContent = actionLabel;
    let done = false;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (done) return;
      done = true;
      t.classList.add('out');
      setTimeout(() => t.remove(), 240);
      try { onAction(); } catch (_) {}
    });
    t.appendChild(span);
    t.appendChild(btn);
    host.appendChild(t);
    setTimeout(() => {
      if (done) return;
      t.classList.add('out');
      setTimeout(() => t.remove(), 240);
    }, 4200); // 带按钮的多留一会儿，给用户反应时间
  }

  // ---- 编辑（重新提问）提示条 ----
  function showEditBanner() {
    hideEditBanner();
    if (!field || !field.parentNode) return;
    const chip = document.createElement('div');
    chip.className = 'follow-chip';
    chip.id = 'edit-chip';
    const span = document.createElement('span');
    span.className = 'fc-txt';
    span.textContent = '正在修改这条问题：发送即在原处重新提问（其后的对话会清空）';
    const x = document.createElement('button');
    x.className = 'fc-x'; x.type = 'button'; x.textContent = '×'; x.title = '取消修改';
    x.addEventListener('click', cancelEdit);
    chip.appendChild(span);
    chip.appendChild(x);
    field.parentNode.insertBefore(chip, field);
  }
  function hideEditBanner() {
    const c = document.getElementById('edit-chip');
    if (c) c.remove();
  }
  function cancelEdit() {
    if (!editingUserId) return;
    editingUserId = '';
    if (field) field.value = '';
    hideEditBanner();
  }

  // ============ 右键菜单：复制 / 剪切 / 粘贴 / 全选 / 消息操作 ============
  // Electron 默认不弹原生右键菜单，这里自建一个，覆盖聊天区与输入框的常用编辑操作。
  let ctxMenuEl = null;
  function hideCtxMenu() {
    if (ctxMenuEl) { ctxMenuEl.remove(); ctxMenuEl = null; }
  }
  function showCtxMenu(x, y, items) {
    hideCtxMenu();
    if (!items.length) return;
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    items.forEach((it) => {
      if (it.sep) {
        const s = document.createElement('div');
        s.className = 'ctx-sep';
        menu.appendChild(s);
        return;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item' + (it.danger ? ' danger' : '');
      b.textContent = it.label;
      if (it.disabled) {
        b.disabled = true;
      } else {
        b.addEventListener('click', () => { hideCtxMenu(); if (it.run) it.run(); });
      }
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 140;
    const mh = menu.offsetHeight || 120;
    const px = Math.min(x, window.innerWidth - mw - 6);
    const py = Math.min(y, window.innerHeight - mh - 6);
    menu.style.left = Math.max(6, px) + 'px';
    menu.style.top = Math.max(6, py) + 'px';
    ctxMenuEl = menu;
  }
  async function ctxPaste() {
    const el = document.activeElement;
    let text = '';
    try { if (navigator.clipboard && window.isSecureContext) text = await navigator.clipboard.readText(); } catch (_) {}
    if (text) {
      if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
        const s = el.selectionStart == null ? el.value.length : el.selectionStart;
        const e2 = el.selectionEnd == null ? el.value.length : el.selectionEnd;
        el.value = el.value.slice(0, s) + text + el.value.slice(e2);
        const pos = s + text.length;
        try { el.setSelectionRange(pos, pos); } catch (_) {}
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      el.focus();
      try { document.execCommand('paste'); } catch (_) {}
    }
  }
  function ctxCopySelection() {
    try { document.execCommand('copy'); } catch (_) {}
  }
  function ctxSelectAll() {
    const el = document.activeElement;
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable)) {
      el.select();
    } else if (chat) {
      const sel = window.getSelection();
      if (sel) sel.selectAllChildren(chat);
    }
  }
  document.addEventListener('contextmenu', (e) => {
    const sel = window.getSelection();
    const hasText = !!(sel && sel.toString().trim().length);
    const t = e.target;
    // 历史条目：右键直接给「移入项目」菜单（比在条目里塞按钮更省空间）
    const histItem = t && t.closest ? t.closest('.hist-item[data-conv-id]') : null;
    if (histItem && !hasText) {
      e.preventDefault();
      const cid = histItem.dataset.convId;
      const items = [{ label: '未分组', run: () => setConvProject(cid, '') }]
        .concat(projCache.map((p) => ({ label: '移入：' + p.name, run: () => setConvProject(cid, p.id) })));
      if (!projCache.length) items.push({ label: '（先新建一个项目）', disabled: true });
      showCtxMenu(e.clientX, e.clientY, items);
      return;
    }
    const editable = !!(t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable));
    const msgNode = t && t.closest ? t.closest('.msg') : null;
    const kind = msgNode ? (msgNode.classList.contains('me') ? 'user' : (msgNode.classList.contains('bot') ? 'bot' : null)) : null;
    const mid = msgNode ? msgNode.dataset.mid : null;
    const items = [];
    if (editable) {
      items.push({ label: '剪切', run: () => { try { document.execCommand('cut'); } catch (_) {} } });
      items.push({ label: '复制', disabled: !hasText, run: ctxCopySelection });
      items.push({ label: '粘贴', run: ctxPaste });
      items.push({ label: '全选', run: ctxSelectAll });
    } else {
      if (hasText) items.push({ label: '复制', run: ctxCopySelection });
      items.push({ label: '全选', run: ctxSelectAll });
    }
    if (mid && kind) {
      if (items.length) items.push({ sep: true });
      if (kind === 'user') {
        items.push({
          label: '复制问题',
          run: () => {
            const n = chat.querySelector(`.msg[data-mid="${mid}"]`);
            const b = n && n.querySelector('.bubble');
            const txt = n && n.dataset.text ? n.dataset.text : (b ? b.textContent.trim() : '');
            copyText(txt, '问题已复制到剪贴板');
          },
        });
        items.push({ label: '重新提问', run: () => beginEditQuestion(mid) });
      } else {
        items.push({ label: '追问', run: () => startFollowUp(mid) });
        items.push({
          label: '复制回答',
          run: () => {
            const n = chat.querySelector(`.msg[data-mid="${mid}"]`);
            const b = n && n.querySelector('.bubble');
            const txt = b ? b.textContent.trim() : '';
            copyText(txt, '回答已复制到剪贴板');
          },
        });
      }
    }
    e.preventDefault();
    showCtxMenu(e.clientX, e.clientY, items);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.ctx-menu')) hideCtxMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu(); });
  window.addEventListener('blur', hideCtxMenu);

  // ============ 划词工具栏：选中回答文字后浮出 解释/翻译/总结/提问 ============
  const selBar = document.getElementById('sel-toolbar');
  let selText = '';
  function hideSelBar() { if (selBar) selBar.hidden = true; }
  function showSelBar(text, rect) {
    if (!selBar || !text) return;
    selText = text;
    selBar.hidden = false;
    const w = selBar.offsetWidth || 300;
    const h = selBar.offsetHeight || 36;
    let left = rect.left + rect.width / 2 - w / 2;
    let top = rect.top - h - 8;
    if (top < 8) top = rect.bottom + 8; // 上方空间不够就落到选区下方
    selBar.style.left = Math.max(8, Math.min(left, window.innerWidth - w - 8)) + 'px';
    selBar.style.top = Math.max(8, Math.min(top, window.innerHeight - h - 8)) + 'px';
  }
  // 只允许选区完整落在同一条 bot 回答的 bubble 内，避免跨消息/跨输入框误触
  function pickedBubbleText(sel) {
    if (!sel || sel.isCollapsed || sel.rangeCount < 1) return '';
    const text = sel.toString().trim();
    if (text.length < 2 || text.length > 1200) return '';
    const range = sel.getRangeAt(0);
    const anchorBubble = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    const focusBubble = sel.focusNode && (sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement);
    const aBox = anchorBubble && anchorBubble.closest('#chat-area .msg.bot .bubble');
    const fBox = focusBubble && focusBubble.closest('#chat-area .msg.bot .bubble');
    if (!aBox || aBox !== fBox) return '';
    if (!aBox.contains(range.commonAncestorContainer)) return '';
    return text.replace(/\s+/g, ' ').trim();
  }
  if (chat) {
    chat.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      setTimeout(() => {
        const sel = window.getSelection();
        const text = pickedBubbleText(sel);
        if (!text) { hideSelBar(); return; }
        try { showSelBar(text, sel.getRangeAt(0).getBoundingClientRect()); } catch (_) { hideSelBar(); }
      }, 10);
    });
    chat.addEventListener('mousedown', () => hideSelBar());
  }
  if (selBar) {
    selBar.addEventListener('mousedown', (e) => e.preventDefault()); // 点按钮不丢选区
    selBar.addEventListener('click', (e) => {
      const btn = e.target.closest('.st-btn');
      if (!btn) return;
      const text = selText;
      const act = btn.dataset.act;
      hideSelBar();
      window.getSelection()?.removeAllRanges();
      if (!text) return;
      if (act === 'ask') {
        field.value = field.value ? field.value + '\n' + text : text;
        field.focus();
        try { field.setSelectionRange(field.value.length, field.value.length); } catch (_) {}
        field.dispatchEvent(new Event('input', { bubbles: true }));
        setHint('已带入选中文字，可补充说明后发送');
        return;
      }
      const prompts = {
        explain: '请解释下面这段话的含义，用通俗易懂的方式说明：\n',
        translate: '请把下面这段话翻译成中文：\n',
        summarize: '请用简洁的要点总结下面这段话：\n',
      };
      const head = prompts[act];
      if (head) sendMessage({ text: head + '「' + text + '」' });
    });
  }
  document.addEventListener('scroll', hideSelBar, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideSelBar(); });

  // ============ 回答溯源：来源卡片 ============
  // 用函数声明而非 const，保证上方「对话时间体系」等模块在初始化阶段也能安全调用
  function escHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

  function renderSources(box, bubble, items) {
    if (!box || !items || !items.length) return;
    box.innerHTML = '';
    const webCount = items.filter((it) => it.kind === 'web').length;
    const fileCount = items.filter((it) => it.kind === 'file').length;
    const head = document.createElement('div');
    head.className = 'src-head';
    head.innerHTML = `<span>参考来源</span><span class="src-count">${items.length}</span>` +
      (fileCount ? `<span class="src-mix">含 ${fileCount} 个附件</span>` : '') +
      (webCount ? `<span class="src-mix">含 ${webCount} 条网页</span>` : '');
    box.appendChild(head);

    const list = document.createElement('div');
    list.className = 'src-list';
    items.forEach((it) => {
      const isWeb = it.kind === 'web' || it.docType === 'web';
      const isFile = it.kind === 'file';
      const el = document.createElement('div');
      el.className = 'src' + (isWeb ? ' web' : '') + (isFile ? ' file' : '');
      el.dataset.n = it.n;
      el.innerHTML = `<span class="src-n">${it.n}</span>
        <span class="src-main">${isWeb ? '<span class="src-tag">网络</span>' : isFile ? '<span class="src-tag att">附件</span>' : ''}<span class="src-doc"></span><span class="src-loc"></span></span>
        <svg class="src-cv" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        <div class="src-snip"></div>`;
      const docEl = el.querySelector('.src-doc');
      docEl.textContent = it.docName || (isWeb ? '网页' : '未知文档');
      docEl.title = it.docName || '';
      // 网页来源带上发布日期：这条是三个月前的还是昨天的，用户需要一眼看出来
      const dateTxt = isWeb && it.date ? ` · ${it.date}` : '';
      el.querySelector('.src-loc').textContent = isWeb ? (it.site || '联网结果') + dateTxt : (it.loc || '');
      el.querySelector('.src-snip').textContent = it.snippet || '（无片段）';

      if (isFile) {
        // 附件来源：直接打开用户当初上传的那个文件
        const open = document.createElement('a');
        open.className = 'src-open';
        open.target = '_blank';
        open.rel = 'noopener';
        open.href = `/api/chat/attach/${it.docId}/raw`;
        open.textContent = '打开附件';
        open.addEventListener('click', (e) => e.stopPropagation());
        el.appendChild(open);
      } else if (isWeb) {
        // 网页来源：点击直接打开原网页
        if (it.url) {
          const open = document.createElement('a');
          open.className = 'src-open';
          open.target = '_blank';
          open.rel = 'noopener';
          open.href = it.url;
          open.textContent = '打开网页';
          open.addEventListener('click', (e) => e.stopPropagation());
          el.appendChild(open);
        }
      } else if (it.docId) {
        // 展开后可跳转原文件：PDF 直接定位到对应页
        const isPdf = String(it.docType || '').toLowerCase() === 'pdf';
        const open = document.createElement('a');
        open.className = 'src-open';
        open.target = '_blank';
        open.rel = 'noopener';
        open.href = `/api/kb/${it.docId}/raw${isPdf && it.page ? `#page=${it.page}` : ''}`;
        open.textContent = isPdf && it.page ? `打开原文 · 第 ${it.page} 页` : '打开原文件';
        open.addEventListener('click', (e) => e.stopPropagation());
        el.appendChild(open);
      }

      // 文档内嵌配图：命中块的相邻页面有图时，直接在引用卡里展示，点开看大图
      if (it.images && it.images.length) {
        const gal = document.createElement('div');
        gal.className = 'src-imgs';
        it.images.forEach((im) => {
          const a = document.createElement('a');
          a.className = 'src-img';
          a.target = '_blank';
          a.rel = 'noopener';
          a.href = im.url;
          a.title = im.page ? `第 ${im.page} 页配图 · 点击查看大图` : '配图 · 点击查看大图';
          const img = document.createElement('img');
          img.loading = 'lazy';
          img.src = im.url;
          img.alt = a.title;
          if (im.w && im.h) img.setAttribute('width', String(im.w));
          a.appendChild(img);
          a.addEventListener('click', (e) => e.stopPropagation());
          gal.appendChild(a);
        });
        el.appendChild(gal);
      }

      el.addEventListener('click', () => el.classList.toggle('open'));
      list.appendChild(el);
    });
    box.appendChild(list);
    box.hidden = false;

    // 正文里的引用角标 → 展开对应来源
    if (bubble && !bubble.dataset.citeBound) {
      bubble.dataset.citeBound = '1';
      bubble.addEventListener('click', (e) => {
        const sup = e.target.closest('sup.cit');
        if (!sup) return;
        const target = box.querySelector(`.src[data-n="${sup.dataset.n}"]`);
        if (!target) return;
        box.querySelectorAll('.src.flash').forEach((x) => x.classList.remove('flash'));
        target.classList.add('open', 'flash');
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
    }
  }

  // 把正文里的 [1] / [资料1] 变成可点击角标（仅对真实存在的来源编号生效）
  function decorateCitations(bubble, items) {
    if (!bubble || !items || !items.length) return;
    // 小模型常把来源写成「资料1」，先归一成 [1] 再统一转角标，否则引用点不上
    const raw = bubble.textContent.replace(/(?<!\[)资料\s*(\d{1,2})(?!\d)/g, '[$1]');
    if (!/\[(?:资料)?\s*\d{1,2}\s*\]/.test(raw)) return;
    const valid = new Set(items.map((i) => String(i.n)));
    const html = escHtml(raw).replace(/\[(?:资料)?\s*(\d{1,2})\s*\]/g, (m, n) => (
      valid.has(n) ? `<sup class="cit" data-n="${n}">${n}</sup>` : m
    ));
    bubble.innerHTML = html;
  }

  // 只展示模型真正引用过的来源；一条都没引用时退回全部召回结果
  function showAnswerSources(box, bubble, items) {
    if (!box || !items || !items.length) return;
    decorateCitations(bubble, items);
    const used = new Set([...bubble.querySelectorAll('sup.cit')].map((s) => String(s.dataset.n)));
    const shown = used.size ? items.filter((it) => used.has(String(it.n))) : items;
    renderSources(box, bubble, shown.length ? shown : items);
  }

  // ============ 附件（图片 / 文档） ============
  const attachInput = document.getElementById('attach-input');
  const attachBtn = document.getElementById('btn-attach');
  const attachStrip = document.getElementById('attach-strip');
  const attachHint = document.getElementById('attach-hint');
  const inputBar = document.getElementById('qa-input-bar');
  const sendTxt = sendBtn ? sendBtn.querySelector('.send-txt') : null;

  let pending = [];       // 待发送附件
  let streaming = false;  // 当前会话是否正在生成（后台会话的流不计入，切换视图时由 activateView 重算）

  function fmtSize(n) {
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function setHint(msg, kind) {
    if (!attachHint) return;
    attachHint.textContent = msg;
    attachHint.classList.toggle('err', kind === 'err');
    clearTimeout(setHint._t);
    setHint._t = setTimeout(() => {
      attachHint.textContent = '';
      attachHint.classList.remove('err');
    }, 4000);
  }

  function renderAttachStrip() {
    if (!attachStrip) return;
    attachStrip.innerHTML = '';
    attachStrip.hidden = pending.length === 0;
    pending.forEach((a) => {
      const chip = document.createElement('div');
      chip.className = 'at-chip' + (a.status === 'error' ? ' err' : '') + (a.status === 'uploading' ? ' busy' : '');
      if (a.kind === 'image' && a.previewUrl) {
        const img = document.createElement('img');
        img.className = 'at-thumb';
        img.src = a.previewUrl;
        img.alt = '';
        chip.appendChild(img);
      } else {
        const ico = document.createElement('span');
        ico.className = 'at-ico';
        ico.textContent = String(a.ext || 'file').toUpperCase().slice(0, 4);
        chip.appendChild(ico);
      }
      const name = document.createElement('span');
      name.className = 'at-name';
      name.textContent = a.name;
      name.title = a.name;
      chip.appendChild(name);
      const meta = document.createElement('span');
      meta.className = 'at-meta';
      meta.textContent =
        a.status === 'uploading'
          ? '解析中…'
          : a.status === 'error'
          ? '解析失败'
          : a.kind === 'image'
          ? '图片'
          : a.chars
          ? a.chars + ' 字'
          : fmtSize(a.size);
      chip.appendChild(meta);
      const del = document.createElement('button');
      del.className = 'at-del';
      del.type = 'button';
      del.title = '移除';
      del.textContent = '×';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        pending = pending.filter((x) => x !== a);
        renderAttachStrip();
        if (a.id && a.status !== 'uploading') {
          try { await fetch('/api/chat/attach/' + a.id, { method: 'DELETE' }); } catch (_) {}
        }
      });
      chip.appendChild(del);
      if (a.error) chip.title = a.error;
      attachStrip.appendChild(chip);
    });
  }

  async function uploadFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const room = Math.max(0, 6 - pending.length);
    if (list.length > room) setHint(`一次最多 6 个附件，已忽略 ${list.length - room} 个`, 'err');
    for (const f of list.slice(0, room)) {
      if (f.size > 40 * 1024 * 1024) {
        setHint(`「${f.name}」超过 40MB`, 'err');
        continue;
      }
      const tmp = {
        tmp: 'tmp' + Math.random().toString(36).slice(2),
        name: f.name,
        kind: /^image\//.test(f.type) ? 'image' : 'doc',
        ext: (f.name.split('.').pop() || '').toLowerCase(),
        size: f.size,
        previewUrl: /^image\//.test(f.type) ? URL.createObjectURL(f) : null,
        status: 'uploading',
      };
      pending.push(tmp);
      renderAttachStrip();
      try {
        const fd = new FormData();
        fd.append('file', f);
        const r = await fetch('/api/chat/attach', { method: 'POST', body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || '上传失败');
        Object.assign(tmp, j.attachment, { status: 'ready' });
      } catch (e) {
        tmp.status = 'error';
        tmp.error = e.message;
        setHint(`「${f.name}」${e.message}`, 'err');
      }
      renderAttachStrip();
    }
  }

  if (attachBtn && attachInput) {
    attachBtn.addEventListener('click', () => attachInput.click());
    attachInput.addEventListener('change', () => {
      uploadFiles(attachInput.files);
      attachInput.value = '';
    });
  }

  // 「代码窗口」：随时从对话框打开/收起右侧项目抽屉（0.7.4）
  const btnCodeWindow = document.getElementById('btn-code-window');
  if (btnCodeWindow) {
    btnCodeWindow.addEventListener('click', () => {
      const drawer = document.getElementById('project-drawer');
      const isOpen = drawer && !drawer.hidden;
      if (isOpen) {
        if (window.closeProjectDrawer) window.closeProjectDrawer();
      } else if (window.openProjectDrawer) {
        window.openProjectDrawer(selectedCodingProject || '', 'code');
      }
    });
  }

  // 主窗口「截图提问」：点按钮向主进程发起截图；截图结果（dataURL）回来后直接作为附件
  const captureBtn = document.getElementById('btn-capture');
  if (captureBtn) {
    captureBtn.addEventListener('click', () => {
      if (window.lingxiDesktop && window.lingxiDesktop.captureForMain) {
        window.lingxiDesktop.captureForMain();
      } else {
        setHint('截图提问仅在桌面端可用', 'err');
      }
    });
  }
  if (window.lingxiDesktop && window.lingxiDesktop.onCaptureResult) {
    window.lingxiDesktop.onCaptureResult((dataUrl) => {
      if (!dataUrl) return;
      fetch(dataUrl)
        .then((r) => r.blob())
        .then((blob) => uploadFiles([new File([blob], 'screenshot.png', { type: 'image/png' })]))
        .catch(() => setHint('截图读取失败', 'err'));
    });
  }

  // 独立「图片提问」：只挑图片，传完自动套识图模板；不支持读图的模型给明确提示
  const imageQaBtn = document.getElementById('btn-image-qa');
  const imageQaInput = document.getElementById('image-qa-input');
  const VISION_QA_PROMPT = '请识别这张图片：先描述画面主要内容，再逐条提取图中可见文字；有表格 / 单据 / 凭证时按原有结构整理。';
  if (imageQaBtn && imageQaInput) {
    imageQaBtn.addEventListener('click', () => imageQaInput.click());
    imageQaInput.addEventListener('change', async () => {
      const files = Array.from(imageQaInput.files || []);
      imageQaInput.value = '';
      if (!files.length) return;
      imageQaBtn.classList.add('busy');
      try {
        await uploadFiles(files);
        const readyImgs = pending.filter((a) => a.kind === 'image' && a.status === 'ready');
        if (!readyImgs.length) { setHint('图片解析失败，请换一张试试', 'err'); return; }
        // 用户已写好问题就不覆盖；空输入框才填识图模板
        if (!field.value.trim()) field.value = VISION_QA_PROMPT;
        field.dispatchEvent(new Event('input'));
        field.focus();
        // 已明确选中了不支持读图的本地模型：提前提醒，避免等一轮才收到服务端提示
        const ref = selectedModelRef || '';
        const local = ref.startsWith('local:')
          ? (modelCatalog.chatModels || []).find((m) => 'local:' + m.id === ref) : null;
        const caps = local && Array.isArray(local.capability) ? local.capability : null;
        if (caps && !caps.includes('vision')) {
          setHint('当前模型不支持读图，发送后会提示换多模态模型', 'err');
        } else {
          setHint('图片已就绪，已套用识图提问模板，可直接发送');
        }
      } finally {
        imageQaBtn.classList.remove('busy');
      }
    });
  }

  // 主窗口「改写问题」：用当前对话模型把问题润色得更清晰，便于模型理解，再填回输入框
  const rewriteBtn = document.getElementById('btn-rewrite');
  if (rewriteBtn) {
    rewriteBtn.addEventListener('click', () => {
      const text = field.value.trim();
      if (!text) { setHint('先输入要改写的问题', 'err'); return; }
      if (rewriteBtn.classList.contains('busy')) return;
      rewriteBtn.classList.add('busy');
      fetch('/api/rewrite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, modelRef: selectedModelRef }),
      })
        .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
        .then(({ ok, j }) => {
          if (!ok || !j.text) throw new Error(j.error || '改写失败');
          field.value = j.text.trim();
          field.dispatchEvent(new Event('input'));   // 触发输入框高度自适应
          field.focus();
        })
        .catch((e) => setHint('改写失败：' + e.message, 'err'))
        .finally(() => rewriteBtn.classList.remove('busy'));
    });
  }

  /*
   * 改写图标跟随文字：停在最后一行文字的末尾。
   * 之前固定在输入框右上角，离文字很远，看起来像个孤立的装饰按钮；
   * 用 canvas 量出当前文本的行数与末行宽度，就能让它跟着输入内容走。
   * 输入框为空时自然落在左上角，正好是「提问框左上角放改写按钮」的形态。
   */
  let measureCtx = null;
  function placeRewrite() {
    if (!rewriteBtn || !field) return;
    try {
      const cs = getComputedStyle(field);
      if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
      if (!measureCtx) return;
      measureCtx.font = `${cs.fontWeight || 400} ${cs.fontSize || '14px'} ${cs.fontFamily || 'sans-serif'}`;
      const wrapW = Math.max(60, field.clientWidth - 44);
      const lineH = parseFloat(cs.lineHeight) || 22;
      let lastW = 0;
      let lines = 1;
      for (const ch of field.value) {
        if (ch === '\n') { lines++; lastW = 0; continue; }
        const w = measureCtx.measureText(ch).width;
        if (lastW + w > wrapW) { lines++; lastW = w; } else lastW += w;
      }
      rewriteBtn.style.left = Math.min(lastW + 10, Math.max(0, field.clientWidth - 34)) + 'px';
      rewriteBtn.style.top = Math.min(6 + (lines - 1) * lineH, Math.max(0, field.clientHeight - 26)) + 'px';
    } catch (_) { /* 量不到就保持默认位置，绝不影响输入 */ }
  }
  placeRewrite();
  window.addEventListener('resize', placeRewrite);

  // 粘贴截图 / 拖入文件，直接变成附件
  if (field) {
    field.addEventListener('paste', (e) => {
      const files = [...((e.clipboardData && e.clipboardData.items) || [])]
        .filter((it) => it.kind === 'file')
        .map((it) => it.getAsFile())
        .filter(Boolean);
      if (files.length) {
        e.preventDefault();
        uploadFiles(files);
      }
    });
  }
  if (inputBar) {
    ['dragenter', 'dragover'].forEach((ev) =>
      inputBar.addEventListener(ev, (e) => {
        e.preventDefault();
        inputBar.classList.add('drag');
      })
    );
    ['dragleave', 'dragend'].forEach((ev) =>
      inputBar.addEventListener(ev, (e) => {
        if (e.target === inputBar || !inputBar.contains(e.relatedTarget)) inputBar.classList.remove('drag');
      })
    );
    inputBar.addEventListener('drop', (e) => {
      e.preventDefault();
      inputBar.classList.remove('drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        uploadFiles(e.dataTransfer.files);
      }
    });
  }

  function setStreaming(on) {
    streaming = on;
    if (!sendBtn) return;
    sendBtn.classList.toggle('stop', on);
    if (sendTxt) sendTxt.textContent = on ? '停止' : '发送';
    sendBtn.title = on ? '停止生成（Esc）' : '发送（Enter）';
  }

  async function sendMessage(opts) {
    opts = opts || {};
    // 只拦「当前会话正在生成」；其他会话的后台流不拦，切换会话照样能继续提问
    if (activeView && activeView.ctrl) return;
    const view = activeView;
    if (!view) return;
    userTouched = true;
    // 本轮是否被用户主动停止（点停止/Esc 时在 ctrl 上打标记，不再用全局变量，
    // 避免并发的后台流互相污染停止状态）
    let userStopped = false;
    // 点选澄清选项：文字来自选项本身，序号一并带给后端；此时不覆盖输入框里正在打的草稿
    const preset = typeof opts.text === 'string' ? opts.text.trim() : '';
    const pickIdx = Number.isInteger(opts.pick) ? opts.pick : null;
    // 重新提问：重跑某个问题并覆盖它的回答（不新增问题气泡）
    let regenUserId = typeof opts.regenUserId === 'string' ? opts.regenUserId : '';
    let isRegen = !!regenUserId;
    let text = preset || field.value.trim();
    const ready = pending.filter((a) => a.status === 'ready');
    // 产出方式发送后就会被重置，这里先固定本轮的值供请求体与推荐判断使用
    const outMode = outputMode;
    // 本轮是否编码闭环：仅工作档 + 已选编码项目时由服务端整轮接管。
    // 冻结到局部变量，整轮请求/渲染都用它，避免中途切换项目状态导致串台。
    isCodingTurn = currentMode === 'work' && !!selectedCodingProject;
    const codingPidAtSend = isCodingTurn ? selectedCodingProject : '';
    if (isCodingTurn && text) lastCodingQuestion = text;
    // 选了产出方式却只留空（或只丢了附件）：用当前对话当素材，给主 Agent 一句明确指令
    if (!isRegen && outMode && !text && !ready.length) {
      text = `根据当前对话内容生成一份${OUTPUT_LABEL[outMode]}`;
    }
    if (!isRegen && !text && !ready.length) return;
    if (!isRegen) {
      if (pending.some((a) => a.status === 'uploading')) {
        setHint('附件还在解析，稍等一下', 'err');
        return;
      }
      if (pending.some((a) => a.status === 'error')) {
        setHint('有附件解析失败，请先移除', 'err');
        return;
      }
    }

    // 悬浮球：问答进行中显示活跃状态
    window.lingxiDesktop?.floatyState('active');

    let bot = null;
    let answerId = '';
    let userMsgId = '';
    let followId = '';
    let attachIds = [];

    // 编辑态发送：正在修改一条历史问题，发送即在原处用新问题重新提问
    // （覆盖原回答、裁掉后续）；先更新本地消息内容与气泡，再走下面的「重新提问」分支。
    if (editingUserId && !isRegen) {
      const ui = messages.findIndex((m) => m.id === editingUserId);
      if (ui >= 0) messages[ui].content = text;
      const uNode = chat.querySelector(`.msg[data-mid="${editingUserId}"]`);
      if (uNode) {
        const b = uNode.querySelector('.bubble');
        if (b) b.textContent = text;
        uNode.dataset.text = text;
      }
      isRegen = true;
      regenUserId = editingUserId;
      editingUserId = '';
      hideEditBanner();
      field.value = '';
    }

    if (isRegen) {
      // 重新提问：复用已清空的目标回答气泡，id 保持不变（服务端覆盖同一条，追问锚点不断链）
      const cut = prepareRegenerate(regenUserId);
      if (!cut) {
        toast('这条问题还没有回答，无法重新提问');
        return;
      }
      bot = cut.bot;
      answerId = cut.answerId;
      attachIds = cut.attachIds;
      if (cut.removed) toast('已重新提问，其后的对话已重置');
    } else {
      userMsgId = mid();
      followId = followUp ? followUp.id : '';
      attachIds = ready.map((a) => a.id).filter(Boolean);
      addUser(text, ready, userMsgId, followId);
      messages.push({
        id: userMsgId,
        role: 'user',
        content: text,
        followUpOf: followId || undefined,
        attachIds,
      });
      answerId = mid();
      bot = startBot(answerId);
      // 新问题一发出，上一轮的澄清选项就过期了，收起来免得误点
      document.querySelectorAll('.clarify-picks').forEach((el) => { el.hidden = true; });
      // 点选发出去的内容不是用户打的字，别把他正在写的东西清掉
      if (!preset) field.value = '';
      pending = [];
      renderAttachStrip();
      // 产出方式是一次性的：发完恢复纯文字，避免下一轮普通提问被误判成要生成文件
      setOutputMode('');
      // 追问只对下一条生效，发完就清掉
      if (followUp) clearFollowUp();
    }

    const bubble = bot.querySelector('.bubble');
    const thinking = bot.querySelector('.thinking');
    const reasonBox = bot.querySelector('.reasoning');
    const reasonText = bot.querySelector('.reasoning .rt');
    const metaLine = bot.querySelector('.bubble-meta');
    const srcBox = bot.querySelector('.sources');
    const webBox = bot.querySelector('.web-used');
    const attachBox = bot.querySelector('.attach-used');
    const toolBox = bot.querySelector('.tool-used');
    const toolItems = [];
    let toolPlanEl = null; // 「正在判断是否需要调用工具」的临时提示
    let cites = [];
    let hadReasoning = false;
    // 本轮本地计时（兜底）：请求发出 → 首字 → 结束。后端 stats 更准，优先用后端。
    const turnT0 = Date.now();
    let turnFirst = 0;
    let lastDeltaAt = 0; // 最近一次出字/替换的时刻：流卡住时据此收口计时，避免“答案完了计时还在跳”
    let liveStats = null;
    let reuseInfo = null; // 后端命中历史答案时收到的来源信息
    let safetyInfo = null; // 内容安全层：前置拦截 / 输出审核替换
    let artifactInfo = null; // 主 Agent 产出轮的卡片数据
    let artifactProgress = ''; // 产出工具的实时阶段（等待期显示在耗时条上）
    // 300ms 内无首字则显示“思考中”（局部变量：并发后台流互不干扰）
    const thinkingTimer = setTimeout(() => { thinking.style.display = 'inline-flex'; }, 300);
    chat.scrollTop = chat.scrollHeight;

    let first = true;
    // 回答正文上方的「共用时」条：等待期间每 200ms 走一个实时计时，
    // 让用户直观看到「这一轮想了多久」，结束后换成后端给的准确耗时。
    const costBar = bot.querySelector('.answer-cost');
    let costTimer = null;
    if (costBar) {
      costBar.hidden = false;
      costBar.classList.add('running');
      const tick = () => {
        const now = Date.now();
        const elapsed = now - turnT0;
        // 正文已停更很久且后端没发来 stats：判定这段流实际已结束（可能丢了 [DONE]）。
        // 此时把计时定格，绝不让「思考/生成中」在一条已写完的答案上无限跳。
        const stalled = turnFirst && lastDeltaAt && now - lastDeltaAt > 15000 && !liveStats;
        if (stalled) {
          if (costTimer) { clearInterval(costTimer); costTimer = null; }
          costBar.classList.remove('running');
          costBar.textContent = `⏱ 思考 ${fmtDur(turnFirst - turnT0)} · 生成 ${fmtDur(lastDeltaAt - turnFirst)} · 已完成`;
          if (metaLine && !metaLine.dataset.final) {
            const model = metaLine.dataset.model || '';
            metaLine.textContent = [model, `思考 ${fmtDur(turnFirst - turnT0)}`, `生成 ${fmtDur(lastDeltaAt - turnFirst)}`, '已完成'].filter(Boolean).join(' · ');
          }
          return;
        }
        // 区分「还在想」和「已经在出字」：本地 4B 生成半分钟时不再像卡死
        costBar.textContent = artifactProgress
          ? `🛠 ${artifactProgress} · 已用 ${fmtDur(elapsed)}`
          : turnFirst
            ? `⏱ 思考 ${fmtDur(turnFirst - turnT0)} · 正在生成… ${fmtDur(elapsed - (turnFirst - turnT0))}`
            : `⏱ 思考中… 已用 ${fmtDur(elapsed)}`;
        // 统计行同步实时走表：整轮期间不能让耗时/token 区域完全空白
        if (metaLine && !metaLine.dataset.final && !liveStats) {
          const model = metaLine.dataset.model || '';
          metaLine.textContent = [
            model,
            turnFirst
              ? `思考 ${fmtDur(turnFirst - turnT0)} · 生成中 ${fmtDur(elapsed - (turnFirst - turnT0))}`
              : `思考中 ${fmtDur(elapsed)}`,
            'token 用量在回答结束后显示',
          ].filter(Boolean).join(' · ');
        }
      };
      tick();
      costTimer = setInterval(tick, 200);
    }
    // 每个会话视图自己的中断控制器：切换会话不 abort，只有「停止」按钮/Esc 才 abort
    const ctrl = new AbortController();
    view.ctrl = ctrl;
    setStreaming(true);
    // 侧栏马上显示「生成中」转圈，不用等第一帧返回
    if (histList) renderHistory(filteredHistory());
    // 「你可能还想问」与本轮回答并行生成，不再等整轮结束（本地 4B 常要 30 秒以上）。
    // 这里不 await：推荐先出就先显示，流结束时若这次失败会再补一次。
    if (!outMode) genSuggestions(view, bot);
    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          messages,
          model: selectedModel,
          // 'local:模型名' / 'cloud:条目id' / 空 = 用配置里的默认选择
          modelRef: selectedModelRef,
          // 二维权限闸门：权限档位 × 执行自由度（意图声明，服务端矩阵才是能力依据）
          mode: currentMode,
          freedom: currentFreedom,
          ...((isCodingTurn || opts.codingProjectId)
            ? { codingTask: true, codingProjectId: opts.codingProjectId || codingPidAtSend,
                ...(opts.resume ? { resume: true } : {}), ...(opts.confirmToken ? { confirmToken: opts.confirmToken } : {}),
                ...(opts.selectedTaskIds ? { selectedTaskIds: opts.selectedTaskIds } : {}) }
            : {}),
          web: webEnabled,
          ...kbScopePayload(),
          convId: currentConvId,
          // 新建对话时自动归入当前选中的项目（已有会话忽略，不会改归属）
          ...(currentConvId ? {} : (activeProject ? { projectId: activeProject } : {})),
          attachments: attachIds,
          ...(isRegen
            ? { regenerateId: answerId, answerId, regenQuery: text }
            : { msgId: userMsgId, answerId }),
          ...(followId ? { followUpOf: followId } : {}),
          ...(pickIdx === null ? {} : { pick: pickIdx }),
          // 点「重新查询」时强制跳过历史答案复用，走正常检索链路
          ...(opts.forceFresh ? { forceFresh: true } : {}),
          // 显式指定的产物类型：文档交给 docMode，图片/视频交给 outputHint
          ...(outMode
            ? (/^(word|ppt|excel)$/.test(outMode) ? { docMode: outMode } : { outputHint: outMode })
            : {}),
        }),
      });
      if (!resp.ok) {
        clearTimeout(thinkingTimer);
        const j = await resp.json().catch(() => ({}));
        bubble.textContent = '（请求失败：' + (j.error || resp.status) + '）';
        return;
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          processSSE(block);
        }
      }
      if (buf.trim()) processSSE(buf);
    } catch (e) {
      clearTimeout(thinkingTimer);
      // 用户点「停止」时，中断读取可能抛 AbortError，也可能抛 TypeError: Failed to fetch，
      // 两者都是主动停止，不能显示成网络故障。
      // （切会话/切页面不会 abort，流会在后台继续读完。）
      if (e.name === 'AbortError' || ctrl.signal.aborted) {
        userStopped = true;
      } else {
        bubble.textContent = '（网络错误：' + e.message + '）';
      }
    } finally {
      clearTimeout(thinkingTimer);
      if (costTimer) { clearInterval(costTimer); costTimer = null; }
      if (thinking) thinking.style.display = 'none';
      // 只有当这个视图还在台前时才动发送按钮；在后台完成的流不影响当前界面
      view.ctrl = null;
      if (view === activeView) setStreaming(false);
      else if (view.convId) convUnread.add(view.convId); // 后台答完 → 侧栏亮小圆点
      // 侧栏状态跟着收口：时间标签要变成「今天」，生成中要落回圆点/日期
      if (histList) loadHistory();
      // 悬浮球：全部会话都闲下来才回到空闲状态
      window.lingxiDesktop?.floatyState(anyStreaming() ? 'active' : 'idle');
    }

    // 回答结束：先渲染来源卡片，再把正文里的 [1] 变成可点击角标
    // 本地小模型常把 Markdown 加粗原样吐出来，问答区是纯文本，这里顺手抹掉 ** 标记
    if (userStopped) {
      const src = metaLine.dataset.model || '';
      metaLine.textContent = (src ? src + ' · ' : '') + '已停止生成';
      metaLine.classList.add('stopped');
      if (!bubble.textContent.trim()) bubble.textContent = '（已停止生成）';
    } else if (bubble.textContent.includes('**')) {
      bubble.textContent = bubble.textContent.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    }
    // 本轮统计收口：后端 stats 优先；旧链路/失败时用前端本地计时 + usage token 兜底。
    const turnEnd = Date.now();
    const localFallback = {
      totalMs: turnEnd - turnT0,
      thinkMs: (turnFirst || turnEnd) - turnT0,
      genMs: turnFirst ? turnEnd - turnFirst : 0,
      endedAt: turnEnd,
      totalTokens: liveStats && liveStats.totalTokens,
    };
    const finalStats = { ...localFallback, ...(liveStats || {}) };
    if (metaLine) metaLine.dataset.final = '1';
    if (!userStopped) renderTurnStats(metaLine, finalStats);
    // 正文上方的耗时条：从「思考中…」换成最终「共用时 / 思考 / 生成」
    if (costBar) {
      costBar.classList.remove('running');
      if (safetyInfo) {
        // safety 帧已写好拦截说明，这里别再用「共用时 / 生成」覆盖它
        costBar.classList.add('blocked');
      } else if (artifactInfo) {
        costBar.textContent = artifactInfo.status === 'ok'
          ? `✅ 产物已生成 · 共用时 ${fmtDur(finalStats.totalMs)}`
          : artifactInfo.status === 'unavailable'
            ? `ℹ️ 工具未接入 · 已交付提示词 · 共用时 ${fmtDur(finalStats.totalMs)}`
            : `⚠️ 产出未成功 · 共用时 ${fmtDur(finalStats.totalMs)}`;
      } else if (reuseInfo) {
        renderReuseBar(costBar, reuseInfo, bot);
      } else {
        const bits = [`⏱ 共用时 ${fmtDur(finalStats.totalMs)}`];
        if (finalStats.thinkMs != null) bits.push(`思考 ${fmtDur(finalStats.thinkMs)}`);
        if (finalStats.genMs > 0 && finalStats.genMs < finalStats.totalMs) bits.push(`生成 ${fmtDur(finalStats.genMs)}`);
        if (finalStats.toolCount) bits.push(`${finalStats.toolCount} 次工具`);
        costBar.textContent = bits.join(' · ');
        costBar.hidden = false;
      }
    }
    // 完成时刻写回气泡时间戳；推理框标题补上最终思考耗时（有内容才显示）
    stampMessage(bot, finalStats.endedAt || turnEnd);
    const finalCost = bot.querySelector('.rh-cost');
    if (finalCost && !reasonBox.hidden && reasonText.textContent.trim() && finalStats.thinkMs != null) {
      finalCost.textContent = ` · 耗时 ${fmtDur(finalStats.thinkMs)}`;
      finalCost.hidden = false;
    }
    // 回答收口后把推理框收成一行摘要（豆包式），用户想看全文点标题展开即可。
    // 历史还原的推理框也同样默认收起。
    if (!reasonBox.hidden && reasonText.textContent.trim()) reasonBox.classList.remove('expanded');
    bot.dataset.stats = JSON.stringify(finalStats);
    if (cites.length) showAnswerSources(srcBox, bubble, cites);
    scheduleRuler();
    // 助手这一轮也必须进上下文。
    // 以前只把用户轮次推进去，模型下一轮根本看不到自己上次的回答——
    // 多轮对话、追问、联网检索补全检索词，全都缺了这一环。
    // 注意：流可能是在后台完成的（用户切到别的会话了），所以必须推进「这条流自己
    // 所属会话」的 ctx，而不是当前屏幕上的 messages。
    const finalText = bubble.textContent;
    if (finalText.trim()) {
      view.ctx.push({ id: answerId, role: 'assistant', content: finalText });
      // 控制上下文长度，避免超出本地模型窗口（原地裁剪，保持 ctx 引用）
      trimCtx(view.ctx, 24);
    }
    // 刷新侧栏历史（标题在首轮问答后由服务端生成）
    loadHistory();
    // 后台完成的流：轻提醒一句，用户知道可以切回去看了
    if (view !== activeView && finalText.trim() && !userStopped) toast('后台回答已完成');
    // 正常结束且确有正文时，异步拉取「你可能还想问」建议（后台生成，不阻塞阅读）
    if (finalText.trim() && !userStopped && !safetyInfo && !artifactInfo) genSuggestions(view, bot);

    function processSSE(block) {
      block.split('\n').forEach(line => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const data = t.slice(5).trim();
        if (data === '[DONE]') return;
        try {
          const json = JSON.parse(data);
          // 服务端元信息：会话 id / 实际使用的模型来源
          if (json.type === 'meta') {
            if (json.convId) {
              // 只有台前会话才更新全局 currentConvId；后台流抢写会把手头会话的新消息记错归属
              if (view === activeView) currentConvId = json.convId;
              // 流若是从「新建对话」发起的：拿到会话 id 后记到自己的视图上，
              // 之后从历史列表点它就能命中缓存视图直接切回
              if (!view.convId) view.convId = json.convId;
            }
            // 重新提问时服务端裁掉的轮次：本地同步移除，保证前后端会话一致
            if (Array.isArray(json.removedIds) && json.removedIds.length) {
              json.removedIds.forEach((rid) => {
                const n = view.el.querySelector(`.msg[data-mid="${rid}"]`);
                if (n) n.remove();
              });
            }
            if (json.model) {
              metaLine.dataset.model = json.model;
              // 后台流的模型名不抢当前会话的胶囊显示
              if (json.model !== selectedModel && view === activeView) modelPillText.textContent = json.model;
            }
          }
          // 二维权限闸门确认帧：服务端下发实际生效的档位/自由度。
          // 用 effectiveFreedom 校正前端（如 upgrade+auto 被服务端强制回退 plan），
          // 并据 allowed 同步 UI。老前端不认识此帧会自然忽略，向后兼容。
          if (json.type === 'mode') {
            if (typeof json.mode === 'string') currentMode = json.mode;
            if (typeof json.freedom === 'string') currentFreedom = json.freedom;
            if (typeof applyModeUI === 'function') applyModeUI();
          }
          // ===== 编码闭环帧（批次 6 全帧对接）=====
          // 不靠 isCodingTurn 守卫：默认聊天档一句话触发编码时，服务端会发 mode 帧把
          // currentMode 切成 work，而本轮 isCodingTurn 是发送瞬间冻结的 false——若用它
          // 守卫，编码帧会被全部丢弃（用户看到「没反应」）。renderCodingFrame 内部只认
          // 编码帧、对普通问答帧返回 false，天然向后兼容，故无条件调用即可。
          if (renderCodingFrame(json, bot, view)) {
            lastDeltaAt = Date.now();
            if (view === activeView) chat.scrollTop = chat.scrollHeight;
          }
          // 旧链路（非 Agent）只发 usage 帧：把 token 明细留作兜底统计，
          // 统一在流结束后由 renderTurnStats 渲染，避免与 stats 行互相覆盖。
          if (json.type === 'usage') {
            if (!liveStats) liveStats = {};
            if (json.totalTokens) {
              liveStats.totalTokens = json.totalTokens;
              liveStats.promptTokens = json.promptTokens || 0;
              liveStats.completionTokens = json.completionTokens || json.evalCount || 0;
            }
            if (json.tokPerSec) liveStats.tokPerSec = json.tokPerSec;
          }
          // Agent 链路：后端给出完整耗时（含思考/工具/生成阶段）与累计 token
          if (json.type === 'stats') {
            liveStats = { ...(liveStats || {}), ...json };
            // stats 一到就渲染完整统计（含 token），不必等整个 fetch 流收尾
            if (metaLine) {
              metaLine.dataset.final = '1';
              renderTurnStats(metaLine, liveStats);
            }
            const cost = bot.querySelector('.rh-cost');
            // 前置安全拦截轮模型根本没跑，别在推理框里补一句「耗时 0 毫秒」
            if (cost && !json.blocked && json.thinkMs != null) {
              cost.textContent = ` · 耗时 ${fmtDur(json.thinkMs)}`;
              cost.hidden = false;
            }
          }
          // 命中历史答案：记住来源与本轮用户消息 id，流结束后渲染复用条
          if (json.type === 'reuse') reuseInfo = json;
          // 内容安全层：前置拦截 / 二次审核替换。收口时不再显示计时与推荐问题。
          if (json.type === 'safety') {
            safetyInfo = json;
            bot.classList.add('safety-blocked');
            if (costTimer) { clearInterval(costTimer); costTimer = null; }
            if (costBar) {
              costBar.classList.remove('running');
              costBar.classList.add('blocked');
              costBar.textContent = json.side === 'input'
                ? '⛔ 已被内容安全策略拦截 · 本轮未进入模型推理'
                : `⛔ 二次安全审核：${json.label || '命中规则'} · 原文未展示`;
              costBar.hidden = false;
            }
            // 后端 /api/suggest 对同一问题已返回空建议，这里把先前的占位一并收起
            const sbox = bot.querySelector('.suggestions');
            if (sbox) { sbox.innerHTML = ''; sbox.hidden = true; sbox.dataset.done = '1'; }
          }
          // 主 Agent 产出工具：等待期把实时阶段显示在耗时条上
          if (json.type === 'artifact-progress') {
            artifactProgress = json.label || '';
            if (costBar) {
              costBar.classList.add('running');
              costBar.textContent = `🛠 ${artifactProgress} · 已用 ${fmtDur(Date.now() - turnT0)}`;
            }
          }
          // 产物就绪：渲染卡片（文档下载 / 图片视频 / 可复制提示词），并收起推荐问题
          if (json.type === 'artifact' && json.artifact) {
            artifactInfo = json.artifact;
            artifactProgress = '';
            renderArtifactCard(bot, json.artifact);
            const sbox = bot.querySelector('.suggestions');
            if (sbox) { sbox.innerHTML = ''; sbox.hidden = true; sbox.dataset.done = '1'; }
          }
          // 引用来源：先缓存，等回答结束后统一渲染，避免布局抖动
          if (json.type === 'citations') {
            cites = json.items || [];
          }
          // 本轮附件：告诉用户传了什么、图片有没有被模型真正读到
          if (json.type === 'attach' && attachBox) {
            const docs = json.docs || [];
            const imgs = json.images || [];
            const bits = [];
            if (imgs.length) bits.push(`${imgs.length} 张图片`);
            if (docs.length) bits.push(`${docs.length} 个文件`);
            attachBox.innerHTML = `<span class="wb-ico">📎</span><span class="wb-txt">已附加 ${bits.join(' · ')}</span>`;
            attachBox.classList.add(json.note ? 'fail' : 'ok');
            if (json.note) attachBox.title = json.note;
            attachBox.hidden = false;
          }
          // 联网检索状态：让用户看得见「这次真的上网查了」，以及到底搜的是什么词
          if (json.type === 'web' && webBox) {
            const qText = json.query ? `🔍 ${json.query}` : '';
            if (json.skipped) {
              if (json.kbGrounded) {
                // 答案来自用户知识库：明确说出来，别让用户误以为模型凭记忆瞎编
                webBox.innerHTML =
                  `<span class="wb-ico">📚</span><span class="wb-txt">已基于本地知识库回答</span>`;
                webBox.title = '已从你加载的资料中检索并据实作答，下方来源卡片可溯源到原文';
                webBox.classList.add('skip');
              } else {
                // 免检索：这类问题本来就不需要联网查，如实说明，别显示成「检索失败」
                webBox.innerHTML =
                  `<span class="wb-ico">⚡</span><span class="wb-txt">${escHtml(json.reason || '简单问题') + '，未联网检索'}</span>`;
                webBox.title = '这类问题不需要外部资料，直接作答更快也更准';
                webBox.classList.add('skip');
              }
            } else if (json.used) {
              if (json.clarify) {
                // 问题不够具体：检索到多个主题，引导用户确认，而不是替他选一个
                webBox.innerHTML =
                  `<span class="wb-ico">❓</span><span class="wb-txt">检索到多个主题，请确认你想问哪一个</span>` +
                  (qText ? `<span class="wb-q">${escHtml(qText)}</span>` : '');
                webBox.title = '问题不够具体，已为你列出可能的方向，点一下即可继续';
                webBox.classList.add('clarify');
                renderClarifyPicks(bot.querySelector('.clarify-picks'), json.picks);
              } else {
                const eng = { so: '360', bing: '必应', baidu: '百度', kb: '知识库' }[json.engine] || json.engine || '';
                const bits = [`已联网检索 · ${json.count || 0} 条网页`];
                if (Array.isArray(json.queries) && json.queries.length > 1) bits.push(`${json.queries.length} 个检索词`);
                if (eng) bits.push(eng);
                if (json.ms) bits.push(`${json.ms} ms`);
                webBox.innerHTML =
                  `<span class="wb-ico">🌐</span><span class="wb-txt">${bits.join(' · ')}</span>` +
                  (qText ? `<span class="wb-q">${escHtml(qText)}</span>` : '');
                webBox.title = Array.isArray(json.queries) && json.queries.length
                  ? `检索词：\n${json.queries.join('\n')}`
                  : json.query
                  ? `检索词：${json.query}${json.rewritten ? '（已根据对话补全）' : ''}`
                  : '';
                webBox.classList.add('ok');
              }
            } else {
              const head =
                json.kind === 'incoherent'
                  ? '检索词过于宽泛，结果与问题无关'
                  : '联网检索未获得结果';
              webBox.innerHTML =
                `<span class="wb-ico">🌐</span><span class="wb-txt">${escHtml(head)}</span>` +
                (qText ? `<span class="wb-q">${escHtml(qText)}</span>` : '');
              webBox.title = json.error || '';
              webBox.classList.add('fail');
            }
            webBox.hidden = false;
          }
          // MCP 工具调用：先显示「调用中」，返回后原地更新为成功/失败
          if (json.type === 'tool' && toolBox) {
            if (json.phase === 'planning') {
              // 规划要跑一次模型（十几秒），先给个明确状态，避免用户以为没在调工具
              if (!toolPlanEl) {
                toolPlanEl = document.createElement('div');
                toolPlanEl.className = 'tool-item running planning';
                toolPlanEl.innerHTML = '<span class="ti-ico">🛠</span><span class="ti-txt"></span>';
                toolPlanEl.querySelector('.ti-txt').textContent = json.title || '正在判断是否需要调用工具';
                toolBox.appendChild(toolPlanEl);
                toolBox.hidden = false;
              }
            } else if (json.phase === 'organizing') {
              // 工具结果已到手、模型还在整理：沿用同一个提示位，把文案换掉
              if (!toolPlanEl) {
                toolPlanEl = document.createElement('div');
                toolPlanEl.className = 'tool-item running planning';
                toolPlanEl.innerHTML = '<span class="ti-ico">🛠</span><span class="ti-txt"></span>';
                toolBox.appendChild(toolPlanEl);
                toolBox.hidden = false;
              }
              toolPlanEl.querySelector('.ti-txt').textContent = json.title || '正在整理回答';
            } else if (json.phase === 'call') {
              if (toolPlanEl) { toolPlanEl.remove(); toolPlanEl = null; }
              const el = document.createElement('div');
              el.className = 'tool-item running';
              el.innerHTML = '<span class="ti-ico">🛠</span><span class="ti-txt"></span>';
              el.querySelector('.ti-txt').textContent = `调用 ${json.server} · ${json.title || json.tool}`;
              const argStr = json.arguments && Object.keys(json.arguments).length ? JSON.stringify(json.arguments) : '';
              el.title = argStr ? `参数：${argStr}` : '';
              toolBox.appendChild(el);
              toolBox.hidden = false;
              toolItems.push({ el, server: json.server, tool: json.tool });
            } else if (json.phase === 'result') {
              const it = [...toolItems].reverse().find((x) => x.server === json.server && x.tool === json.tool && x.el.classList.contains('running'));
              if (it) {
                it.el.classList.remove('running');
                it.el.classList.add(json.ok ? 'ok' : 'fail');
                it.el.querySelector('.ti-ico').textContent = json.ok ? '✅' : '⚠️';
                if (json.preview) it.el.title = (it.el.title ? it.el.title + '\n\n' : '') + `结果：${json.preview}`;
              } else if (toolPlanEl) {
                // 系统代劳的检索没有对应的 call 条目：这里直接把「整理中」占位收口，
                // 否则界面会一直挂着「正在联网检索」不消失。
                toolPlanEl.classList.remove('running');
                toolPlanEl.classList.add(json.ok ? 'ok' : 'fail');
                toolPlanEl.querySelector('.ti-ico').textContent = json.ok ? '✅' : '⚠️';
                toolPlanEl.querySelector('.ti-txt').textContent = json.ok ? '已联网检索' : '联网检索未获得有效结果';
                if (json.preview) toolPlanEl.title = `结果：${json.preview}`;
              }
            }
          }
          const delta = json.choices?.[0]?.delta;
          // 推理模型：思考过程单独展示（deepseek-r1 / qwen3-think 等会吐 thinking）
          if (delta?.reasoning_content) {
            hadReasoning = true;
            reasonBox.hidden = false;
            reasonText.textContent += delta.reasoning_content;
            reasonText.scrollTop = reasonText.scrollHeight;
            if (first) { thinking.style.display = 'none'; }
          }
          // Agent 决策轨迹：把循环每一步的真实动作（判断→调工具→看结果→作答）
          // 投到同一个「推理过程」盒子。推理模型两者兼有；普通模型（gemma3/qwen2.5）
          // 没有 thinking，靠这条轨迹也能看见 Agent 在想什么。
          if (json.type === 'thought') {
            reasonBox.hidden = false;
            reasonText.textContent += (reasonText.textContent ? '\n' : '') + '› ' + (json.text || '');
            reasonText.scrollTop = reasonText.scrollHeight;
            if (first) { clearTimeout(thinkingTimer); thinking.style.display = 'none'; }
          }
          if (typeof delta?.content === 'string' && delta.content.length) {
            // 首字到达 = 思考过程结束。实时在推理框标题上架一个计时器式标注，
            // 让用户等待时就能看到「想了多久」，不必等回答结束。
            if (!turnFirst) {
              turnFirst = Date.now();
              // 推理框本来就有内容（thinking / 工具轨迹）时才在标题上标耗时，
              // 没内容就不要为了显示耗时凭空弹出一个空推理框。
              const cost = bot.querySelector('.rh-cost');
              if (cost && !reasonBox.hidden && reasonText.textContent.trim()) {
                cost.textContent = ` · 耗时 ${fmtDur(turnFirst - turnT0)}`;
                cost.hidden = false;
              }
            }
            // 开始出正文说明工具阶段已结束：没调工具就把「判断中」提示收掉
            if (toolPlanEl) {
              toolPlanEl.remove();
              toolPlanEl = null;
              if (!toolItems.length && toolBox) toolBox.hidden = true;
            }
            if (first) { clearTimeout(thinkingTimer); thinking.style.display = 'none'; first = false; }
            bubble.textContent += delta.content;
            lastDeltaAt = Date.now(); // 正文在增长：刷新“最后出字”时刻，别被卡流兜底误判
            // 后台流不抢当前会话的滚动位置
            if (view === activeView) chat.scrollTop = chat.scrollHeight;
          }
          // 系统判定「把检索结果抄了一遍」时，用整理好的结论整体重绘答案
          if (json.type === 'answer_replace' && typeof json.text === 'string') {
            bubble.textContent = json.text;
            lastDeltaAt = Date.now(); // 整体替换也算本轮产出了最终正文
            if (view === activeView) chat.scrollTop = chat.scrollHeight;
          }
          // 对话里装完技能：静默刷新技能页数据源，用户切过去就是最新的
          if (json.type === 'skills_updated') {
            lastDeltaAt = Date.now();
            if (typeof refreshSkills === 'function') refreshSkills();
          }
          // 对话里装完 MCP 工具：静默刷新 MCP 服务页
          if (json.type === 'mcp_updated') {
            lastDeltaAt = Date.now();
            if (typeof refreshMcp === 'function') refreshMcp();
          }
          if (json.error) { bubble.textContent += '（' + json.error + '）'; }
        } catch (_) {}
      });
    }
  }

  if (field) {
    // 高度自适应：单行紧凑起步，多行随内容增长，封顶 140px 后内部滚动
    const fitField = () => {
      field.style.height = 'auto';
      field.style.height = Math.min(field.scrollHeight, 140) + 'px';
      placeRewrite();
    };
    field.addEventListener('input', fitField);
    fitField();
    field.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    });
  }
  if (sendBtn) sendBtn.addEventListener('click', () => {
    // 生成中同一个按钮变成「停止」：只停当前会话的流，后台流不受影响
    const ctrl = activeView && activeView.ctrl;
    if (ctrl) {
      ctrl._userStopped = true;
      ctrl.abort();
      return;
    }
    sendMessage();
  });
  // Esc 也能停止，符合桌面端习惯
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeView && activeView.ctrl) {
      activeView.ctrl._userStopped = true;
      activeView.ctrl.abort();
    }
  });

  // 启动时恢复：先渲染历史列表，再打开最近一次会话，保证刷新后对话不丢
  if (chat) {
    // 把 index.html 里的静态欢迎气泡挪进首个会话视图，此后所有会话都走视图缓存
    const initial = createView();
    views.push(initial);
    while (chat.firstChild && chat.firstChild !== initial.el) initial.el.appendChild(chat.firstChild);
    chat.appendChild(initial.el);
    activateView(initial);
    (async () => {
      await loadHistory();
      try {
        const r = await fetch('/api/conv/latest');
        const j = await r.json();
        if (!userTouched && j.conversation && j.conversation.messages && j.conversation.messages.length) {
          await openConversation(j.conversation.id);
        }
      } catch (_) {}
    })();
  }

  // ---- 知识库选择下拉（整个知识库 / 多选文档） ----
  const kbPill = document.getElementById('kb-pill');
  const kbPillText = document.getElementById('kb-pill-text');
  const kbMenu = document.getElementById('kb-menu');

  // 全选判定：选中数量 == 已索引文档数
  function isAllKb() {
    return kbDocsCache.length > 0 && kbSelectedIds.length >= kbDocsCache.length;
  }
  function updateKbPill() {
    const n = kbSelectedIds.length;
    let label;
    if (!n) label = '未启用知识库';
    else if (isAllKb()) label = `整个知识库 · ${kbDocsCache.length} 篇`;
    else if (n === 1) label = (kbDocsCache.find(d => d.id === kbSelectedIds[0]) || {}).name || '1 篇文档';
    else label = `已选 ${n} 篇文档`;
    kbPillText.textContent = label;
    kbPill.title = label;
    kbPill.classList.toggle('on', n > 0);
    // 副标题按实际情况显示：只有真的选了知识库文档才说「基于本地知识库」，否则隐藏，避免误导。
    const sub = document.getElementById('qa-subtitle');
    if (sub) sub.hidden = n === 0;
  }
  // 发给后端的检索范围
  function kbScopePayload() {
    if (!kbSelectedIds.length) return { kbMode: 'off', kbIds: [] };
    if (isAllKb()) return { kbMode: 'all', kbIds: [] };
    return { kbMode: 'pick', kbIds: kbSelectedIds.slice() };
  }

  function mkKbItem({ label, sub, checked, partial, onClick }) {
    const el = document.createElement('div');
    el.className = 'item kb';
    const ck = checked ? ' on' : partial ? ' part' : '';
    el.innerHTML = `<span class="ck${ck}"></span><span class="lb"></span>` + (sub ? `<span class="st"></span>` : '');
    el.querySelector('.lb').textContent = label;
    if (sub) el.querySelector('.st').textContent = sub;
    el.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return el;
  }

  async function loadKbMenu() {
    const res = await fetch('/api/kb/list');
    const { docs } = await res.json();
    kbDocsCache = (docs || []).filter(d => d.status === 'ready');
    // 清掉已被删除的文档，避免幽灵选择
    const alive = new Set(kbDocsCache.map(d => d.id));
    kbSelectedIds = kbSelectedIds.filter(id => alive.has(id));
    // 「整个知识库」模式下，新导入的文档自动纳入范围
    if (kbAllIntent) kbSelectedIds = kbDocsCache.map(d => d.id);
    updateKbPill();
    renderKbMenu();
  }

  function renderKbMenu() {
    const keepScroll = kbMenu.scrollTop;
    kbMenu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'mh kb-mh';
    head.innerHTML = '<span>问答时检索的知识库</span><span class="mh-act">完成</span>';
    head.querySelector('.mh-act').addEventListener('click', (e) => {
      e.stopPropagation();
      hideMenu(kbMenu);
    });
    kbMenu.appendChild(head);

    // 整个知识库：全选 / 全不选
    const all = mkKbItem({
      label: '整个知识库',
      sub: kbDocsCache.length ? `${kbDocsCache.length} 篇` : '暂无文档',
      checked: isAllKb(),
      partial: !isAllKb() && kbSelectedIds.length > 0,
      onClick: () => {
        kbAllIntent = !isAllKb();
        kbSelectedIds = kbAllIntent ? kbDocsCache.map(d => d.id) : [];
        updateKbPill();
        renderKbMenu();
      },
    });
    kbMenu.appendChild(all);

    if (!kbDocsCache.length) {
      const hint = document.createElement('div');
      hint.className = 'item';
      hint.style.cursor = 'default';
      hint.innerHTML = '<span style="color:var(--text-2);font-size:12.5px">暂无已索引文档，到「知识库管理」导入</span>';
      kbMenu.appendChild(hint);
      kbMenu.scrollTop = keepScroll;
      return;
    }

    const sep = document.createElement('div');
    sep.className = 'kb-sep';
    kbMenu.appendChild(sep);

    kbDocsCache.forEach(d => {
      const on = kbSelectedIds.includes(d.id);
      kbMenu.appendChild(mkKbItem({
        label: d.name,
        sub: (d.type || '').toUpperCase(),
        checked: on,
        onClick: () => {
          kbAllIntent = false;
          kbSelectedIds = on
            ? kbSelectedIds.filter(x => x !== d.id)
            : [...kbSelectedIds, d.id];
          updateKbPill();
          renderKbMenu();
        },
      }));
    });
    kbMenu.scrollTop = keepScroll;
  }

  function mkItem(label, active, st, tagHtml) {
    const el = document.createElement('div');
    el.className = 'item' + (active ? ' active' : '');
    // tagHtml：可选的能力标签（如工具调用/文本协议），与 st 一起靠右分组
    const right = (tagHtml || st)
      ? `<span class="ir">${tagHtml || ''}${st ? `<span class="st">${escHtml(st)}</span>` : ''}</span>`
      : '';
    el.innerHTML = `<span>${escHtml(label)}</span>` + right;
    return el;
  }
  kbPill.addEventListener('click', e => {
    e.stopPropagation();
    if (kbMenu.hidden) { loadKbMenu(); kbMenu.hidden = false; }
    else hideMenu(kbMenu);
  });
  document.addEventListener('click', () => hideMenu(kbMenu));

  // ---- 联网搜索开关（与系统设置里「允许联网搜索」同一个落盘配置） ----
  const webPill = document.getElementById('web-pill');
  const webPillText = document.getElementById('web-pill-text');
  let webEnabled = false;
  let webBlocked = false;   // 离线优先时联网被强制阻断
  let webBusy = false;

  function renderWebPill() {
    if (!webPill) return;
    webPill.classList.toggle('on', webEnabled && !webBlocked);
    webPill.classList.toggle('off', !webEnabled || webBlocked);
    webPillText.textContent = webBlocked
      ? '离线优先'
      : webEnabled
      ? '联网中'
      : '联网关闭';
    webPill.title = webBlocked
      ? '已开启「离线优先」，联网搜索被禁用（到系统设置关闭离线优先后可用）'
      : webEnabled
      ? '联网已开启：回答会检索互联网并标注网页来源，点击关闭'
      : '联网已关闭：回答仅基于本地知识库，点击开启联网搜索';
  }

  async function syncWebState() {
    try {
      const c = await (await fetch('/api/config')).json();
      const eff = c.effective || {};
      webEnabled = !!eff.webEnabled;
      webBlocked = !!eff.webBlocked;
      renderWebPill();
    } catch (_) {}
  }

  if (webPill) {
    webPill.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (webBusy) return;
      if (webBlocked) {
        webPill.title = '已开启「离线优先」，联网搜索被禁用（到系统设置关闭离线优先后可用）';
        return;
      }
      const want = !webEnabled;
      webBusy = true;
      webPill.style.opacity = '0.6';
      try {
        const r = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ web: { enabled: want } }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        const eff = j.effective || {};
        webEnabled = !!eff.webEnabled;
        webBlocked = !!eff.webBlocked;
        renderWebPill();
      } catch (err) {
        webPill.title = '切换失败：' + err.message;
      } finally {
        webBusy = false;
        webPill.style.opacity = '';
      }
    });
  }
  syncWebState();

  // ---- 模型选择下拉（动态创建） ----
  const modelPill = document.getElementById('model-pill');
  const modelPillText = document.getElementById('model-pill-text');
  const modelMenu = document.createElement('div');
  modelMenu.className = 'kb-menu';
  modelMenu.id = 'model-menu';
  modelMenu.hidden = true;
  modelPill.parentElement.appendChild(modelMenu);
  async function loadModelMenu() {
    modelMenu.innerHTML = '';
    // 「自动」放在最前：本地优先、云端兜底，是大多数人不折腾时的最佳默认
    const autoIt = mkItem('自动选择', !selectedModelRef, '本地优先');
    autoIt.onclick = () => applyModelRef('');
    modelMenu.appendChild(autoIt);

    if (modelCatalog.ollamaUp && (modelCatalog.chatModels || []).length) {
      const h = document.createElement('div');
      h.className = 'mh';
      h.textContent = '本地模型';
      modelMenu.appendChild(h);
      modelCatalog.chatModels.forEach((m) => {
        const ref = 'local:' + m.id;
        // 工具能力小标签：原生接口 / 文本协议
        const toolTag = m.toolMode === 'native'
          ? '<span class="mitag native" title="该模型自带原生工具接口（tools）；问答默认走文本协议驱动，也可切到原生工具通道。">工具调用</span>'
          : '<span class="mitag text" title="该模型不支持原生工具接口；灵犀用文本指令驱动其调工具，无需更换模型。">文本协议</span>';
        // 0.7.3 编码能力标签：如实说明能否胜任编码，避免选了小模型做项目
        const cod = m.coding || {};
        const codLevel = cod.level || 'weak';
        const codTag = `<span class="mitag coding ${codLevel}" title="${escHtml(cod.reason || '编码能力未知')}">${escHtml(cod.label || '编码能力未知')}</span>`;
        const it = mkItem(m.label, ref === selectedModelRef, m.paramSize || '', codTag + toolTag);
        it.onclick = () => applyModelRef(ref, cod);
        modelMenu.appendChild(it);
      });
    } else {
      const h = document.createElement('div');
      h.className = 'mh';
      h.textContent = '本地模型 · 未检测到 Ollama';
      modelMenu.appendChild(h);
    }

    // 云端模型：即使没配也要显示这一段，否则用户不知道「这里还能选云端」
    const ch = document.createElement('div');
    ch.className = 'mh';
    ch.textContent = '云端模型';
    modelMenu.appendChild(ch);
    const clouds = modelCatalog.cloudModels || [];
    if (!clouds.length) {
      const empty = document.createElement('div');
      empty.className = 'item';
      empty.style.cursor = 'default';
      empty.textContent = '尚未配置，去「模型管理」添加';
      modelMenu.appendChild(empty);
    }
    clouds.forEach((p) => {
      const ref = 'cloud:' + p.id;
      // 不可用的条目仍然列出来（用户得知道自己配过什么），但标注原因并禁止点击
      const st = p.usable ? p.model || '云端' : !p.hasKey ? '缺 Key' : !p.enabled ? '已停用' : '未启用';
      const cod = p.coding || {};
      const codTag = `<span class="mitag coding ${cod.level || 'strong'}" title="${escHtml(cod.reason || '云端模型通常具备完整编码能力')}">${escHtml(cod.label || '擅长编码')}</span>`;
      const it = mkItem(p.name || p.model || '云端模型', ref === selectedModelRef, st, codTag);
      if (!p.usable) {
        it.style.opacity = '.55';
        it.onclick = () => {
          hideMenu(modelMenu);
          const why = !p.hasKey
            ? '这条配置还没有可用的 API Key'
            : !p.enabled
              ? '这条配置已停用'
              : '云端总开关未打开';
          alert(`「${p.name || p.model}」暂时用不了：${why}。\n到「模型管理」补全后即可选择。`);
        };
      } else {
        it.onclick = () => applyModelRef(ref, cod);
      }
      modelMenu.appendChild(it);
    });
  }

  // 记住选择：写配置（下次打开还是它），并立刻更新顶部标签
  // coding：该模型的编码能力档位（0.7.3），选中「编码较弱」时给出可一键切换的推荐
  async function applyModelRef(ref, coding) {
    hideMenu(modelMenu);
    try {
      const r = await fetch('/api/models/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'chat', ref }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || '设置失败');
      selectedModelRef = j.ref || '';
      paintModelPill();
      // 文档生成页的下拉也跟着刷新，避免两处显示不一致
      syncDocModelSelect();
      // 0.7.3：选中编码能力较弱的模型时，明确提示并推荐一个擅长编码的模型
      if (coding && (coding.level === 'weak' || coding.level === 'none')) {
        const rec = modelCatalog.codingRecommend;
        const modelName = (coding.label && ref.startsWith('local:')) ? ref.slice(6) : '该模型';
        if (rec && rec.ref !== ref) {
          toastAction(
            `${modelName}编码能力较弱，做项目可能答非所问`,
            `改用 ${rec.label}`,
            () => applyModelRef(rec.ref, null)
          );
        } else {
          toast(`${modelName}编码能力较弱，做项目建议换用更大的模型`);
        }
      }
    } catch (e) {
      alert('切换模型失败：' + e.message);
    }
  }

  // 顶部标签文案：本地显示模型名、云端显示条目名，自动显示实际会用的本地默认模型
  function paintModelPill() {
    // 快速模式开启（且当前不是云端模型）时，本地问答实际走小模型，标签如实说明
    if (fastModeOn && !selectedModelRef.startsWith('cloud:')) {
      modelPillText.textContent = '⚡ 快速模式';
      modelPill.setAttribute('title', '快速模式：本地问答当前使用轻量小模型，明显更快（不影响云端与文档生成）');
      return;
    }
    if (selectedModelRef.startsWith('cloud:')) {
      const p = (modelCatalog.cloudModels || []).find((x) => 'cloud:' + x.id === selectedModelRef);
      // 选中的条目后来被停用/删 Key 时，标签要如实说「不可用」，否则用户以为云端还在答
      modelPillText.textContent = p ? (p.name || p.model) + (p.usable ? '' : '（不可用）') : '云端模型';
      modelPill.setAttribute('title', p
        ? `云端 · ${p.name || p.model}${p.usable ? ` · ${p.model}` : ' · 当前不可用（缺 Key 或已停用），会回退本地'}`
        : '云端模型');
      selectedModel = null;
      return;
    }
    if (selectedModelRef.startsWith('local:')) {
      selectedModel = selectedModelRef.slice(6);
      modelPillText.textContent = selectedModel;
      modelPill.setAttribute('title', `本地 · ${selectedModel}`);
      return;
    }
    // 自动：本地有模型就用默认那个（这是后端实际会挑的），否则说明云端/检索兜底
    const local = modelCatalog.defaultModel || (modelCatalog.chatModels && modelCatalog.chatModels[0] && modelCatalog.chatModels[0].id);
    selectedModel = local || null;
    if (local) modelPillText.textContent = local;
    else if ((modelCatalog.cloudModels || []).some((p) => p.usable)) modelPillText.textContent = '自动（云端）';
    else modelPillText.textContent = '无可用模型';
    // 自动模式下标签显示的是「实际会用谁」，靠 title 说明这是自动挑选的结果，避免与下拉里的「自动」看起来矛盾
    modelPill.setAttribute('title', local
      ? `自动选择 · 当前优先使用本地 ${local}`
      : ((modelCatalog.cloudModels || []).some((p) => p.usable) ? '自动选择 · 本地无可用模型，走云端' : '没有可用的对话模型'));
  }

  async function initModels() {
    try {
      const j = await (await fetch('/api/models')).json();
      modelCatalog = j;
      selectedModelRef = j.chatModel || '';
      // 快速模式初始状态：来自配置（/api/models 已透传 fastMode）
      fastModeOn = !!j.fastMode;
      paintFastPill();
      // 配置里的选择指向已删除的条目时，回落自动，避免标签显示一个不存在的模型
      if (selectedModelRef.startsWith('cloud:') && !(j.cloudModels || []).some((p) => 'cloud:' + p.id === selectedModelRef)) {
        selectedModelRef = '';
      }
      if (selectedModelRef.startsWith('local:') && !(j.chatModels || []).some((m) => m.id === selectedModelRef.slice(6))) {
        selectedModelRef = '';
      }
      paintModelPill();
      syncDocModelSelect(j);
    } catch (_) {
      // 仅当确实还没拿到任何模型清单时才把标签改成「不可用」，否则保留上一次成功的列表与选择
      if (!modelCatalog || !modelCatalog.chatModels || !modelCatalog.chatModels.length) {
        modelPillText.textContent = '模型不可用';
      }
    }
  }
  initModels();
  modelPill.addEventListener('click', async (e) => {
    e.stopPropagation();
    // 每次打开都重新拉一次最新模型清单（Ollama 可能刚启动完），避免下拉停留在过期的空列表
    if (modelMenu.hidden) { await initModels(); loadModelMenu(); modelMenu.hidden = false; }
    else hideMenu(modelMenu);
  });
  document.addEventListener('click', () => hideMenu(modelMenu));
  function hideMenu(m) { if (m) m.hidden = true; }

  // ---- 快速模式开关（顶部「⚡ 快速」） ----
  // 开启后本地问答强制走轻量小模型（后端 agent-chat 注入），CPU / 内存紧张时明显更快。
  // 不影响云端模型与文档生成。状态持久化到 config.fastMode。
  const fastPill = document.getElementById('fast-pill');
  const fastPillText = document.getElementById('fast-pill-text');
  function paintFastPill() {
    if (!fastPill) return;
    fastPill.classList.toggle('on', fastModeOn);
    fastPillText.textContent = fastModeOn ? '快速开' : '快速关';
    fastPill.setAttribute('title', fastModeOn
      ? '快速模式：本地问答已切换为轻量小模型，明显更快（不影响云端与文档生成）。点击关闭。'
      : '快速模式：本地问答改用轻量小模型，在内存紧张/纯 CPU 的机器上明显更快。点击开启。');
  }
  if (fastPill) {
    fastPill.addEventListener('click', async () => {
      const next = !fastModeOn;
      try {
        const r = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fastMode: next }),
        });
        if (!r.ok) throw new Error('保存失败');
        fastModeOn = next;
        paintFastPill();
        paintModelPill(); // 刷新顶部模型标签：快速模式开启时显示「⚡ 快速模式」
        toast(next ? '已开启快速模式（本地小模型）' : '已关闭快速模式');
      } catch (e) {
        alert('切换快速模式失败：' + e.message);
      }
    });
  }

  // ============ 4. 知识库管理（真实上传/索引/检索/删除） ============
  const kbTbody = document.getElementById('kb-tbody');
  const kbFile = document.getElementById('kb-file');
  const kbImportBtn = document.getElementById('kb-import-btn');
  if (kbImportBtn) kbImportBtn.addEventListener('click', () => kbFile.click());
  if (kbFile) kbFile.addEventListener('change', async () => {
    const files = Array.from(kbFile.files || []);
    if (!files.length) return;
    const origHTML = kbImportBtn.innerHTML;
    const fails = [];
    const uploadedIds = [];
    kbImportBtn.disabled = true;
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        kbImportBtn.innerHTML = `<span class="spin"></span> 解析中 ${i + 1}/${files.length}`;
        const fd = new FormData();
        fd.append('file', f);
        // 当前停在某个分组页签下时，新导入的文档直接归入该组
        if (kbFilter !== 'all' && kbFilter !== 'none') fd.append('groupId', kbFilter);
        try {
          const r = await fetch('/api/kb/upload', { method: 'POST', body: fd });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) fails.push(`${f.name}：${d.error || '上传失败'}`);
          else if (d.id) uploadedIds.push(d.id);
        } catch (e) {
          fails.push(`${f.name}：${e.message}`);
        }
        await refreshKb(); // 实时反映排队/处理中状态
      }
      // 异步入库：轮询直到全部进入终态（已索引 / 失败）
      await waitForIngest(uploadedIds);
    } finally {
      kbImportBtn.innerHTML = origHTML;
      kbImportBtn.disabled = false;
      kbFile.value = '';
    }
    // 汇总失败文档（状态机 failed）
    const docMap = new Map(kbAllDocs.map((d) => [d.id, d]));
    for (const id of uploadedIds) {
      const d = docMap.get(id);
      if (d && d.status === 'failed') fails.push(`${d.name}：${d.error || '索引失败'}`);
    }
    if (fails.length) alert('以下文件未能建立索引：\n\n' + fails.join('\n'));
  });

  // ---------- 导入本地文件夹（批量） ----------
  // 只导入用户选中的这一层文件，不递归同步、不记录目录路径——与「导入文档」共用同一套入库队列。
  const kbFolderBtn = document.getElementById('kb-folder-btn');
  const kbFolderFile = document.getElementById('kb-folder-file');
  if (kbFolderBtn) kbFolderBtn.addEventListener('click', () => kbFolderFile?.click());
  if (kbFolderFile) kbFolderFile.addEventListener('change', async () => {
    const all = Array.from(kbFolderFile.files || []);
    if (!all.length) return;
    const origHTML = kbFolderBtn.innerHTML;
    kbFolderBtn.disabled = true;
    kbFolderBtn.innerHTML = `<span class="spin"></span> 提交中…`;
    try {
      const fd = new FormData();
      // webkitRelativePath 里的首段是文件夹名，用它做前端展示分组提示
      for (const f of all) fd.append('files', f, f.name);
      if (kbFilter !== 'all' && kbFilter !== 'none') fd.append('groupId', kbFilter);
      const r = await fetch('/api/kb/upload-batch', { method: 'POST', body: fd });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '批量导入失败');
      const ids = (d.docs || []).map((x) => x.id);
      if (ids.length) await waitForIngest(ids);
      await refreshKb();
      const parts = [`已提交 ${d.accepted || 0} 个文件`];
      if (d.skipped && d.skipped.length) parts.push(`${d.skipped.length} 个已跳过（隐藏/类型不支持/超大）`);
      toast(parts.join('，') + '。');
    } catch (e) {
      toast('文件夹导入失败：' + e.message);
    } finally {
      kbFolderBtn.innerHTML = origHTML;
      kbFolderBtn.disabled = false;
      kbFolderFile.value = '';
    }
  });

  // ---------- URL 导入 ----------
  const kbUrlBtn = document.getElementById('kb-url-btn');
  const urlModal = document.getElementById('url-modal');
  const urlInput = document.getElementById('url-input');
  const urlGo = document.getElementById('url-go');
  const urlStatus = document.getElementById('url-status');

  function closeUrlModal() {
    if (!urlModal) return;
    urlModal.hidden = true;
    if (urlStatus) { urlStatus.textContent = ''; urlStatus.className = 'cloud-status'; }
    if (urlGo) { urlGo.disabled = false; urlGo.textContent = '导入'; }
  }

  if (kbUrlBtn && urlModal) {
    kbUrlBtn.addEventListener('click', () => {
      urlModal.hidden = false;
      if (urlInput) { urlInput.value = ''; setTimeout(() => urlInput.focus(), 30); }
    });
    document.getElementById('url-close')?.addEventListener('click', closeUrlModal);
    urlModal.addEventListener('click', (e) => { if (e.target === urlModal) closeUrlModal(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !urlModal.hidden) closeUrlModal();
    });
    if (urlInput) {
      urlInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && urlGo && !urlGo.disabled) urlGo.click();
      });
    }
  }

  async function importUrl() {
    if (!urlInput || !urlGo || !urlStatus) return;
    const url = urlInput.value.trim();
    if (!url) {
      urlStatus.textContent = '请填写网页地址';
      urlStatus.className = 'cloud-status err';
      urlInput.focus();
      return;
    }
    const origText = urlGo.textContent;
    urlGo.disabled = true;
    urlGo.innerHTML = '<span class="spin"></span> 抓取中';
    urlStatus.textContent = '正在抓取网页正文…（长文可能需要几秒）';
    urlStatus.className = 'cloud-status';
    let doc = null;
    try {
      const r = await fetch('/api/kb/import-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 停在某分组页签时，抓进来的网页直接归入该组
        body: JSON.stringify({
          url,
          groupId: kbFilter !== 'all' && kbFilter !== 'none' ? kbFilter : null,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '导入失败');
      doc = d;
    } catch (e) {
      urlStatus.textContent = e.message;
      urlStatus.className = 'cloud-status err';
      urlGo.disabled = false;
      urlGo.textContent = origText;
      return;
    }
    closeUrlModal();
    toast(`已抓取「${doc.name.replace(/\.md$/i, '')}」，正在建立索引…`);
    await refreshKb();
    await waitForIngest([doc.id]);
    const d = kbAllDocs.find((x) => x.id === doc.id);
    if (!d) return;
    if (d.status === 'failed') alert(`「${d.name}」索引失败：\n\n${d.error || '未知原因'}`);
    else toast(`已加入知识库：${d.name.replace(/\.md$/i, '')}（${d.chunkCount || 0} 个片段）`);
  }
  if (urlGo) urlGo.addEventListener('click', importUrl);

  // ---------- 分组 ----------
  const kbTabs = document.getElementById('kb-tabs');
  let kbGroups = [];        // [{id,name,count}]
  let kbUngrouped = 0;
  let kbAllDocs = [];       // 知识库页的全量文档（含索引失败的）
  let kbFilter = 'all';     // 'all' | 'none' | 分组 id
  let kbCreating = false;   // 正在新建分组（页签栏显示输入框）
  let kbRenamingId = null;  // 正在重命名的分组 id
  let kbEditing = false;    // 输入框提交防重入

  function groupName(id) {
    const g = kbGroups.find((x) => x.id === id);
    return g ? g.name : '';
  }

  function renderKbTabs() {
    let html = `<button class="kb-tab${kbFilter === 'all' ? ' active' : ''}" data-gid="all">全部<span class="cnt">${kbAllDocs.length}</span></button>`;

    kbGroups.forEach((g) => {
      if (kbRenamingId === g.id) {
        html += `<span class="kb-tab editing" data-gid="${g.id}">
          <input class="kb-tab-in" data-rid="${g.id}" value="${escHtml(g.name)}" maxlength="20" />
        </span>`;
      } else {
        html += `<button class="kb-tab${kbFilter === g.id ? ' active' : ''}" data-gid="${g.id}" title="双击重命名，悬停右侧 × 可删除">
          <span class="tn">${escHtml(g.name)}</span><span class="cnt">${g.count}</span>
          <span class="gd" data-gdel="${g.id}" title="删除分组">×</span>
        </button>`;
      }
    });

    if (kbUngrouped > 0) {
      html += `<button class="kb-tab${kbFilter === 'none' ? ' active' : ''}" data-gid="none">未分组<span class="cnt">${kbUngrouped}</span></button>`;
    }

    if (kbCreating) {
      html += `<span class="kb-tab editing"><input class="kb-tab-in" id="kb-newgroup-in" placeholder="分组名称" maxlength="20" /></span>`;
    } else {
      html += `<button class="kb-tab" id="kb-add-group"><span class="add">+</span>新建分组</button>`;
    }

    kbTabs.innerHTML = html;
    const inp = kbTabs.querySelector('.kb-tab-in');
    if (inp) {
      inp.focus();
      if (inp.dataset.rid) inp.select();
    }
  }

  kbTabs.addEventListener('click', (e) => {
    const del = e.target.closest('[data-gdel]');
    if (del) {
      e.stopPropagation();
      deleteGroup(del.dataset.gdel);
      return;
    }
    if (e.target.closest('#kb-add-group')) {
      kbCreating = true;
      kbRenamingId = null;
      renderKbTabs();
      return;
    }
    const tab = e.target.closest('[data-gid]');
    if (tab && !tab.classList.contains('editing')) {
      kbFilter = tab.dataset.gid;
      renderKbTabs();
      renderKbRows();
    }
  });

  kbTabs.addEventListener('dblclick', (e) => {
    const tab = e.target.closest('[data-gid]');
    if (!tab) return;
    const gid = tab.dataset.gid;
    if (gid === 'all' || gid === 'none') return;
    kbRenamingId = gid;
    kbCreating = false;
    renderKbTabs();
  });

  function commitTabEdit(inp) {
    if (kbEditing || !inp || !inp.isConnected) return;
    const val = inp.value.trim();
    const rid = inp.dataset.rid || null;
    kbEditing = true;
    const done = () => setTimeout(() => { kbEditing = false; }, 0);
    if (rid) {
      const old = groupName(rid);
      kbRenamingId = null;
      if (val && val !== old) { patchGroup(rid, val).then(done, done); }
      else { renderKbTabs(); done(); }
    } else {
      kbCreating = false;
      if (val) { createGroup(val).then(done, done); }
      else { renderKbTabs(); done(); }
    }
  }

  kbTabs.addEventListener('keydown', (e) => {
    const inp = e.target.closest('.kb-tab-in');
    if (!inp) return;
    if (e.key === 'Enter') { e.preventDefault(); commitTabEdit(inp); }
    else if (e.key === 'Escape') {
      e.preventDefault();
      kbEditing = true;
      kbCreating = false;
      kbRenamingId = null;
      renderKbTabs();
      setTimeout(() => { kbEditing = false; }, 0);
    }
  });

  kbTabs.addEventListener('focusout', (e) => {
    const inp = e.target.closest('.kb-tab-in');
    if (!inp) return;
    // 交给下一个 tick：Enter 提交会移除输入框，此时不再重复提交
    setTimeout(() => commitTabEdit(inp), 0);
  });

  async function createGroup(name) {
    try {
      const r = await fetch('/api/kb/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '创建分组失败');
      kbFilter = d.id;
      await refreshKb();
    } catch (err) {
      alert(err.message);
      kbCreating = false;
      renderKbTabs();
    }
  }

  async function patchGroup(id, name) {
    try {
      const r = await fetch('/api/kb/groups/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!r.ok) throw new Error((await r.json()).error || '重命名失败');
      await refreshKb();
    } catch (err) {
      alert(err.message);
      renderKbTabs();
    }
  }

  async function deleteGroup(id) {
    const g = kbGroups.find((x) => x.id === id);
    if (!g) return;
    const msg = g.count
      ? `删除分组「${g.name}」？\n\n组内 ${g.count} 篇文档不会被删除，会退回「未分组」。`
      : `删除分组「${g.name}」？`;
    if (!confirm(msg)) return;
    try {
      const r = await fetch('/api/kb/groups/' + id, { method: 'DELETE' });
      if (!r.ok) throw new Error((await r.json()).error || '删除失败');
      if (kbFilter === id) kbFilter = 'all';
      await refreshKb();
    } catch (err) {
      alert(err.message);
    }
  }

  // ---------- 文档移动到分组 ----------
  let gmMenu = null;
  function closeGmMenu() {
    if (gmMenu) { gmMenu.remove(); gmMenu = null; }
  }
  function openGmMenu(anchor, doc) {
    closeGmMenu();
    if (!kbGroups.length) {
      alert('还没有分组。先在页签栏点「+ 新建分组」，再回来归类文档。');
      return;
    }
    const el = document.createElement('div');
    el.className = 'gmenu';
    el.innerHTML = '<div class="gm-h">移动到分组</div>'
      + `<div class="gm-item${doc.groupId ? '' : ' on'}" data-g=""><span>未分组</span></div>`
      + kbGroups.map((g) => `<div class="gm-item${doc.groupId === g.id ? ' on' : ''}" data-g="${g.id}">`
        + `<span>${escHtml(g.name)}</span><span class="gm-c">${g.count}</span></div>`).join('');
    document.body.appendChild(el);
    gmMenu = el;
    const b = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = Math.min(b.left, window.innerWidth - w - 12);
    let top = b.bottom + 6;
    if (top + h > window.innerHeight - 12) top = Math.max(12, b.top - h - 6);
    el.style.left = Math.max(12, left) + 'px';
    el.style.top = top + 'px';
    el.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const it = ev.target.closest('.gm-item');
      if (!it) return;
      const gid = it.dataset.g || null;
      closeGmMenu();
      if ((doc.groupId || null) === gid) return;
      try {
        const r = await fetch('/api/kb/' + doc.id + '/group', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groupId: gid }),
        });
        if (!r.ok) throw new Error((await r.json()).error || '移动失败');
        await refreshKb();
      } catch (err) {
        alert(err.message);
      }
    });
  }
  document.addEventListener('click', (e) => {
    if (gmMenu && !gmMenu.contains(e.target)) closeGmMenu();
  });

  async function refreshKb() {
    let data = null;
    try {
      const res = await fetch('/api/kb/list');
      data = await res.json();
    } catch (_) {
      return;
    }
    kbAllDocs = data.docs || [];
    kbGroups = data.groups || [];
    kbUngrouped = data.ungrouped || 0;
    // 当前筛选的分组已被删除 / 已空，回退到「全部」
    if (kbFilter !== 'all' && kbFilter !== 'none' && !kbGroups.some((g) => g.id === kbFilter)) kbFilter = 'all';
    if (kbFilter === 'none' && !kbUngrouped) kbFilter = 'all';
    renderKbTabs();
    renderKbRows();
  }

  // 轮询直到指定文档全部进入终态（ready/failed），让异步入库在 UI 上走完
  async function waitForIngest(ids) {
    if (!ids || !ids.length) return;
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      await refreshKb();
      const docs = kbAllDocs.filter((d) => ids.includes(d.id));
      if (docs.length === ids.length && docs.every((d) => d.status === 'ready' || d.status === 'failed')) return;
      await new Promise((r) => setTimeout(r, 1500));
    }
    await refreshKb();
  }

  function renderKbRows() {
    const list = kbAllDocs.filter((d) => {
      if (kbFilter === 'all') return true;
      if (kbFilter === 'none') return !d.groupId;
      return d.groupId === kbFilter;
    });

    kbTbody.innerHTML = '';
    if (!kbAllDocs.length) {
      kbTbody.innerHTML = '<div class="empty-hint">暂无文档。点右上角「导入文档」可上传 PDF / Word / Excel / PPT / TXT / Markdown，或用「URL 导入」直接抓网页正文；系统会自动提取正文并建立向量索引。</div>';
      return;
    }
    if (!list.length) {
      const g = groupName(kbFilter);
      kbTbody.innerHTML = g
        ? `<div class="empty-hint">「${escHtml(g)}」分组下还没有文档。在任意文档的「分组」列点一下即可移到这里；也可以先切到本组再「导入文档」，新文档会自动归入。</div>`
        : '<div class="empty-hint">这里还没有文档。</div>';
      return;
    }
    list.forEach((d) => kbTbody.appendChild(renderRow(d)));
  }

  function renderRow(d) {
    const row = document.createElement('div');
    row.className = 'trow';
    const stMap = {
      pending: '<span class="status ing">排队中</span>',
      processing: '<span class="status ing"><span class="spin"></span>索引中</span>',
      ready: '<span class="status ok"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>已索引</span>',
      failed: '<span class="status fail"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 6 6 18M6 6l12 12"/></svg>索引失败</span>',
    };
    const status = stMap[d.status] || `<span class="status">${d.status}</span>`;
    const ext = (d.type || 'file').toUpperCase();
    const actions = d.status === 'processing'
      ? '<span class="a" style="opacity:.4">重新索引</span><span class="a danger" data-del>删除</span>'
      : `<span class="a" data-reindex>重新索引</span><span class="a danger" data-del>删除</span>`;
    const gName = groupName(d.groupId);
    row.innerHTML = `
      <div><div class="fname"><span class="ficon ${ext.toLowerCase()}">${ext.slice(0,3)}</span><span class="fname-text"></span></div></div>
      <div><span class="ftype">${ext}</span></div>
      <div><button class="gchip${gName ? '' : ' none'}" type="button"><span class="gchip-t"></span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg></button></div>
      <div><span class="chunks">${(d.chunkCount || 0).toLocaleString()}</span></div>
      <div>${status}</div>
      <div><div class="row-actions">${actions}</div></div>`;
    const chip = row.querySelector('.gchip');
    chip.querySelector('.gchip-t').textContent = gName || '未分组';
    chip.title = gName ? `分组：${gName}（点击调整）` : '未分组（点击归入分组）';
    chip.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openGmMenu(chip, d);
    });
    row.querySelector('.fname-text').textContent = d.name;
    row.querySelector('.fname-text').title = d.name;
    // 提取信息（页数 / 字数）挂在类型列上，失败原因挂在状态上
    const ex = d.extract || {};
    const info = [
      ex.pages ? `${ex.pages} 页` : '',
      ex.slides ? `${ex.slides} 页幻灯片` : '',
      ex.sheets ? `${ex.sheets} 个工作表` : '',
      ex.chars ? `${ex.chars.toLocaleString()} 字` : '',
      ex.truncated ? '（超长已截断）' : '',
    ].filter(Boolean).join(' · ');
    if (info) row.querySelector('.ftype').title = info;
    if (d.error) {
      const s = row.querySelector('.status');
      if (s) { s.title = d.error; s.style.cursor = 'help'; }
    }
    const del = row.querySelector('[data-del]');
    if (del) del.addEventListener('click', async () => {
      if (!confirm('确定删除「' + d.name + '」？')) return;
      await fetch('/api/kb/' + d.id, { method: 'DELETE' });
      refreshKb();
    });
    const re = row.querySelector('[data-reindex]');
    if (re) re.addEventListener('click', async () => {
      await fetch('/api/kb/' + d.id + '/reindex', { method: 'POST' });
      refreshKb();
    });
    return row;
  }

  // ============ 5. 系统设置（开关真实落盘 + 真实数据 / 备份 / 自检） ============
  const setOffline = document.getElementById('set-offline');
  const setRerank = document.getElementById('set-rerank');
  const setSmartSkip = document.getElementById('set-smartskip');
  const setToolsAuto = document.getElementById('set-toolsauto');
  const setAnswerReuse = document.getElementById('set-answerreuse');
  const setReuseCross = document.getElementById('set-reuse-cross');
  // 内容安全：三个开关 + 白名单 + 本机拦截记录
  const setSafetyEnabled = document.getElementById('set-safety-enabled');
  const setSafetyInput = document.getElementById('set-safety-input');
  const setSafetyOutput = document.getElementById('set-safety-output');
  const setSafetyWl = document.getElementById('set-safety-whitelist');
  const setSafetyWlSave = document.getElementById('set-safety-wl-save');
  const setSafetyLogCount = document.getElementById('set-safety-log-count');
  const setSafetyLogBtn = document.getElementById('set-safety-log-btn');
  const setSafetyLogList = document.getElementById('set-safety-log-list');
  const setSafetyMsg = document.getElementById('set-safety-msg');
  const setWeb = document.getElementById('set-web');
  const setRowWeb = document.getElementById('set-row-web');
  const thinkingPicks = Array.from(document.querySelectorAll('[data-thinking-opt]'));
  const setModeMsg = document.getElementById('set-mode-msg');
  const setDataMsg = document.getElementById('set-data-msg');
  const setDiag = document.getElementById('set-diag');
  // 知识库检索参数（chunk_size / overlap / top_k）
  const setRagChunk = document.getElementById('set-rag-chunk');
  const setRagOverlap = document.getElementById('set-rag-overlap');
  const setRagTopK = document.getElementById('set-rag-topk');
  const setRagMsg = document.getElementById('set-rag-msg');
  // 窗口与退出
  const setCloseSeg = document.getElementById('set-close-seg');
  const setCloseBtns = Array.from(document.querySelectorAll('#set-close-seg .seg-btn'));
  const setCloseSub = document.getElementById('set-close-sub');
  const setCloseMsg = document.getElementById('set-close-msg');
  const setFloaty = document.getElementById('set-floaty');

  // 关闭主窗口时：收进托盘 / 直接退出（三选项里的一个，用分段控件选择，落盘后才切换视觉）
  setCloseBtns.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const val = btn.dataset.closeAction === 'quit' ? 'quit' : 'tray';
      setCloseBtns.forEach((b) => {
        const on = b === btn;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      try {
        const r = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ closeAction: val }),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        applySettingState(j);
        const eff = j.effective || {};
        setMsg(setCloseMsg, `已设为「${eff.closeAction === 'quit' ? '直接退出应用' : '收进托盘继续运行'}」`, 'ok');
      } catch (e) {
        btn.classList.remove('active');
        setMsg(setCloseMsg, '保存失败：' + e.message, 'err');
      }
    });
  });
  const setRagSave = document.getElementById('set-rag-save');
  const setRagRebuild = document.getElementById('set-rag-rebuild');

  function setMsg(el, text, kind) {
    if (!el) return;
    el.textContent = text || '';
    el.className = 'set-msg' + (kind ? ' ' + kind : '');
  }

  // —— 外观主题：三选一 + 浅色时段 ——
  const themePicks = Array.from(document.querySelectorAll('[data-theme-opt]'));
  const themeQuick = document.getElementById('theme-quick');
  const themeSub = document.getElementById('set-theme-sub');
  const themeTimeRow = document.getElementById('set-row-theme-time');
  const themeStartIn = document.getElementById('set-theme-start');
  const themeEndIn = document.getElementById('set-theme-end');
  const themeMsg = document.getElementById('set-theme-msg');

  const THEME_DESC = {
    light: '浅色：内容区与侧边栏都使用浅色',
    dark: '深色：整窗转暗，侧边栏更深一档，夜间更省眼',
    auto: '跟随时间：按时段自动切换',
  };

  function renderThemeUI() {
    themePicks.forEach((b) => {
      const on = b.dataset.themeOpt === themeMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    if (themeTimeRow) themeTimeRow.hidden = themeMode !== 'auto';
    // 正在编辑时不回填，避免把用户刚选的时间覆盖掉
    if (themeStartIn && document.activeElement !== themeStartIn) themeStartIn.value = themeLightStart;
    if (themeEndIn && document.activeElement !== themeEndIn) themeEndIn.value = themeLightEnd;
    if (themeSub) {
      if (themeMode === 'auto') {
        const now = resolveTheme(themeMode, themeLightStart, themeLightEnd);
        themeSub.textContent = `${themeLightStart}–${themeLightEnd} 用浅色，其余时间深色（当前：${THEME_NAME[now]}）`;
      } else {
        themeSub.textContent = THEME_DESC[themeMode];
      }
    }
    // 标题栏快捷键图标：显示「点了会切到」的那个主题（当前深色→显示太阳，浅色→显示月亮）
    if (themeQuick) {
      const nowTheme = document.documentElement.dataset.theme || 'light';
      themeQuick.classList.toggle('show-sun', nowTheme === 'dark');
      themeQuick.classList.toggle('show-moon', nowTheme !== 'dark');
      themeQuick.title = `切换到${nowTheme === 'dark' ? '浅色' : '深色'}主题`;
    }
  }

  async function saveTheme(patch, okText) {
    try {
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const eff = j.effective || {};
      // 以服务端规范化后的值为准（例如时间 "7:5" 会被补成 "07:05"）
      syncTheme({ mode: eff.theme, start: eff.themeLightStart, end: eff.themeLightEnd });
      renderThemeUI();
      setMsg(themeMsg, okText || '', 'ok');
    } catch (err) {
      setMsg(themeMsg, '保存失败：' + err.message + '（界面已按本次选择显示，但重启后会还原）', 'err');
      renderThemeUI();
    }
  }

  // 标题栏主题快捷键：在浅色/深色之间一键切换，落盘并同步设置页选中态。
  // 「跟随时间」仍由设置页三选控制——快捷键只切到明确的浅/深，行为可预期。
  if (themeQuick) {
    themeQuick.addEventListener('click', () => {
      const nowTheme = document.documentElement.dataset.theme || 'light';
      const mode = nowTheme === 'dark' ? 'light' : 'dark';
      themeMode = mode;
      syncTheme({ mode });
      renderThemeUI();
      saveTheme({ theme: mode }, `已切换为${THEME_NAME[mode]}主题`);
    });
  }

  themePicks.forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.themeOpt;
      if (!mode || mode === themeMode) return;
      // 先切视觉再落盘：主题是"点了必须立刻看见"的偏好，
      // 等请求回来才变会显得没反应（落盘失败会提示并回滚按钮态）。
      themeMode = mode;
      syncTheme({ mode });
      renderThemeUI();
      const tail = mode === 'auto' ? `，${themeLightStart}–${themeLightEnd} 之外自动转深色` : '';
      saveTheme({ theme: mode }, `已切换为${THEME_NAME[mode]}${tail}`);
    });
  });

  [themeStartIn, themeEndIn].forEach((inp) => {
    if (!inp) return;
    inp.addEventListener('change', () => {
      const start = themeStartIn.value || themeLightStart;
      const end = themeEndIn.value || themeLightEnd;
      if (start === themeLightStart && end === themeLightEnd) return;
      syncTheme({ start, end });
      renderThemeUI();
      saveTheme({ themeLightStart: start, themeLightEnd: end }, `浅色时段已设为 ${start}–${end}`);
    });
  });

  renderThemeUI();

  // 把后端返回的 effective（真正生效的状态）渲染到开关与说明上
  function applySettingState(c) {
    const eff = (c && c.effective) || {};
    // 外观：可能被另一个窗口改过（比如浏览器和桌面端同时开着），以服务端为准
    if (eff.theme && (
      eff.theme !== themeMode ||
      eff.themeLightStart !== themeLightStart ||
      eff.themeLightEnd !== themeLightEnd
    )) {
      syncTheme({ mode: eff.theme, start: eff.themeLightStart, end: eff.themeLightEnd });
      renderThemeUI();
    }
    if (setOffline) setOffline.classList.toggle('on', !!eff.offline);
    if (setRerank) setRerank.classList.toggle('on', !!eff.rerank);
    if (setSmartSkip) setSmartSkip.classList.toggle('on', eff.smartSkip !== false);
    if (setWeb) setWeb.classList.toggle('on', !!eff.webEnabled);
    if (setToolsAuto) setToolsAuto.classList.toggle('on', eff.toolsAuto !== false);
    if (setAnswerReuse) setAnswerReuse.classList.toggle('on', eff.answerReuse !== false);
    if (setReuseCross) setReuseCross.classList.toggle('on', eff.answerReuseCrossConv !== false);

    // 深度思考档位：以服务端 thinkingLevel 为准（老配置已在后端折算）
    const tl = ['off', 'normal', 'deep'].includes(eff.thinkingLevel) ? eff.thinkingLevel : 'off';
    if (thinkingPicks && thinkingPicks.length) {
      thinkingPicks.forEach((b) => {
        const on = b.dataset.thinkingOpt === tl;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', String(on));
      });
    }

    // 内容安全：三项开关以服务端 effective 为准；总开关关掉时子开关置灰
    if (setSafetyEnabled) setSafetyEnabled.classList.toggle('on', eff.safetyEnabled !== false);
    if (setSafetyInput) setSafetyInput.classList.toggle('on', eff.safetyCheckInput !== false);
    if (setSafetyOutput) setSafetyOutput.classList.toggle('on', eff.safetyCheckOutput !== false);
    [setSafetyInput, setSafetyOutput].forEach((b) => {
      if (b) b.disabled = eff.safetyEnabled === false;
    });
    if (setSafetyWl && document.activeElement !== setSafetyWl) {
      setSafetyWl.value = (eff.safetyWhitelist || []).join('，');
    }
    const safetyN = Number(c && c.safetyLogCount);
    if (setSafetyLogCount) setSafetyLogCount.textContent = Number.isFinite(safetyN) ? `${safetyN} 次` : '—';

    // 窗口与退出：关闭主窗口行为（分段控件）+ 桌面悬浮球开关
    if (setCloseBtns && setCloseBtns.length) {
      const ca = eff.closeAction === 'quit' ? 'quit' : 'tray';
      setCloseBtns.forEach((b) => {
        const on = (b.dataset.closeAction === ca);
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      if (setCloseSub) {
        setCloseSub.textContent = ca === 'quit'
          ? '直接退出应用并关闭后端服务（退出前会先优雅停机）'
          : '收进托盘继续后台运行（保留索引 / 下载不中断）';
      }
    }
    if (setFloaty) setFloaty.classList.toggle('on', eff.floatyEnabled !== false);

    // 知识库检索参数：用户正在输入时不回填，避免把刚敲的数字覆盖掉
    const fillNum = (el, v) => {
      if (!el || v == null) return;
      if (document.activeElement === el) return;
      el.value = String(v);
    };
    fillNum(setRagChunk, eff.ragChunkSize);
    fillNum(setRagOverlap, eff.ragOverlap);
    fillNum(setRagTopK, eff.ragTopK);

    // 离线优先 = 数据不出本机 → 联网检索此时不可能生效，直接禁用并说明原因
    const off = !!eff.offline;
    if (setRowWeb) setRowWeb.classList.toggle('disabled', off);
    if (setWeb) {
      setWeb.disabled = off;
      setWeb.style.cursor = off ? 'not-allowed' : '';
      setWeb.title = off ? '已开启离线优先，联网检索被禁用' : '';
    }
    const webSub = document.getElementById('set-web-sub');
    if (webSub) {
      if (off) webSub.textContent = '已开启离线优先，联网检索被禁用（关闭「离线优先」后可用）';
      else if (eff.webEnabled) webSub.textContent = `已开启：问答会检索互联网并标注网页来源${eff.webTopN ? `，每次最多 ${eff.webTopN} 条` : ''}`;
      else webSub.textContent = '智能问答会检索互联网并标注网页来源';
    }
    // 问答页顶部「联网」胶囊与设置页保持同步
    if (typeof eff.webEnabled === 'boolean') {
      webEnabled = !!eff.webEnabled;
      webBlocked = !!eff.webBlocked;
      renderWebPill();
    }
    renderEffective(eff);
  }

  function renderEffective(eff) {
    const ev = document.getElementById('set-effective');
    const evSub = document.getElementById('set-effective-sub');
    if (!ev) return;
    let main = '—';
    let sub = '';
    let cls = '';
    if (eff.offline) {
      main = '纯本地';
      sub = '数据不出本机，不会调用任何云端接口，也不联网检索';
      cls = 'ok';
    } else {
      const parts = [];
      if (eff.cloudEnabled) parts.push('云端兜底');
      if (eff.webEnabled) parts.push('联网检索');
      main = parts.length ? '本地优先 + ' + parts.join(' + ') : '仅本地';
      sub = parts.length
        ? `本地模型可用时走本地${eff.webEnabled ? '，回答前会先检索互联网' : ''}${eff.cloudEnabled ? '，不可用时调用云端 API' : ''}`
        : '云端 API 已关闭、联网检索未开，只使用本地模型与检索';
      if (eff.cloudEnabled) cls = 'ok';
    }
    ev.textContent = main;
    ev.className = 'rval ' + cls;
    if (evSub) evSub.textContent = sub;
  }

  // 内容安全：白名单短语保存。服务端会把「逗号 / 换行分隔」的一段文本归一化成
  // 去重去脏的数组，回填以服务端结果为准，界面上看到的即真正生效的值。
  if (setSafetyWlSave) setSafetyWlSave.addEventListener('click', async () => {
    try {
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ safetyWhitelist: setSafetyWl ? setSafetyWl.value : '' }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const list = (j.effective && j.effective.safetyWhitelist) || [];
      if (setSafetyWl) setSafetyWl.value = list.join('，');
      setMsg(setSafetyMsg, `已保存 ${list.length} 条白名单短语`, 'ok');
    } catch (e) {
      setMsg(setSafetyMsg, '保存失败：' + e.message, 'err');
    }
  });

  // 内容安全：拦截记录只存本机，点击展开 / 收起
  if (setSafetyLogBtn) setSafetyLogBtn.addEventListener('click', async () => {
    if (setSafetyLogList && !setSafetyLogList.hidden) { setSafetyLogList.hidden = true; return; }
    try {
      const j = await (await fetch('/api/safety/log')).json();
      const items = Array.isArray(j.items) ? j.items : [];
      if (setSafetyLogList) {
        setSafetyLogList.textContent = items.length
          ? items.map((it) => [
              new Date(it.at).toLocaleString(),
              it.side === 'input' ? '前置预检' : '输出审核',
              it.label || it.category || '',
              it.excerpt || '',
            ].filter(Boolean).join(' · ')).join('\n')
          : '暂无拦截记录';
        setSafetyLogList.hidden = false;
      }
    } catch (e) {
      setMsg(setSafetyMsg, '读取拦截记录失败：' + e.message, 'err');
    }
  });

  async function onSettingToggle(t) {
    const key = t.dataset.key;
    const want = !t.classList.contains('on');
    if (t.disabled) return;
    t.classList.toggle('on', want); // 先给反馈
    try {
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: want }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      applySettingState(j);
      // 悬浮球开关：实时创建/销毁桌面悬浮球
      if (key === 'floatyEnabled') window.lingxiDesktop?.setFloaty(want);
      const names = {
        offline: '离线优先', rerank: '二阶段精排', webEnabled: '联网搜索',
        smartSkip: '简单问题免检索', toolsAuto: '问答时自动调用工具',
        answerReuse: '复用历史答案', answerReuseCrossConv: '允许跨会话找答案',
        safetyEnabled: '启用内容安全检查', safetyCheckInput: '前置输入预检',
        safetyCheckOutput: '回答二次审核',
      };
      const eff = j.effective || {};
      let extra = '';
      if (key === 'offline' && want) extra = '，云端调用与联网检索已随之禁用';
      if (key === 'webEnabled' && want) extra = '，问答页顶部「联网中」已同步开启';
      if (key === 'webEnabled' && !want) extra = '，问答将只依据本地知识库作答';
      if (key === 'rerank' && want) extra = '，每次问答约多 10 秒（可在下方「运行自检」确认是否真的生效）';
      if (key === 'smartSkip' && want) extra = '，算术与常识类问题直接作答，不再联网检索';
      if (key === 'smartSkip' && !want) extra = '，所有问题都会照常联网检索';
      if (key === 'answerReuse' && want) extra = '，强时效问题仍会每次重新查询';
      if (key === 'answerReuse' && !want) extra = '，每个问题都走完整检索与生成';
      if (key === 'answerReuseCrossConv' && !want) extra = '，只在当前对话里找历史答案';
      if (key === 'safetyEnabled' && want) extra = '，两项检查按各自开关生效';
      if (key === 'safetyEnabled' && !want) extra = '，前置预检与输出审核一并停用';
      if (key === 'safetyCheckInput' && !want) extra = '，问题会直接进入推理';
      if (key === 'safetyCheckOutput' && !want) extra = '，答案生成后不再做整段审核';
      if (key === 'toolsAuto') {
        if (mcpAutoSub) {
          mcpAutoSub.textContent = want
            ? '已开启：问答前会先判断是否需要工具（每轮约增加 3~8 秒）'
            : '已关闭：问答不会自动调用工具（仍可在下方手动验证服务连通性）';
        }
        setMsg(mcpModeMsg, `已${want ? '开启' : '关闭'}「问答时自动调用工具」`, 'ok');
      } else {
        const msgBox = key.indexOf('safety') === 0 ? (setSafetyMsg || setModeMsg) : setModeMsg;
        setMsg(msgBox, `已${want ? '开启' : '关闭'}「${names[key] || key}」${extra}`, 'ok');
      }
      loadSystemInfo();
    } catch (e) {
      t.classList.toggle('on', !want); // 落盘失败回滚视觉状态
      const failBox = key === 'toolsAuto'
        ? mcpModeMsg
        : (key.indexOf('safety') === 0 ? (setSafetyMsg || setModeMsg) : setModeMsg);
      setMsg(failBox, '保存失败：' + e.message, 'err');
    }
  }

  function fmtUptime(sec) {
    const s = Number(sec) || 0;
    if (s < 60) return `${s} 秒`;
    if (s < 3600) return `${Math.floor(s / 60)} 分钟`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
    return `${Math.floor(s / 86400)} 天`;
  }

  async function loadSystemInfo() {
    try {
      const j = await (await fetch('/api/system/info')).json();
      if (j.error) throw new Error(j.error);
      const dd = document.getElementById('set-datadir');
      if (dd) {
        dd.textContent = j.dataDir + (j.dataDirExists ? '' : '（目录不存在）');
        dd.title = j.dataDir;
      }
      const ds = document.getElementById('set-disksize');
      if (ds) ds.textContent = j.sizes.totalText;
      const det = document.getElementById('set-size-detail');
      if (det) {
        det.textContent =
          `索引 ${j.sizes.kbText} · 原文 ${j.sizes.filesText} · 生成 ${j.sizes.outputText}` +
          ` · ${j.counts.kbDocs} 篇文档 / ${j.counts.conversations} 个会话`;
      }
      const ver = document.getElementById('set-version');
      if (ver) ver.textContent = `${j.version} (build ${j.build})`;
      const env = document.getElementById('set-env');
      if (env) env.textContent = `Node ${j.node} · ${j.platform} · 已运行 ${fmtUptime(j.uptime)}`;
      applySettingState({ effective: j.effective });
    } catch (e) {
      setMsg(setModeMsg, '读取系统信息失败：' + e.message, 'err');
    }
  }

  // 更改数据存储目录：预览迁移计划 → 确认 → 执行（改目录时提示迁移）
  const changeDirBtn = document.getElementById('set-changedir');
  if (changeDirBtn) {
    changeDirBtn.addEventListener('click', async () => {
      const cur = (document.getElementById('set-datadir') || {}).textContent || '';
      const input = window.prompt('输入新的数据存储目录（绝对路径，需为空目录或新建目录）：', cur || '');
      if (!input) return;
      const target = input.trim();
      if (!target || target === cur) return;
      changeDirBtn.disabled = true;
      try {
        const prev = await (await fetch('/api/config/datadir', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataDir: target, dryRun: true }),
        })).json();
        if (prev.error) { setMsg(setModeMsg, '预览失败：' + prev.error, 'err'); return; }
        const plan = prev.plan || {};
        const b = plan.totalBytes || 0;
        const sizeText = b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB';
        const ok = window.confirm(
          `将把当前数据目录下的 ${plan.count || 0} 项（共 ${sizeText}）迁移到：\n${target}\n\n旧目录会保留为备份。迁移后需重启应用才能生效，是否继续？`
        );
        if (!ok) return;
        const res = await (await fetch('/api/config/datadir', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataDir: target, dryRun: false }),
        })).json();
        if (res.error) { setMsg(setModeMsg, '迁移失败：' + res.error, 'err'); return; }
        setMsg(setModeMsg, (res.message || '数据目录已更新') + '（请重启应用）', 'ok');
        await loadSystemInfo();
      } catch (e) {
        setMsg(setModeMsg, '更改目录失败：' + e.message, 'err');
      } finally {
        changeDirBtn.disabled = false;
      }
    });
  }

  // ---------- 技能管理（从 git 安装） ----------
  // 技能 = 一段「怎么做」的说明，问答时按问题匹配注入系统提示；安装过程不执行其中任何代码。
  const skillListEl = document.getElementById('skill-list');
  const skillCountSub = document.getElementById('skill-count-sub');
  const skillMsgEl = document.getElementById('skill-msg');
  const skillUrlEl = document.getElementById('skill-url');
  const skillRefEl = document.getElementById('skill-ref');
  const skillSubdirEl = document.getElementById('skill-subdir');
  const skillReplaceEl = document.getElementById('skill-replace');
  const skillInstallBtn = document.getElementById('skill-install-btn');
  const skillRefreshBtn = document.getElementById('skill-refresh');

  function skillMsg(text, kind) {
    if (!skillMsgEl) return;
    skillMsgEl.textContent = text || '';
    skillMsgEl.className = 'set-msg' + (kind ? ' ' + kind : '');
  }

  /** 来源显示成短标签：github.com / gitee.com / 本地 */
  function skillSourceLabel(src) {
    const s = String(src || '');
    if (!s) return '未知来源';
    if (!/^https?:\/\//i.test(s)) return '本地目录';
    try { return new URL(s).hostname.replace(/^www\./, ''); } catch (_) { return 'git'; }
  }

  async function refreshSkills() {
    if (!skillListEl) return;
    try {
      const r = await fetch('/api/skills');
      const j = await r.json();
      renderSkills(j.list || []);
    } catch (e) {
      skillMsg('读取技能列表失败：' + e.message, 'err');
    }
  }

  function renderSkills(list) {
    if (!skillListEl) return;
    skillListEl.innerHTML = '';
    if (skillCountSub) {
      const on = list.filter((s) => s.enabled !== false).length;
      skillCountSub.textContent = list.length
        ? `共 ${list.length} 个技能，${on} 个已启用（问答时按问题自动匹配）`
        : '还没有安装技能';
    }
    if (!list.length) {
      skillListEl.innerHTML = '<div class="mcp-empty">还没有安装技能，把仓库地址粘到上面就能装</div>';
      return;
    }

    list.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'skill-row';

      const main = document.createElement('div');
      main.className = 'skill-main';

      const title = document.createElement('div');
      title.className = 'skill-title';
      const nm = document.createElement('span');
      nm.className = 'skill-name';
      nm.textContent = s.name || s.id;
      nm.title = s.name || s.id;
      const src = document.createElement('span');
      src.className = 'skill-src';
      src.textContent = skillSourceLabel(s.source);
      src.title = s.source + (s.commit ? ` @ ${s.commit}` : '');
      title.appendChild(nm);
      title.appendChild(src);
      main.appendChild(title);

      if (s.description) {
        const d = document.createElement('div');
        d.className = 'skill-desc';
        d.textContent = s.description;
        d.title = s.description;
        main.appendChild(d);
      }

      if ((s.keywords || []).length) {
        const kws = document.createElement('div');
        kws.className = 'skill-kws';
        s.keywords.slice(0, 8).forEach((k) => {
          const c = document.createElement('span');
          c.className = 'skill-kw';
          c.textContent = k;
          kws.appendChild(c);
        });
        main.appendChild(kws);
      }

      const acts = document.createElement('div');
      acts.className = 'skill-acts';

      const tg = document.createElement('button');
      tg.className = 'toggle' + (s.enabled !== false ? ' on' : '');
      tg.innerHTML = '<span class="knob"></span>';
      tg.title = s.enabled !== false ? '点击停用' : '点击启用';
      tg.addEventListener('click', async () => {
        const want = !tg.classList.contains('on');
        tg.classList.toggle('on', want);
        try {
          await fetch('/api/skills/' + encodeURIComponent(s.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: want }),
          });
          refreshSkills();
        } catch (e) { skillMsg('操作失败：' + e.message, 'err'); }
      });

      const view = document.createElement('button');
      view.className = 'btn ghost';
      view.textContent = '说明';
      let bodyEl = null;
      view.addEventListener('click', async () => {
        if (bodyEl) { bodyEl.remove(); bodyEl = null; return; }
        try {
          const j = await (await fetch('/api/skills/' + encodeURIComponent(s.id))).json();
          bodyEl = document.createElement('div');
          bodyEl.className = 'skill-body';
          bodyEl.textContent = (j.skill && j.skill.body) || '（这个技能没有 SKILL.md 正文）';
          row.appendChild(bodyEl);
        } catch (e) { skillMsg('读取说明失败：' + e.message, 'err'); }
      });

      const upd = document.createElement('button');
      upd.className = 'btn ghost';
      upd.textContent = '更新';
      upd.addEventListener('click', async () => {
        upd.disabled = true;
        skillMsg(`正在从仓库更新「${s.name}」…`);
        try {
          const r = await fetch('/api/skills/' + encodeURIComponent(s.id) + '/update', { method: 'POST' });
          const j = await r.json();
          if (j.error) skillMsg('更新失败：' + j.error, 'err');
          else skillMsg(`已更新「${s.name}」${j.skill && j.skill.commit ? '（' + j.skill.commit + '）' : ''}`, 'ok');
          refreshSkills();
        } catch (e) {
          skillMsg('更新失败：' + e.message, 'err');
        } finally {
          upd.disabled = false;
        }
      });

      const del = document.createElement('button');
      del.className = 'btn ghost';
      del.textContent = '移除';
      del.addEventListener('click', async () => {
        if (!confirm(`确定移除技能「${s.name}」？文件会一起删掉。`)) return;
        try {
          await fetch('/api/skills/' + encodeURIComponent(s.id), { method: 'DELETE' });
          skillMsg(`已移除「${s.name}」`, 'ok');
          refreshSkills();
        } catch (e) { skillMsg('移除失败：' + e.message, 'err'); }
      });

      // 本地目录装的技能没有可更新的远端，更新按钮直接置灰
      if (!/^https?:\/\//i.test(String(s.source || ''))) {
        upd.disabled = true;
        upd.title = '这个技能是从本地目录安装的，无法在线更新';
      }

      acts.appendChild(tg);
      acts.appendChild(view);
      acts.appendChild(upd);
      acts.appendChild(del);

      row.appendChild(main);
      row.appendChild(acts);
      skillListEl.appendChild(row);
    });
  }

  if (skillInstallBtn) {
    skillInstallBtn.addEventListener('click', async () => {
      const url = (skillUrlEl && skillUrlEl.value || '').trim();
      if (!url) { skillMsg('请先填写 git 仓库地址或本地技能目录', 'err'); return; }
      skillInstallBtn.disabled = true;
      skillMsg('正在拉取仓库…首次安装 GitHub 上的仓库可能要十几秒');
      try {
        const r = await fetch('/api/skills/install', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url,
            ref: (skillRefEl && skillRefEl.value || '').trim(),
            subdir: (skillSubdirEl && skillSubdirEl.value || '').trim(),
            replace: !!(skillReplaceEl && skillReplaceEl.checked),
          }),
        });
        const j = await r.json();
        if (j.error) {
          skillMsg('安装失败：' + j.error, 'err');
        } else {
          const got = j.installed || [];
          const fresh = got.filter((x) => !x.skipped);
          const skipped = got.filter((x) => x.skipped);
          let text = `已安装 ${fresh.length} 个技能`;
          if (fresh.length) text += '：' + fresh.map((x) => x.name).join('、');
          if (skipped.length) text += `；${skipped.length} 个同名技能已存在，勾选「已存在时覆盖」可更新`;
          skillMsg(text, 'ok');
          renderSkills(j.list || []);
          if (skillUrlEl) skillUrlEl.value = '';
        }
      } catch (e) {
        skillMsg('安装失败：' + e.message, 'err');
      } finally {
        skillInstallBtn.disabled = false;
      }
    });
  }

  if (skillRefreshBtn) skillRefreshBtn.addEventListener('click', () => refreshSkills());
  if (skillUrlEl) {
    skillUrlEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); skillInstallBtn && skillInstallBtn.click(); }
    });
  }

  // ---------- MCP 服务管理 ----------
  const mcpListEl = document.getElementById('mcp-list');
  const mcpNameEl = document.getElementById('mcp-name');
  const mcpTpEl = document.getElementById('mcp-transport');
  const mcpStdioRow = document.getElementById('mcp-stdio-row');
  const mcpHttpRow = document.getElementById('mcp-http-row');
  const mcpCmdEl = document.getElementById('mcp-command');
  const mcpArgsEl = document.getElementById('mcp-args');
  const mcpUrlEl = document.getElementById('mcp-url');
  const mcpEnvEl = document.getElementById('mcp-env');
  const mcpHeadersEl = document.getElementById('mcp-headers');
  const mcpAddBtn = document.getElementById('mcp-add-btn');
  const mcpStatusEl = document.getElementById('mcp-status');
  const mcpCountSub = document.getElementById('mcp-count-sub');
  const mcpTabSeg = document.getElementById('mcp-tab-seg');
  const mcpJsonEl = document.getElementById('mcp-json');
  const mcpJsonBtn = document.getElementById('mcp-json-btn');
  const mcpJsonExportBtn = document.getElementById('mcp-json-export');
  const mcpJsonStatusEl = document.getElementById('mcp-json-status');
  const mcpCopyBtn = document.getElementById('mcp-copy');
  const mcpRefreshBtn = document.getElementById('mcp-refresh');
  const mcpAutoSub = document.getElementById('mcp-auto-sub');
  const mcpModeMsg = document.getElementById('mcp-mode-msg');

  function mcpMsg(text, kind) {
    if (!mcpStatusEl) return;
    mcpStatusEl.textContent = text || '';
    mcpStatusEl.className = 'mcp-status' + (kind ? ' ' + kind : '');
  }

  // 请求头 / 环境变量：支持「每行一个 K: V（或 K=V）」与直接粘贴 JSON 对象两种写法
  function parsePairs(text, mode) {
    const raw = String(text || '').trim();
    const out = {};
    if (!raw) return out;
    const label = mode === 'header' ? '请求头' : '环境变量';
    if (raw.startsWith('{') || raw.startsWith('[')) {
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch (_) {
        throw new Error(`${label}的 JSON 格式不正确`);
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${label}应为 JSON 对象，如 {"名称":"值"}`);
      Object.entries(obj).forEach(([k, v]) => {
        const key = String(k || '').trim();
        if (key) out[key] = String(v == null ? '' : v);
      });
      return out;
    }
    raw.split(/\r?\n/).forEach((line, i) => {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('//')) return;
      const sep = mode === 'header' ? t.indexOf(':') : t.indexOf('=');
      if (sep <= 0) {
        throw new Error(`${label}第 ${i + 1} 行格式不对，应为「${mode === 'header' ? '名称: 值' : 'KEY=VALUE'}」`);
      }
      const key = t.slice(0, sep).trim();
      if (!key) throw new Error(`${label}第 ${i + 1} 行缺少名称`);
      out[key] = t.slice(sep + 1).trim();
    });
    return out;
  }

  if (mcpTpEl) {
    mcpTpEl.addEventListener('change', () => {
      const stdio = mcpTpEl.value === 'stdio';
      if (mcpStdioRow) mcpStdioRow.hidden = !stdio;
      if (mcpHttpRow) mcpHttpRow.hidden = stdio;
    });
  }

  function renderMcp(servers, toolMap) {
    if (!mcpListEl) return;
    mcpListEl.innerHTML = '';
    if (mcpCountSub) {
      const on = servers.filter((s) => s.enabled !== false).length;
      const totalTools = Object.keys(toolMap || {}).reduce((n, k) => n + (toolMap[k] || []).length, 0);
      mcpCountSub.textContent = servers.length
        ? `共 ${servers.length} 个服务，${on} 个启用${totalTools ? `，可用工具 ${totalTools} 个` : ''}`
        : '尚无接入的服务';
    }
    if (!servers.length) {
      mcpListEl.innerHTML = '<div class="mcp-empty">尚无接入的服务，可在下方用表单或 JSON 添加</div>';
      return;
    }
    servers.forEach((s) => {
      const row = document.createElement('div');
      row.className = 'mcp-row';
      const dot = s.enabled === false ? 'off' : (s.ok === false ? 'err' : (s.connected ? 'ok' : 'idle'));
      const tools = (toolMap && toolMap[s.name]) || [];
      const desc = s.transport === 'http' ? s.url : [s.command, ...(s.args || [])].join(' ');
      const head = document.createElement('div');
      head.className = 'mcp-h';
      head.innerHTML = `<span class="mcp-dot ${dot}"></span><span class="mcp-nm"></span><span class="mcp-tp"></span><span class="mcp-key"></span>`;
      head.querySelector('.mcp-nm').textContent = s.name;
      head.querySelector('.mcp-tp').textContent = s.transport;
      // 请求头 / 环境变量只暴露名称，不显示值，避免密钥出现在界面上
      const secretNames = (s.transport === 'http' ? Object.keys(s.headers || {}) : Object.keys(s.env || [])).filter(Boolean);
      const keyEl = head.querySelector('.mcp-key');
      if (secretNames.length) {
        keyEl.textContent = (s.transport === 'http' ? '请求头 ' : '环境变量 ') + secretNames.length;
        keyEl.title = (s.transport === 'http' ? '请求头：' : '环境变量：') + secretNames.join('、');
      }
      head.title = desc || '';
      const sub = document.createElement('div');
      sub.className = 'mcp-sub';
      if (s.enabled === false) sub.textContent = desc ? `已停用 · ${desc}` : '已停用';
      else if (s.ok === false) sub.textContent = '连接失败：' + (s.error || '未知错误');
      else if (tools.length) sub.textContent = `${tools.length} 个工具：${tools.slice(0, 6).join('、')}${tools.length > 6 ? ' …' : ''}`;
      else sub.textContent = desc || '未探测到工具';

      const acts = document.createElement('div');
      acts.className = 'mcp-acts';
      const tg = document.createElement('button');
      tg.className = 'toggle' + (s.enabled !== false ? ' on' : '');
      tg.innerHTML = '<span class="knob"></span>';
      tg.title = s.enabled !== false ? '点击停用' : '点击启用';
      tg.addEventListener('click', async () => {
        const want = !tg.classList.contains('on');
        tg.classList.toggle('on', want);
        try {
          await fetch('/api/mcp/servers/' + s.id + '/toggle', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: want }),
          });
          mcpMsg(`已${want ? '启用' : '停用'}「${s.name}」`, 'ok');
          refreshMcp();
        } catch (e) { mcpMsg('操作失败：' + e.message, 'err'); }
      });
      const del = document.createElement('button');
      del.className = 'btn ghost mcp-del';
      del.textContent = '移除';
      del.addEventListener('click', async () => {
        if (!confirm(`确定移除 MCP 服务「${s.name}」？`)) return;
        try {
          await fetch('/api/mcp/servers/' + s.id, { method: 'DELETE' });
          mcpMsg(`已移除「${s.name}」`, 'ok');
          refreshMcp();
        } catch (e) { mcpMsg('移除失败：' + e.message, 'err'); }
      });
      acts.appendChild(tg);
      acts.appendChild(del);

      row.appendChild(head);
      row.appendChild(sub);
      row.appendChild(acts);
      mcpListEl.appendChild(row);
    });
  }

  async function refreshMcp() {
    if (!mcpListEl) return;
    let servers = [];
    const toolMap = {};
    try {
      const r = await fetch('/api/mcp/servers');
      servers = (await r.json()).servers || [];
    } catch (_) {}
    if (servers.some((s) => s.enabled)) {
      // 主动探测一次：真正连上服务并拿到工具清单，状态才可信
      try {
        const jt = await (await fetch('/api/mcp/tools')).json();
        (jt.tools || []).forEach((t) => {
          const k = t.serverName || t.server;
          if (!k) return;
          (toolMap[k] = toolMap[k] || []).push(t.name || t.title);
        });
        (jt.servers || []).forEach((st) => {
          const s = servers.find((x) => x.id === st.id);
          if (!s) return;
          s.connected = !!st.ok;
          s.ok = !!st.ok;
          s.error = st.error;
          s.toolCount = st.toolCount || 0;
        });
      } catch (_) {}
    }
    renderMcp(servers, toolMap);
  }

  if (mcpAddBtn) {
    mcpAddBtn.addEventListener('click', async () => {
      const name = (mcpNameEl.value || '').trim();
      const transport = mcpTpEl.value;
      if (!name) return mcpMsg('请填写服务名称', 'err');
      const body = { name, transport, enabled: true };
      if (transport === 'stdio') {
        body.command = (mcpCmdEl.value || '').trim();
        if (!body.command) return mcpMsg('请填写启动命令（如 npx 或 node）', 'err');
        body.args = (mcpArgsEl.value || '').trim().split(/\s+/).filter(Boolean);
        try {
          body.env = parsePairs(mcpEnvEl && mcpEnvEl.value, 'env');
        } catch (e) {
          return mcpMsg(e.message, 'err');
        }
      } else {
        body.url = (mcpUrlEl.value || '').trim();
        if (!/^https?:\/\//i.test(body.url)) return mcpMsg('请填写有效的 http(s) 地址', 'err');
        try {
          body.headers = parsePairs(mcpHeadersEl && mcpHeadersEl.value, 'header');
        } catch (e) {
          return mcpMsg(e.message, 'err');
        }
      }
      mcpAddBtn.disabled = true;
      mcpMsg('正在添加…');
      try {
        const r = await fetch('/api/mcp/servers', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!r.ok) {
          const ej = await r.json().catch(() => ({}));
          throw new Error(ej.error || 'HTTP ' + r.status);
        }
        mcpNameEl.value = ''; mcpCmdEl.value = ''; mcpArgsEl.value = ''; mcpUrlEl.value = '';
        if (mcpEnvEl) mcpEnvEl.value = '';
        if (mcpHeadersEl) mcpHeadersEl.value = '';
        mcpMsg(`已添加「${name}」，正在探测工具…`, 'ok');
        await refreshMcp();
        mcpMsg(`已添加「${name}」`, 'ok');
      } catch (e) {
        mcpMsg('添加失败：' + e.message, 'err');
      } finally {
        mcpAddBtn.disabled = false;
      }
    });
  }

  // 表单 / JSON 两种接入方式切换
  if (mcpTabSeg) {
    mcpTabSeg.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        mcpTabSeg.querySelectorAll('button').forEach((x) => x.classList.remove('active'));
        b.classList.add('active');
        document.querySelectorAll('[data-mcp-body]').forEach((p) => {
          p.hidden = p.dataset.mcpBody !== b.dataset.mcpPane;
        });
      });
    });
  }

  function mcpJsonMsg(text, kind) {
    if (!mcpJsonStatusEl) return;
    mcpJsonStatusEl.textContent = text || '';
    mcpJsonStatusEl.className = 'mcp-status' + (kind ? ' ' + kind : '');
  }

  async function fetchMcpJson() {
    const r = await fetch('/api/mcp/export');
    if (!r.ok) throw new Error('读取当前配置失败');
    return await r.json();
  }

  if (mcpJsonBtn) {
    mcpJsonBtn.addEventListener('click', async () => {
      const text = (mcpJsonEl.value || '').trim();
      if (!text) return mcpJsonMsg('请先粘贴 JSON 配置', 'err');
      mcpJsonBtn.disabled = true;
      mcpJsonMsg('正在导入…');
      try {
        const r = await fetch('/api/mcp/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ json: text }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
        const names = (j.imported || []).map((x) => x.name).join('、');
        mcpJsonMsg(`已导入 ${j.count || 0} 个服务${names ? `：${names}` : ''}${(j.failed || []).length ? `；${j.failed.length} 个失败：${j.failed.map((f) => f.name + '(' + f.error + ')').join('，')}` : ''}`, (j.failed || []).length ? 'err' : 'ok');
        mcpJsonEl.value = '';
        await refreshMcp();
      } catch (e) {
        mcpJsonMsg('导入失败：' + e.message, 'err');
      } finally {
        mcpJsonBtn.disabled = false;
      }
    });
  }

  async function loadMcpJsonToBox() {
    try {
      const j = await fetchMcpJson();
      mcpJsonEl.value = JSON.stringify(j, null, 2);
      mcpJsonMsg('已载入当前配置，可直接修改后再次导入', 'ok');
    } catch (e) {
      mcpJsonMsg(e.message, 'err');
    }
  }

  if (mcpJsonExportBtn) mcpJsonExportBtn.addEventListener('click', loadMcpJsonToBox);

  if (mcpCopyBtn) {
    mcpCopyBtn.addEventListener('click', async () => {
      try {
        const j = await fetchMcpJson();
        const text = JSON.stringify(j, null, 2);
        try {
          await navigator.clipboard.writeText(text);
          mcpMsg('JSON 已复制到剪贴板', 'ok');
        } catch (_) {
          // 剪贴板不可用时退回「填入文本框」，用户可手动复制
          if (mcpJsonEl) {
            mcpJsonEl.value = text;
            const tab = mcpTabSeg && mcpTabSeg.querySelector('[data-mcp-pane="json"]');
            if (tab) tab.click();
            mcpJsonMsg('已填入下方文本框，请手动复制', 'ok');
          }
        }
      } catch (e) {
        mcpMsg('复制失败：' + e.message, 'err');
      }
    });
  }

  if (mcpRefreshBtn) {
    mcpRefreshBtn.addEventListener('click', async () => {
      mcpMsg('正在重新探测…');
      await refreshMcp();
      mcpMsg('已重新探测', 'ok');
    });
  }

  // 打开工具接入页：回填自动调用开关 + 刷新服务列表
  async function syncMcpPage() {
    try {
      const c = await (await fetch('/api/config')).json();
      const eff = (c && c.effective) || {};
      if (setToolsAuto) setToolsAuto.classList.toggle('on', eff.toolsAuto !== false);
      if (mcpAutoSub) {
        mcpAutoSub.textContent = eff.toolsAuto !== false
          ? '已开启：问答前会先判断是否需要工具（每轮约增加 3~8 秒）'
          : '已关闭：问答不会自动调用工具（仍可在下方手动验证服务连通性）';
      }
    } catch (_) {}
    refreshMcp();
  }

  // 打开设置页时把后端配置回填到开关，避免刷新后状态与真实配置不一致
  async function syncSettingToggles() {
    try {
      const c = await (await fetch('/api/config')).json();
      applySettingState(c);
      // 账户走同一份配置，顺手回填，避免设置页显示的还是上次的昵称
      syncUserForm(c.effective || c);
      await loadSystemInfo();
    } catch (e) {
      setMsg(setModeMsg, '读取配置失败：' + e.message, 'err');
    }
  }

  // —— 数据目录 ——
  document.getElementById('set-open-dir')?.addEventListener('click', async () => {
    try {
      const j = await (await fetch('/api/system/open-dir', { method: 'POST' })).json();
      if (j.error) throw new Error(j.error);
      setMsg(setDataMsg, '已在文件管理器中打开：' + j.dir, 'ok');
    } catch (e) {
      setMsg(setDataMsg, '打开失败：' + e.message, 'err');
    }
  });

  // —— 导出 ——
  document.getElementById('set-export')?.addEventListener('click', async () => {
    setMsg(setDataMsg, '正在打包备份…', 'busy');
    try {
      const r = await fetch('/api/system/export');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const blob = await r.blob();
      const m = (r.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      const name = (m && m[1]) || 'lingxi-backup.json';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setMsg(setDataMsg, `已导出 ${name}（${(blob.size / 1024 / 1024).toFixed(2)} MB，不含云端密钥）`, 'ok');
    } catch (e) {
      setMsg(setDataMsg, '导出失败：' + e.message, 'err');
    }
  });

  // —— 导入 ——
  const importFile = document.getElementById('set-import-file');
  document.getElementById('set-import')?.addEventListener('click', () => importFile?.click());
  importFile?.addEventListener('change', async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!f) return;
    if (!confirm(`将用「${f.name}」覆盖当前知识库、对话与配置（云端密钥保留），确定继续？`)) return;
    setMsg(setDataMsg, '正在恢复…', 'busy');
    try {
      const fd = new FormData();
      fd.append('file', f);
      const r = await fetch('/api/system/import', { method: 'POST', body: fd });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      const s = j.restored || {};
      setMsg(
        setDataMsg,
        `恢复完成：${s.kbDocs || 0} 篇文档 · ${s.kbFiles || 0} 个原始文件 · ${s.groups || 0} 个分组 · ` +
          `${s.conversations || 0} 个会话${s.config ? ' · 配置已恢复' : ''}`,
        'ok'
      );
      try { refreshKb(); } catch (_) {}
      try { loadKbMenu(); } catch (_) {}
      try { refreshModels(); } catch (_) {}
      await syncSettingToggles();
    } catch (e) {
      setMsg(setDataMsg, '恢复失败：' + e.message, 'err');
    }
  });

  // —— 恢复默认 ——
  // 保存知识库检索参数：后端会做区间钳制，保存后用返回值回填「真正生效」的数字
  setRagSave?.addEventListener('click', async () => {
    const num = (el, dft) => {
      const n = el ? parseInt(el.value, 10) : NaN;
      return Number.isFinite(n) ? n : dft;
    };
    const body = {
      ragChunkSize: num(setRagChunk, 600),
      ragOverlap: num(setRagOverlap, 80),
      ragTopK: num(setRagTopK, 4),
    };
    setRagSave.disabled = true;
    try {
      const r = await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      applySettingState(j);
      const e = j.effective || {};
      setMsg(
        setRagMsg,
        `已保存：分块 ${e.ragChunkSize} 字 / 重叠 ${e.ragOverlap} 字 / 召回 ${e.ragTopK} 片段。召回数已即时生效，分块参数对新导入的文档生效。`,
        'ok'
      );
    } catch (e) {
      setMsg(setRagMsg, '保存失败：' + e.message, 'err');
    } finally {
      setRagSave.disabled = false;
    }
  });

  // 重建全部索引：让新的分块参数对存量文档也生效（走异步队列，不阻塞页面）
  setRagRebuild?.addEventListener('click', async () => {
    if (!confirm('将按当前分块参数重新切分并向量化全部文档。过程中知识库问答可能暂时检索不全，确定继续？')) return;
    setRagRebuild.disabled = true;
    try {
      const r = await fetch('/api/kb/reindex-all', { method: 'POST' });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      setMsg(setRagMsg, `已加入队列：${j.queued} 篇重建，${j.skipped} 篇跳过（无原始文件或已在处理中）`, 'ok');
      try { refreshKb(); } catch (_) {}
    } catch (e) {
      setMsg(setRagMsg, '重建失败：' + e.message, 'err');
    } finally {
      setRagRebuild.disabled = false;
    }
  });

  // ---------- 向量化模型：选择 / 首启下载提示 ----------
  const setEmbedSel = document.getElementById('set-embed-model');
  const setEmbedSub = document.getElementById('set-embed-sub');
  const setEmbedDownload = document.getElementById('set-embed-download');
  const bootModal = document.getElementById('boot-modal');
  const bootName = document.getElementById('boot-name');
  const bootMeta = document.getElementById('boot-meta');
  const bootPullBox = document.getElementById('boot-pull-box');
  const bootPullStatus = document.getElementById('boot-pull-status');
  const bootPullPct = document.getElementById('boot-pull-pct');
  const bootPullFill = document.getElementById('boot-pull-fill');
  const bootPullSub = document.getElementById('boot-pull-sub');
  const bootDownloadBtn = document.getElementById('boot-download');
  const bootLaterBtn = document.getElementById('boot-later');
  const bootCloseBtn = document.getElementById('boot-close');
  let bootState = null;
  let bootPrompted = false;

  function setBootPull(p) {
    const pct = p.percent;
    if (bootPullStatus) bootPullStatus.textContent = p.status || '下载中…';
    if (bootPullPct) bootPullPct.textContent = pct == null ? '' : pct + '%';
    if (bootPullFill) bootPullFill.style.width = (pct == null ? 38 : Math.max(3, pct)) + '%';
    if (bootPullSub && p.total) {
      const mb = (n) => (n / 1048576).toFixed(0) + ' MB';
      bootPullSub.textContent = `${mb(p.completed || 0)} / ${mb(p.total)}`;
    }
  }

  // 把 /api/bootstrap 的状态渲染到设置页下拉：选项集合变化时才重建，避免打断用户选择
  function renderEmbedSelect(st) {
    if (!setEmbedSel) return;
    const list = (st && st.embedModels) || [];
    const saved = (st && st.saved) || '';
    const sig = list.map((m) => m.name).join('|');
    if (setEmbedSel.dataset.sig !== sig) {
      const opts = ['<option value="">自动挑选（推荐）</option>'];
      for (const m of list) opts.push(`<option value="${m.name}">${m.name}</option>`);
      if (!list.length) opts.push('<option value="" disabled>本机暂无向量化模型</option>');
      setEmbedSel.innerHTML = opts.join('');
      setEmbedSel.dataset.sig = sig;
    }
    const valid = !!saved && list.some((m) => m.name === saved);
    if (document.activeElement !== setEmbedSel) setEmbedSel.value = valid ? saved : '';
    if (setEmbedDownload) setEmbedDownload.hidden = list.length > 0;
    if (setEmbedSub) {
      if (!st || !st.ollamaUp) setEmbedSub.textContent = '本机 Ollama 未运行，无法读取向量化模型';
      else if (!list.length) setEmbedSub.textContent = '本机暂无向量化模型，知识库只能按关键词匹配，建议先下载 BGE-M3';
      else {
        const stale = (st.staleDocs || []).length;
        setEmbedSub.textContent = `当前生效：${st.current || '—'}${stale ? ` · ${stale} 篇文档由其他模型嵌入，建议重建索引` : ''}`;
      }
    }
  }

  function openBootModal(st) {
    if (!bootModal) return;
    const rec = (st && st.recommended) || {};
    if (bootName) bootName.textContent = rec.label || rec.model || 'BGE-M3';
    if (bootMeta) bootMeta.textContent = [rec.size, rec.desc].filter(Boolean).join(' · ');
    bootModal.hidden = false;
  }
  function closeBootModal() {
    if (bootModal) bootModal.hidden = true;
  }

  // ---------- 运行环境提示条 ----------
  // 首启向导只会弹一次；换机器、删掉 Ollama、装完忘了启动，都只能靠这里兜住。
  // 「暂时关掉」只记在内存里：重启后如果仍然缺，还要再提示一次。
  const envBar = document.getElementById('env-bar');
  const envTitle = document.getElementById('env-title');
  const envDesc = document.getElementById('env-desc');
  const envAct = document.getElementById('env-act');
  const envClose = document.getElementById('env-x');
  let envDismissed = false;

  function envBtn(text, cls, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + (cls || 'ghost');
    b.textContent = text;
    b.addEventListener('click', onClick);
    return b;
  }

  function openOllamaPage() {
    const url = 'https://ollama.com/download';
    if (window.lingxiDesktop && window.lingxiDesktop.openOllamaDownload) {
      window.lingxiDesktop.openOllamaDownload(url);
    } else {
      window.open(url, '_blank', 'noopener');
    }
  }

  // 在应用内拉起本机 Ollama 服务（启动本地模型）。失败原因由后端区分：
  //   notinstalled（没装）/ timeout（拉起了但端口没通，需用户手动开）/ error
  async function startOllama() {
    if (window.lingxiDesktop && window.lingxiDesktop.startOllama) {
      try { return await window.lingxiDesktop.startOllama(); } catch (e) { return { ok: false, error: e.message }; }
    }
    return { ok: false, reason: 'unsupported' };
  }

  // 点「启动 Ollama」后的流程：拉起服务 → 强制重新检测 → 按结果给提示
  async function startOllamaFlow(btn) {
    if (btn) { btn.disabled = true; btn.textContent = '启动中…'; }
    if (envAct) {
      Array.from(envAct.querySelectorAll('button')).forEach((b) => { if (b !== btn) b.disabled = true; });
    }
    const r = await startOllama();
    // 重新检测让状态条回到真实情况（成功则自动隐藏，失败则重建出新的按钮）
    await recheckEnv(null);
    if (!r || !r.ok) {
      const msg = document.getElementById('set-env-msg');
      if (msg) {
        if (r && r.reason === 'notinstalled') setMsg(msg, '本机未检测到 Ollama，请先下载安装后再启动', 'err');
        else if (r && r.reason === 'timeout') setMsg(msg, '已尝试启动 Ollama，但端口仍未响应。请到开始菜单 / 启动台手动打开 Ollama，再点「重新检测」', 'err');
        else if (r && r.reason === 'unsupported') setMsg(msg, '当前是网页预览模式，无法启动本机 Ollama；请在安装版里操作', 'err');
        else setMsg(msg, '启动 Ollama 失败：' + (r && r.error ? r.error : '未知原因'), 'err');
      }
    }
  }

  // 强制绕过后端 4 秒探测缓存：装好 Ollama 点一下就能看到新结果，不用重启应用
  async function recheckEnv(btn) {
    const label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '检测中…'; }
    const st = await loadBootstrap(true);
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = label; }
    if (st && st.ollamaUp) {
      setMsg(document.getElementById('set-env-msg'), '检测完成：Ollama 已连通', 'ok');
    } else if (st) {
      setMsg(document.getElementById('set-env-msg'), '仍未检测到 Ollama：确认已启动（托盘里有它的图标），端口为 127.0.0.1:11434', 'err');
    }
    try { refreshModels(); } catch (_) {}
    return st;
  }

  function renderEnvBar(st) {
    if (!envBar) return;
    // 标题栏状态胶囊：别再写死「已就绪」，跟着真实探测结果走
    const pill = document.getElementById('topbar-status');
    const pillText = document.getElementById('topbar-status-text');
    const setPill = (text, warn) => {
      if (pillText) pillText.textContent = text;
      if (pill) pill.classList.toggle('warn', !!warn);
    };
    if (!st) { setPill('状态未知', true); envBar.hidden = true; return; }

    const noOllama = !st.ollamaUp;
    const noChat = !noOllama && !((st.chatModels || []).length);
    setPill(noOllama ? '本地模型未就绪' : noChat ? '未配置本地模型' : '本地模型已就绪', noOllama || noChat);

    if (envDismissed) { envBar.hidden = true; return; }
    if (!noOllama && !noChat) { envBar.hidden = true; return; }

    envBar.hidden = false;
    envAct.innerHTML = '';
    if (noOllama) {
      const installed = st.ollamaInstalled;
      if (installed === true) {
        // 装了但没启动：直接给一个「启动 Ollama」的入口，省得用户去开始菜单找
        envTitle.textContent = 'Ollama 已安装，但服务没有启动';
        envDesc.innerHTML = '本地大模型要先让 Ollama 跑起来才能用。点「启动 Ollama」由本应用直接拉起它，稍等几秒即可；期间仍可使用知识库检索与云端模型。';
        envAct.appendChild(envBtn('启动 Ollama', 'primary', (e) => startOllamaFlow(e.currentTarget)));
        envAct.appendChild(envBtn('重新检测', 'ghost', (e) => recheckEnv(e.currentTarget)));
      } else {
        // 已确认没装（installed===false）或探测失败（null）：给下载 + 重新检测
        envTitle.textContent = '本机没有检测到 Ollama，本地大模型暂时不可用';
        envDesc.innerHTML = '本地问答与文档撰写都跑在 Ollama 上。装好并启动它，再点「重新检测」即可，不必重启应用；期间仍可使用知识库检索与云端模型。';
        envAct.appendChild(envBtn('下载 Ollama', 'primary', openOllamaPage));
        envAct.appendChild(envBtn('我已安装，重新检测', 'ghost', (e) => recheckEnv(e.currentTarget)));
      }
    } else {
      const rec = (st.chatRecommended && st.chatRecommended.model) || 'qwen2.5:1.5b';
      const size = st.chatRecommended && st.chatRecommended.size;
      envTitle.textContent = 'Ollama 已运行，但本机还没有对话模型';
      envDesc.innerHTML = '至少需要一个对话模型才能本地作答，推荐 <code>' + rec + '</code>' +
        (size ? '（' + size + '）' : '') + '，在「模型管理」里下载后立即可用。';
      envAct.appendChild(envBtn('去下载模型', 'primary', () => {
        goToScreen('screen-model');
        setTimeout(() => { try { openModal('local'); } catch (_) {} }, 80);
      }));
      envAct.appendChild(envBtn('重新检测', 'ghost', (e) => recheckEnv(e.currentTarget)));
    }
  }

  if (envClose) {
    envClose.addEventListener('click', () => {
      envDismissed = true;
      envBar.hidden = true;
    });
  }

  // ---------- 设置页「运行环境」卡片 ----------
  function renderEnvCard(st) {
    if (!st) return;
    const state = document.getElementById('set-ollama-state');
    const sub = document.getElementById('set-ollama-sub');
    const msub = document.getElementById('set-models-sub');
    const rowGet = document.getElementById('set-row-getollama');
    const rowStart = document.getElementById('set-row-startollama');

    if (state) {
      state.textContent = st.ollamaUp ? '运行中' : '未检测到';
      state.className = 'rval' + (st.ollamaUp ? ' ok' : '');
    }
    if (sub) {
      sub.textContent = st.ollamaUp
        ? '默认地址 127.0.0.1:11434，已连通'
        : (st.ollamaInstalled === true
          ? '已安装但服务未启动：点「启动 Ollama」拉起它，或开始菜单手动打开'
          : '默认地址 127.0.0.1:11434 无响应：没安装、没启动，或改过端口');
    }
    // 没运行时：已装 → 显示「启动 Ollama」；没装 → 显示「下载 Ollama」；二者互斥
    if (rowGet) rowGet.hidden = !!(st.ollamaUp || st.ollamaInstalled === true);
    if (rowStart) rowStart.hidden = !!(st.ollamaUp || st.ollamaInstalled !== true);
    if (msub) {
      const chat = (st.chatModels || []).length;
      const embed = (st.embedModels || []).length;
      msub.textContent = st.ollamaUp
        ? `${chat} 个对话模型、${embed} 个向量化模型${chat ? '' : '（缺对话模型，本地问答不可用）'}`
        : 'Ollama 未运行，读不到本机模型';
    }
  }

  document.getElementById('set-get-ollama')?.addEventListener('click', openOllamaPage);
  document.getElementById('set-recheck')?.addEventListener('click', (e) => recheckEnv(e.currentTarget));
  document.getElementById('set-start-ollama')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const msg = document.getElementById('set-env-msg');
    btn.disabled = true;
    btn.textContent = '启动中…';
    const r = await startOllama();
    await recheckEnv(null);
    if (r && r.ok) setMsg(msg, '已拉起 Ollama，正在连接…', 'ok');
    else if (r && r.reason === 'notinstalled') setMsg(msg, '本机未检测到 Ollama，请先下载安装', 'err');
    else if (r && r.reason === 'timeout') setMsg(msg, '已尝试启动但端口仍未响应，请在开始菜单 / 启动台手动打开 Ollama 后点「重新检测」', 'err');
    else if (r && r.reason === 'unsupported') setMsg(msg, '当前是网页预览模式，无法启动本机 Ollama；请在安装版里操作', 'err');
    else setMsg(msg, '启动 Ollama 失败：' + (r && r.error ? r.error : '未知原因'), 'err');
    if (btn.isConnected) { btn.disabled = false; btn.textContent = '启动 Ollama'; }
  });
  document.getElementById('set-open-wizard')?.addEventListener('click', async () => {
    const msg = document.getElementById('set-env-msg');
    if (window.lingxiDesktop && window.lingxiDesktop.openSetupWizard) {
      const ok = await window.lingxiDesktop.openSetupWizard();
      if (!ok) setMsg(msg, '向导需要在安装版里打开', 'err');
    } else {
      setMsg(msg, '网页预览模式没有向导，请在安装版里使用', 'err');
    }
  });
  document.getElementById('set-uninstall')?.addEventListener('click', async () => {
    const msg = document.getElementById('set-env-msg');
    const btn = document.getElementById('set-uninstall');
    if (!window.lingxiDesktop || !window.lingxiDesktop.uninstall) {
      setMsg(msg, '当前是网页预览模式，无法卸载；安装版请到「Windows 设置 → 应用」里卸载', 'err');
      return;
    }
    const ok = confirm(
      '确定卸载灵犀？\n\n' +
      '· 程序与快捷方式会被移除\n' +
      '· 本地数据（知识库、对话、配置）默认保留，可在「数据存储目录」里手动清理\n\n' +
      '卸载程序启动后本应用会自动关闭。'
    );
    if (!ok) return;
    btn.disabled = true;
    const r = await window.lingxiDesktop.uninstall();
    if (!r || !r.ok) {
      btn.disabled = false;
      setMsg(
        msg,
        !r || r.reason === 'notfound'
          ? '找不到卸载程序，请到「Windows 设置 → 应用」里卸载灵犀'
          : '开发模式不支持一键卸载',
        'err'
      );
    }
  });

  async function loadBootstrap(force = false) {
    try {
      const r = await fetch('/api/bootstrap' + (force ? '?force=1' : ''));
      const st = await r.json();
      if (!r.ok || st.error) throw new Error(st.error || 'HTTP ' + r.status);
      bootState = st;
      renderEmbedSelect(st);
      renderEnvBar(st);
      renderEnvCard(st);
      // 切分参数漂移：文档还是用旧参数切的，提示重建（否则改了设置看不出差别）
      const drift = (st.chunkDrift || []).length;
      if (drift) {
        const one = st.chunkDrift[0].chunkedBy || {};
        setMsg(
          setRagMsg,
          `${drift} 篇文档仍按旧参数切分（${one.chunkSize} 字 / 重叠 ${one.overlap}），与当前设置不一致，建议点「重建索引」`,
          ''
        );
      }
      // 首次进入且缺向量模型 → 提示一次（点过「稍后下载」后后端不再返回 needPrompt）
      if (st.needPrompt && !bootPrompted) {
        bootPrompted = true;
        openBootModal(st);
      }
      return st;
    } catch (e) {
      return null;
    }
  }

  // 立即下载：后台任务 + SSE 进度；关掉弹窗不会中断下载
  async function startBootDownload() {
    if (bootDownloadBtn) {
      bootDownloadBtn.disabled = true;
      bootDownloadBtn.textContent = '下载中…';
    }
    if (bootPullBox) {
      bootPullBox.hidden = false;
      bootPullBox.className = 'pull-box';
    }
    setBootPull({ status: '正在连接模型库…', percent: null });
    try {
      const r = await fetch('/api/bootstrap/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);

      const sr = await fetch('/api/bootstrap/progress');
      if (!sr.ok || !sr.body) throw new Error('无法订阅下载进度');
      const reader = sr.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let ok = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let ev;
          try {
            ev = JSON.parse(payload);
          } catch {
            continue;
          }
          if (ev.type === 'progress') setBootPull(ev);
          else if (ev.type === 'error') throw new Error(ev.message || '下载失败');
          else if (ev.type === 'done') {
            ok = true;
            if (bootPullBox) bootPullBox.className = 'pull-box ok';
            if (bootPullStatus) bootPullStatus.textContent = '下载完成，已可用于知识库检索';
            if (bootPullPct) bootPullPct.textContent = '100%';
            if (bootPullFill) bootPullFill.style.width = '100%';
          }
        }
      }
      if (ok) {
        await loadBootstrap();
        try { refreshModels(); } catch (_) {}
        try { refreshKb(); } catch (_) {}
        setTimeout(closeBootModal, 1200);
      } else if (bootPullStatus) {
        bootPullStatus.textContent = '下载未完成，可稍后重试';
      }
    } catch (e) {
      if (bootPullBox) bootPullBox.className = 'pull-box err';
      if (bootPullStatus) bootPullStatus.textContent = '下载失败';
      if (bootPullSub) bootPullSub.textContent = e.message;
    } finally {
      if (bootDownloadBtn) {
        bootDownloadBtn.disabled = false;
        bootDownloadBtn.textContent = '立即下载';
      }
    }
  }

  bootDownloadBtn?.addEventListener('click', startBootDownload);
  bootLaterBtn?.addEventListener('click', async () => {
    const model = (bootState && bootState.recommended && bootState.recommended.model) || 'bge-m3:latest';
    closeBootModal();
    try {
      await fetch('/api/bootstrap/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      });
    } catch (_) {}
    loadBootstrap();
  });
  bootCloseBtn?.addEventListener('click', () => {
    // 直接关掉不算「稍后下载」：下次启动仍会提示，但本次不打扰
    closeBootModal();
  });
  setEmbedDownload?.addEventListener('click', () => openBootModal(bootState || {}));

  // 切换向量化模型：旧向量维度不同必须作废，后端会清空并自动重建
  setEmbedSel?.addEventListener('change', async () => {
    const name = setEmbedSel.value || '';
    const label = name || '自动挑选';
    if (!confirm(`切换到「${label}」后，现有文档的向量会全部作废并自动重建索引（重建期间检索临时退化为关键词匹配）。确定继续？`)) {
      await loadBootstrap();
      return;
    }
    setEmbedSel.disabled = true;
    try {
      const r = await fetch('/api/models/embed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      const q = (j.reindex && j.reindex.queued) || 0;
      setMsg(setRagMsg, j.changed ? `已切换到 ${j.current}，${q} 篇文档开始重建索引` : `当前已在使用 ${j.current}，无需切换`, 'ok');
      await loadBootstrap();
      try { refreshKb(); } catch (_) {}
    } catch (e) {
      setMsg(setRagMsg, '切换失败：' + e.message, 'err');
      await loadBootstrap();
    } finally {
      setEmbedSel.disabled = false;
    }
  });

  document.getElementById('set-reset')?.addEventListener('click', async () => {
    if (
      !confirm(
        '恢复默认会重置：离线优先、云端 API 增强、二阶段精排、默认模型、相关性门槛、知识库切分与检索参数，以及「窗口与退出」行为（收进托盘 + 桌面悬浮球开启）。\n' +
          '知识库、对话记录与写作记忆不会被删除。确定继续？'
      )
    )
      return;
    try {
      const r = await fetch('/api/system/reset', { method: 'POST' });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
      applySettingState(j);
      setMsg(setModeMsg, '已恢复默认运行模式（云端地址与密钥保留）', 'ok');
      await loadSystemInfo();
      try { refreshModels(); } catch (_) {}
    } catch (e) {
      setMsg(setModeMsg, '恢复默认失败：' + e.message, 'err');
    }
  });

  // —— 运行自检 ——
  function renderDiag(items) {
    if (!setDiag) return;
    setDiag.classList.add('on');
    if (!items.length) {
      setDiag.innerHTML = '<div class="diag-empty">没有可显示的检查项</div>';
      return;
    }
    setDiag.innerHTML = items
      .map(
        (i) => `<div class="diag-item ${i.status || 'skip'}">
          <i class="diag-dot"></i>
          <div class="diag-main">
            <div class="diag-label">${escHtml(i.label || '')}</div>
            <div class="diag-detail">${escHtml(i.detail || '')}</div>
          </div>
        </div>`
      )
      .join('');

    // 文档依赖缺失时给一个真能点的修复入口（内置运行时损坏 / 系统 Python 缺库）
    const needDeps = items.some((i) => (i.key === 'office' || i.key === 'extract') && i.status !== 'ok');
    if (needDeps) {
      const bar = document.createElement('div');
      bar.className = 'diag-fix';
      bar.innerHTML = '<button class="btn ghost" id="diag-fix-btn" type="button">补装文档依赖</button><span class="diag-fix-tip">文档导入/生成需要 Python 组件，缺失时再点这里</span>';
      setDiag.appendChild(bar);
      bar.querySelector('#diag-fix-btn').addEventListener('click', async (ev) => {
        const b = ev.currentTarget;
        if (b.disabled) return;
        b.disabled = true;
        b.textContent = '正在补装（需联网，约 1-3 分钟）…';
        try {
          const r = await fetch('/api/system/install-deps', { method: 'POST' });
          const j = await r.json();
          if (!j.ok) throw new Error(j.error || '补装失败');
          b.textContent = '补装完成，重新自检中…';
          const d = await fetch('/api/system/diagnose', { method: 'POST' });
          const dj = await d.json();
          renderDiag(dj.items || []);
        } catch (e) {
          b.disabled = false;
          b.textContent = '补装失败，重试';
          bar.querySelector('.diag-fix-tip').textContent = e.message;
        }
      });
    }
  }

  document.getElementById('set-diag-btn')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = '自检中…';
    if (setDiag) {
      setDiag.classList.add('on');
      setDiag.innerHTML = '<div class="diag-empty">正在逐项检查，精排探测最多需要 20 秒…</div>';
    }
    try {
      const r = await fetch('/api/system/diagnose', { method: 'POST' });
      const j = await r.json();
      if (j.error && !(j.items || []).length) throw new Error(j.error);
      renderDiag(j.items || []);
      loadSystemInfo();
    } catch (e) {
      if (setDiag) setDiag.innerHTML = `<div class="diag-empty">自检失败：${escHtml(e.message)}</div>`;
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  });

  // 进入知识库页时自动刷新一次
  refreshKb();
  updateKbPill();

  // ============ 6. 文档生成（真实产出文件） ============
  const docSeg = document.getElementById('doc-seg');
  const docTheme = document.getElementById('doc-theme');
  const docGenBtn = document.getElementById('doc-gen-btn');
  const docOutlineList = document.getElementById('doc-outline-list');
  const docOutlineHint = document.getElementById('doc-outline-hint');
  const docStatus = document.getElementById('doc-status');
  const docSteps = document.querySelectorAll('#screen-doc .steps .step');
  const docDlWrap = document.getElementById('doc-dl-wrap');
  const docDl = document.getElementById('doc-dl');
  const docDlMeta = document.getElementById('doc-dl-meta');
  const docToKb = document.getElementById('doc-to-kb');
  const docKbStatus = document.getElementById('doc-kb-status');
  let currentGenFile = null;
  let currentDocId = null;
  const docTplGrid = document.getElementById('doc-tpl');
  const docTplUser = document.getElementById('doc-tpl-user');
  const docTplUserTip = document.getElementById('doc-tpl-user-tip');
  const docTplUserList = document.getElementById('doc-tpl-user-list');
  const docTplUploadBtn = document.getElementById('doc-tpl-upload-btn');
  const docTplFile = document.getElementById('doc-tpl-file');
  const docKbSelect = document.getElementById('doc-kb-select');
  const docKbVal = document.getElementById('doc-kb-val');
  const docKbMenu = document.getElementById('doc-kb-menu');
  const docRefList = document.getElementById('doc-ref-list');
  const docModWrap = document.getElementById('doc-mod-wrap');
  const docModInput = document.getElementById('doc-mod-input');
  const docModBtn = document.getElementById('doc-mod-btn');
  const docModHist = document.getElementById('doc-mod-hist');
  const docModVer = document.getElementById('doc-mod-ver');
  const docModRevert = document.getElementById('doc-mod-revert');
  const docModStatus = document.getElementById('doc-mod-status');
  const docModelSel = document.getElementById('doc-model');

  // ---- 生成页附件：上传后立刻解析，大纲 / 撰写 / 修订都把 id 一起交给后端 ----
  const docAttachBtn = document.getElementById('doc-attach-btn');
  const docAttachFile = document.getElementById('doc-attach-file');
  const docAttachList = document.getElementById('doc-attach-list');
  const docAttachHint = document.getElementById('doc-attach-hint');
  const GEN_ATTACH_MAX = 8;
  const GA_DEFAULT_HINT = '支持 PDF / Word / Excel / PPT / 文本与图片；图片需模型支持读图';
  let genAttachItems = [];   // { id, name, ext, kind, chars, previewUrl, status }

  function genAttachIds() {
    return genAttachItems.filter((a) => a.status === 'ready' && a.id).map((a) => a.id);
  }
  function setGaHint(msg, kind) {
    if (!docAttachHint) return;
    docAttachHint.textContent = msg || GA_DEFAULT_HINT;
    docAttachHint.classList.toggle('err', kind === 'err');
    docAttachHint.classList.toggle('ok', kind === 'ok');
  }
  function genAttachBusy() {
    return genAttachItems.some((a) => a.status === 'uploading');
  }

  function renderGenAttaches() {
    if (!docAttachList) return;
    docAttachList.innerHTML = '';
    docAttachList.hidden = genAttachItems.length === 0;
    genAttachItems.forEach((a, ix) => {
      const chip = document.createElement('div');
      chip.className = 'at-chip' + (a.status === 'error' ? ' err' : '') + (a.status === 'uploading' ? ' busy' : '');
      if (a.kind === 'image' && a.previewUrl && a.status === 'ready') {
        const img = document.createElement('img');
        img.className = 'at-thumb'; img.src = a.previewUrl; img.alt = '';
        chip.appendChild(img);
      } else {
        const ico = document.createElement('span');
        ico.className = 'at-ico';
        ico.textContent = a.status === 'uploading' ? '···' : String(a.ext || 'FILE').slice(0, 4).toUpperCase();
        chip.appendChild(ico);
      }
      const nm = document.createElement('span');
      nm.className = 'at-name'; nm.textContent = a.name; nm.title = a.name;
      chip.appendChild(nm);
      const meta = document.createElement('span');
      meta.className = 'at-meta';
      meta.textContent = a.status === 'uploading' ? '解析中'
        : a.status === 'error' ? '失败'
          : a.kind === 'image' ? '图片' : `${a.chars || 0} 字`;
      chip.appendChild(meta);
      const del = document.createElement('button');
      del.className = 'at-del'; del.type = 'button'; del.textContent = '×'; del.title = '移除';
      del.addEventListener('click', () => {
        const t = genAttachItems[ix];
        if (t && t.id) { try { fetch('/api/chat/attach/' + t.id, { method: 'DELETE' }); } catch (_) {} }
        genAttachItems.splice(ix, 1);
        renderGenAttaches();
        setGaHint('');
        // 依据变了，之前规划的大纲必须作废
        resetOutlineUI();
        docStatus.classList.remove('err');
        docStatus.textContent = '附件已变更，请重新生成大纲。';
      });
      chip.appendChild(del);
      docAttachList.appendChild(chip);
    });
  }

  async function uploadGenAttach(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const room = GEN_ATTACH_MAX - genAttachItems.length;
    if (room <= 0) { setGaHint('最多 8 个附件，请先移除一些', 'err'); return; }
    const take = list.slice(0, room);
    setGaHint(list.length > room ? `最多 8 个附件，已忽略 ${list.length - room} 个` : '正在解析附件…',
      list.length > room ? 'err' : '');
    const holders = take.map((f) => {
      const isImg = /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name);
      const item = {
        id: '', name: f.name, ext: (f.name.split('.').pop() || '').toLowerCase(),
        kind: isImg ? 'image' : 'doc', chars: 0, previewUrl: '', status: 'uploading',
      };
      genAttachItems.push(item);
      return { f, item };
    });
    renderGenAttaches();
    await Promise.all(holders.map(async ({ f, item }) => {
      try {
        const fd = new FormData();
        fd.append('file', f);
        const r = await fetch('/api/chat/attach', { method: 'POST', body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.attachment) throw new Error(j.error || '解析失败');
        Object.assign(item, j.attachment, { status: 'ready' });
      } catch (e) {
        item.status = 'error';
        item.err = e.message;
        setGaHint(`${item.name}：${e.message}`, 'err');
      }
    }));
    renderGenAttaches();
    if (!docAttachHint || !docAttachHint.classList.contains('err')) {
      const n = genAttachIds().length;
      setGaHint(n ? `已附加 ${n} 个资料，大纲与正文将依据其内容撰写` : '', n ? 'ok' : '');
    }
  }

  if (docAttachBtn && docAttachFile) {
    docAttachBtn.addEventListener('click', () => docAttachFile.click());
    docAttachFile.addEventListener('change', () => {
      uploadGenAttach(docAttachFile.files);
      docAttachFile.value = '';
    });
    const gaBox = docAttachBtn.closest('.gen-attach-box');
    if (gaBox) {
      gaBox.addEventListener('dragover', (e) => { e.preventDefault(); gaBox.classList.add('drag'); });
      gaBox.addEventListener('dragleave', () => gaBox.classList.remove('drag'));
      gaBox.addEventListener('drop', (e) => {
        e.preventDefault(); gaBox.classList.remove('drag');
        uploadGenAttach(e.dataTransfer && e.dataTransfer.files);
      });
    }
  }

  let docType = 'ppt';
  let docKbIds = [];        // 引用范围：选中的文档 id
  let docKbAll = false;     // 是否「整个知识库」
  let docKbDocs = [];       // 已索引文档缓存
  let docTemplate = 'business';
  let docUseAI = true;
  // 生成分两步：idle →（出大纲）outline →（确认）generating → 回到 outline（可改后再重生成）
  let docStage = 'idle';
  let docOutlineTheme = '';

  const docAiToggle = document.getElementById('doc-ai-toggle');
  if (docAiToggle) {
    docAiToggle.addEventListener('click', () => {
      docUseAI = docAiToggle.classList.toggle('on');
      docStatus.classList.remove('err');
      docStatus.textContent = docUseAI
        ? '将调用所选模型撰写，首次调用需加载模型，请耐心等待'
        : '模板模式：将秒级生成结构化文档';
    });
  }

  /*
   * 「撰写模型」下拉：与问答页共用同一份清单（本地模型 + 云端模型），
   * 首项「自动」= 云端优先、失败回退本地、再不行走模板（改造前的默认行为，保持不动）。
   * 只列可用的云端条目：选了也用不了，比不列出来更让人困惑。
   */
  function syncDocModelSelect(data) {
    // 这里不能用上面那个 const：initModels() 在它初始化之前就会调用本函数
    const sel = document.getElementById('doc-model');
    if (!sel) return;
    const j = data || modelCatalog || {};
    const local = j.chatModels || [];
    const clouds = (j.cloudModels || []).filter((p) => p.usable);
    const current = (typeof j.genModel === 'string' ? j.genModel : docModelRef) || '';
    sel.innerHTML = '';

    const addOpt = (parent, val, text) => {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = text;
      (parent || sel).appendChild(o);
      return o;
    };
    addOpt(null, '', '自动（云端优先，失败回退本地）');
    if (local.length) {
      const g = document.createElement('optgroup');
      g.label = '本地模型';
      local.forEach((m) => addOpt(g, 'local:' + m.id, m.id));
      sel.appendChild(g);
    }
    if (clouds.length) {
      const g = document.createElement('optgroup');
      g.label = '云端模型';
      clouds.forEach((p) => addOpt(g, 'cloud:' + p.id, `${p.name || p.model}${p.model ? ' · ' + p.model : ''}`));
      sel.appendChild(g);
    }
    // 记录的选择若已不在清单里（条目被删 / 停用），下拉回落「自动」，不显示一个选不中的空值
    const exists = Array.from(sel.options).some((o) => o.value === current);
    docModelRef = exists ? current : '';
    sel.value = docModelRef;
  }

  if (docModelSel) {
    docModelSel.addEventListener('change', async () => {
      docModelRef = docModelSel.value || '';
      try {
        await fetch('/api/models/select', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'gen', ref: docModelRef }),
        });
        modelCatalog.genModel = docModelRef;
      } catch (_) {
        /* 落盘失败不影响本次生成：请求里会带上 modelRef */
      }
      // 换模型后旧大纲还是上一个模型规划的，提醒可以重出（不自动清掉，避免手改的章节被抹）
      if (docStage === 'outline') {
        docStatus.classList.remove('err');
        docStatus.textContent = '已切换撰写模型，可点「重新规划」让新模型重出大纲，或直接「开始撰写」。';
      }
    });
  }

  // ---- 记忆与上下文（跨会话）----
  const docMemToggle = document.getElementById('doc-mem-toggle');
  const docMemHint = document.getElementById('doc-mem-hint');
  const docMemExtra = document.getElementById('doc-mem-extra');
  const docMemSave = document.getElementById('doc-mem-save');
  const docMemList = document.getElementById('doc-mem-list');
  const docMemClear = document.getElementById('doc-mem-clear');
  let memEnabled = true;
  let memCount = 0;
  let memSaveTimer = null;

  function applyMemToggle() {
    if (docMemToggle) docMemToggle.classList.toggle('on', memEnabled);
    if (docMemExtra) docMemExtra.disabled = !memEnabled;
    if (docMemHint) {
      docMemHint.textContent = memEnabled
        ? (memCount ? `已记住 ${memCount} 次生成，跨会话生效` : '跨会话记住偏好与生成记录')
        : '记忆已关闭，不参考偏好与历史';
    }
  }
  function fmtMemTime(ts) {
    const d = new Date(ts || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function renderMemHistory(list) {
    if (!docMemList) return;
    docMemList.innerHTML = '';
    if (!list || !list.length) {
      docMemList.innerHTML = '<div class="mem-empty">暂无生成记录。生成一次后会自动记在这里，跨会话保留，下次可「沿用」主题与结构。</div>';
      return;
    }
    list.forEach((h) => {
      const el = document.createElement('div');
      el.className = 'mem-item';
      const cls = h.docType === 'ppt' ? 'ppt' : h.docType === 'excel' ? 'excel' : 'word';
      const label = (h.docType || 'word').toUpperCase();
      el.innerHTML =
        `<span class="mem-badge ${cls}">${label}</span>` +
        '<div class="mem-main"><div class="mem-title"></div><div class="mem-meta"></div></div>' +
        '<div class="mem-acts"><button class="mem-act use">沿用</button>' +
        (h.downloadUrl ? '<a class="mem-act dl" target="_blank" rel="noopener">下载</a>' : '') +
        '<button class="mem-act del" title="删除">×</button></div>';
      el.querySelector('.mem-title').textContent = h.theme;
      const meta = [fmtMemTime(h.createdAt), `${h.sectionCount || (h.outline || []).length} 章`];
      if (h.refs) meta.push(`引用 ${h.refs}`);
      el.querySelector('.mem-meta').textContent = meta.join(' · ');
      const dl = el.querySelector('.dl');
      if (dl) { dl.href = h.downloadUrl; dl.setAttribute('download', h.file || ''); }
      el.querySelector('.use').addEventListener('click', () => reuseHistory(h));
      el.querySelector('.del').addEventListener('click', () => deleteHistory(h.id));
      docMemList.appendChild(el);
    });
  }
  function reuseHistory(h) {
    docTheme.value = h.theme;
    if (['ppt', 'word', 'excel'].includes(h.docType)) {
      docType = h.docType;
      docSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.type === h.docType));
    }
    if (h.template) {
      docTemplate = h.template;
      if (typeof h.template === 'string' && h.template.startsWith('user:')) {
        const uid = h.template.slice(5);
        docTplUserList.querySelectorAll('.tpl-u').forEach((x) => x.classList.toggle('sel', x.dataset.id === uid));
      } else {
        docTplGrid.querySelectorAll('.tpl').forEach((t) => t.classList.toggle('sel', t.dataset.tpl === h.template));
      }
    }
    if (Array.isArray(h.outline) && h.outline.length) {
      renderOutline(h.outline);
      docOutlineTheme = h.theme;
      docStage = 'outline';
      const regenBtn = document.getElementById('doc-outline-regen');
      if (regenBtn) regenBtn.hidden = false;
      docOutlineHint.textContent = `已沿用「${h.theme}」的结构（${h.outline.length} 章）· 可直接修改`;
      setGenBtnText('开始撰写');
    } else {
      resetOutlineUI();
    }
    docStatus.classList.remove('err');
    docStatus.textContent = `已沿用上次《${h.theme}》的主题与结构，可直接修改后生成。`;
    docTheme.scrollIntoView({ block: 'center', behavior: 'smooth' });
    docTheme.focus();
  }
  async function deleteHistory(id) {
    try { await fetch('/api/gen/memory/history/' + encodeURIComponent(id), { method: 'DELETE' }); } catch (_) {}
    await refreshMemoryList();
  }
  async function refreshMemoryList() {
    try {
      const j = await (await fetch('/api/gen/memory')).json();
      memCount = (j.history || []).length;
      renderMemHistory(j.history || []);
      applyMemToggle();
    } catch (_) {}
  }
  async function saveMemProfile(patch) {
    try {
      const r = await fetch('/api/gen/memory/profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      });
      return await r.json();
    } catch (_) { return null; }
  }
  function scheduleSaveExtra() {
    if (docMemSave) { docMemSave.textContent = '保存中…'; docMemSave.classList.remove('saved'); }
    clearTimeout(memSaveTimer);
    memSaveTimer = setTimeout(async () => {
      await saveMemProfile({ extra: docMemExtra.value });
      if (docMemSave) { docMemSave.textContent = '已保存到记忆'; docMemSave.classList.add('saved'); }
    }, 700);
  }
  if (docMemExtra) {
    docMemExtra.addEventListener('input', scheduleSaveExtra);
    docMemExtra.addEventListener('blur', () => {
      clearTimeout(memSaveTimer);
      saveMemProfile({ extra: docMemExtra.value }).then(() => {
        if (docMemSave) { docMemSave.textContent = '已保存到记忆'; docMemSave.classList.add('saved'); }
      });
    });
  }
  if (docMemToggle) {
    docMemToggle.addEventListener('click', async () => {
      memEnabled = !memEnabled;
      applyMemToggle();
      await saveMemProfile({ enabled: memEnabled });
    });
  }
  if (docMemClear) {
    docMemClear.addEventListener('click', async () => {
      if (!confirm('清空全部生成记忆与历史？此操作不可撤销。')) return;
      try { await fetch('/api/gen/memory/history', { method: 'DELETE' }); } catch (_) {}
      memCount = 0;
      renderMemHistory([]);
      applyMemToggle();
    });
  }

  // 载入记忆：恢复上次的类型/模板/撰写方式与写作偏好，并渲染跨会话历史
  (async function initGenMemory() {
    try {
      const j = await (await fetch('/api/gen/memory')).json();
      const p = j.profile || {};
      memEnabled = p.enabled !== false;
      memCount = (j.history || []).length;
      if (p.docType && ['ppt', 'word', 'excel'].includes(p.docType)) {
        docType = p.docType;
        docSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.type === p.docType));
      }
      await renderUserTemplates();
      if (p.template) {
        docTemplate = p.template;
        if (typeof p.template === 'string' && p.template.startsWith('user:')) {
          const uid = p.template.slice(5);
          docTplUserList.querySelectorAll('.tpl-u').forEach((x) => x.classList.toggle('sel', x.dataset.id === uid));
        } else {
          docTplGrid.querySelectorAll('.tpl').forEach((t) => t.classList.toggle('sel', t.dataset.tpl === p.template));
        }
      }
      if (typeof p.useAI === 'boolean' && docAiToggle) {
        docUseAI = p.useAI;
        docAiToggle.classList.toggle('on', p.useAI);
      }
      if (docMemExtra) docMemExtra.value = p.extra || '';
      applyMemToggle();
      renderMemHistory(j.history || []);
    } catch (_) { applyMemToggle(); }
  })();

  docSeg.querySelectorAll('button').forEach(b => {
    b.addEventListener('click', () => {
      docSeg.querySelectorAll('button').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      const next = b.dataset.type;
      const changed = next !== docType;
      docType = next;
      syncTplUserVisibility();
      if (changed && docStage === 'outline' && docOutlineTheme) {
        // 换类型 = 换结构（PPT 5 章 / Excel 4 章 / Word 5 章），旧大纲作废
        resetOutlineUI();
        docStatus.classList.remove('err');
        docStatus.textContent = '文档类型已切换，请重新生成大纲。';
      }
    });
  });
  docTplGrid.querySelectorAll('.tpl').forEach(t => {
    t.addEventListener('click', () => {
      docTplGrid.querySelectorAll('.tpl').forEach(x => x.classList.remove('sel'));
      t.classList.add('sel');
      docTemplate = t.dataset.tpl;
      if (docTplUserList) docTplUserList.querySelectorAll('.tpl-u').forEach(x => x.classList.remove('sel'));
    });
  });

  // ---- 用户上传 PPT 模板：列表 / 选择 / 上传 / 删除 ----
  function selectUserTemplate(id) {
    docTemplate = 'user:' + id;
    docTplGrid.querySelectorAll('.tpl').forEach(x => x.classList.remove('sel'));
    if (docTplUserList) docTplUserList.querySelectorAll('.tpl-u').forEach(x => x.classList.toggle('sel', x.dataset.id === id));
  }
  function syncTplUserVisibility() {
    const isPpt = docType === 'ppt';
    if (docTplUser) docTplUser.style.display = isPpt ? '' : 'none';
    if (docTplUserTip) docTplUserTip.textContent = isPpt ? '（上传 .pptx 直接复用其版式与配色）' : '（仅演示文稿类型可用）';
  }
  async function renderUserTemplates() {
    try {
      const j = await (await fetch('/api/templates')).json();
      const list = Array.isArray(j.user) ? j.user : [];
      if (!docTplUserList) return;
      docTplUserList.innerHTML = '';
      if (!list.length) {
        const empty = document.createElement('div');
        empty.className = 'tpl-u-empty';
        empty.textContent = '还没有上传模板，点上方按钮上传一份 .pptx';
        docTplUserList.appendChild(empty);
        return;
      }
      list.forEach(m => {
        const el = document.createElement('div');
        el.className = 'tpl-u' + (docTemplate === 'user:' + m.id ? ' sel' : '');
        el.dataset.id = m.id;
        const nm = document.createElement('span');
        nm.className = 'tpl-u-name';
        nm.textContent = m.name;
        const del = document.createElement('button');
        del.className = 'tpl-u-del';
        del.type = 'button';
        del.textContent = '删除';
        del.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (!confirm('删除模板「' + m.name + '」？')) return;
          try { await fetch('/api/templates/' + m.id, { method: 'DELETE' }); } catch (_) {}
          if (docTemplate === 'user:' + m.id) docTemplate = 'business';
          renderUserTemplates();
        });
        el.appendChild(nm);
        el.appendChild(del);
        el.addEventListener('click', () => selectUserTemplate(m.id));
        docTplUserList.appendChild(el);
      });
    } catch (_) {}
  }
  if (docTplUploadBtn) docTplUploadBtn.addEventListener('click', () => { if (docTplFile) docTplFile.click(); });
  if (docTplFile) docTplFile.addEventListener('change', async () => {
    const f = docTplFile.files && docTplFile.files[0];
    if (!f) return;
    const fd = new FormData();
    fd.append('file', f);
    docTplUploadBtn.disabled = true;
    docTplUploadBtn.textContent = '上传中…';
    try {
      const r = await fetch('/api/templates', { method: 'POST', body: fd });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || '上传失败');
      docTplFile.value = '';
      await renderUserTemplates();
      selectUserTemplate(j.template.id);
    } catch (e) {
      alert('上传失败：' + (e.message || e));
    } finally {
      docTplUploadBtn.disabled = false;
      docTplUploadBtn.textContent = '＋ 上传 PPT 模板';
    }
  });
  syncTplUserVisibility();

  // ---- 引用知识库：整个知识库 / 多选文档 ----
  function docIsAll() {
    return docKbDocs.length > 0 && (docKbAll || docKbIds.length >= docKbDocs.length);
  }
  function updateDocKbVal() {
    const n = docKbIds.length;
    let label;
    if (!n && !docKbAll) label = '不启用（直接生成）';
    else if (docIsAll()) label = `整个知识库 · ${docKbDocs.length} 篇`;
    else if (n === 1) label = (docKbDocs.find(d => d.id === docKbIds[0]) || {}).name || '1 篇文档';
    else label = `已选 ${n} 篇文档`;
    docKbVal.textContent = label;
    docKbSelect.title = label;
    docKbSelect.classList.toggle('on', n > 0 || docKbAll);
  }
  // 发给后端的引用范围
  function docKbScope() {
    if (docKbAll) return { kbMode: 'all', kbIds: [] };
    if (!docKbIds.length) return { kbMode: 'off', kbIds: [] };
    return { kbMode: 'pick', kbIds: docKbIds.slice() };
  }

  docKbSelect.addEventListener('click', e => {
    e.stopPropagation();
    if (docKbMenu.hidden) { loadDocKbMenu(); docKbMenu.hidden = false; } else docKbMenu.hidden = true;
  });

  async function loadDocKbMenu() {
    try {
      const j = await (await fetch('/api/kb/list')).json();
      docKbDocs = (j.docs || []).filter(d => d.status === 'ready');
    } catch (_) { docKbDocs = []; }
    // 清掉已删除文档，避免幽灵引用
    const alive = new Set(docKbDocs.map(d => d.id));
    docKbIds = docKbIds.filter(id => alive.has(id));
    renderDocKbMenu();
  }

  function renderDocKbMenu() {
    const keepScroll = docKbMenu.scrollTop;
    docKbMenu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'mh kb-mh';
    head.innerHTML = '<span>生成时引用的资料</span><span class="mh-act">完成</span>';
    head.querySelector('.mh-act').addEventListener('click', (e) => {
      e.stopPropagation();
      docKbMenu.hidden = true;
    });
    docKbMenu.appendChild(head);

    docKbMenu.appendChild(mkKbItem({
      label: '不启用（直接生成）',
      sub: '',
      checked: !docKbAll && docKbIds.length === 0,
      onClick: () => {
        docKbAll = false;
        docKbIds = [];
        updateDocKbVal();
        renderDocKbMenu();
      },
    }));

    docKbMenu.appendChild(mkKbItem({
      label: '整个知识库',
      sub: docKbDocs.length ? `${docKbDocs.length} 篇` : '暂无文档',
      checked: docIsAll(),
      partial: !docIsAll() && (docKbIds.length > 0),
      onClick: () => {
        docKbAll = docIsAll() ? false : true;
        docKbIds = docKbAll ? docKbDocs.map(d => d.id) : [];
        updateDocKbVal();
        renderDocKbMenu();
      },
    }));

    if (!docKbDocs.length) {
      const hint = document.createElement('div');
      hint.className = 'item';
      hint.style.cursor = 'default';
      hint.innerHTML = '<span style="color:var(--text-2);font-size:12.5px">暂无已索引文档，到「知识库管理」导入</span>';
      docKbMenu.appendChild(hint);
      docKbMenu.scrollTop = keepScroll;
      return;
    }

    const sep = document.createElement('div');
    sep.className = 'kb-sep';
    docKbMenu.appendChild(sep);

    docKbDocs.forEach(d => {
      const on = docKbIds.includes(d.id);
      docKbMenu.appendChild(mkKbItem({
        label: d.name,
        sub: (d.type || '').toUpperCase(),
        checked: on,
        onClick: () => {
          docKbAll = false;
          docKbIds = on ? docKbIds.filter(x => x !== d.id) : [...docKbIds, d.id];
          updateDocKbVal();
          renderDocKbMenu();
        },
      }));
    });
    docKbMenu.scrollTop = keepScroll;
  }

  document.addEventListener('click', () => { docKbMenu.hidden = true; });

  // 默认引用整个知识库（如有已索引文档），让生成默认即带 RAG 增强
  (async function initDocKb() {
    try {
      const j = await (await fetch('/api/kb/list')).json();
      docKbDocs = (j.docs || []).filter(d => d.status === 'ready');
      if (docKbDocs.length) {
        docKbAll = true;
        docKbIds = docKbDocs.map(d => d.id);
      }
      updateDocKbVal();
    } catch (_) { updateDocKbVal(); }
  })();

  function setStep(n, state) { // state: 'pending' | 'active' | 'done'
    const step = docSteps[n];
    if (!step) return;
    const num = step.querySelector('.num');
    num.classList.remove('pending', 'active', 'done');
    num.classList.add(state);
  }

  function setGenBtnText(txt) {
    const el = document.getElementById('doc-gen-txt');
    if (el) el.textContent = txt;
  }

  // 大纲项：可改、可删、可加。生成过程中锁定，避免边写边改。
  function renderOutline(list) {
    docOutlineList.innerHTML = '';
    (list || []).forEach((sec) => appendOutlineItem(sec));
    appendOutlineAdd();
    renumberOutline();
  }

  function appendOutlineItem(text) {
    const el = document.createElement('div');
    el.className = 'oi';
    el.innerHTML = '<span class="ix"></span>' +
      '<span class="ot" contenteditable="true" spellcheck="false"></span>' +
      '<button class="oi-del" type="button" title="删除这一章">×</button>';
    el.querySelector('.ot').textContent = String(text || '');
    const addRow = docOutlineList.querySelector('.oi-add');
    if (addRow) docOutlineList.insertBefore(el, addRow);
    else docOutlineList.appendChild(el);
    el.querySelector('.ot').addEventListener('input', () => { markOutlineEdited(); });
    el.querySelector('.oi-del').addEventListener('click', () => {
      el.remove();
      renumberOutline();
      markOutlineEdited();
    });
    return el;
  }

  function appendOutlineAdd() {
    if (!docOutlineList.querySelector('.oi-add')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'oi-add';
      btn.textContent = '＋ 添加章节';
      btn.addEventListener('click', () => {
        const el = appendOutlineItem('');
        renumberOutline();
        el.querySelector('.ot').focus();
        markOutlineEdited();
      });
      docOutlineList.appendChild(btn);
    }
  }

  function renumberOutline() {
    docOutlineList.querySelectorAll('.oi').forEach((el, i) => {
      el.dataset.idx = i;
      const ix = el.querySelector('.ix');
      if (ix) ix.textContent = i + 1;
    });
  }

  function collectOutline() {
    return [...docOutlineList.querySelectorAll('.oi .ot')]
      .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((s) => s.length > 0);
  }

  // 用户改过大纲：把已生成的结果标记为「可重新生成」
  function markOutlineEdited() {
    if (docStage === 'generating') return;
    docOutlineHint.textContent = '已修改 · 确认后点「重新生成文档」';
    if (docStage !== 'idle') {
      docStage = 'outline';
      setGenBtnText('重新生成文档');
    }
  }

  function lockOutline(locked) {
    docOutlineList.classList.toggle('locked', !!locked);
    docOutlineList.querySelectorAll('.oi .ot').forEach((n) => {
      n.setAttribute('contenteditable', locked ? 'false' : 'true');
    });
    const add = docOutlineList.querySelector('.oi-add');
    if (add) add.disabled = !!locked;
  }

  function resetOutlineUI() {
    docOutlineList.innerHTML = '';
    docOutlineList.classList.remove('locked');
    docStage = 'idle';
    docOutlineTheme = '';
    setGenBtnText('生成大纲');
    const regen = document.getElementById('doc-outline-regen');
    if (regen) regen.hidden = true;
    docOutlineHint.textContent = '填写主题后点「生成大纲」，确认结构再撰写';
  }
  function markWriting(i) {
    docOutlineList.querySelectorAll('.oi').forEach(el => el.classList.remove('writing'));
    const el = docOutlineList.querySelector(`.oi[data-idx="${i}"]`);
    if (el) el.classList.add('writing');
  }

  // 生成结果的参考来源（可点开原文核对）
  function renderDocRefs(list) {
    if (!docRefList) return;
    docRefList.innerHTML = '';
    if (!list.length) { docRefList.hidden = true; return; }
    const head = document.createElement('div');
    head.className = 'dr-h';
    head.textContent = `参考来源 · ${list.length} 条`;
    docRefList.appendChild(head);
    list.forEach((r, i) => {
      const el = document.createElement('a');
      el.className = 'dr';
      const page = r.page && r.loc && /第\s*\d+\s*页/.test(r.loc) ? `#page=${r.page}` : '';
      el.href = r.docId ? `/api/kb/${r.docId}/raw${page}` : '#';
      el.target = '_blank';
      el.rel = 'noopener';
      el.innerHTML = `<span class="dr-n">${i + 1}</span><span class="dr-t"></span><span class="dr-l"></span>`;
      el.querySelector('.dr-t').textContent = `《${r.doc}》`;
      el.querySelector('.dr-l').textContent = r.loc || '';
      el.title = r.snippet || '';
      docRefList.appendChild(el);
    });
    docRefList.hidden = false;
  }

  docToKb.addEventListener('click', async () => {
    if (!currentGenFile || docToKb.disabled) return;
    const prev = docToKb.textContent;
    docToKb.disabled = true;
    docToKb.textContent = '入库中…';
    docKbStatus.textContent = '';
    docKbStatus.className = 'kb-status';
    let docId = null;
    try {
      const r = await fetch('/api/gen/' + encodeURIComponent(currentGenFile) + '/to-kb', { method: 'POST' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || '入库失败');
      docId = d.id || null;
      // 入库走异步队列：等待状态推进到终态再给结论
      await waitForIngest(docId ? [docId] : []);
      const finalDoc = (kbAllDocs || []).find((x) => x.id === docId);
      if (finalDoc && finalDoc.status === 'failed') throw new Error(finalDoc.error || '索引失败');
      docToKb.textContent = '已存入知识库';
      docToKb.className = 'dl-btn kb done';
      docKbStatus.textContent = ((finalDoc && finalDoc.chunkCount) || 0) + ' 个片段';
      docKbStatus.className = 'kb-status ok';
    } catch (e) {
      docToKb.disabled = false;
      docToKb.textContent = prev;
      docToKb.className = 'dl-btn kb';
      docKbStatus.textContent = e.message;
      docKbStatus.className = 'kb-status err';
    }
  });

  // 加载某文档的版本历史，填充回退下拉
  async function loadVersions(docId) {
    if (!docModVer) return;
    try {
      const r = await fetch('/api/gen/state/' + encodeURIComponent(docId));
      if (!r.ok) { if (docModHist) docModHist.hidden = true; return; }
      const d = await r.json();
      docModVer.innerHTML = '';
      (d.versions || []).forEach((v) => {
        const opt = document.createElement('option');
        opt.value = v.v;
        const when = new Date(v.ts || Date.now());
        const p = (n) => String(n).padStart(2, '0');
        const t = `${p(when.getMonth() + 1)}-${p(when.getDate())} ${p(when.getHours())}:${p(when.getMinutes())}`;
        const inst = v.instruction ? ` · ${v.instruction}` : '（初稿）';
        opt.textContent = `v${v.v} ${t} · ${v.sectionCount} 章${inst}`;
        if (v.v === d.currentVersion) opt.selected = true;
        docModVer.appendChild(opt);
      });
      if (docModHist) docModHist.hidden = (d.versions || []).length < 2;
    } catch (_) {
      if (docModHist) docModHist.hidden = true;
    }
  }

  // 应用一次修改结果到下载区与状态位
  function applyModMeta(m) {
    docDl.href = m.downloadUrl;
    docDl.setAttribute('download', (m.theme || '文档') + '.' + m.ext);
    docDl.textContent = '下载 ' + m.ext.toUpperCase();
    const refN = (m.references || []).length;
    docDlMeta.textContent = `${m.format} · ${m.sectionCount} 章节 · ${(m.size / 1024).toFixed(1)} KB · 当前 v${m.currentVersion}${refN ? ` · 引用 ${refN} 条资料` : ''}`;
    currentDocId = m.docId;
    currentGenFile = decodeURIComponent((m.downloadUrl || '').split('/').pop() || m.file || '');
  }

  function runModify() {
    if (!currentDocId) return;
    const instruction = (docModInput.value || '').trim();
    if (!instruction) { docStatus.textContent = '请先输入修改意见'; docStatus.classList.add('err'); return; }
    docStatus.classList.remove('err');
    docModBtn.disabled = true;
    docModInput.disabled = true;
    docModStatus.textContent = '正在按意见修改…';
    docModStatus.className = 'mod-status';
    docStatus.textContent = '正在按修改意见修订文档…';

    fetch('/api/gen/modify-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docId: currentDocId, instruction, modelRef: docModelRef, attachIds: genAttachIds() }),
    }).then(async (resp) => {
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || '修改请求失败');
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const t = block.trim();
          if (!t.startsWith('data:')) continue;
          const data = t.slice(5).trim();
          if (data === '[DONE]') continue;
          let j; try { j = JSON.parse(data); } catch (_) { continue; }
          if (j.type === 'modifying' || j.type === 'render') {
            docStatus.textContent = j.label || '正在修订…';
          } else if (j.type === 'done') {
            const m = j.meta;
            applyModMeta(m);
            docModStatus.textContent = `已修改至 v${m.currentVersion}，可继续修改或回退`;
            docModStatus.className = 'mod-status ok';
            docStatus.textContent = `已按意见修改（v${m.currentVersion}），可继续修改或回退到旧版本。`;
            loadVersions(m.docId);
          } else if (j.type === 'error') {
            throw new Error(j.message || '修改失败');
          }
        }
      }
    }).catch((e) => {
      docModStatus.textContent = e.message;
      docModStatus.className = 'mod-status err';
      docStatus.textContent = '修改失败：' + e.message;
      docStatus.classList.add('err');
    }).finally(() => {
      docModBtn.disabled = false;
      docModInput.disabled = false;
    });
  }

  if (docModBtn) docModBtn.addEventListener('click', runModify);
  if (docModInput) docModInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runModify(); } });

  if (docModRevert) docModRevert.addEventListener('click', async () => {
    if (!currentDocId || !docModVer) return;
    const v = docModVer.value;
    if (!v) return;
    docModRevert.disabled = true;
    docModStatus.textContent = '正在回退…';
    docModStatus.className = 'mod-status';
    try {
      const r = await fetch('/api/gen/revert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId: currentDocId, v: Number(v) }),
      });
      const m = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(m.error || '回退失败');
      applyModMeta(m);
      docModStatus.textContent = `已回退到 v${m.currentVersion}`;
      docModStatus.className = 'mod-status ok';
      docStatus.textContent = `已回退到第 v${m.currentVersion} 版。`;
      loadVersions(m.docId);
    } catch (e) {
      docModStatus.textContent = e.message;
      docModStatus.className = 'mod-status err';
    } finally {
      docModRevert.disabled = false;
    }
  });

  // —— 第二步：按「用户确认后的大纲」撰写并排版 ——
  async function runGenerate(theme) {
    docStage = 'generating';
    docStatus.classList.remove('err');
    docStatus.textContent = '正在按确认的大纲逐章撰写…';
    docDlWrap.style.display = 'none';
    currentGenFile = null;
    currentDocId = null;
    if (docModWrap) docModWrap.hidden = true;
    if (docModInput) docModInput.value = '';
    if (docModHist) docModHist.hidden = true;
    if (docModStatus) { docModStatus.textContent = ''; docModStatus.className = 'mod-status'; }
    if (docToKb) { docToKb.disabled = false; docToKb.textContent = '存入知识库'; docToKb.className = 'dl-btn kb'; }
    if (docKbStatus) { docKbStatus.textContent = ''; docKbStatus.className = 'kb-status'; }
    if (docRefList) { docRefList.hidden = true; docRefList.innerHTML = ''; }
    docOutlineHint.textContent = '结构已确认并锁定，正在撰写…';
    lockOutline(true);
    docGenBtn.disabled = true;
    setGenBtnText('生成中…');
    setStep(0, 'done'); setStep(1, 'done'); setStep(2, 'active');

    function handleBlock(block) {
      block.split('\n').forEach(line => {
        const t = line.trim();
        if (!t.startsWith('data:')) return;
        const data = t.slice(5).trim();
        if (data === '[DONE]') return;
        let j;
        try { j = JSON.parse(data); } catch (_) { return; }
        if (j.type === 'stage') {
          // 如实告诉用户这轮谁在写：云端 → 本地 → 模板
          const modelTag = j.model ? ` ${j.model}` : '';
          const who = j.engine === 'cloud-llm' ? `云端模型${modelTag}`
            : j.engine === 'local-llm' ? `本地模型${modelTag}` : '';
          const verb = docStage === 'generating' ? '按确认的结构撰写' : '规划结构';
          let msg = who ? `${who} 正在${verb}…` : `正在按模板${verb}…`;
          if (j.memory && j.memory.used) {
            msg += j.memory.prior ? `（已参考 ${j.memory.prior} 次历史与写作偏好）` : '（已参考写作偏好）';
          }
          if (j.attachments && j.attachments.count) {
            const a = j.attachments;
            msg += `（已附加 ${a.count} 个资料${a.images && a.images.length ? `，含 ${a.images.length} 张图片` : ''}）`;
            if (a.note) setGaHint(a.note, 'err');
          }
          docStatus.textContent = msg;
        } else if (j.type === 'attach-progress') {
          docStatus.textContent = `正在读取附件图片 ${j.index}/${j.total}：${j.name}…`;
        } else if (j.type === 'outline') {
          if (!j.locked) renderOutline(j.outline);
          docOutlineHint.textContent = `已生成 ${j.outline.length} 个章节`;
          setStep(1, 'done'); setStep(2, 'active');
          docStatus.textContent = '正在逐章撰写…';
        } else if (j.type === 'section') {
          markWriting(j.index);
          docStatus.textContent = `正在撰写第 ${j.index + 1}/${j.total} 章：${j.title}`;
        } else if (j.type === 'section-done') {
          const el = docOutlineList.querySelector(`.oi[data-idx="${j.index}"]`);
          if (el) el.classList.remove('writing');
        } else if (j.type === 'render') {
          docStatus.textContent = (j.label || '正在排版文件') + '…';
        } else if (j.type === 'done') {
          const m = j.meta;
          setStep(2, 'done');
          docDl.href = m.downloadUrl;
          docDl.setAttribute('download', m.file);
          docDl.textContent = '下载 ' + m.ext.toUpperCase();
          const ec = m.engineCounts || {};
          let engine = m.engine === 'cloud-llm' ? `云端模型 ${m.engineModel}`
            : m.engine === 'local-llm' ? `本地模型 ${m.engineModel}` : '模板引擎';
          // 中途云端失败会逐章回退本地，把混合情况说清楚，别让人以为整篇都是云端写的
          if (ec.cloud && ec.local) engine += `（云端 ${ec.cloud} 章 / 本地 ${ec.local} 章）`;
          const nativeTag = m.native ? '原生文件' : '兼容格式';
          const refN = (m.references || []).length;
          const atDone = m.attachments;
          docDlMeta.textContent = `${m.format} · ${m.sectionCount} 章节 · ${(m.size / 1024).toFixed(1)} KB · ${engine}${refN ? ` · 引用 ${refN} 条资料` : ''}${atDone && atDone.count ? ` · 参考 ${atDone.count} 个附件` : ''}`;
          docDlMeta.title = nativeTag;
          if (atDone && atDone.count) {
            if (atDone.note) setGaHint(atDone.note, 'err');
            else setGaHint(`已依据 ${atDone.count} 个附件撰写，文末列出来源`, 'ok');
          }
          docDlWrap.style.display = 'flex';
          currentGenFile = decodeURIComponent((m.downloadUrl || '').split('/').pop() || m.file || '');
          currentDocId = m.docId || null;
          if (docModWrap) docModWrap.hidden = !currentDocId;
          if (currentDocId) loadVersions(currentDocId);
          docToKb.disabled = false;
          docToKb.textContent = '存入知识库';
          docToKb.className = 'dl-btn kb';
          docKbStatus.textContent = '';
          docKbStatus.className = 'kb-status';
          renderDocRefs(m.references || []);
          docStatus.textContent = refN
            ? `生成完成，文末已附「参考来源」${refN} 条${atDone && atDone.count ? `（含上传附件）` : ''}，可下载。`
            : '生成完成，可下载。';
          refreshMemoryList();
        } else if (j.type === 'error') {
          docStatus.textContent = '生成失败：' + j.message;
          docStatus.classList.add('err');
          setStep(1, 'pending'); setStep(2, 'pending');
        }
      });
    }

    try {
      const resp = await fetch('/api/gen/generate-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme, docType, outline: collectOutline(), ...docKbScope(), template: docTemplate, useAI: docUseAI, modelRef: docModelRef, attachIds: genAttachIds() }),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        throw new Error(err.error || '生成请求失败');
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          handleBlock(block);
        }
      }
      if (buf.trim()) handleBlock(buf);
    } catch (e) {
      docStatus.textContent = '生成失败：' + e.message;
      docStatus.classList.add('err');
      setStep(1, 'pending'); setStep(2, 'pending');
    } finally {
      docGenBtn.disabled = false;
      docOutlineList.querySelectorAll('.oi').forEach(el => el.classList.remove('writing'));
      if (docStage === 'generating') docStage = 'outline';
      lockOutline(false);
      setGenBtnText(docStage === 'outline' ? '重新生成文档' : '生成大纲');
    }
  }

  // —— 第一步：只出大纲，先给用户看和改，不直接写全文 ——
  async function runOutline(theme) {
    docStatus.classList.remove('err');
    docStatus.textContent = genAttachIds().length ? '正在读取附件资料并规划结构…' : '正在按主题规划结构…';
    docDlWrap.style.display = 'none';
    if (docRefList) { docRefList.hidden = true; docRefList.innerHTML = ''; }
    docOutlineList.innerHTML = '';
    docOutlineHint.textContent = '模型规划中…';
    docGenBtn.disabled = true;
    setGenBtnText('规划中…');
    setStep(0, 'done'); setStep(1, 'active'); setStep(2, 'pending');
    try {
      const r = await fetch('/api/gen/outline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme, docType, useAI: docUseAI, modelRef: docModelRef, attachIds: genAttachIds() }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || '大纲生成失败');
      renderOutline(j.outline || []);
      docOutlineTheme = theme;
      docStage = 'outline';
      const regen = document.getElementById('doc-outline-regen');
      if (regen) regen.hidden = false;
      docOutlineHint.textContent = `${(j.outline || []).length} 个章节 · 可直接点击修改`;
      const byWho = j.engine === 'cloud-llm' ? '云端模型' : j.engine === 'local-llm' ? '本地模型' : '模板';
      const atOutline = j.attachments;
      if (atOutline && atOutline.note) setGaHint(atOutline.note, 'err');
      else if (atOutline && atOutline.count) setGaHint(`大纲已按 ${atOutline.count} 个附件内容规划`, 'ok');
      const atTag = atOutline && atOutline.count ? `，已参考 ${atOutline.count} 个附件` : '';
      docStatus.textContent = j.engine === 'template'
        ? `已按模板给出结构${atTag}。确认或修改章节后，点「开始撰写」生成文档。`
        : `已将大纲交给${byWho}规划${atTag}。可点击修改章节名、删改增章节，确认后点「开始撰写」。`;
      setStep(1, 'done'); setStep(2, 'pending');
      setGenBtnText('开始撰写');
    } catch (e) {
      docStatus.textContent = '大纲生成失败：' + e.message;
      docStatus.classList.add('err');
      docStage = 'idle';
      docOutlineHint.textContent = '未生成大纲，可重试';
      setGenBtnText('生成大纲');
      setStep(1, 'pending');
    } finally {
      docGenBtn.disabled = false;
    }
  }

  docGenBtn.addEventListener('click', () => {
    const theme = docTheme.value.trim();
    if (!theme) {
      docStatus.textContent = '请先填写文档主题';
      docStatus.classList.add('err');
      docTheme.focus();
      return;
    }
    if (genAttachBusy()) {
      docStatus.textContent = '附件还在解析，稍等一下';
      docStatus.classList.add('err');
      return;
    }
    if (genAttachItems.some((a) => a.status === 'error')) {
      docStatus.textContent = '有附件解析失败，请先移除再生成';
      docStatus.classList.add('err');
      return;
    }
    if (docStage === 'generating') return;
    if (docStage === 'outline') return runGenerate(theme);
    return runOutline(theme);
  });

  // 主题改了 → 旧大纲作废，回到「先生成大纲」
  if (docTheme) {
    docTheme.addEventListener('input', () => {
      if (docStage !== 'outline' || !docOutlineTheme) return;
      if (docTheme.value.trim() === docOutlineTheme) return;
      resetOutlineUI();
      docStatus.classList.remove('err');
      docStatus.textContent = '主题已修改，请重新生成大纲。';
    });
  }

  // 重新规划：丢掉当前结构，按当前主题重出
  const docOutlineRegen = document.getElementById('doc-outline-regen');
  if (docOutlineRegen) {
    docOutlineRegen.addEventListener('click', () => {
      if (docStage === 'generating') return;
      const theme = docTheme.value.trim();
      if (!theme) { docStatus.textContent = '请先填写文档主题'; docStatus.classList.add('err'); docTheme.focus(); return; }
      docOutlineList.innerHTML = '';
      runOutline(theme);
    });
  }

  // ============ 7. 模型管理（真实读取本机 Ollama / 拉取新模型 / 云端接入） ============
  const mmList = document.getElementById('mm-local-list');
  const mmStatus = document.getElementById('mm-status');
  const mmAddBtn = document.getElementById('mm-add-btn');

  function fmtSize(bytes) {
    if (!bytes) return '—';
    return (bytes / 1e9).toFixed(2) + ' GB';
  }

  function renderModelCard(m, current) {
    const el = document.createElement('div');
    el.className = 'model-card';
    const badge = m.id === current
      ? '<span class="mc-badge cur">当前</span>'
      : m.kind === 'embedding'
        ? '<span class="mc-badge local">向量</span>'
        : m.kind === 'rerank'
          ? '<span class="mc-badge cloud">重排</span>'
          : '<span class="mc-badge local">本地</span>';
    const usage = m.kind === 'chat' ? '对话生成' : m.kind === 'embedding' ? '知识库向量化' : '检索重排';
    // 工具能力标签：对话模型才显示。native=原生工具接口；text=文本协议驱动（两者都能调工具）
    let toolTag = '';
    if (m.kind === 'chat') {
      if (m.toolMode === 'native') {
        toolTag = '<span class="mc-tag native" title="该模型自带 Ollama 原生工具接口（tools）。当前问答默认走文本协议驱动，也可在「系统设置 → 运行模式」切到原生工具通道。">支持工具调用</span>';
      } else {
        toolTag = '<span class="mc-tag text" title="该模型不支持原生工具接口；灵犀通过文本协议（CALL 指令）驱动它调用工具，无需更换模型，效果一致。">仅文本协议</span>';
      }
    }
    el.innerHTML = `<div class="mc-top"><span class="mc-name"></span><span class="mc-tags">${badge}${toolTag}</span></div>
      <div class="mc-meta">
        <div class="m"><span class="mk">规格</span><span class="mv">${escHtml(m.paramSize || '-')} · ${escHtml(m.quant || '-')}</span></div>
        <div class="m"><span class="mk">体积</span><span class="mv">${fmtSize(m.size)}</span></div>
        <div class="m"><span class="mk">用途</span><span class="mv">${usage}</span></div>
      </div>`;
    el.querySelector('.mc-name').textContent = m.id;

    const acts = document.createElement('div');
    acts.className = 'mc-acts';

    if (m.kind === 'chat') {
      const use = document.createElement('button');
      use.className = 'btn ghost';
      if (m.id === current) {
        use.textContent = '当前使用中';
        use.disabled = true;
        use.style.opacity = '.6';
        use.style.cursor = 'default';
      } else {
        use.textContent = '设为当前';
        use.onclick = async () => {
          use.disabled = true;
          use.textContent = '设置中…';
          try {
            const r = await fetch('/api/models/default', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: m.id }),
            });
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || '设置失败');
            await refreshModels();
            initModels(); // 同步问答页顶部模型标签
          } catch (e) {
            alert('设置失败：' + e.message);
            use.disabled = false;
            use.textContent = '设为当前';
          }
        };
      }
      acts.appendChild(use);
    }

    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    acts.appendChild(spacer);

    const del = document.createElement('button');
    del.className = 'btn ghost danger';
    del.textContent = '删除';
    del.onclick = async () => {
      const tip = m.kind === 'embedding'
        ? `「${m.id}」是知识库向量化模型，删除后知识库将无法检索。确定删除？`
        : `确定从本机删除模型「${m.id}」？需要时可重新拉取。`;
      if (!confirm(tip)) return;
      del.disabled = true;
      del.textContent = '删除中…';
      try {
        const r = await fetch('/api/models/' + encodeURIComponent(m.id), { method: 'DELETE' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || '删除失败');
        await refreshModels();
        initModels();
        loadCatalog();
      } catch (e) {
        alert('删除失败：' + e.message);
        del.disabled = false;
        del.textContent = '删除';
      }
    };
    acts.appendChild(del);

    el.appendChild(acts);
    return el;
  }

  async function refreshModels() {
    if (!mmList) return;
    try {
      const j = await (await fetch('/api/models')).json();
      if (!j.ollamaUp) {
        mmStatus.textContent = '未连接';
        mmStatus.className = 'mm-status err';
        mmList.innerHTML = '<div class="mm-empty">未检测到本地模型服务（Ollama）。若已安装，可到「系统设置 → 运行环境」一键启动，或确认已启动 ollama serve 后刷新本页。</div>';
        return;
      }
      mmStatus.textContent = `已连接 · ${j.ollamaBase} · ${j.models.length} 个模型`;
      mmStatus.className = 'mm-status ok';
      mmList.innerHTML = '';
      if (!j.models.length) {
        mmList.innerHTML = '<div class="mm-empty">本机暂无模型，点右上角「添加模型」拉取，或执行 ollama pull gemma3:4b。</div>';
        return;
      }
      j.models.forEach(m => mmList.appendChild(renderModelCard(m, j.defaultModel)));
    } catch (e) {
      mmStatus.textContent = '检测失败';
      mmStatus.className = 'mm-status err';
    }
  }

  // ---------- 添加模型弹窗 ----------
  const mmModal = document.getElementById('mm-modal');
  const mmName = document.getElementById('mm-name');
  const mmPullBtn = document.getElementById('mm-pull-btn');
  const mmCatalog = document.getElementById('mm-catalog');
  const pullBox = document.getElementById('mm-pull-box');
  const pullStatus = document.getElementById('mm-pull-status');
  const pullPct = document.getElementById('mm-pull-pct');
  const pullFill = document.getElementById('mm-pull-fill');
  const pullSub = document.getElementById('mm-pull-sub');
  const pullBar = pullBox ? pullBox.querySelector('.pull-bar') : null;

  function switchPane(pane) {
    document.querySelectorAll('.mtab').forEach(t => t.classList.toggle('active', t.dataset.pane === pane));
    document.querySelectorAll('.mpane').forEach(p => p.classList.toggle('active', p.dataset.paneBody === pane));
  }
  document.querySelectorAll('.mtab').forEach(t => {
    t.addEventListener('click', () => {
      switchPane(t.dataset.pane);
      // 从「添加模型」进来切到云端页签 = 新增，不是接着上一次的编辑
      if (t.dataset.pane === 'cloud') {
        editingCloudId = '';
        const title = mmModal?.querySelector('.modal-title');
        if (title) title.textContent = '添加云端模型';
        loadPresets();
        setCloudStatus(mcStatus, '', '');
      } else {
        const title = mmModal?.querySelector('.modal-title');
        if (title) title.textContent = '添加模型';
      }
    });
  });

  function openModal(pane) {
    if (!mmModal) return;
    mmModal.hidden = false;
    editingCloudId = '';
    switchPane(pane || 'local');
    const title = mmModal.querySelector('.modal-title');
    if (title) title.textContent = (pane === 'cloud') ? '添加云端模型' : '添加模型';
    loadCatalog();
    loadCloud();
    if (pane === 'cloud') loadPresets();
  }
  function closeModal() {
    if (mmModal) mmModal.hidden = true;
  }
  if (mmAddBtn) mmAddBtn.addEventListener('click', () => openModal('local'));
  const mmClose = document.getElementById('mm-close');
  if (mmClose) mmClose.addEventListener('click', closeModal);
  // 注意：不再因点击弹窗外的遮罩而关闭弹窗。新增 / 编辑云端模型时要填好几项，
  // 误点到遮罩会把已填内容全部丢掉，用户会以为「添加不上」。关闭统一走 X / 取消 / Esc。
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && mmModal && !mmModal.hidden) closeModal();
  });

  // 推荐模型清单
  async function loadCatalog() {
    if (!mmCatalog) return;
    try {
      const j = await (await fetch('/api/models/catalog')).json();
      if (!j.ollamaUp) {
        mmCatalog.innerHTML = '<div class="mm-empty">未连接本机 Ollama，暂时无法拉取。请先启动 ollama serve。</div>';
        return;
      }
      mmCatalog.innerHTML = '';
      j.items.forEach(it => {
        const el = document.createElement('div');
        el.className = 'cat-item';
        el.dataset.name = it.name;
        el.innerHTML = `<div class="ci-main">
            <div class="ci-name">${escHtml(it.label)}<span class="ci-code">${escHtml(it.name)}</span></div>
            <div class="ci-desc">${escHtml(it.desc)}</div>
          </div>
          <div class="ci-side">
            <span class="ci-size">${escHtml(it.size)}</span>
            ${it.installed
              ? '<span class="ci-tag ins">已安装</span>'
              : it.tag ? `<span class="ci-tag">${escHtml(it.tag)}</span>` : ''}
          </div>`;
        el.onclick = () => {
          if (pullRunning) return;
          mmName.value = it.name;
          mmCatalog.querySelectorAll('.cat-item').forEach(x => x.classList.toggle('on', x === el));
          mmName.focus();
        };
        mmCatalog.appendChild(el);
      });
    } catch (e) {
      mmCatalog.innerHTML = '<div class="mm-empty">推荐清单读取失败，可直接手填模型名。</div>';
    }
  }

  // 拉取进度渲染
  const PULL_LABEL = [
    [/^pulling manifest/, '获取模型清单'],
    [/^downloading/, '下载模型文件'],
    [/^verifying/, '校验文件完整性'],
    [/^writing manifest/, '写入模型清单'],
    [/^removing/, '清理临时文件'],
    [/^success/, '拉取完成'],
  ];
  function pullLabel(s) {
    for (const [re, label] of PULL_LABEL) if (re.test(s)) return label;
    return s || '处理中…';
  }
  function setPull(p) {
    if (!pullBox) return;
    pullStatus.textContent = pullLabel(p.status);
    const hasPct = typeof p.percent === 'number';
    if (hasPct) {
      pullBar?.classList.remove('indet');
      pullFill.style.width = p.percent + '%';
      pullPct.textContent = p.percent + '%';
    } else {
      pullBar?.classList.add('indet');
      pullFill.style.width = '';
      pullPct.textContent = '';
    }
    pullSub.textContent = p.total ? `${fmtSize(p.completed)} / ${fmtSize(p.total)}` : '';
  }

  let pullRunning = false;
  async function startPull() {
    if (pullRunning) return;
    const name = (mmName.value || '').trim();
    if (!name) {
      mmName.focus();
      pullBox.hidden = false;
      pullBox.className = 'pull-box err';
      pullStatus.textContent = '请先填写模型名称';
      pullSub.textContent = '';
      return;
    }
    pullRunning = true;
    mmPullBtn.disabled = true;
    const origHTML = mmPullBtn.innerHTML;
    mmPullBtn.innerHTML = '<span class="spin"></span> 拉取中';
    pullBox.hidden = false;
    pullBox.className = 'pull-box';
    setPull({ status: '正在连接模型库…', percent: null });

    try {
      const r = await fetch('/api/models/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!r.ok) {
        const d = await r.json().catch(() => ({}));
        throw new Error(d.error || `HTTP ${r.status}`);
      }
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let finished = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          let j;
          try {
            j = JSON.parse(payload);
          } catch {
            continue;
          }
          if (j.type === 'progress') {
            setPull(j);
          } else if (j.type === 'error') {
            throw new Error(j.message);
          } else if (j.type === 'done') {
            finished = true;
            pullBox.className = 'pull-box ok';
            pullStatus.textContent = '拉取完成，已加入本地模型列表';
            pullBar?.classList.remove('indet');
            pullFill.style.width = '100%';
            pullPct.textContent = '100%';
            pullSub.textContent = j.name || name;
          }
        }
      }
      await refreshModels();
      await loadCatalog();
      await initModels();
      if (!finished) {
        pullBox.className = 'pull-box err';
        pullStatus.textContent = '拉取未完成，请重试';
      }
    } catch (e) {
      pullBox.className = 'pull-box err';
      pullStatus.textContent = '拉取失败';
      pullPct.textContent = '';
      pullSub.textContent = e.message;
    } finally {
      pullRunning = false;
      mmPullBtn.disabled = false;
      mmPullBtn.innerHTML = origHTML;
    }
  }
  if (mmPullBtn) mmPullBtn.addEventListener('click', startPull);
  if (mmName) {
    mmName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        startPull();
      }
    });
  }

  // ---------- 云端模型：清单 / 新增 / 编辑 / 删除 / 单条测试 ----------
  const cloudEnable = document.getElementById('cloud-enable');
  const cloudStatus = document.getElementById('cloud-status');
  const mmCloudList = document.getElementById('mm-cloud-list');
  const mmCloudStatus = document.getElementById('mm-cloud-status');
  const mmCloudAdd = document.getElementById('mm-cloud-add');
  const mcName = document.getElementById('mc-name');
  const mcBase = document.getElementById('mc-base');
  const mcKey = document.getElementById('mc-key');
  const mcModel = document.getElementById('mc-model');
  const mcSave = document.getElementById('mc-save');
  const mcTest = document.getElementById('mc-test');
  const mcStatus = document.getElementById('mc-status');
  const mcPresets = document.getElementById('mc-presets');
  let cloudList = [];
  let editingCloudId = '';
  let presetsLoaded = false;

  function setCloudStatus(el, text, cls) {
    if (!el) return;
    el.textContent = text || '';
    el.className = 'cloud-status' + (cls ? ' ' + cls : '');
  }

  // 徽章语义要能一眼分清四种状态：可用 / 缺 Key / 条目停用 / 总开关关闭
  function cloudBadge(p) {
    if (!p.masterOn) return '<span class="mc-badge cloud">总开关关闭</span>';
    if (!p.hasKey) return '<span class="mc-badge cloud">缺 API Key</span>';
    if (!p.enabled) return '<span class="mc-badge cloud">已停用</span>';
    return '<span class="mc-badge cur">可用</span>';
  }

  function renderCloudList(models) {
    cloudList = models || [];
    if (!mmCloudList) return;
    const usable = cloudList.filter((p) => p.usable).length;
    if (mmCloudStatus) {
      mmCloudStatus.textContent = cloudList.length ? `${cloudList.length} 条 · ${usable} 条可用` : '尚未配置';
      mmCloudStatus.className = 'mm-status ' + (usable ? 'ok' : '');
    }
    mmCloudList.innerHTML = '';
    if (!cloudList.length) {
      mmCloudList.innerHTML = '<div class="mm-empty">还没有云端模型。点下方「添加云端模型」，支持 DeepSeek、百炼、硅基流动等任意 OpenAI 兼容接口。</div>';
      return;
    }
    cloudList.forEach((p) => mmCloudList.appendChild(renderCloudCard(p)));
  }

  function renderCloudCard(p) {
    const el = document.createElement('div');
    el.className = 'model-card';

    const top = document.createElement('div');
    top.className = 'mc-top';
    const name = document.createElement('span');
    name.className = 'mc-name';
    name.textContent = p.name || p.model || '云端模型';
    top.appendChild(name);

    const right = document.createElement('div');
    right.style.display = 'flex';
    right.style.alignItems = 'center';
    right.style.gap = '10px';
    right.innerHTML = cloudBadge(p);
    // 每条独立开关：总开关关着时仍然可点，避免用户误以为「这条坏了」
    const sw = document.createElement('button');
    sw.className = 'toggle mc-switch' + (p.enabled ? ' on' : '');
    sw.title = p.enabled ? '停用这条' : '启用这条';
    sw.innerHTML = '<span class="knob"></span>';
    sw.onclick = async () => {
      sw.disabled = true;
      try {
        const r = await fetch('/api/cloud/models/' + encodeURIComponent(p.id) + '/enable', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !p.enabled }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || '操作失败');
        await loadCloud();
        await initModels();
      } catch (e) {
        alert('操作失败：' + e.message);
        sw.disabled = false;
      }
    };
    right.appendChild(sw);
    top.appendChild(right);
    el.appendChild(top);

    const sub = document.createElement('div');
    sub.className = 'mc-sub';
    sub.textContent = p.baseUrl || '（未填写 Base URL）';
    el.appendChild(sub);

    const meta = document.createElement('div');
    meta.className = 'mc-meta';
    const cell = (k, v) => `<div class="m"><span class="mk">${k}</span><span class="mv">${escHtml(v)}</span></div>`;
    meta.innerHTML = cell('模型', p.model || '—') + cell('密钥', p.hasKey ? p.keyMask : '未填写');
    el.appendChild(meta);

    const hint = document.createElement('div');
    hint.className = 'cloud-status';
    el.appendChild(hint);

    const acts = document.createElement('div');
    acts.className = 'mc-acts';
    const mkBtn = (text, cls, fn) => {
      const b = document.createElement('button');
      b.className = 'btn ghost' + (cls ? ' ' + cls : '');
      b.textContent = text;
      b.onclick = fn;
      acts.appendChild(b);
      return b;
    };
    mkBtn('测试', '', async () => {
      setCloudStatus(hint, '正在连接…', 'busy');
      try {
        const r = await fetch('/api/cloud/models/' + encodeURIComponent(p.id) + '/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        const j = await r.json().catch(() => ({}));
        if (j.ok) {
          const extra = j.models && j.models.length ? `　可用模型：${j.models.slice(0, 4).join('、')}` : '';
          setCloudStatus(hint, `连接成功（${j.ms} ms）${extra}`, 'ok');
        } else {
          setCloudStatus(hint, '连接失败：' + (j.error || '未知错误'), 'err');
        }
      } catch (e) {
        setCloudStatus(hint, '连接失败：' + e.message, 'err');
      }
    });
    mkBtn('编辑', '', () => openCloudModal(p));
    const spacer = document.createElement('span');
    spacer.className = 'spacer';
    acts.appendChild(spacer);
    mkBtn('删除', 'danger', async () => {
      if (!confirm(`删除云端模型「${p.name || p.model}」？\n这条的密钥与配置会一并移除，不影响其它条目。`)) return;
      try {
        const r = await fetch('/api/cloud/models/' + encodeURIComponent(p.id), { method: 'DELETE' });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || '删除失败');
        await loadCloud();
        await initModels();
        refreshModels();
      } catch (e) {
        alert('删除失败：' + e.message);
      }
    });
    el.appendChild(acts);
    return el;
  }

  // 服务商预设：只填地址与常见模型名，不替用户填 Key（也没有 Key 可填）
  async function loadPresets() {
    if (presetsLoaded || !mcPresets) return;
    presetsLoaded = true;
    try {
      const j = await (await fetch('/api/cloud/presets')).json();
      mcPresets.innerHTML = '';
      (j.items || []).forEach((p) => {
        const chip = document.createElement('span');
        chip.className = 'preset-chip';
        chip.textContent = p.name;
        chip.onclick = () => {
          mcPresets.querySelectorAll('.preset-chip').forEach((x) => x.classList.toggle('on', x === chip));
          if (mcName && !mcName.value.trim()) mcName.value = p.name;
          // 地址强制带出（用户手填错的概率远大于故意改对的概率）；模型名在「为空或不在官方列表里」时也带出
          if (mcBase) mcBase.value = p.baseUrl;
          if (mcModel) {
            const cur = mcModel.value.trim();
            if (!cur || !(p.models || []).includes(cur)) mcModel.value = (p.models && p.models[0]) || '';
          }
          setCloudStatus(mcStatus, `已填入 ${p.name} 的接口地址与模型名，接着填 API Key 即可`, '');
          if (mcKey) mcKey.focus();
        };
        mcPresets.appendChild(chip);
      });
    } catch (_) {
      /* 预设拉不到不影响手填 */
    }
  }

  // 打开新增 / 编辑弹窗：编辑时密钥只显示掩码，留空表示不修改
  function openCloudModal(p) {
    if (!mmModal) return;
    editingCloudId = p ? p.id : '';
    mmModal.hidden = false;
    switchPane('cloud');
    loadPresets();
    const ph = p && p.hasKey ? `已保存 ${p.keyMask}，留空则不修改` : 'sk-...（仅存本机）';
    if (mcName) mcName.value = p ? p.name || '' : '';
    if (mcBase) mcBase.value = p ? p.baseUrl || '' : '';
    if (mcModel) mcModel.value = p ? p.model || '' : '';
    if (mcKey) { mcKey.value = ''; mcKey.placeholder = ph; }
    if (mcPresets) mcPresets.querySelectorAll('.preset-chip').forEach((x) => x.classList.remove('on'));
    setCloudStatus(mcStatus, '', '');
    const title = mmModal.querySelector('.modal-title');
    if (title) title.textContent = p ? '编辑云端模型' : '添加云端模型';
    setTimeout(() => (p ? mcModel : mcName)?.focus(), 30);
  }

  async function saveCloudEntry() {
    const body = {
      id: editingCloudId || undefined,
      name: (mcName && mcName.value || '').trim(),
      baseUrl: (mcBase && mcBase.value || '').trim(),
      // 粘贴 Key 时最容易混进空格/换行，统一去掉
      apiKey: (mcKey && mcKey.value || '').replace(/\s+/g, ''),
      model: (mcModel && mcModel.value || '').trim(),
      enabled: true,
    };
    if (!body.baseUrl) { setCloudStatus(mcStatus, '请填写 Base URL，形如 https://api.deepseek.com/v1', 'err'); return; }
    if (!body.model) { setCloudStatus(mcStatus, '请填写模型名称，如 deepseek-chat', 'err'); return; }
    if (!editingCloudId && !body.apiKey) { setCloudStatus(mcStatus, '请填写 API Key（仅保存在本机）', 'err'); return; }
    setCloudStatus(mcStatus, '保存中…', 'busy');
    try {
      const r = await fetch('/api/cloud/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || '保存失败');
      setCloudStatus(mcStatus, '已保存', 'ok');
      await loadCloud();
      await initModels();
      refreshModels();
      setTimeout(closeModal, 500);
    } catch (e) {
      setCloudStatus(mcStatus, '保存失败：' + e.message, 'err');
    }
  }

  async function testCloudEntry() {
    const body = {
      baseUrl: (mcBase && mcBase.value || '').trim(),
      apiKey: (mcKey && mcKey.value || '').replace(/\s+/g, ''),
      model: (mcModel && mcModel.value || '').trim(),
    };
    setCloudStatus(mcStatus, '正在连接…', 'busy');
    try {
      const url = editingCloudId
        ? '/api/cloud/models/' + encodeURIComponent(editingCloudId) + '/test'
        : '/api/cloud/test';
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await r.json();
      if (j.ok) {
        const extra = j.models && j.models.length ? `\n可用模型：${j.models.slice(0, 6).join('、')}` : '';
        setCloudStatus(mcStatus, `连接成功（${j.ms} ms，${j.via === 'models' ? '模型列表' : '对话探测'}）${extra}`, 'ok');
      } else {
        setCloudStatus(mcStatus, '连接失败：' + (j.error || '未知错误'), 'err');
      }
    } catch (e) {
      setCloudStatus(mcStatus, '连接失败：' + e.message, 'err');
    }
  }

  async function loadCloud() {
    try {
      const j = await (await fetch('/api/cloud')).json();
      renderCloudList(j.models || []);
      if (cloudEnable) cloudEnable.classList.toggle('on', !!j.masterOn);
      const usable = (j.models || []).filter((p) => p.usable).length;
      setCloudStatus(
        cloudStatus,
        j.masterOn
          ? usable
            ? `云端已启用 · ${usable} 条可用`
            : j.count
              ? '总开关已开，但没有可用条目（检查 Key 或条目开关）'
              : '还没有配置云端模型'
          : '云端总开关已关闭，问答与文档生成只用本地模型',
        j.masterOn && usable ? 'ok' : ''
      );
    } catch (_) {
      /* 忽略：页面其余功能不受影响 */
    }
  }

  if (mmCloudAdd) mmCloudAdd.addEventListener('click', () => openCloudModal(null));
  if (mcSave) mcSave.addEventListener('click', saveCloudEntry);
  if (mcTest) mcTest.addEventListener('click', testCloudEntry);
  // 总开关：点完立刻落盘（通用开关只改样式，这里补持久化）
  if (cloudEnable) {
    cloudEnable.addEventListener('click', async () => {
      const on = cloudEnable.classList.contains('on');
      try {
        const r = await fetch('/api/cloud', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: on }),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || '保存失败');
        await loadCloud();
        await initModels();
      } catch (e) {
        alert('保存失败：' + e.message);
        cloudEnable.classList.toggle('on', !on);
      }
    });
  }

  // ============ 版本升级说明（首开新版本弹一次 + 全版本日志可查） ============
  const clModal = document.getElementById('changelog-modal');
  const clTitle = document.getElementById('cl-title');
  const clBody = document.getElementById('cl-body');
  const clAllBtn = document.getElementById('cl-all');

  function versionBlock(v, isCurrent) {
    const badge = isCurrent ? '<span class="cl-current-badge">当前版本</span>' : '';
    const items = (v.items || []).map((s) => `<li>${String(s).replace(/</g, '&lt;')}</li>`).join('');
    const date = v.date ? `<span class="cl-vdate">${v.date}</span>` : '';
    return `<div class="cl-version">
      <div class="cl-vhead">
        <span class="cl-vnum">v${v.version}</span>
        <span class="cl-vtitle">${String(v.title || '').replace(/</g, '&lt;')}</span>
        ${badge}${date}
      </div>
      <ul class="cl-items">${items}</ul>
    </div>`;
  }

  let clData = null; // { current, versions }
  let clMode = 'one'; // 'one' = 只看当前版本；'all' = 全部历史

  function renderChangelog() {
    if (!clData || !clBody) return;
    const list = clData.versions || [];
    if (clMode === 'all') {
      clTitle.textContent = '更新日志';
      clBody.innerHTML = list.map((v) => versionBlock(v, v.version === clData.current)).join('')
        || '<div class="mcp-empty">暂无更新记录</div>';
      if (clAllBtn) clAllBtn.hidden = true;
    } else {
      const cur = list.find((v) => v.version === clData.current);
      clTitle.textContent = cur ? `v${cur.version} 更新说明` : '版本更新说明';
      clBody.innerHTML = cur ? versionBlock(cur, true) : '<div class="mcp-empty">本次无更新记录</div>';
      if (clAllBtn) clAllBtn.hidden = false;
    }
    clBody.scrollTop = 0;
  }

  function openChangelog(mode) {
    clMode = mode || 'one';
    renderChangelog();
    if (clModal) clModal.hidden = false;
  }
  function closeChangelog() {
    if (clModal) clModal.hidden = true;
  }

  document.getElementById('cl-close')?.addEventListener('click', closeChangelog);
  document.getElementById('cl-ok')?.addEventListener('click', closeChangelog);
  clModal?.addEventListener('click', (e) => { if (e.target === clModal) closeChangelog(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && clModal && !clModal.hidden) closeChangelog();
  });
  document.getElementById('set-changelog')?.addEventListener('click', () => openChangelog('all'));
  clAllBtn?.addEventListener('click', () => { clMode = 'all'; renderChangelog(); });

  // 首开检测：版本变了才弹，看完写盘（服务端记住，跨随机端口也只弹这一次）
  async function maybeShowChangelog() {
    try {
      const r = await fetch('/api/changelog');
      if (!r.ok) return;
      clData = await r.json();
      if (!clData || !clData.current) return;
      const seen = String(clData.seen || '');
      if (seen !== clData.current) {
        openChangelog('one');
        try {
          await fetch('/api/changelog/seen', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: clData.current }),
          });
        } catch (_) {}
      }
    } catch (_) {
      /* 拉不到更新日志不影响正常使用 */
    }
  }

  refreshModels();
  loadCloud();
  loadBootstrap();
  maybeShowChangelog();
});
