'use strict';
// Electron 主进程：拉起后端子进程 → 等它就绪 → 开窗口。
//
// 关键取舍：
//   - 后端跑在独立子进程里（sidecar），主进程只管窗口。重检索/向量化会把 CPU 打满，
//     放在主进程会让界面卡死。
//   - 端口由系统分配（后端 PORT=0），不用 8080，避免和用户机器上别的服务撞车。
//   - 关窗口 = 收进托盘，不退出。索引任务在后台跑着，直接退会很突然。

const { app, BrowserWindow, dialog, shell, ipcMain, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const { Sidecar } = require('./sidecar');
const { createTray } = require('./tray');
const updater = require('./updater');
// 与后端 lib/ollama-launch 共用：从文件系统判断 Ollama 是否安装，并在应用内拉起它的服务。
// 该模块零业务依赖，主进程 require 不会把后端那套 config / lib 也拖进来。
const ollamaLaunch = require('../lib/ollama-launch');

const isDev = !app.isPackaged;
const DEV_URL = process.env.LINGXI_DEV_URL || '';

// 视觉核对用（见 captureAndQuit）。生产构建下不会设置。
const SHOT_PATH = process.env.LINGXI_SHOT || '';
const SHOT_JS = process.env.LINGXI_SHOT_JS || '';
// 整屏截图：透明窗口用 capturePage 只能拿到空白图，要核对圆角/阴影只能从屏幕抓。
const SHOT_SCREEN = process.env.LINGXI_SHOT_SCREEN || '';

// 开发态与打包态必须用彼此独立的 userData：
//   - 否则两边共用同一个单实例锁，开着 dev 时打包版会以为"已有实例在跑"直接退出；
//   - 开发时的试验数据（知识库、会话）也会污染正式数据。
// 必须在 app ready 之前设置。
try {
  app.setPath('userData', path.join(app.getPath('appData'), isDev ? 'lingxi-dev' : 'Lingxi'));
} catch (_) {}
// 配置指针必须在任何 lib/config 被 require 之前定好：菜单里的「停用悬浮球」要落盘，
// 否则 config 模块会用项目根的默认 datadir.json，把设置写到 asar 里的只读位置。
process.env.LINGXI_POINTER = path.join(app.getPath('userData'), 'datadir.json');

let mainWin = null;
let setupWin = null;
let splashWin = null;
let sidecar = null;
let trayCtl = null;
let isQuitting = false;
let lastFailure = '';

// ---------- 路径解析 ----------
// 开发态：后端代码就是项目根。
// 打包态：后端被 electron-builder 复制到 resources/app-server（不能放 asar，子进程读不了 asar）。
function serverDir() {
  return isDev ? app.getAppPath() : path.join(process.resourcesPath, 'app-server');
}
function userPaths() {
  const base = app.getPath('userData');
  return {
    dataDir: path.join(base, 'data'),
    pointerPath: path.join(base, 'datadir.json'),
    logsDir: path.join(base, 'logs'),
    // 「初始化向导已看过」的标记。不能用 datadir.json 判断——那个只在用户改过目录后才存在，
    // 否则每次启动都会弹向导。
    markerPath: path.join(base, 'initialized.json'),
  };
}

// ---------- 用户配置（仅桌面壳关心的退出行为 / 悬浮球开关） ----------
// 复用 lib/config 的落盘逻辑：先指好指针文件路径，再 require，确保读到的是「当前数据目录」下的 config.json。
function readUserConfig() {
  try {
    process.env.LINGXI_POINTER = userPaths().pointerPath;
    return require('../lib/config').load();
  } catch (_) {
    return {};
  }
}
function closeActionIsQuit() {
  return readUserConfig().closeAction === 'quit';
}
function isFloatyEnabled() {
  return readUserConfig().floatyEnabled !== false;
}

// ---------- 桌面悬浮球（关闭主窗口后留在桌面的动态活动图标） ----------
let floatyWin = null;
let floatyPaused = false;
let floatyHidden = false;      // 「隐藏直到重启」只在本次进程内生效，不落盘
let lastFloatyPos = null;      // 拖动中暂存的最新悬浮球坐标，松开后落盘
let quickWin = null;          // 快捷问答浮窗
let quickPending = null;       // 窗口刚创建时替页面暂存「截图 / 剪贴板」载荷
let captureWin = null;        // 全屏框选层
let captureRestore = null;    // 截图结束后要恢复的窗口可见性
let captureTarget = 'quick';  // 截图结束后把图交给谁：'quick' 浮窗 / 'main' 主窗口
const FLOATY_POS_FILE = path.join(app.getPath('userData'), 'floaty.json');

function loadFloatyPos() {
  try { return JSON.parse(fs.readFileSync(FLOATY_POS_FILE, 'utf8')); } catch (_) { return null; }
}
function saveFloatyPos(p) {
  try { fs.writeFileSync(FLOATY_POS_FILE, JSON.stringify(p), 'utf8'); } catch (_) {}
}

function shouldShowFloaty() {
  if (!isFloatyEnabled() || isQuitting || floatyHidden) return false;
  // 主窗口不存在（已收进托盘）或不可见 / 最小化时，才显示悬浮球
  if (!mainWin || mainWin.isDestroyed()) return true;
  return !mainWin.isVisible() || mainWin.isMinimized();
}

function createFloaty() {
  if (floatyWin && !floatyWin.isDestroyed()) return floatyWin;
  const { screen } = require('electron');
  const area = screen.getPrimaryDisplay().workAreaSize;
  const pos = loadFloatyPos() || { x: area.width - 92, y: area.height - 92 };
  floatyWin = new BrowserWindow({
    width: 72, height: 72,
    x: Math.round(pos.x), y: Math.round(pos.y),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, spellcheck: false },
  });
  floatyWin.loadFile(path.join(__dirname, 'floaty.html'));
  floatyWin.once('ready-to-show', () => {
    if (shouldShowFloaty() && mainWin && !mainWin.isVisible()) floatyWin.show();
  });
  floatyWin.on('moved', () => {
    try { const b = floatyWin.getBounds(); saveFloatyPos({ x: b.x, y: b.y }); } catch (_) {}
  });
  floatyWin.on('closed', () => { floatyWin = null; });
  return floatyWin;
}

