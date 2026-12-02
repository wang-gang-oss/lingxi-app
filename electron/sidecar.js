'use strict';
// 后端子进程管理（sidecar）
//
// 为什么要有这一层：
//   1. 端口不能写死 8080 —— 用户机器上 8080 可能被别的程序占着。这里用 PORT=0 让系统分配，
//      后端启动后用 stdout 打印一行 [lingxi-ready] {"port":N}，本模块解析这一行拿到真实端口。
//   2. 打包后应用目录在 asar 内只读，数据不能往那写。数据目录/指针文件通过环境变量指到
//      userData 下（见 lib/config.js 的 LINGXI_POINTER / LINGXI_DEFAULT_DATA）。
//   3. 后端退出要能感知并重启，否则用户只会看到一片白屏。

const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

// 后端与壳之间的握手协议行，格式见 server.js 的 app.listen 回调
const READY_RE = /^\[lingxi-ready\]\s*(\{.*\})\s*$/;
const READY_TIMEOUT = 120000; // 首次启动可能在做状态机迁移 / 模型探测，给足时间

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}

// 日志落盘：出问题时用户可以把日志发过来，比"打不开"这种反馈有用得多
function makeLogger(filePath, echo) {
  let stream = null;
  try {
    ensureDir(path.dirname(filePath));
    stream = fs.createWriteStream(filePath, { flags: 'a' });
  } catch (_) {}
  return (line) => {
    const text = `[${new Date().toISOString()}] ${line}`;
    if (echo) console.log(text);
    if (stream) { try { stream.write(text + '\n'); } catch (_) {} }
  };
}

class Sidecar {
  /**
   * @param {object} opts
   * @param {string} opts.serverDir   后端代码目录（开发态是项目根，打包态是 resources/app-server）
   * @param {string} opts.dataDir     默认数据目录（userData/data）
   * @param {string} opts.pointerPath 数据目录指针文件（userData/datadir.json）
   * @param {string} opts.logDir      日志目录
   * @param {(line:string)=>void} [opts.onLog]
   * @param {(info:{code:number|null,signal:string|null,restarting:boolean})=>void} [opts.onExit]
   */
  constructor(opts) {
    this.serverDir = opts.serverDir;
    this.dataDir = opts.dataDir;
    this.pointerPath = opts.pointerPath;
    this.logDir = opts.logDir;
    this.onLog = opts.onLog || (() => {});
    this.onExit = opts.onExit || (() => {});
    this.child = null;
    this.port = null;
    this.stopping = false;
    this.restarts = 0;
    this.log = makeLogger(path.join(this.logDir, 'server.log'), false);
  }

  get url() {
    return this.port ? `http://127.0.0.1:${this.port}` : null;
  }

  // 解释器：打包后机器上不一定有 node，用 Electron 自带的 Node（ELECTRON_RUN_AS_NODE）
  _runtime() {
    if (process.env.LINGXI_NODE) return { cmd: process.env.LINGXI_NODE, extraEnv: {} };
    return { cmd: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
  }

  _env() {
    const { extraEnv } = this._runtime();
    const env = {
      ...process.env,
      ...extraEnv,
      PORT: '0',                            // 让系统分配空闲端口
      LINGXI_DESKTOP: '1',
      LINGXI_PARENT_PID: String(process.pid), // 让后端能发现壳已消失并自行退出
      LINGXI_DEFAULT_DATA: this.dataDir,    // 默认数据目录（用户没改过目录时用它）
      LINGXI_POINTER: this.pointerPath,     // 数据目录指针（改过目录后记在这，位于可写目录）
    };
    // 开发态继承的 NODE_OPTIONS 可能带 --inspect 之类，会抢占端口/弹调试器，桌面态一律清掉
    delete env.NODE_OPTIONS;
    return env;
  }

  start() {
    return new Promise((resolve, reject) => {
      const entry = path.join(this.serverDir, 'server.js');
      if (!fs.existsSync(entry)) {
        return reject(new Error(`后端入口不存在：${entry}`));
      }
      const { cmd } = this._runtime();
      this.log('---- sidecar start ----');
      this.log(`runtime: ${cmd}`);
      this.log(`entry:   ${entry}`);
      this.log(`data:    ${this.dataDir}`);

      let settled = false;
      let buf = '';
      let tail = []; // 保留最后若干行，启动失败时用来说明原因

      const child = spawn(cmd, [entry], {
        cwd: this.serverDir,
        env: this._env(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.child = child;
      this.stopping = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`后端启动超时（${Math.round(READY_TIMEOUT / 1000)}s）\n${tail.slice(-12).join('\n')}`));
      }, READY_TIMEOUT);

      const handleChunk = (chunk, isErr) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, '');
          buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          this.log(`${isErr ? '[err] ' : ''}${line}`);
          this.onLog(line);
          tail.push(line);
          if (tail.length > 40) tail.shift();

          const m = READY_RE.exec(line.trim());
          if (m && !settled) {
            settled = true;
            clearTimeout(timer);
            let info = {};
            try { info = JSON.parse(m[1]); } catch (_) {}
            this.port = info.port || null;
            if (!this.port) {
              return reject(new Error('后端未上报端口'));
            }
            resolve({ port: this.port, url: this.url, pid: info.pid || child.pid });
          }
        }
      };

