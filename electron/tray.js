'use strict';
// 系统托盘：桌面应用的常驻入口。
// 关窗口不退出进程，缩到托盘继续跑（后台可能正在索引文档 / 下载模型）。

const { Tray, Menu, shell, nativeImage, app } = require('electron');
const path = require('path');

// 打包后 __dirname 在 asar 内，直接读文件在个别环境会失败，所以内嵌一份兜底
const FALLBACK_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABaUlEQVR42sXX6VLCMBQF4PtgisoiFgQp4IO4L+CCiBsi6gPKIluL8ArHSUtnilNpEkpzZu7v70zaJC2RTyJHU0SOJ9hgczLB5umPNVtnbMaIno8RvWBjInZpIlYyES8ZiJcNJMoGSCbrh1OwWRZPXBnYvh5Zk7wZ+ZdZO7DhVeDJ2yF22FSGUIprlQG0uwFCW3YvXKv+KRA2nqr2kbrvY65A2Hi65iqgAk/XelCK7z7YQyrxzGMPJIMvigieefoGBYk74cWzrEDQuBMePPs8K8D7zIUKcOB7L13QKnAnfvisAN/bLhM/PFfvgni3mmyBRXiu3gGJ7POgcf3VKsB/yIiEB9cbHZDoCRckrjfaIJnj1bcAJ55/a4Nkzvag8HyTFZC4WJZddgcvNFsgmVtN5m33wgvvLfubQPRK5T1kuHCngOx9LosX3QVU4MWP1vyXsVLcKhAivv/55f13pBR3J7Rl50lgW+2f/AIkxXIi4KkEXAAAAABJRU5ErkJggg==';

function trayImage() {
  let img = nativeImage.createEmpty();
  try {
    img = nativeImage.createFromPath(path.join(__dirname, 'tray.png'));
  } catch (_) {}
  if (img.isEmpty()) {
    img = nativeImage.createFromDataURL('data:image/png;base64,' + FALLBACK_PNG);
  }
  // macOS 托盘按模板图渲染（自动适配深/浅色菜单栏）
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

/**
 * @param {object} ctx
 * @param {() => import('electron').BrowserWindow|null} ctx.getWindow
 * @param {() => void} ctx.showWindow
 * @param {() => void} ctx.onQuick
 * @param {() => void} ctx.onCapture
 * @param {() => void} ctx.onShowFloaty
 * @param {{url:string|null, dataDir:string, logsDir:string}} ctx.info
 * @param {() => void} ctx.onQuit
 */
function createTray(ctx) {
  const tray = new Tray(trayImage());
  tray.setToolTip('灵犀智能助手');

  const rebuild = () => {
    const info = ctx.info();
    const menu = Menu.buildFromTemplate([
      { label: '打开主界面', click: () => ctx.showWindow() },
      { label: '快捷问答', click: () => ctx.onQuick() },
      { label: '截图提问', click: () => ctx.onCapture() },
      { type: 'separator' },
      // 悬浮球被「隐藏直到重启」后，托盘是唯一能把它的功能重新调出来的入口
      { label: '显示悬浮球', click: () => ctx.onShowFloaty() },
      { type: 'separator' },
      {
        label: '打开数据目录',
        click: () => shell.openPath(info.dataDir).catch(() => {}),
      },
      {
        label: '打开日志目录',
        click: () => shell.openPath(info.logsDir).catch(() => {}),
      },
      {
        label: '在浏览器中打开',
        enabled: !!info.url,
        click: () => { if (info.url) shell.openExternal(info.url); },
      },
      { type: 'separator' },
      {
        label: '重启后端服务',
        click: () => { app.emit('lingxi:restart-sidecar'); },
      },
      { type: 'separator' },
      { label: '退出灵犀', click: () => ctx.onQuit() },
    ]);
    tray.setContextMenu(menu);
  };

  rebuild();
  tray.on('click', () => ctx.showWindow());
  tray.on('double-click', () => ctx.showWindow());
  return { tray, rebuild };
}

module.exports = { createTray, trayImage };