function destroyFloaty() {
  if (floatyWin && !floatyWin.isDestroyed()) { floatyWin.destroy(); floatyWin = null; }
}

function ensureFloaty() {
  createFloaty();
  updateFloatyVisibility();
}

// 悬浮球只在「主窗口收起（托盘态）/ 最小化且应用仍在运行」时显示
function updateFloatyVisibility() {
  if (!floatyWin || floatyWin.isDestroyed()) return;
  if (shouldShowFloaty()) {
    if (!floatyWin.isVisible()) floatyWin.show();
  } else if (floatyWin.isVisible()) {
    floatyWin.hide();
  }
}

/*
 * 悬浮球功能菜单。分组对齐桌面助手的惯例：入口 → 工具 → 外观/生命周期 → 退出。
 * 单击与右键都展开同一份，不再出现「单击只能开主窗口」的空壳状态。
 */
function showFloatyMenu() {
  const { Menu, clipboard } = require('electron');
  const menu = Menu.buildFromTemplate([
    { label: '打开主界面', accelerator: 'Ctrl+Alt+L', click: () => showMain() },
    { label: '快捷问答', accelerator: 'Ctrl+Alt+J', click: () => openQuickChat() },
    { type: 'separator' },
    {
      label: '截图提问',
      accelerator: 'Ctrl+Alt+S',
      click: () => startCapture().catch((e) => console.warn('[lingxi] 截图失败：' + e.message)),
    },
    {
      label: '剪贴板提问',
      click: () => {
        // 某些剪贴板状态下 readText() 可能返回非字符串（如空剪贴板/仅图片），
        // 先判类型再 trim，避免「.trim is not a function」直接崩主进程。
        let text = '';
        try {
          const raw = clipboard.readText();
          text = typeof raw === 'string' ? raw : '';
        } catch (_) {
          text = '';
        }
        text = text.trim();
        openQuickChat(text ? { text: text.slice(0, 8000) } : { notice: '剪贴板里没有文本内容' });
      },
    },
    { type: 'separator' },
    {
      label: floatyPaused ? '恢复动画' : '暂停动画',
      click: () => {
        floatyPaused = !floatyPaused;
        if (floatyWin && !floatyWin.isDestroyed()) floatyWin.webContents.send('pause', floatyPaused);
      },
    },
    { label: '隐藏直到重启', click: () => { floatyHidden = true; updateFloatyVisibility(); } },
    {
      label: '停用悬浮球',
      click: () => {
        try { require('../lib/config').save({ floatyEnabled: false }); } catch (_) {}
        destroyFloaty();
      },
    },
    { type: 'separator' },
    { label: '退出灵犀', click: () => quit() },
  ]);
  if (floatyWin && !floatyWin.isDestroyed()) menu.popup({ window: floatyWin });
  else menu.popup();
}

/* ---------- 全局快捷键 ----------
 * 只用 Ctrl+Alt+字母 这种系统不占用的组合，避开 Ctrl+Shift+K / Ctrl+J
 * （豆包那套和浏览器、IDE 冲突多）。注册失败就跳过，绝不让快捷键把启动搞崩。
 * 快捷键列表在托盘菜单里展示，用户不用记。
 */
