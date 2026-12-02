'use strict';
// 快捷问答浮窗的预加载桥。页面由后端静态目录提供（同源），
// 所以不暴露 node / fs / 任意 ipc，只留这四条与浮窗生命周期相关的通道。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lingxiQuick', {
  // 页面就绪后主动索取一次：避免「窗口刚创建、页面还没注册监听」时 payload 丢掉
  ready: () => ipcRenderer.send('lingxi:quick-ready'),
  onPayload: (cb) => {
    const handler = (_e, p) => cb(p || {});
    ipcRenderer.on('lingxi:quick-payload', handler);
    return () => ipcRenderer.removeListener('lingxi:quick-payload', handler);
  },
  close: () => ipcRenderer.send('lingxi:quick-close'),
  // 复用悬浮球的活动指示：生成中让它转圈，结束回到呼吸
  setActive: (on) => ipcRenderer.send('lingxi:floaty-state', on ? 'active' : 'idle'),
});
