/**
 * 0.4.5-beta.1：桌面端应用自动更新模块（electron-updater 检查 / 下载 / 缓存 / 静默安装开关 /
 * 独立更新小窗的启动）。只属于 Electron 壳子。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { app } from 'electron';
import electronUpdater from 'electron-updater';
import { zhError } from '../lib/zh.js';
import { NOOP_LOG } from './diag-log.js';

const { autoUpdater } = electronUpdater;

export function createAppUpdate({
  baseDir, version, smoke = false, getFloat, getMainWindow, sendToWindow,
  notify, showMainWindow, quitForUpdate, quitNow, log = null,
}) {
  const alog = log || NOOP_LOG;
  const prefFile = path.join(baseDir, 'update-prefs.json');
  const cacheDir = process.env.DSH_MIKAN_UPDATER_CACHE_DIR || path.join(
    process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'dsh-mikan-desktop-updater',
  );
  let silentInstall = false;
  let busy = false;
  let downloaded = false;
  let installStarted = false;
  let installPreparing = false;
  let installAborted = false;
  const status = { state: 'idle', version: '', message: '' };

  function loadPrefs() {
    try { const j = JSON.parse(fs.readFileSync(prefFile, 'utf8')); silentInstall = Boolean(j && j.silentInstall === true); }
    catch { silentInstall = false; }
  }
  function persistPrefs() {
    try { fs.mkdirSync(baseDir, { recursive: true }); fs.writeFileSync(prefFile, JSON.stringify({ silentInstall }), 'utf8'); } catch { /* ignore */ }
  }
  function cacheInfo() {
    let bytes = 0; let files = 0; let exists = false;
    try {
      if (fs.existsSync(cacheDir)) {
        exists = true;
        const walk = (dir) => {
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const fp = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(fp);
            else { try { bytes += fs.statSync(fp).size; files += 1; } catch { /* ignore */ } }
          }
        };
        walk(cacheDir);
      }
    } catch { /* ignore */ }
    const protectedState = ['downloading', 'available', 'downloaded'].includes(status.state);
    return { ok: true, dir: cacheDir, exists, bytes, files, clearable: !protectedState };
  }
  function clearCache() {
    if (['downloading', 'available', 'downloaded'].includes(status.state)) {
      return { ok: false, reason: '更新正在下载或已下载待安装，暂不能清理更新缓存' };
    }
    const before = cacheInfo();
    try { if (fs.existsSync(cacheDir)) fs.rmSync(cacheDir, { recursive: true, force: true }); }
    catch (err) { return { ok: false, reason: '清理更新缓存失败：' + zhError(err) }; }
    return { ok: true, freedBytes: before.bytes, info: cacheInfo() };
  }

  function sendStatus(patch) {
    Object.assign(status, patch);
    sendToWindow?.('app:update-status', { ...status });
    try { if (patch && patch.state) getFloat?.()?.addAppUpdate?.(patch.state, patch.version || status.version || ''); } catch { /* ignore */ }
  }

  /** 找到 electron-updater 已下载的 NSIS 安装包与包元数据（helper 进程负责启动和监控它）。 */
  function findDownloadedInstallerInfo() {
    let helper = null;
    try { helper = autoUpdater.downloadedUpdateHelper; } catch { /* ignore */ }
    const candidates = [];
    try { if (helper && helper.file) candidates.push(String(helper.file)); } catch { /* ignore */ }
    const cacheRoots = [cacheDir];
    try {
      const defaultRoot = path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'dsh-mikan-desktop-updater');
      if (!cacheRoots.includes(defaultRoot)) cacheRoots.push(defaultRoot);
    } catch { /* ignore */ }
    for (const root of cacheRoots) {
      try {
        const pending = path.join(root, 'pending');
        if (!fs.existsSync(pending)) continue;
        const files = fs.readdirSync(pending).filter((n) => /\.exe$/i.test(n)).map((n) => path.join(pending, n));
        files.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; } });
        for (const f of files) candidates.push(f);
      } catch { /* ignore */ }
    }
    let installerPath = '';
    for (const f of candidates) { try { if (f && fs.statSync(f).isFile()) { installerPath = f; break; } } catch { /* ignore */ } }
    let packageFile = '';
    try { const p = helper && helper.packageFile; if (p && fs.existsSync(p)) packageFile = String(p); } catch { /* ignore */ }
    let isAdminRightsRequired = false;
    try { isAdminRightsRequired = Boolean(helper && helper.downloadedFileInfo && helper.downloadedFileInfo.isAdminRightsRequired); } catch { /* ignore */ }
    return { installerPath, packageFile, isAdminRightsRequired };
  }

  /** 准备更新小窗的参数（不在这里启动安装器；旧主程序先退出，小窗进程再启动并监控安装）。 */
  function buildHelperConfig() {
    const info = findDownloadedInstallerInfo();
    if (!info.installerPath) return '';
    let installDirectory = '';
    try { installDirectory = String(autoUpdater.installDirectory || ''); } catch { /* ignore */ }
    const silent = Boolean(silentInstall);
    const args = ['--updated'];
    if (silent) args.push('/S');
    // 不传 --force-run：安装完成后由收尾窗口的「完成」决定是否启动新版本
    if (installDirectory) args.push(`/D=${installDirectory}`);
    if (info.packageFile) args.push(`--package-file=${info.packageFile}`);
    const cfg = {
      appPath: process.execPath,
      fromVersion: version,
      targetVersion: status.version || '',
      installerPath: info.installerPath,
      installerArgs: args,
      silent,
      useElevate: info.isAdminRightsRequired,
      elevatePath: path.join(process.resourcesPath, 'elevate.exe'),
      parentPid: process.pid,
      logFile: path.join(baseDir, 'update-helper.log'),
    };
    const configPath = path.join(baseDir, 'update-helper.json');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
    return configPath;
  }

  /** 启动独立更新小窗，然后退出主程序让安装器替换文件。 */
  async function beginUpdateInstall(source = 'ipc') {
    if (!app.isPackaged) return { ok: false, reason: '开发模式不安装更新' };
    if (!downloaded) return { ok: false, reason: '还没有下载好更新' };
    if (installStarted) return { ok: true, already: true };
    let configPath = '';
    try { configPath = buildHelperConfig(); }
    catch (err) { return { ok: false, reason: '准备更新小窗失败：' + zhError(err) }; }
    if (!configPath) return { ok: false, reason: '找不到已下载的更新安装包，请重新检查更新后再试' };
    try { const cfgLog = JSON.parse(fs.readFileSync(configPath, 'utf8')); alog.info('begin install', { source, installer: path.basename(String(cfgLog.installerPath || '')), targetVersion: cfgLog.targetVersion, silent: cfgLog.silent, useElevate: cfgLog.useElevate, args: cfgLog.installerArgs }); } catch { /* ignore */ }
    let child = null;
    try {
      child = spawn(process.execPath, [`--dsh-update-helper=${configPath}`], { detached: true, stdio: 'ignore', windowsHide: false });
      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => { if (!settled) { settled = true; resolve(); } };
        child.once('spawn', ok);
        child.once('error', (err) => { if (!settled) { settled = true; reject(err); } });
        const timer = setTimeout(ok, 1200); timer.unref?.();
      });
    } catch (err) {
      try { child?.kill(); } catch { /* ignore */ }
      alog.error('update helper spawn failed', { source, message: err && err.message ? err.message : String(err) });
      return { ok: false, reason: '启动更新小窗失败：' + zhError(err) };
    }
    try { child.unref(); } catch { /* ignore */ }
    installStarted = true;
    alog.info('update helper spawned', { source, helperPid: child ? child.pid : null });
    await quitForUpdate?.();
    return { ok: true };
  }

  function setup() {
    if (!app.isPackaged) return;
    try {
      autoUpdater.autoDownload = true;
      // 退出时的自动安装也交给我们的更新小窗，避免 electron-updater 静默拉起安装器而不显示进度
      autoUpdater.autoInstallOnAppQuit = false;
      autoUpdater.on('checking-for-update', () => { alog.info('checking for update'); sendStatus({ state: 'checking', message: '' }); });
      autoUpdater.on('update-available', (info) => {
        alog.info('update available', { version: info?.version || '' });
        sendStatus({ state: 'available', version: info?.version || '', message: '' });
        if (!smoke) notify?.({ title: '追番助手', body: `发现新版本 v${info?.version || ''}，正在后台下载…` });
      });
      autoUpdater.on('update-not-available', (info) => { alog.info('update not available', { version: info?.version || version }); sendStatus({ state: 'not-available', version: info?.version || version, message: '' }); });
      let lastLoggedPercent = -25;
      autoUpdater.on('download-progress', (p) => {
        const pct = Math.round(Number(p?.percent) || 0);
        if (pct >= lastLoggedPercent + 25) { lastLoggedPercent = pct; alog.info('download progress', { percent: pct, transferred: p?.transferred, total: p?.total }); }
        sendStatus({ state: 'downloading', percent: pct });
      });
      autoUpdater.on('update-downloaded', (info) => {
        alog.info('update downloaded', { version: info?.version || '' });
        downloaded = true;
        sendStatus({ state: 'downloaded', version: info?.version || '', message: '' });
        if (!smoke) notify?.({ title: '追番助手', body: `新版本 v${info?.version || ''} 已下载，退出时自动安装；也可以在「设置 → 应用更新」里点「重启并安装」。`, onClick: () => showMainWindow?.() });
      });
      autoUpdater.on('error', (err) => { alog.error('autoUpdater error', { message: err && err.message ? err.message : String(err) }); sendStatus({ state: 'error', message: zhError(err) }); });
    } catch { /* 自动更新不可用不影响使用 */ }
  }

  async function runCheck(source = 'manual', opts = {}) {
    const prerelease = Boolean(opts && opts.prerelease);
    alog.info('check start', { source, prerelease });
    if (!app.isPackaged) return { ok: false, reason: '开发模式不检查应用更新（安装版 / 免装包才会检查）' };
    if (busy) return { ok: true, busy: true, state: status.state };
    if (prerelease && downloaded) return { ok: false, reason: '已有下载好的更新，请先重启并安装，再获取预发布版本' };
    if (prerelease && status.state === 'downloading') return { ok: false, reason: '更新正在下载中，请等下载完成或重启后再试' };
    busy = true;
    let prevAllowPrerelease = false;
    try {
      if (prerelease) {
        try { prevAllowPrerelease = Boolean(autoUpdater.allowPrerelease); autoUpdater.allowPrerelease = true; } catch { /* ignore */ }
      }
      const r = await autoUpdater.checkForUpdates();
      if (!r) {
        alog.warn('check unsupported', { source, prerelease });
        sendStatus({ state: 'error', message: '当前环境不支持自动更新' });
        return { ok: false, reason: '当前环境不支持自动更新' };
      }
      alog.info('check done', { source, prerelease, latest: r.updateInfo?.version || '', current: app.getVersion(), state: status.state });
      return { ok: true, latest: r.updateInfo?.version || '', current: app.getVersion(), state: status.state, prerelease };
    } catch (err) {
      alog.error('check failed', { source, prerelease, message: err && err.message ? err.message : String(err) });
      sendStatus({ state: 'error', message: zhError(err) });
      if (source === 'tray') notify?.({ title: '追番助手', body: '检查应用更新失败：' + zhError(err) });
      return { ok: false, reason: (prerelease ? '获取预发布版本失败：' : '') + zhError(err) };
    } finally {
      if (prerelease) {
        try { autoUpdater.allowPrerelease = prevAllowPrerelease; } catch { /* ignore */ }
      }
      busy = false;
    }
  }

  /**
   * 应用退出前的钩子：若已有下载好的更新（且不是我们主动启动安装），改为启动独立更新小窗再退出。
   * 返回 true 表示已经 preventDefault / 由本模块接管退出。
   */
  function handleBeforeQuit(event) {
    if (!app.isPackaged || !downloaded || installStarted || installAborted || smoke) return false;
    event.preventDefault();
    alog.info('auto install requested on quit');
    if (installPreparing) return true;
    installPreparing = true;
    beginUpdateInstall('before-quit').then((r) => {
      if (!r || !r.ok) {
        installAborted = true;
        installPreparing = false;
        console.error('[dsh-mikan] update helper could not start on quit:', (r && r.reason) || 'unknown');
        quitNow?.();
      }
    }).catch((err) => {
      installAborted = true;
      installPreparing = false;
      console.error('[dsh-mikan] update helper failed on quit:', err && err.message ? err.message : err);
      quitNow?.();
    });
    return true;
  }

  function registerIpc(handle) {
    handle('app:updatePrefsGet', () => ({ ok: true, silentInstall }));
    handle('app:updatePrefsSet', async (_event, patch = {}) => {
      silentInstall = Boolean(patch && patch.silentInstall);
      persistPrefs();
      return { ok: true, silentInstall };
    });
    handle('app:updateCacheInfo', () => cacheInfo());
    handle('app:updateCacheClear', () => clearCache());
    handle('app:updateCheck', async () => runCheck('ipc'));
    handle('app:updateCheckPrerelease', async () => runCheck('ipc', { prerelease: true }));
    handle('app:updateInstall', async () => beginUpdateInstall('ipc'));
    handle('app:updateState', async () => ({ ok: true, state: status }));
  }

  return {
    status, cacheDir, loadPrefs, persistPrefs, cacheInfo, clearCache, sendStatus, setup, runCheck,
    beginUpdateInstall, handleBeforeQuit, registerIpc,
    isDownloaded: () => downloaded,
  };
}