const HOTKEYS = [
  { key: 'Ctrl+Alt+L', label: '唤起主界面', run: () => {
    if (!mainWin || mainWin.isDestroyed()) {
      if (sidecar && sidecar.port) createMainWindow(sidecar.port);
    } else showMain();
  } },
  { key: 'Ctrl+Alt+J', label: '快捷问答浮窗', run: () => openQuickChat() },
  { key: 'Ctrl+Alt+S', label: '截图提问', run: () => { startCapture('quick').catch(() => {}); } },
];
let registeredHotkeys = [];
function registerHotkeys() {
  // 先全部注销再注册，避免开发态热重载时重复绑定
  unregisterHotkeys();
  for (const h of HOTKEYS) {
    try {
      if (globalShortcut.register(h.key, h.run)) registeredHotkeys.push(h.key);
      else console.warn(`[lingxi] 快捷键 ${h.key} 已被其他程序占用，跳过`);
    } catch (e) {
      console.warn(`[lingxi] 注册快捷键 ${h.key} 失败：${e.message}`);
    }
  }
  if (registeredHotkeys.length) console.log(`[lingxi] 全局快捷键：${registeredHotkeys.join('、')}`);
}
function unregisterHotkeys() {
  for (const key of registeredHotkeys) {
    try { globalShortcut.unregister(key); } catch (_) {}
  }
  registeredHotkeys = [];
}

/* ---------- 快捷问答浮窗（对应桌面助手的「打开对话浮窗」） ---------- */
function openQuickChat(payload) {
  if (!sidecar || !sidecar.port) { showMain(); return; }
  if (payload) quickPending = payload;
  if (quickWin && !quickWin.isDestroyed()) {
    quickWin.show();
    quickWin.focus();
    if (payload) quickWin.webContents.send('lingxi:quick-payload', payload);
    return;
  }
  const { screen } = require('electron');
  const area = screen.getPrimaryDisplay().workArea;
  quickWin = new BrowserWindow({
    width: 418, height: 560,
    x: Math.round(area.x + area.width - 418 - 26),
    y: Math.round(area.y + area.height - 560 - 26),
    frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: true, minWidth: 340, minHeight: 420,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, spellcheck: false,
      preload: path.join(__dirname, 'quick-preload.js'),
    },
  });
  // 由后端静态目录提供，与主界面同源 —— /api/chat、/api/chat/attach 都能直接 fetch
  quickWin.loadURL(`http://127.0.0.1:${sidecar.port}/electron/quick.html`);
  let revealed = false;
  const reveal = () => {
    if (revealed || !quickWin || quickWin.isDestroyed()) return;
    revealed = true;
    quickWin.show();
    quickWin.focus();
  };
  quickWin.once('ready-to-show', reveal);
  quickWin.webContents.once('did-finish-load', () => setTimeout(reveal, 40));
  quickWin.on('closed', () => {
    quickWin = null;
    quickPending = null;
    if (floatyWin && !floatyWin.isDestroyed()) floatyWin.webContents.send('state', 'idle');
  });
}

/* ---------- 截图提问 ---------- */
async function startCapture(target) {
  if (captureWin && !captureWin.isDestroyed()) { captureWin.focus(); return; }
  // 截图结果的交付目标：主窗口（截图提问）还是快捷问答浮窗
  captureTarget = target === 'main' ? 'main' : 'quick';
  const { desktopCapturer, screen } = require('electron');
  const d = screen.getPrimaryDisplay();
  const scale = d.scaleFactor || 1;

  // 先把自己家的窗口藏起来，别让悬浮球 / 浮窗出现在截图里
  const restore = {
    quick: !!(quickWin && !quickWin.isDestroyed() && quickWin.isVisible()),
    main: captureTarget === 'main' && mainWin && !mainWin.isDestroyed() && mainWin.isVisible(),
  };
  if (floatyWin && !floatyWin.isDestroyed() && floatyWin.isVisible()) floatyWin.hide();
  if (restore.quick) quickWin.hide();
  if (restore.main) mainWin.hide();

  let srcs = null;
  try {
    srcs = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: Math.round(d.size.width * scale),
        height: Math.round(d.size.height * scale),
      },
    });
  } catch (e) {
    console.warn('[lingxi] 抓屏失败：' + e.message);
  }
  if (!srcs || !srcs[0]) {
    if (restore.quick && quickWin && !quickWin.isDestroyed()) quickWin.show();
    updateFloatyVisibility();
    return;
  }

  captureRestore = restore;
  const dataUrl = srcs[0].thumbnail.toDataURL();
  captureWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y,
    width: d.bounds.width, height: d.bounds.height,
    frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, skipTaskbar: true, alwaysOnTop: true,
    hasShadow: false, enableLargerThanScreen: true, show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false, spellcheck: false },
  });
  captureWin.setAlwaysOnTop(true, 'screen-saver');
  captureWin.loadFile(path.join(__dirname, 'capture.html'));
  captureWin.webContents.once('did-finish-load', () => {
    if (!captureWin || captureWin.isDestroyed()) return;
    captureWin.webContents.send('capture:screen', { dataUrl, scale });
    captureWin.show();
    captureWin.focus();
  });
}