      child.stdout.on('data', (c) => handleChunk(c, false));
      child.stderr.on('data', (c) => handleChunk(c, true));

      child.on('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`无法启动后端进程：${e.message}`));
      });

      child.on('exit', (code, signal) => {
        const wasSettled = settled;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`后端启动即退出（code=${code}）\n${tail.slice(-12).join('\n')}`));
        }
        this.child = null;
        this.port = null;
        this.log(`---- sidecar exit code=${code} signal=${signal} ----`);
        const restarting = !this.stopping && wasSettled && this.restarts < 5;
        this.onExit({ code, signal, restarting });
      });
    });
  }

  // 等后端真正能响应 HTTP 再开窗口，避免用户先看到连接失败页
  async waitHealthy(timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await this._ping()) return true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }

  _ping() {
    return new Promise((resolve) => {
      if (!this.port) return resolve(false);
      const req = http.get(
        { host: '127.0.0.1', port: this.port, path: '/api/system/info', timeout: 2500 },
        (res) => {
          res.resume();
          resolve(res.statusCode === 200);
        }
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
  }

  countRestart() {
    this.restarts += 1;
  }

  // manual=true 表示用户在托盘里主动点的重启，不计入「连续崩溃」次数
  async restart({ manual = false } = {}) {
    await this.stop();
    if (manual) this.restarts = 0;
    if (this.restarts >= 5) throw new Error('后端重启次数过多，已停止自动恢复');
    this.restarts += 1;
    await this.start();
    return this.waitHealthy();
  }

  // 退出：先温和终止，Windows 上再用 taskkill /T 清掉 MCP 等孙进程，避免僵尸
  async stop() {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) {
      await this._verifyStopped();
      return;
    }
    const pid = child.pid;
    this.log(`stopping pid=${pid}`);
    try { child.kill(); } catch (_) {}
    const dead = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 2000);
      child.once('exit', () => { clearTimeout(t); resolve(true); });
    });
    if (!dead && process.platform === 'win32') {
      await new Promise((resolve) => {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      });
    }
    // 退出自检：确认端口已释放、没有残留进程还占着它
    await this._verifyStopped();
  }

  // 退出自检：服务停止后，端口应当不可达。仍能连上说明进程没真正退出，记录告警便于排查。
  _verifyStopped() {
    return new Promise((resolve) => {
      const port = this.port;
      if (!port) return resolve();
      setTimeout(() => {
        const req = http.get(
          { host: '127.0.0.1', port, path: '/api/system/info', timeout: 1500 },
          (res) => {
            res.resume();
            this.log(`[self-check] 告警：端口 ${port} 仍可访问，服务可能未完全退出`);
            resolve();
          }
        );
        req.on('error', () => {
          this.log(`[self-check] 端口 ${port} 已释放（退出自检通过）`);
          resolve();
        });
        req.on('timeout', () => {
          req.destroy();
          this.log(`[self-check] 端口 ${port} 无响应（退出自检通过）`);
          resolve();
        });
      }, 500);
    });
  }
}

module.exports = { Sidecar };
