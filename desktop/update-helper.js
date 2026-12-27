/**
 * 0.4.5-beta.1：更新安装期间的独立小窗（主程序退出后仍在）。
 *
 * 流程：等待旧程序退出 → 启动已下载的 NSIS 安装包并等待退出 → 校验安装后的版本 →
 * 收尾窗口（默认勾选「启动 追番助手」，用户点【完成】后才决定是否启动新版本）。
 * 不负责下载；下载进度仍在主程序里显示。
 */
import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err && err.code === 'EPERM'; }
}

function readInstalledVersion(appPath) {
  if (!appPath) return '';
  const root = path.dirname(appPath);
  const candidates = [
    path.join(root, 'resources', 'app.asar', 'package.json'),
    path.join(root, 'resources', 'app', 'package.json'),
  ];
  for (const file of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && j.version) return String(j.version);
    } catch { /* try next */ }
  }
  return '';
}

function cleanVersion(v) { return String(v || '').trim().replace(/^v/i, ''); }

export async function runUpdateHelper(configPath) {
  if (!configPath) { app.quit(); return; }
  let cfg;
  try {
    const raw = String(fs.readFileSync(configPath, 'utf8')).replace(/^\uFEFF/, '');
    cfg = JSON.parse(raw);
  }
  catch (err) { console.error('[dsh-mikan] update helper config unavailable:', err?.message || err); app.quit(); return; }

  // 与主程序/新版本分开的 userData，避免 Chromium profile / 单实例锁冲突
  try {
    const helperUserData = path.join(path.dirname(configPath), 'update-helper');
    fs.mkdirSync(helperUserData, { recursive: true });
    app.setPath('userData', helperUserData);
  } catch { /* ignore */ }

  const logFile = cfg.logFile || path.join(path.dirname(configPath), 'update-helper.log');
  const log = (...parts) => { try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, `${new Date().toISOString()} ${parts.join(' ')}\n`, 'utf8'); } catch { /* ignore */ } };
  log('helper start', JSON.stringify({ targetVersion: cfg.targetVersion, silent: cfg.silent, installer: path.basename(String(cfg.installerPath || '')), parentPid: cfg.parentPid }));

  let win = null;
  let state = {
    phase: 'preparing',
    title: '正在准备安装更新…',
    message: '等待追番助手退出…',
    fromVersion: cfg.fromVersion || '',
    targetVersion: cfg.targetVersion || '',
    silent: Boolean(cfg.silent),
    elapsedMs: 0,
    error: '',
  };
  let installStartedAt = 0;
  let timer = null;
  let running = false;
  let finished = false;
  let retryCount = 0;

  const sendState = () => {
    try { if (win && !win.isDestroyed()) win.webContents.send('update-helper:state', { ...state }); } catch { /* ignore */ }
  };
  const setState = (patch) => {
    state = { ...state, ...patch };
    sendState();
    log('state', state.phase, state.message || state.error || '');
  };
  const showWindow = () => {
    try {
      if (!win || win.isDestroyed()) return;
      win.show();
      win.moveTop?.();
      win.focus?.();
    } catch { /* ignore */ }
  };

  const startElapsed = () => {
    installStartedAt = Date.now();
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      const ms = Date.now() - installStartedAt;
      state.elapsedMs = ms;
      sendState();
    }, 1000);
    timer.unref?.();
  };
  const stopElapsed = () => { if (timer) { clearInterval(timer); timer = null; } };

  async function launchApp() {
    if (!cfg.appPath) throw new Error('缺少应用启动路径');
    if (!fs.existsSync(cfg.appPath)) throw new Error('新版本程序文件不存在：' + cfg.appPath);
    const extraArgs = Array.isArray(cfg.appArgs) ? cfg.appArgs.map((x) => String(x)) : [];
    const child = spawn(cfg.appPath, extraArgs, { detached: true, stdio: 'ignore', cwd: path.dirname(cfg.appPath), windowsHide: false });
    await new Promise((resolve, reject) => {
      let done = false;
      child.once('spawn', () => { if (!done) { done = true; resolve(); } });
      child.once('error', (err) => { if (!done) { done = true; reject(err); } });
      setTimeout(() => { if (!done) { done = true; resolve(); } }, 1800);
    });
    child.unref();
    log('launched app', cfg.appPath);
  }

  async function runInstallerOnce() {
    if (running || finished) return;
    running = true;
    retryCount += 1;
    try {
      const installer = String(cfg.installerPath || '');
      if (!installer || !fs.existsSync(installer)) throw new Error('找不到已下载的更新安装包');
      if (!fs.existsSync(String(cfg.appPath || ''))) throw new Error('应用路径不存在：' + String(cfg.appPath || ''));
      stopElapsed();
      startElapsed();
      setState({ phase: 'installing', title: '正在安装更新…', message: `正在安装 v${cfg.targetVersion || ''}，请稍候…`, error: '' });
      const useElevate = Boolean(cfg.useElevate && cfg.elevatePath && fs.existsSync(cfg.elevatePath));
      const command = useElevate ? cfg.elevatePath : installer;
      const args = useElevate ? [installer, ...(cfg.installerArgs || [])] : [...(cfg.installerArgs || [])];
      log('spawn installer', command, JSON.stringify(args));
      const child = spawn(command, args, { windowsHide: Boolean(cfg.silent), stdio: 'ignore' });
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (fn, value) => { if (!settled) { settled = true; fn(value); } };
        child.once('error', (err) => finish(reject, err));
        child.once('exit', (code, signal) => finish(resolve, { code, signal }));
      });
      log('installer exit', JSON.stringify(result));
      if (result.code !== 0) throw new Error(result.signal ? `安装程序被终止（${result.signal}）` : `安装程序退出（代码 ${result.code}）`);
      setState({ phase: 'verifying', title: '正在确认安装结果…', message: '正在检查新版本文件…', error: '' });
      await sleep(450);
      const installed = readInstalledVersion(cfg.appPath);
      const expected = cleanVersion(cfg.targetVersion);
      log('installed version', JSON.stringify({ installed, expected }));
      if (installed && expected && cleanVersion(installed) !== expected) {
        throw new Error(`安装未完成：当前文件版本 ${installed}，期望 ${cfg.targetVersion}`);
      }
      stopElapsed();
      setState({ phase: 'done', title: '更新完成', message: expected ? `追番助手已更新到 v${cfg.targetVersion}` : '追番助手已更新完成', elapsedMs: Date.now() - installStartedAt, error: '' });
      showWindow();
    } catch (err) {
      stopElapsed();
      const reason = err && err.message ? err.message : String(err);
      log('install failed', reason);
      setState({ phase: 'error', title: '更新失败', message: reason, error: reason });
      showWindow();
    } finally {
      running = false;
    }
  }

  await app.whenReady();
  try { app.setAppUserModelId?.('com.nakinashi.dsh-mikan.updatehelper'); } catch { /* ignore */ }
  const preloadPath = path.join(HERE, 'update-helper-preload.cjs');
  win = new BrowserWindow({
    width: 500, height: 330, frame: false, resizable: false, minimizable: false, maximizable: false,
    fullscreenable: false, show: false, title: '追番助手 更新', backgroundColor: '#14171d', alwaysOnTop: true,
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false },
  });
  try { win.setAlwaysOnTop(true, 'floating'); } catch { /* ignore */ }
  win.on('close', (event) => {
    if (finished) return;
    const phase = state.phase;
    if (phase === 'done' || phase === 'error') return; // 收尾 / 失败界面允许关闭（由按钮或系统关闭）
    event.preventDefault(); // 安装中不允许误关小窗
  });
  win.on('closed', () => { win = null; });
  // 先注册 IPC，再加载页面：避免渲染层首屏 getState 时 handler 还未注册
  ipcMain.handle('update-helper:getState', () => ({ ...state }));
  ipcMain.on('update-helper:finish', async (_e, payload = {}) => {
    if (finished || state.phase !== 'done') return;
    const launch = payload.launch !== false;
    finished = true;
    try {
      if (launch) await launchApp();
    } catch (err) {
      finished = false;
      const reason = '启动新版本失败：' + (err && err.message ? err.message : String(err));
      log('launch failed', reason);
      setState({ phase: 'error', title: '启动失败', message: reason, error: reason });
      showWindow();
      return;
    }
    try { win?.destroy(); } catch { /* ignore */ }
    app.quit();
  });
  ipcMain.on('update-helper:retry', () => { if (state.phase === 'error' && !finished) runInstallerOnce(); });
  ipcMain.on('update-helper:close', () => { if (state.phase === 'error' || state.phase === 'done') { finished = true; app.quit(); } });
  await win.loadFile(path.join(HERE, 'renderer', 'update-helper.html'));
  win.webContents.once('did-finish-load', () => sendState());
  showWindow();
  // 主程序尚未退出：先显示「正在准备安装更新…」，再等它退出后启动安装器
  sendState();
  try {
    const parentPid = Number(cfg.parentPid) || 0;
    let waited = 0;
    while (parentPid && pidAlive(parentPid) && waited < 30000) {
      await sleep(250);
      waited += 250;
    }
    if (parentPid && pidAlive(parentPid)) throw new Error('等待追番助手退出超时，请稍后手动启动安装包');
  } catch (err) {
    setState({ phase: 'error', title: '更新失败', message: err?.message || String(err), error: err?.message || String(err) });
    showWindow();
    return;
  }
  await sleep(250);
  await runInstallerOnce();
}

export default runUpdateHelper;