// 选区完成 / 取消后统一收尾：关掉选区层、恢复窗口、把截图交给目标（主窗口或快捷问答浮窗）
function finishCapture(image) {
  if (captureWin && !captureWin.isDestroyed()) captureWin.destroy();
  captureWin = null;
  const restore = captureRestore || {};
  captureRestore = null;
  if (restore.quick && quickWin && !quickWin.isDestroyed()) quickWin.show();
  if (restore.main && mainWin && !mainWin.isDestroyed()) mainWin.show();
  updateFloatyVisibility();
  if (image) {
    if (captureTarget === 'main' && mainWin && !mainWin.isDestroyed()) {
      // 主窗口截图提问：把图直接回传主窗口，作为待发送附件
      mainWin.webContents.send('lingxi:capture-result', image);
    } else {
      openQuickChat({ image });
    }
  }
  captureTarget = 'quick';
}

// ---------- 窗口 ----------
function preloadPath() {
  return path.join(__dirname, 'preload.js');
}

// 后端冷启动要加载全部 lib 并做状态机迁移 / 模型探测，实测 5~8 秒。
// 这段空白必须有东西顶着，否则用户会以为没打开。
// 启动画面用的图标：直接内联真实应用图标（256px PNG 仅 ~11KB，base64 后也不大），
// 保证 splash / 窗口 / exe / 托盘四处是同一个标记，而不是各画一个近似的。
function splashLogo() {
  try {
    const b = fs.readFileSync(path.join(__dirname, 'icon.png')).toString('base64');
    return `<img class="logo" src="data:image/png;base64,${b}" alt="" />`;
  } catch (_) {
    return '<div class="logo logo-fallback"></div>';
  }
}

