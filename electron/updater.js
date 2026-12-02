'use strict';
// 自动更新（electron-updater）
//
// 这里有两个现实前提，代码按"缺了也能跑"来写：
//   1. electron-updater 是可选依赖 —— 没装就直接跳过，不影响应用启动。
//   2. 更新源地址得是真的。示例地址（example.com）一律不检查，免得每次启动都报网络错误。

const FEED_URL = process.env.LINGXI_UPDATE_URL || ''; // 装了正式更新源后再填，或走 package.json 的 build.publish

let autoUpdater = null;
let loadError = null;
try {
  // eslint-disable-next-line global-require
  ({ autoUpdater } = require('electron-updater'));
} catch (e) {
  loadError = e.message;
}

function usableFeed(url) {
  if (!url) return false;
  return !/example\.com|localhost|127\.0\.0\.1/i.test(url);
}

/**
 * @param {object} opts
 * @param {boolean} opts.isDev
 * @param {(line:string)=>void} opts.log
 * @param {(text:string)=>void} [opts.notify]
 */
function init(opts) {
  const log = opts.log || (() => {});
  if (loadError) {
    log(`[updater] 未安装 electron-updater（${loadError}），自动更新已跳过`);
    return { enabled: false, check: async () => null };
  }
  if (opts.isDev) {
    log('[updater] 开发态不检查更新');
    return { enabled: false, check: async () => null };
  }

  const configured =
    usableFeed(FEED_URL) ||
    (() => {
      try {
        const pkg = require('../package.json');
        const pub = pkg && pkg.build && pkg.build.publish;
        const url = Array.isArray(pub) ? pub[0] && pub[0].url : pub && pub.url;
        return usableFeed(url);
      } catch (_) {
        return false;
      }
    })();

  if (!configured) {
    log('[updater] 未配置有效更新源（build.publish 或 LINGXI_UPDATE_URL），自动更新已跳过');
    return { enabled: false, check: async () => null };
  }

  if (FEED_URL) autoUpdater.setFeedURL({ provider: 'generic', url: FEED_URL });

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('error', (e) => log(`[updater] 检查更新失败：${e && e.message}`));
  autoUpdater.on('update-available', (i) => log(`[updater] 发现新版本 ${i && i.version}`));
  autoUpdater.on('update-not-available', () => log('[updater] 已是最新版本'));
  autoUpdater.on('update-downloaded', (i) => {
    log(`[updater] 新版本 ${i && i.version} 已下载，下次退出时安装`);
    if (opts.notify) opts.notify(`新版本 ${(i && i.version) || ''} 已下载完成，退出应用后会自动安装。`);
  });

  const check = async () => {
    try {
      const r = await autoUpdater.checkForUpdates();
      return r;
    } catch (e) {
      log(`[updater] checkForUpdates 异常：${e && e.message}`);
      return null;
    }
  };

  // 启动 20 秒后再查（别和窗口首屏、模型探测抢时间），之后每 6 小时一次
  setTimeout(() => { check(); }, 20000);
  const timer = setInterval(() => { check(); }, 6 * 3600 * 1000);
  if (timer.unref) timer.unref();

  return { enabled: true, check };
}

module.exports = { init };
