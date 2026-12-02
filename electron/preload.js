'use strict';
// 预加载脚本。暴露的能力刻意收得很窄：
//   - 向导需要真实路径 / 收尾通知
//   - 主窗口需要"最小化 / 最大化 / 关闭"——因为窗口是无边框的，没有系统按钮可用
// 其余一概不给，页面仍然拿不到 node / fs / ipc 的其它入口。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lingxiDesktop', {
  isDesktop: true,
  // 数据目录等真实路径由主进程提供，避免在页面里猜
  getPaths: () => ipcRenderer.invoke('lingxi:paths'),
  openDataDir: () => ipcRenderer.invoke('lingxi:open-data-dir'),
  finishSetup: () => ipcRenderer.send('lingxi:setup-done'),
  // 重新打开初始化向导 / 一键卸载（仅安装版；开发态返回 false，页面据此提示）
  openSetupWizard: () => ipcRenderer.invoke('lingxi:open-setup'),
  uninstall: () => ipcRenderer.invoke('lingxi:uninstall'),
  // 去 Ollama 官网下载（只允许 ollama.com / ollama.ai，由主进程二次校验）
  openOllamaDownload: (url) => ipcRenderer.invoke('lingxi:open-external', url),
  // 在应用内启动本机 Ollama 服务（已装未启动时用，省得用户去开始菜单找）
  startOllama: () => ipcRenderer.invoke('lingxi:start-ollama'),
  // 向导要按平台给不同的下载页；渲染进程里刻意没开 node，只能由这里告诉它
  platform: process.platform,

  // —— 无边框窗口的窗口控制 ——
  winControl: (action) => ipcRenderer.send('lingxi:win', action),
  // 最大化状态由主进程推回来，页面据此切换"最大化/还原"图标
  onWinState: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('lingxi:win-state', handler);
    return () => ipcRenderer.removeListener('lingxi:win-state', handler);
  },

  // —— 主题联动 ——
  // 窗口自身的 backgroundColor 是原生层的，CSS 改不到。不跟着切的话，
  // 调整窗口大小、或页面还在加载时，会从边缘漏出一层浅色/深色。
  setWindowTheme: (theme) => ipcRenderer.send('lingxi:theme', theme === 'dark' ? 'dark' : 'light'),

  // 桌面悬浮球：问答进行中推送活跃状态（主进程转发到悬浮球窗口），以及实时开关悬浮球
  floatyState: (state) => ipcRenderer.send('lingxi:floaty-state', state),
  setFloaty: (enabled) => ipcRenderer.send('lingxi:set-floaty', !!enabled),

  // 主窗口「截图提问」：向主进程发起截图，截图结果通过 onCaptureResult 回传 dataURL
  captureForMain: () => ipcRenderer.send('lingxi:capture-for-main'),
  onCaptureResult: (cb) => {
    const handler = (_e, dataUrl) => cb(dataUrl);
    ipcRenderer.on('lingxi:capture-result', handler);
    return () => ipcRenderer.removeListener('lingxi:capture-result', handler);
  },
});