function createSplash() {
  const win = new BrowserWindow({
    width: 400,
    height: 236,
    frame: false,
    transparent: true,
    resizable: false,
    show: false,
    center: true,
    backgroundColor: '#00000000',
    skipTaskbar: true,
    alwaysOnTop: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;background:transparent;-webkit-user-select:none;user-select:none}
    .card{position:fixed;inset:0;background:#0B0F17;color:#E7EBF3;border-radius:16px;
      box-shadow:inset 0 0 0 1px rgba(255,255,255,.07);
      font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
      display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}
    .logo{width:56px;height:56px;display:block;border-radius:50%;
      filter:drop-shadow(0 8px 22px rgba(89,96,240,.42))}
    .logo-fallback{border-radius:15px;background:linear-gradient(135deg,#3B6EF0,#4F46E5)}
    .t{font-size:14px;font-weight:600;letter-spacing:.4px}
    .s{font-size:12px;color:#8D99AE}
    .bar{width:132px;height:3px;border-radius:2px;background:#182031;overflow:hidden;margin-top:2px}
    .bar i{display:block;height:100%;width:38%;border-radius:2px;background:linear-gradient(90deg,#3B82F6,#6366F1);
      animation:mv 1.15s ease-in-out infinite}
    @keyframes mv{0%{transform:translateX(-100%)}100%{transform:translateX(360%)}}
  </style></head><body>
    <div class="card">
      ${splashLogo()}
      <div class="t">灵犀智能助手</div>
      <div class="s">正在启动本地服务…</div>
      <div class="bar"><i></i></div>
    </div>
  </body></html>`;
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  win.once('ready-to-show', () => win.show());
  return win;
}

function createMainWindow(port) {
  if (mainWin && !mainWin.isDestroyed()) return mainWin;
  // 截图模式退化成不透明窗口：Windows 上 capturePage 对透明窗口只会返回空白图，
  // 无法用来核对版式。圆角另用命中测试验证（见 captureAndQuit）。
  const shotMode = !!SHOT_PATH;
  mainWin = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    // 无边框：界面本来就画了自己的 titlebar，再叠一条系统标题栏会有两层、还会出现一圈灰边。
    // 代价是窗口按钮要自己画（见 index.html 的 .win-controls）。
    frame: false,
    // 透明 + CSS 圆角：Win10 不会给无边框窗口自动加圆角（Win11 才会），
    // 只有把圆角外的像素做成真透明，窗口边缘才不是直角。
    transparent: !shotMode,
    roundedCorners: true,
    // 透明窗口必须用全透明底色，否则圆角外面会是一圈实色方块
    backgroundColor: shotMode ? '#E9EBEF' : '#00000000',
    title: '灵犀智能助手',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 最大化状态要推给页面，否则"最大化/还原"两个图标不会换
  const pushWinState = () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    mainWin.webContents.send('lingxi:win-state', { maximized: mainWin.isMaximized() });
  };
  mainWin.on('maximize', pushWinState);
  mainWin.on('unmaximize', pushWinState);
  // 刷新后状态会丢，加载完补一次
  mainWin.webContents.on('did-finish-load', pushWinState);

  const url = DEV_URL || `http://127.0.0.1:${port}/`;
  mainWin.loadURL(url);
  mainWin.once('ready-to-show', () => mainWin.show());

  // 站内链接自己开，外部链接交给系统浏览器，别在应用窗口里跑陌生页面
  mainWin.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/i.test(target) && !target.startsWith(`http://127.0.0.1:${port}`)) {
      shell.openExternal(target);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  mainWin.webContents.on('will-navigate', (e, target) => {
    const home = DEV_URL || `http://127.0.0.1:${port}`;
    if (!target.startsWith(home)) {
      e.preventDefault();
      if (/^https?:/i.test(target)) shell.openExternal(target);
    }
  });

  // 关闭：按设置决定「收进托盘」或「直接退出」
  mainWin.on('close', (e) => {
    if (isQuitting) return; // 真正的退出（托盘退出 / will-quit）放行
    e.preventDefault();
    if (closeActionIsQuit()) {
      // 直接退出：交给 will-quit 关闭后端服务（含自检）
      isQuitting = true;
      app.quit();
    } else {
      // 收进托盘：后台继续运行，悬浮球显示活动状态
      mainWin.hide();
      updateFloatyVisibility();
    }
  });
  mainWin.on('closed', () => { mainWin = null; });
  return mainWin;
}

function showMain() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
  // 主窗口出现时收起悬浮球（悬浮球只在后台态出现）
  updateFloatyVisibility();
}

function createSetupWindow(port) {
  if (setupWin && !setupWin.isDestroyed()) { setupWin.show(); return setupWin; }
  console.log('[lingxi] 打开初始化向导');
  setupWin = new BrowserWindow({
    width: 640,
    height: 726,
    resizable: false,
    show: false,
    // 同样是深色界面，配浅色系统标题栏会割裂；标题栏由 setup.html 自己画
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    title: '初始化 · 灵犀智能助手',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // setup.html 通过后端静态目录提供（同源，避免 file:// 调接口被 CORS 拦）
  setupWin.loadURL(`http://127.0.0.1:${port}/electron/setup.html?port=${port}`);
  setupWin.once('ready-to-show', () => setupWin.show());
  setupWin.on('closed', () => {
    console.log('[lingxi] 初始化向导已关闭');
    setupWin = null;
    writeInitMarker(); // 关掉向导（含点 × 关掉）也算完成，别下次再弹
  });
  setupWin.webContents.on('render-process-gone', (_e, d) => {
    console.log('[lingxi] 向导渲染进程异常退出:', JSON.stringify(d));
  });
  setupWin.webContents.on('did-fail-load', (_e, code, desc) => {
    console.log(`[lingxi] 向导页面加载失败 ${code} ${desc}`);
  });
  return setupWin;
}

function writeInitMarker() {
  try {
    fs.writeFileSync(
      userPaths().markerPath,
      JSON.stringify({ at: Date.now(), version: app.getVersion() }),
      'utf8'
    );
  } catch (_) {}
}

// ---------- 启动流程 ----------
async function boot() {
  const p = userPaths();
  sidecar = new Sidecar({
    serverDir: serverDir(),
    dataDir: p.dataDir,
    pointerPath: p.pointerPath,
    logDir: p.logsDir,
    onExit: ({ code, signal, restarting }) => {
      if (isQuitting) return;
      if (restarting) {
        lastFailure = `后端进程意外退出（code=${code}）`;
        setTimeout(() => { restartSidecar().catch(() => {}); }, 1200);
      } else if (mainWin && !mainWin.isDestroyed()) {
        dialog.showMessageBox(mainWin, {
          type: 'error',
          title: '后端服务已停止',
          message: '灵犀的后端服务异常退出，且无法自动恢复。',
          detail: `退出码 ${code}${signal ? ` / 信号 ${signal}` : ''}\n\n日志：${path.join(p.logsDir, 'server.log')}`,
          buttons: ['打开日志目录', '退出'],
          defaultId: 0,
        }).then((r) => {
          if (r.response === 0) shell.openPath(p.logsDir);
          quit();
        });
      }
    },
  });

  if (DEV_URL) {
    // 开发态可直连已在跑的实例（npm run dev 时用），不拉子进程
    createMainWindow(0);
    if ((SHOT_PATH || SHOT_SCREEN) && mainWin) captureAndQuit(mainWin, SHOT_PATH);
    return;
  }

  const splash = createSplash();
  splashWin = splash;
  const closeSplash = () => {
    try { if (splash && !splash.isDestroyed()) splash.close(); } catch (_) {}
    splashWin = null;
  };

  const info = await sidecar.start();
  const healthy = await sidecar.waitHealthy();
  if (!healthy) {
    closeSplash();
    throw new Error('后端已启动但接口无响应');
  }

  createMainWindow(info.port);
  // 主窗口首帧出来再关 splash，避免中间闪一下桌面
  if (mainWin) mainWin.once('ready-to-show', closeSplash);
  setTimeout(closeSplash, 15000);

  const firstRun = !fs.existsSync(p.markerPath);
  if (firstRun) createSetupWindow(info.port);

  trayCtl = createTray({
    info: () => ({
      url: sidecar ? sidecar.url : null,
      dataDir: sidecar && fs.existsSync(p.pointerPath)
        ? (() => { try { return JSON.parse(fs.readFileSync(p.pointerPath, 'utf8')).dataDir || p.dataDir; } catch (_) { return p.dataDir; } })()
        : p.dataDir,
      logsDir: p.logsDir,
    }),
    showWindow: showMain,
    onQuick: () => openQuickChat(),
    onCapture: () => startCapture().catch((e) => console.warn('[lingxi] 截图失败：' + e.message)),
    onShowFloaty: () => { floatyHidden = false; ensureFloaty(); },
    onQuit: quit,
  });

  // 桌面悬浮球：默认开启，后台运行时留在桌面右下角显示活动状态（主窗口可见时自动收起）
  if (isFloatyEnabled()) createFloaty();

  // 自动更新：没装 electron-updater 或没配更新源时会自己跳过，不会影响启动
  updater.init({
    isDev,
    log: (line) => { try { fs.appendFileSync(path.join(p.logsDir, 'app.log'), line + '\n'); } catch (_) {} },
    notify: (text) => {
      if (mainWin && !mainWin.isDestroyed()) {
        dialog.showMessageBox(mainWin, { type: 'info', title: '更新已就绪', message: text, buttons: ['知道了'] });
      }
    },
  });
}

async function restartSidecar(manual = false) {
  if (!sidecar) return;
  const info = await sidecar.restart({ manual });
  if (!info) return;
  if (mainWin && !mainWin.isDestroyed()) {
    await mainWin.loadURL(`http://127.0.0.1:${sidecar.port}/`);
  }
  if (trayCtl) trayCtl.rebuild();
}

function quit() {
  isQuitting = true;
  app.quit();
}

// 退出前向后端发起「优雅停机」：让索引队列安全停下、向 Ollama 中止下载，再返回。
// 带自身超时，即便后端已无响应也不会卡住退出流程。剩余未跑完的 pending 文档下次启动
// 由后端 recoverIngest 重新入队，不丢数据。
async function prepareServerExit(url, timeoutMs) {
  if (!url) return;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), (timeoutMs || 12000) + 2000);
  try {
    await fetch(`${url}/api/system/prepare-exit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timeout: timeoutMs || 12000 }),
      signal: ctrl.signal,
    });
  } catch (_) {
    // 超时或被中止：后端可能已先一步退出，继续走硬停流程
  } finally {
    clearTimeout(t);
  }
}

// 视觉核对用：LINGXI_SHOT=<png 路径> 时，窗口画好后截一张图就退出。
// LINGXI_SHOT_JS 可选：截图前先在页面里跑一段脚本（例如切到设置页）。
// 不设这些变量时完全不参与启动流程。
function captureAndQuit(win, outPath) {
  win.once('ready-to-show', () => {
    // 等首屏数据和字体都落位，否则会截到半张空壳
    setTimeout(async () => {
      try {
        if (SHOT_JS) {
          const out = await win.webContents.executeJavaScript(SHOT_JS);
          if (out !== undefined) console.log('[lingxi] SHOT_JS:', JSON.stringify(out));
          await new Promise((r) => setTimeout(r, 700));
        }
        // 圆角探针：窗口左上角 (3,3) 若已落在 .app 的圆角之外，
        // 命中测试会返回 body/html 而不是应用外壳——说明圆角裁切真的生效了。
        try {
          const probe = await win.webContents.executeJavaScript(`(() => {
            const app = document.querySelector('.app');
            const at = (x, y) => {
              const el = document.elementFromPoint(x, y);
              if (!el) return 'null';
              return el.id || (typeof el.className === 'string' && el.className) || el.tagName;
            };
            return {
              radius: getComputedStyle(app).borderTopLeftRadius,
              corner: String(at(3, 3)),
              nearCenter: String(at(80, 40)),
            };
          })()`);
          console.log('[lingxi] 圆角探针:', JSON.stringify(probe));
        } catch (_) {}
        const img = await win.webContents.capturePage();
        if (outPath) {
          fs.writeFileSync(outPath, img.toPNG());
          console.log(`[lingxi] 截图已保存：${outPath}`);
        }
        // 透明窗口的 capturePage 是空白图，圆角只能靠整屏截图核对
        if (SHOT_SCREEN) {
          const { desktopCapturer, screen } = require('electron');
          const d = screen.getPrimaryDisplay();
          const s = d.size;
          const srcs = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: Math.round(s.width * d.scaleFactor),
              height: Math.round(s.height * d.scaleFactor),
            },
          });
          if (srcs && srcs[0]) {
            // 只裁窗口那一片（外扩 12px 看得到圆角外缘），避免把整个桌面存下来
            const b = win.getBounds();
            const k = d.scaleFactor;
            const pad = 12;
            const cropped = srcs[0].thumbnail.crop({
              x: Math.max(0, Math.round(b.x * k) - pad),
              y: Math.max(0, Math.round(b.y * k) - pad),
              width: Math.round(b.width * k) + pad * 2,
              height: Math.round(b.height * k) + pad * 2,
            });
            fs.writeFileSync(SHOT_SCREEN, cropped.toPNG());
            console.log(`[lingxi] 整屏截图（已裁到窗口）：${SHOT_SCREEN}`);
          }
        }
      } catch (err) {
        console.log(`[lingxi] 截图失败：${err.message}`);
      }
      quit();
    }, 3500);
  });
}

// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { showMain(); });

  app.whenReady().then(async () => {
    try {
      await boot();
      registerHotkeys();
    } catch (e) {
      lastFailure = e && e.message ? e.message : String(e);
      try { if (splashWin && !splashWin.isDestroyed()) splashWin.close(); } catch (_) {}
      const p = userPaths();
      dialog.showMessageBoxSync({
        type: 'error',
        title: '灵犀启动失败',
        message: '后端服务没能启动。',
        detail: `${lastFailure}\n\n日志：${path.join(p.logsDir, 'server.log')}`,
        buttons: ['打开日志目录', '退出'],
        defaultId: 0,
      }) === 0 && shell.openPath(p.logsDir);
      isQuitting = true;
      app.quit();
    }
  });

  app.on('activate', () => {
    if (!mainWin || mainWin.isDestroyed()) {
      if (sidecar && sidecar.port) createMainWindow(sidecar.port);
    } else {
      showMain();
    }
  });

  // 托盘常驻：注册了这个监听器，关闭全部窗口就不会默认退出应用（退出走托盘菜单）
  app.on('window-all-closed', () => {
    if (isQuitting) app.quit();
  });

  app.on('before-quit', () => { isQuitting = true; });

  app.on('will-quit', (e) => {
    unregisterHotkeys();
    if (!sidecar) return;
    const s = sidecar;
    const url = s.url;
    sidecar = null;
    destroyFloaty();
    if (quickWin && !quickWin.isDestroyed()) quickWin.destroy();
    if (captureWin && !captureWin.isDestroyed()) captureWin.destroy();
    quickWin = null; captureWin = null;
    e.preventDefault();
    // 先优雅停机（索引队列安全停下 + 下载中止），再关后端（含退出自检）
    const grace = prepareServerExit(url, 12000);
    grace.finally(() => s.stop().finally(() => app.exit(0)));
  });
}

// ---------- IPC（桌面悬浮球 / 快捷问答 / 截图提问） ----------
ipcMain.on('lingxi:floaty-menu', () => showFloatyMenu());
// 旧页面通道保留为同一个菜单，避免升级后残留页面出现「点了没反应」
ipcMain.on('lingxi:floaty-click', () => showFloatyMenu());
ipcMain.on('lingxi:floaty-context', () => showFloatyMenu());

// 悬浮球手动拖动：renderer 每帧发来屏幕坐标增量，这里累加到当前窗口位置并落盘。
// 不用 CSS app-region: drag（它会吞掉右键菜单事件），改用主进程 setBounds 实现拖动。
ipcMain.on('lingxi:floaty-move', (_e, d) => {
  if (!floatyWin || floatyWin.isDestroyed() || !d) return;
  const b = floatyWin.getBounds();
  const nx = Math.max(0, b.x + (Number(d.dx) || 0));
  const ny = Math.max(0, b.y + (Number(d.dy) || 0));
  floatyWin.setBounds({ x: nx, y: ny, width: b.width, height: b.height });
  lastFloatyPos = { x: nx, y: ny };
});
ipcMain.on('lingxi:floaty-move-end', () => {
  if (lastFloatyPos) saveFloatyPos(lastFloatyPos);
});
ipcMain.on('lingxi:floaty-state', (_e, st) => {
  if (floatyWin && !floatyWin.isDestroyed()) floatyWin.webContents.send('state', st);
});
ipcMain.on('lingxi:set-floaty', (_e, enabled) => {
  if (enabled) { floatyHidden = false; ensureFloaty(); }
  else destroyFloaty();
});

// 快捷问答浮窗：页面就绪后主动索取载荷，杜绝「窗口刚创建、监听还没挂上」时丢内容
ipcMain.on('lingxi:quick-ready', () => {
  if (quickPending && quickWin && !quickWin.isDestroyed()) {
    quickWin.webContents.send('lingxi:quick-payload', quickPending);
    quickPending = null;
  }
});
ipcMain.on('lingxi:quick-close', () => {
  if (quickWin && !quickWin.isDestroyed()) quickWin.close();
});
ipcMain.on('capture:done', (_e, dataUrl) => finishCapture(dataUrl));
ipcMain.on('capture:cancel', () => finishCapture(null));

// 主窗口「截图提问」：截图结束后把图回传给主窗口（而不是快捷问答浮窗）
ipcMain.on('lingxi:capture-for-main', () => {
  if (!sidecar || !sidecar.port) { showMain(); return; }
  startCapture('main').catch((e) => console.warn('[lingxi] 主窗口截图失败：' + e.message));
});

// ---------- IPC（初始化向导用） ----------
ipcMain.handle('lingxi:paths', () => userPaths());
ipcMain.handle('lingxi:open-data-dir', () => shell.openPath(userPaths().dataDir));
ipcMain.on('lingxi:setup-done', () => {
  if (setupWin && !setupWin.isDestroyed()) setupWin.close();
  showMain();
});
ipcMain.on('lingxi:restart-sidecar', () => { restartSidecar(true).catch(() => {}); });
app.on('lingxi:restart-sidecar', () => { restartSidecar(true).catch(() => {}); });

// 重新打开初始化向导：首启之外，用户换机器、重装了 Ollama、想重看一遍时用
ipcMain.handle('lingxi:open-setup', () => {
  if (!sidecar || !sidecar.port) return false;
  createSetupWindow(sidecar.port);
  return true;
});

/*
 * 一键卸载：拉起安装目录里的 NSIS 卸载程序后退出应用。
 * 卸载器必须等本进程退出才能删文件，所以先 spawn、稍等再 quit。
 * 卸载程序名由 electron-builder 生成（Uninstall <productName>.exe），
 * 但仍按前缀扫一遍目录，避免改名后失效。
 */
ipcMain.handle('lingxi:uninstall', () => {
  if (!app.isPackaged) return { ok: false, reason: 'dev' };
  try {
    const dir = path.dirname(process.execPath);
    const name = fs.readdirSync(dir).find((f) => /^uninstall.*\.exe$/i.test(f));
    if (!name) return { ok: false, reason: 'notfound' };
    const child = require('child_process').spawn(path.join(dir, name), [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    setTimeout(() => quit(), 700);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
});

/*
 * 初始化向导的「去下载 Ollama」。
 * 只放行 ollama.com / ollama.ai 这两个官方域名：向导页万一被注入内容，
 * 也借不到这个口子把用户带去任意站点。
 */
const OLLAMA_HOSTS = new Set(['ollama.com', 'www.ollama.com', 'ollama.ai', 'www.ollama.ai']);
ipcMain.handle('lingxi:open-external', (_e, rawUrl) => {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'https:' || !OLLAMA_HOSTS.has(u.hostname)) return false;
  shell.openExternal(u.toString()).catch(() => {});
  return true;
});

/*
 * 在应用内启动本机 Ollama 服务（启动本地模型）。
 * 之前用户反馈「装了 Ollama 但没启动、检查却显示没安装」——这里区分两种情况：
 *   - 没装：返回 { ok:false, reason:'notinstalled' }，前端改指引去下载；
 *   - 装了没启动：拉起 ollama 服务并轮询，最多等 20s，起来后返回 { ok:true }。
 * 拉起的是独立 OS 进程（detached），关掉灵犀也不影响它继续跑。
 */
ipcMain.handle('lingxi:start-ollama', async () => {
  try {
    return await ollamaLaunch.startServer();
  } catch (e) {
    return { ok: false, started: false, error: e.message };
  }
});

// ---------- IPC（无边框窗口的窗口控制） ----------
ipcMain.on('lingxi:win', (e, action) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  if (action === 'minimize') {
    win.minimize();
  } else if (action === 'maximize') {
    // 同一个按钮兼作最大化/还原
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  } else if (action === 'close') {
    // 走 win.close() 而不是 win.destroy()：主窗口的 close 事件会把它收进托盘，
    // 直接 destroy 会跳过这个逻辑，托盘图标就点不回来了。
    win.close();
  }
});

/*
 * 主题联动：窗口底色是原生层的，CSS 管不到。
 * 窗口现在是透明的（为了圆角），底色必须一直保持全透明，
 * 否则圆角外的四个角会被刷成实色方块。配色全部交给页面 CSS 变量。
 */
ipcMain.on('lingxi:theme', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  if (!win || win.isDestroyed()) return;
  try {
    // 窗口是透明的，底色必须始终保持全透明，否则圆角外的四个角会被刷成实色。
    // 配色本身由页面的 CSS 变量负责，这里只做一次兜底。
    win.setBackgroundColor('#00000000');
  } catch (_) {}
});
