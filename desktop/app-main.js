/**
 * 追番助手（dsh-mikan 桌面端，Electron 壳；0.4.2 起带 Agent / 内置 aria2c 下载器 / 悬浮窗）。
 *
 * 逻辑都在共享服务层 core/service.js —— 这里只负责窗口、IPC 和文件对话框。
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, session as electronSession, shell, Tray } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createService } from '../core/service.js';
import { zhError } from '../lib/zh.js';
import { createTools } from './tools.js';
import { createDiagLog } from './diag-log.js';
import { filterNewUpdates, loadPushState, savePushState } from './update-push-state.js';
import { createAria2Manager, localizeEngineFailure } from './aria2.js';
import { createAppearance } from './appearance.js';
import { createAppUpdate } from './app-update.js';
import { createFloat } from './float.js';
import {
  initAi, aiGetSettings, aiSaveSettings, aiTestSettings,
  aiListChats, aiGetChat, aiCreateChat, aiDeleteChat, aiSendMessage, aiStopRun, aiResolveConfirm,
} from './ai.js';
import { loadCatalog, indexedSeasons } from '../lib/catalog.js';
import { matchSubscriptions } from '../core/align.js';
import { normTitle } from '../core/util.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SMOKE = process.argv.includes('--smoke');
const VERSION = (() => {
  try {
    // 开发态：desktop/package.json（0.4.2）；打包后：stage 根 package.json（electron-builder 生成）
    return String(JSON.parse(readFileSync(app.isPackaged ? path.join(ROOT, 'package.json') : path.join(HERE, 'package.json'), 'utf8')).version || '');
  } catch {
    return '';
  }
})();

let service = null;
let aria2 = null;
let float = null;
let mainWindow = null;
let dataDir = '';
let tray = null;
let isQuitting = false;
let quitReady = false;
let quitStopping = null;
let hideHintShown = false;
let checkTimer = null;
let subCheckRunning = false;
let mikanSavedAccount = null;
let mikanAccountLoaded = false;

if (process.platform === 'win32') {
  try { app.setAppUserModelId('com.nakinashi.dsh-mikan.desktop'); } catch { /* ignore */ }
}

// 数据目录：默认 %APPDATA%\dsh-mikan-desktop，可用 DSH_MIKAN_DESKTOP_DATA 覆盖。
// 必须在 app ready 之前设好 userData —— 否则 Chromium 会自己去默认位置建目录。
const BASE_DIR = process.env.DSH_MIKAN_DESKTOP_DATA || path.join(app.getPath('appData'), 'dsh-mikan-desktop');
app.setPath('userData', BASE_DIR);
const diagLog = createDiagLog({ baseDir: BASE_DIR });
// 支持两种调用：mainLog.info('msg', data) 写 main 作用域；mainLog.info('scope', 'msg', data) 写指定作用域
const mainLog = {
  debug: (...a) => (a.length >= 3 ? diagLog.debug(a[0], a[1], a[2]) : diagLog.debug('main', a[0], a[1])),
  info: (...a) => (a.length >= 3 ? diagLog.info(a[0], a[1], a[2]) : diagLog.info('main', a[0], a[1])),
  warn: (...a) => (a.length >= 3 ? diagLog.warn(a[0], a[1], a[2]) : diagLog.warn('main', a[0], a[1])),
  error: (...a) => (a.length >= 3 ? diagLog.error(a[0], a[1], a[2]) : diagLog.error('main', a[0], a[1])),
};
mainLog.info('app starting', { version: VERSION, packaged: app.isPackaged, platform: process.platform, arch: process.arch, baseDir: BASE_DIR, electron: process.versions.electron, node: process.versions.node });

// Mikan account credentials are encrypted with Electron safeStorage (DPAPI on
// Windows) and never fall back to plaintext/base64. Decryption happens lazily
// in the main process; the renderer only receives username/status.
function mikanAccountFile() {
  return path.join(BASE_DIR, 'mikan-account.dat');
}

function getMikanSavedAccount() {
  if (mikanAccountLoaded) return mikanSavedAccount;
  mikanAccountLoaded = true;
  try {
    const file = mikanAccountFile();
    if (!fs.existsSync(file)) return null;
    if (!safeStorage.isEncryptionAvailable()) return null;
    const parsed = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    if (parsed && typeof parsed.username === 'string' && typeof parsed.password === 'string' && parsed.username && parsed.password) {
      mikanSavedAccount = { username: parsed.username, password: parsed.password };
    }
  } catch (err) {
    mainLog.warn('mikan account load failed', { message: err && err.message ? String(err.message).slice(0, 160) : String(err) });
  }
  return mikanSavedAccount;
}

function saveMikanSavedAccount(account) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，无法保存蜜柑凭据');
  const encrypted = safeStorage.encryptString(JSON.stringify({ username: account.username, password: account.password }));
  fs.mkdirSync(BASE_DIR, { recursive: true });
  fs.writeFileSync(mikanAccountFile(), encrypted, { mode: 0o600 });
  mikanSavedAccount = { username: account.username, password: account.password };
  mikanAccountLoaded = true;
}

function clearMikanSavedAccount() {
  try { fs.unlinkSync(mikanAccountFile()); } catch { /* already absent */ }
  mikanSavedAccount = null;
  mikanAccountLoaded = true;
}

// Login must use https://mikanani.me, which may need the system proxy even
// when the user has not filled the Mikan mirror/proxy fields. Electron's
// Chromium proxy resolver exposes the OS proxy (e.g. Clash 127.0.0.1:7890).
async function resolveMikanSessionProxy() {
  try {
    const cfg = await service.loadConfig();
    if (cfg.proxy) return cfg.proxy;
  } catch { /* fall through to system proxy */ }
  try {
    const spec = await electronSession.defaultSession.resolveProxy('https://mikanani.me');
    const m = String(spec || '').match(/(?:HTTPS?|PROXY)\s+([^;\s]+)/i);
    if (m && m[1]) return 'http://' + m[1].replace(/^https?:\/\//i, '');
  } catch { /* direct */ }
  return '';
}
try {
  process.on('uncaughtExceptionMonitor', (err) => {
    mainLog.error('uncaughtException', { message: err && err.message ? err.message : String(err), stack: err && err.stack ? String(err.stack).slice(0, 4000) : '' });
  });
} catch { /* ignore */ }
ipcMain.on('diag:log', (_event, payload = {}) => {
  try {
    const lv = String(payload.level || 'INFO').toUpperCase();
    const level = ['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(lv) ? lv : 'INFO';
    const scope = 'renderer:' + String(payload.scope || 'ui').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 30);
    diagLog.write(level, scope, String(payload.msg || '').slice(0, 500), payload.data && typeof payload.data === 'object' ? payload.data : {});
  } catch { /* ignore */ }
});

/* 0.4.5-beta.1：外观 / 应用更新模块已抽出到 appearance.js / app-update.js（只动桌面壳） */
const UPDATE_PUSH_FILE = path.join(BASE_DIR, 'update-push-state.json');
const appearance = createAppearance({ baseDir: BASE_DIR, dialog, getMainWindow: () => mainWindow });
const appUpdate = createAppUpdate({
  baseDir: BASE_DIR, version: VERSION, smoke: SMOKE,
  log: diagLog.child('app-update'),
  getFloat: () => float, getMainWindow: () => mainWindow,
  sendToWindow: (channel, payload) => sendToWindow(channel, payload),
  notify: (opts) => notify(opts), showMainWindow: () => showMainWindow(),
  quitForUpdate: async () => {
    isQuitting = true;
    try { await aria2?.stop?.(); } catch { /* ignore */ }
    try { float?.destroy?.(); } catch { /* ignore */ }
    quitReady = true;
    setImmediate(() => { try { app.quit(); } catch { /* ignore */ } });
  },
  quitNow: () => { quitReady = true; try { app.quit(); } catch { /* ignore */ } },
});

// 单实例：已有实例（包括缩到托盘/最小化的）时，再次运行 exe 或桌面快捷方式
// 不要开第二个进程，只把命令行交给原实例并唤起它的窗口。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

// 内置工具目录：开发时用 desktop/resources/bin；打包后是 <resources>/bin。
// 可用 DSH_MIKAN_BIN_DIR 覆盖（测试/自定义位置）。
const BIN_DIR = process.env.DSH_MIKAN_BIN_DIR || (app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(HERE, 'resources', 'bin'));
const tools = createTools({ baseDir: BASE_DIR, binDir: BIN_DIR, getService: () => service, sendToWindow: (channel, payload) => sendToWindow(channel, payload), log: diagLog.child('tools') });

function initService() {
  dataDir = path.join(BASE_DIR, 'data');
  tools.refreshActiveTools();
  // 内置 aria2c 下载器（仅桌面端）：随 resources/bin 分发，RPC 只监听本机随机端口
  aria2 = createAria2Manager({
    binPath: path.join(BIN_DIR, 'aria2c.exe'),
    baseDir: BASE_DIR,
    fallbackDir: path.join(BASE_DIR, 'downloads'),
    log: diagLog,
  });
  // 全新桌面配置默认使用内置 aria2c；已有 config.json 里保存过的 downloader 保持不变
  service = createService({ dataDir, version: VERSION, bundledDir: tools.getEffectiveDir(), builtinDownloader: aria2, defaultConfig: { downloader: 'builtin' } });
}

/** 所有 IPC handler 统一兜底：抛错也变成 { ok:false, reason:中文 }，不让页面看到一个英文异常。 */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    const startedAt = Date.now();
    try {
      const res = await fn(event, ...args);
      const ms = Date.now() - startedAt;
      const failed = res && typeof res === 'object' && res.ok === false;
      const quiet = IPC_QUIET_CHANNELS.has(channel);
      const important = IPC_IMPORTANT_CHANNELS.has(channel) || (channel.startsWith('ai:') && !IPC_QUIET_CHANNELS.has(channel));
      if (failed || ms >= 1500 || important || (!quiet && ms >= 150)) {
        const summary = { ms };
        if (res && typeof res === 'object') {
          if (res.ok !== undefined) summary.ok = Boolean(res.ok);
          if (typeof res.reason === 'string') summary.reason = res.reason.slice(0, 300);
          for (const k of ['count', 'added', 'removed', 'total', 'done', 'items', 'files', 'matched', 'updated']) {
            if (typeof res[k] === 'number') summary[k] = res[k];
          }
        }
        if (failed || ms >= 1500) mainLog.warn('ipc', channel, summary);
        else mainLog.info('ipc', channel, summary);
      }
      return res;
    } catch (err) {
      const reason = zhError(err);
      mainLog.error('ipc', channel, { ms: Date.now() - startedAt, reason, stack: err && err.stack ? String(err.stack).slice(0, 2500) : '' });
      return { ok: false, reason };
    }
  });
}

// 高频只读轮询不逐次写日志（失败/慢仍会写）；重要操作成功时也写一条摘要，不记录密码、Key、正文。
const IPC_QUIET_CHANNELS = new Set([
  'app:info', 'config:get', 'ui:get', 'tools:state', 'tools:info', 'downloader:tasks', 'downloader:info', 'downloader:logInfo',
  'status:overview', 'updates:status', 'order:get', 'sub:schedule', 'sources:list', 'app:updateState', 'app:updatePrefsGet',
  'app:updateCacheInfo', 'window:isMaximized', 'staging:files', 'staging:scan', 'media:catalog', 'media:names', 'media:align',
  'cover:list', 'bili:scan', 'mikan:season', 'mikan:bangumi', 'mikan:works', 'ai:chats:list', 'ai:chats:get', 'ai:settings:get',
  'mikan:accountStatus',
]);
const IPC_IMPORTANT_CHANNELS = new Set([
  'config:set', 'config:setMany', 'config:exportFile', 'config:importFile', 'sources:search', 'tools:updateCheck', 'tools:updateRun',
  'app:updateCheck', 'app:updateCheckPrerelease', 'app:updateInstall', 'app:updatePrefsSet', 'app:updateCacheClear', 'order:add', 'order:confirm',
  'order:remove', 'order:clear', 'download:direct', 'downloader:pause', 'downloader:resume', 'downloader:remove', 'downloader:openFolder',
  'downloader:openLogFolder', 'downloader:autoSeedSet', 'downloader:seedSet', 'updates:check', 'updates:ack', 'sub:subscribe', 'sub:remove', 'sub:advance', 'sub:silent',
  'mkv:process', 'cover:process', 'bili:convert', 'media:op', 'ai:send', 'ai:stop', 'ai:confirm', 'ai:settings:save', 'ai:settings:test',
  'ai:chats:create', 'ai:chats:delete',
  'mikan:login', 'mikan:logout', 'mikan:syncMyBangumi',
]);

function registerIpc() {
  handle('app:info', () => ({ version: VERSION, dataDir, platform: process.platform }));

  /* ---------- 无边框主窗口控制 ---------- */
  ipcMain.on('window:minimize', () => { try { mainWindow?.minimize(); } catch { /* ignore */ } });
  ipcMain.on('window:close', () => { try { mainWindow?.close(); } catch { /* ignore */ } });
  handle('window:toggleMaximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, reason: '主窗口不存在' };
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
    return { ok: true, maximized: mainWindow.isMaximized() };
  });
  handle('window:isMaximized', () => ({ ok: true, maximized: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()) }));

  appearance.registerIpc(handle);

  appUpdate.registerIpc(handle);

  handle('config:get', async () => {
    const cfg = await service.loadConfig();
    return { ok: true, config: cfg };
  });

  handle('config:set', async (_event, patch) => {
    const clean = {};
    for (const key of ['savePath', 'mkvMergePath', 'ffmpegPath', 'biliCachePath', 'libraries']) {
      if (patch && typeof patch[key] === 'string') clean[key] = patch[key].trim();
    }
    const out = await service.saveConfig(clean);
    service.resetMkvCache();
    scheduleSubscriptionTimer();
    return { ok: true, config: out };
  });

  tools.registerIpc(handle);

  handle('dialog:pickFolder', async (_event, opts = {}) => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: String(opts.title || '选择文件夹'),
      defaultPath: opts.defaultPath ? String(opts.defaultPath) : undefined,
      properties: ['openDirectory'],
    });
    return { ok: true, path: r.canceled || !r.filePaths.length ? '' : r.filePaths[0] };
  });

  handle('dialog:pickFile', async (_event, opts = {}) => {
    const filters = Array.isArray(opts.filters) ? opts.filters : undefined;
    const r = await dialog.showOpenDialog(mainWindow, {
      title: String(opts.title || '选择文件'),
      defaultPath: opts.defaultPath ? String(opts.defaultPath) : undefined,
      properties: ['openFile'],
      filters,
    });
    return { ok: true, path: r.canceled || !r.filePaths.length ? '' : r.filePaths[0] };
  });

  /** 扫描中转站：视频 / 字幕 / 自动配对结果（给压制器列表用）。 */
  handle('staging:scan', async () => {
    const cfg = await service.loadConfig();
    const staging = String(cfg.savePath || '').trim();
    if (!staging) return { ok: false, reason: '尚未配置下载中转站目录：先在上面选一个目录并保存' };
    const info = await service.mkvInfo();
    if (!info.ok) {
      return { ok: false, reason: 'MKVToolNix 不可用：请安装后在设置里填 mkvmerge 路径（或用内置工具）', mkv: info };
    }
    const { videos, subtitles } = await service.scanStaging(staging);
    const pairs = await service.matchPairs(videos, subtitles);
    return {
      ok: true,
      staging,
      mkv: info,
      counts: { videos: videos.length, subtitles: subtitles.length },
      matched: pairs.matched,
      matchedCount: pairs.matched.length,
      unmatchedVideos: pairs.unmatchedVideos,
      unusedSubtitles: pairs.unusedSubtitles,
    };
  });

  /** 完整文件列表（留给以后的手动配对）。 */
  handle('staging:files', async () => {
    const cfg = await service.loadConfig();
    const staging = String(cfg.savePath || '').trim();
    if (!staging) return { ok: false, reason: '尚未配置下载中转站目录' };
    const { videos, subtitles } = await service.scanStaging(staging);
    return { ok: true, staging, videos, subtitles };
  });

  /** 压制选中的配对 → <中转站>/压制后/<番名>/<视频名>.mkv */
  handle('mkv:process', async (_event, payload = {}) => {
    const pairs = Array.isArray(payload.pairs) ? payload.pairs : [];
    if (pairs.length === 0) return { ok: false, reason: '没有要压制的条目' };
    const MAX_BATCH = 10;
    if (pairs.length > MAX_BATCH) {
      return { ok: false, reason: `单次最多 ${MAX_BATCH} 个，当前 ${pairs.length} 个`, limit: MAX_BATCH, requested: pairs.length };
    }
    const info = await service.mkvInfo();
    if (!info.ok) return { ok: false, reason: 'MKVToolNix 不可用' };
    const cfg = await service.loadConfig();
    const staging = String(cfg.savePath || '').trim();
    if (!staging) return { ok: false, reason: '尚未配置下载中转站目录' };
    const outputRoot = path.join(staging, '压制后');
    const cover = String(payload.cover || '').trim();
    const results = [];
    for (const pair of pairs) {
      const subs = Array.isArray(pair.subtitles) && pair.subtitles.length > 0
        ? pair.subtitles.map(String)
        : (pair.subtitle ? [String(pair.subtitle)] : []);
      if (!pair.video || subs.length === 0) {
        results.push({ ...pair, ok: false, reason: '视频或字幕缺失' });
        continue;
      }
      try {
        const r = await service.processPair({
          video: String(pair.video),
          subtitle: subs[0],
          subtitles: subs,
          cover: cover || undefined,
          outputRoot,
          mkv: info,
        });
        results.push({ ...pair, ...r });
      } catch (err) {
        results.push({ ...pair, ok: false, reason: zhError(err) });
      }
    }
    return {
      ok: results.every((r) => r.ok),
      outputRoot,
      total: results.length,
      done: results.filter((r) => r.ok).length,
      results,
    };
  });

  /** 封面压制：列出可换封面的视频（MKV 全部；MP4/M4V 需 ffmpeg 可用）。 */
  handle('cover:list', async () => {
    const cfg = await service.loadConfig();
    const staging = String(cfg.savePath || '').trim();
    if (!staging) return { ok: false, reason: '尚未配置下载中转站目录' };
    const { videos } = await service.scanStaging(staging);
    const mkvs = videos.filter((v) => /\.mkv$/i.test(v));
    const allMp4 = videos.filter((v) => /\.(mp4|m4v)$/i.test(v));
    const ff = await service.ffmpegInfo();
    const mkv = await service.mkvInfo();
    const mp4s = ff.ok ? allMp4 : [];
    return {
      ok: true,
      staging,
      videos: [...mkvs, ...mp4s],
      counts: { mkv: mkvs.length, mp4: mp4s.length },
      mkvOk: mkv.ok,
      ffmpegOk: ff.ok,
      skippedMp4: ff.ok ? 0 : allMp4.length,
      totalVideos: videos.length,
      skippedOther: videos.length - mkvs.length - allMp4.length,
    };
  });

  /** 封面压制：MKV 原地改附件；MP4 用 ffmpeg 重封装（只 copy）。 */
  handle('cover:process', async (_event, payload = {}) => {
    const cover = String(payload.cover || '').trim();
    const videos = Array.isArray(payload.videos) ? payload.videos.filter((v) => typeof v === 'string' && v) : [];
    if (!cover) return { ok: false, reason: '没有指定封面图片' };
    if (videos.length === 0) return { ok: false, reason: '没有勾选视频' };
    const MAX_BATCH = 20;
    if (videos.length > MAX_BATCH) return { ok: false, reason: `单次最多 ${MAX_BATCH} 个，当前 ${videos.length} 个`, limit: MAX_BATCH, requested: videos.length };
    const needsMp4 = videos.some((v) => /\.(mp4|m4v)$/i.test(v));
    const needsMkv = videos.some((v) => !/\.(mp4|m4v)$/i.test(v));
    const mkv = needsMkv ? await service.mkvInfo() : { ok: false };
    const ff = needsMp4 ? await service.ffmpegInfo() : { ok: false };
    const results = [];
    for (const video of videos) {
      const isMp4 = /\.(mp4|m4v)$/i.test(video);
      if (isMp4) {
        if (!ff.ok) { results.push({ video, ok: false, reason: 'MP4 封面需要 ffmpeg' }); continue; }
        results.push(await service.processCoverMp4({ video, cover, ffmpeg: ff }));
      } else {
        if (!mkv.ok) { results.push({ video, ok: false, reason: 'MKVToolNix 不可用' }); continue; }
        results.push(await service.processCoverOnly({ video, cover, mkv }));
      }
    }
    return { ok: true, total: videos.length, done: results.filter((r) => r.ok).length, results };
  });

  /** B 站缓存：扫描 m4s 音视频对（输出目录与字幕压制共用 <中转站>/压制后）。 */
  handle('bili:scan', async () => {
    const cfg = await service.loadConfig();
    const dir = String(cfg.biliCachePath || '').trim();
    if (!dir) return { ok: false, reason: '尚未设置 B 站缓存目录' };
    const staging = String(cfg.savePath || '').trim();
    const outRoot = staging ? path.join(staging, '压制后') : '';
    return await service.scanBiliCache(dir, { outputRoot: outRoot });
  });

  /** B 站缓存：把选中的 m4s 对合回 MP4。 */
  handle('bili:convert', async (_event, payload = {}) => {
    const ff = await service.ffmpegInfo();
    if (!ff.ok) return { ok: false, reason: 'ffmpeg 不可用（B 站缓存合流需要 ffmpeg）' };
    const cfg = await service.loadConfig();
    const root = String(cfg.biliCachePath || '').trim();
    if (!root) return { ok: false, reason: '尚未设置 B 站缓存目录' };
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (items.length === 0) return { ok: false, reason: '没有选中的条目' };
    const MAX_BATCH = 20;
    if (items.length > MAX_BATCH) return { ok: false, reason: `单次最多 ${MAX_BATCH} 个，当前 ${items.length} 个`, limit: MAX_BATCH, requested: items.length };
    const staging = String(cfg.savePath || '').trim();
    const outRoot = staging ? path.join(staging, '压制后') : path.join(root, '转换后');
    try {
      const result = await service.convertBiliBatch({
        items: items.map((it) => ({ title: String(it.title || ''), video: String(it.video || ''), audio: String(it.audio || '') })),
        outputRoot: outRoot,
        ffmpeg: ff,
      });
      return { ...result, outputRoot: outRoot };
    } catch (err) {
      return { ok: false, reason: zhError(err) };
    }
  });

  /* ================= 搜索 ================= */

  handle('sources:list', async () => ({ ok: true, sources: service.sources.list() }));

  handle('sources:search', async (_event, payload = {}) => {
    const rawSource = payload.source;
    const src = (rawSource && typeof rawSource === 'object') ? String(rawSource.id || '') : String(rawSource || 'mikan');
    if (!src) return { ok: false, reason: '搜索源不能为空', items: [], total: 0 };
    const q = String(payload.keyword || '').trim();
    if (!q) return { ok: false, reason: '关键词不能为空', items: [], total: 0 };
    const filters = payload.filters && typeof payload.filters === 'object' ? payload.filters : {};
    const limit = Number(payload.limit) || undefined;
    let timer = null;
    const startedAt = Date.now();
    mainLog.info('search', 'start', { source: src, keyword: q, limit, withHash: payload.withHash === true, filters: Object.keys(filters) });
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: '搜索超时（站点暂时不可达）', items: [], total: 0 }), 60000);
    });
    try {
      const result = await Promise.race([
        service.sources.search(src, { keyword: q, filters, limit, withHash: payload.withHash === true }),
        timeout,
      ]);
      mainLog.info('search', 'done', { source: src, keyword: q, ms: Date.now() - startedAt, ok: Boolean(result && result.ok), items: result && result.items ? result.items.length : 0, total: result && result.total, allTotal: result && result.allTotal, reason: result && result.reason ? String(result.reason).slice(0, 300) : '' });
      return { ...result, query: q, source: src };
    } catch (err) {
      mainLog.error('search', 'failed', { source: src, keyword: q, ms: Date.now() - startedAt, message: err && err.message ? err.message : String(err) });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  });

  /* ================= 追番 ================= */

  handle('mikan:season', async (_event, args = {}) => {
    const year = Number(args.year) || new Date().getFullYear();
    const season = String(args.season || '');
    const groups = await service.seasonList(year, season);
    return { ok: true, year, season, groups };
  });

  handle('mikan:bangumi', async (_event, args = {}) => {
    const id = String(args.bangumiId || '');
    if (!id) return { ok: false, reason: '缺少 bangumiId' };
    const info = await service.bangumiInfo(id, String(args.title || ''));
    return { ok: true, ...info };
  });

  handle('mikan:works', async (_event, args = {}) => {
    const id = String(args.bangumiId || '');
    if (!id) return { ok: false, reason: '缺少 bangumiId' };
    const r = await service.works(id, String(args.subgroupId || ''), args.limit || 60);
    return { ok: true, ...r };
  });

  handle('mikan:accountStatus', async () => {
    const saved = getMikanSavedAccount();
    const status = await service.mikanAccountStatus();
    return {
      ok: true,
      configured: Boolean(saved),
      connected: Boolean(status.loggedIn),
      username: status.username || (saved && saved.username) || '',
    };
  });

  handle('mikan:login', async (_event, payload = {}) => {
    const username = String(payload.username || '').trim();
    const password = String(payload.password || '');
    if (!username || !password) return { ok: false, reason: '请输入蜜柑用户名和密码' };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, reason: '系统安全存储不可用，无法保存蜜柑凭据' };
    const proxy = await resolveMikanSessionProxy();
    const result = await service.mikanLogin(username, password, { proxy });
    saveMikanSavedAccount({ username: result.username || username, password });
    return { ok: true, username: result.username || username };
  });

  handle('mikan:logout', async () => {
    await service.mikanLogout();
    clearMikanSavedAccount();
    return { ok: true };
  });

  handle('mikan:syncMyBangumi', async () => {
    const saved = getMikanSavedAccount();
    if (saved) {
      // Refresh the session on explicit sync; failed/expired cookies are not
      // persisted, only the encrypted credentials are.
      const proxy = await resolveMikanSessionProxy();
      await service.mikanLogin(saved.username, saved.password, { proxy });
    } else {
      const status = await service.mikanAccountStatus();
      if (!status.loggedIn) return { ok: false, reason: '请先登录蜜柑账号' };
    }
    return service.syncMikanMyBangumi();
  });

  handle('sub:schedule', async () => ({ ok: true, subscriptions: await service.store.listSubscriptions() }));

  handle('sub:subscribe', async (_event, args = {}) => {
    if (!args.bangumiId || !args.subgroupName) return { ok: false, reason: 'bangumiId 和 subgroupName 必填' };
    const r = await service.subscribeGroup(args);
    return { ok: true, ...r };
  });

  handle('sub:silent', async (_event, args = {}) => {
    const rec = await service.store.updateSubscription(String(args.id || ''), { status: args.silent ? 'silent' : 'active' });
    return { ok: Boolean(rec), subscription: rec };
  });

  handle('sub:remove', async (_event, args = {}) => {
    const removed = await service.store.removeSubscription(String(args.id || ''));
    return { ok: removed > 0, removed };
  });

  handle('sub:advance', async (_event, args = {}) => {
    const rec = await service.store.advanceGroup(String(args.bangumiId || args.title || ''), String(args.subgroupId || args.subgroupName || ''), args.episode);
    return { ok: Boolean(rec), subscription: rec };
  });

  /* ================= 更新检查 ================= */

  handle('updates:status', async () => {
    const { at, updates } = await service.store.getLastUpdates();
    const subs = await service.store.listSubscriptions();
    const count = updates.length;
    return {
      ok: true,
      at,
      checkedAt: at,
      subscriptions: subs.length,
      count,
      titles: updates.map((u) => u.title),
      level: count === 0 ? 'none' : (count <= 2 ? 'few' : 'many'),
      details: updates,
      updates,
    };
  });

  handle('updates:check', async () => {
    const r = await runSubscriptionCheck('manual');
    if (!r) return { ok: false, reason: '正在检查订阅更新，请稍候' };
    return r;
  });

  handle('updates:ack', async () => {
    const r = await service.store.ackUpdates();
    return { ok: true, ...r };
  });

  /* ================= 点单 / 下载 ================= */

  /* ================= 状态总览（连接模式 / 下载器 / 各源连接状态） ================= */

  let statusCache = { at: 0, data: null };
  handle('status:overview', async (_event, args = {}) => {
    const force = args && args.force === true;
    if (!force && statusCache.data && Date.now() - statusCache.at < 30000) return statusCache.data;
    const list = service.sources.list();
    const labelOf = {};
    for (const d of list) labelOf[d.id] = d.label || d.id;
    const probeSources = list.map((d) => service.sources.get(d.id)).filter((s) => s && typeof s.probe === 'function');
    const [envRes, dlRes, probedRes] = await Promise.all([
      service.detectEnv(force).catch((err) => ({ mode: '', proxy: '', mikanOk: false, nyaaOk: false, mikanReason: zhError(err), nyaaReason: zhError(err) })),
      service.downloaderInfo().catch((err) => ({ type: '', ok: false, reason: zhError(err) })),
      Promise.all(probeSources.map(async (src) => {
        const started = Date.now();
        try {
          const r = await Promise.race([
            src.probe(),
            new Promise((resolve) => setTimeout(() => resolve({ ok: false, reason: '探测超时' }), 6000)),
          ]);
          return { id: src.id, ok: Boolean(r && r.ok), reason: (r && r.reason) || '', ms: Date.now() - started };
        } catch (err) {
          return { id: src.id, ok: false, reason: zhError(err), ms: Date.now() - started };
        }
      })),
    ]);
    const env = envRes || {};
    const dl = dlRes || {};
    const probed = new Map(probedRes.map((p) => [p.id, p]));
    const sources = [];
    for (const d of list) {
      const id = d.id;
      if (id === 'mikan') {
        sources.push({ id, label: labelOf[id], ok: Boolean(env.mikanOk), reason: env.mikanOk ? '' : (env.mikanReason || '') });
      } else if (id === 'nyaa') {
        // Bangumi API 的连通性气泡：放在蜜柑计划与 nyaa 之间
        if (!sources.some((s) => s.id === 'bgm')) {
          sources.push({ id: 'bgm', label: 'Bangumi API', ok: Boolean(env.bgmOk), reason: env.bgmOk ? '' : (env.bgmReason || '') });
        }
        sources.push({ id, label: labelOf[id], ok: Boolean(env.nyaaOk), reason: env.nyaaOk ? '' : (env.nyaaReason || '') });
      } else if (probed.has(id)) {
        const p = probed.get(id);
        sources.push({ id, label: labelOf[id], ok: p.ok, reason: p.reason || '', ms: p.ms });
      }
    }
    for (const p of probedRes) {
      if (!sources.some((s) => s.id === p.id)) sources.push({ id: p.id, label: labelOf[p.id] || p.id, ok: p.ok, reason: p.reason || '', ms: p.ms });
    }
    const data = {
      ok: true,
      at: new Date().toISOString(),
      env: {
        mode: env.mode || '', proxy: env.proxy || '',
        mikanOk: Boolean(env.mikanOk), nyaaOk: Boolean(env.nyaaOk),
        mikanReason: env.mikanReason || '', nyaaReason: env.nyaaReason || '',
        mikanBase: env.mikanBase || '', nyaaBase: env.nyaaBase || '',
        bgmOk: Boolean(env.bgmOk), bgmReason: env.bgmReason || '',
      },
      downloader: dl,
      sources,
    };
    statusCache = { at: Date.now(), data };
    return data;
  });

  const DESKTOP_SESSION = 'desktop';
  handle('order:get', async () => ({ ok: true, ...(await service.store.getOrder(DESKTOP_SESSION)) }));
  handle('order:add', async (_event, items = []) => {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) return { ok: false, reason: '没有要加入点单的条目' };
    return { ok: true, ...(await service.store.addOrderItems(DESKTOP_SESSION, list)) };
  });
  handle('order:remove', async (_event, hash = '') => ({ ok: true, ...(await service.store.removeOrderItem(DESKTOP_SESSION, String(hash))) }));
  handle('order:clear', async () => ({ ok: true, ...(await service.store.consumeOrderItems(DESKTOP_SESSION, [])) }));
  handle('order:confirm', async (_event, hashes = []) => {
    const order = await service.store.getOrder(DESKTOP_SESSION);
    const list = Array.isArray(hashes) && hashes.length > 0 ? hashes : order.items.map((i) => i.hash);
    if (list.length === 0) return { ok: false, reason: '点单是空的' };
    const cfg = await service.loadConfig();
    if (!cfg.savePath) return { ok: false, reason: '未配置下载目录（savePath）' };
    const client = await service.downloaderClient();
    const auth = await client.checkAuth();
    if (!auth.ok) return { ok: false, reason: `下载器未就绪：${auth.reason}` };
    const results = [];
    for (const hash of list) {
      const added = await client.addMagnet(service.magnetFromHash(String(hash), ''), cfg.savePath);
      results.push({ hash, added: added.ok, message: added.message });
    }
    const okList = results.filter((r) => r.added).map((r) => r.hash);
    const removed = okList.length ? (await service.store.consumeOrderItems(DESKTOP_SESSION, okList)).removed : 0;
    return { ok: okList.length > 0, added: okList.length, total: list.length, removed, results };
  });
  handle('downloader:info', async () => ({ ok: true, info: await service.downloaderInfo() }));

  /* ---- 内置 aria2c 下载任务（供「点单下载」页展示） ---- */
  handle('downloader:tasks', async () => {
    const cfg = await service.loadConfig();
    const type = String(cfg.downloader || 'bitcomet').toLowerCase();
    if (type !== 'builtin') return { ok: true, type, builtin: false, tasks: [] };
    try {
      const info = await service.downloaderInfo();
      if (!aria2) return { ok: false, type, builtin: true, reason: '内置下载器未初始化', info };
      const tasks = await aria2.listTasks();
      return { ok: true, type: 'builtin', builtin: true, info, engine: aria2.engineInfo(), tasks };
    } catch (err) {
      const reason = localizeEngineFailure(err);
      try { aria2?.logEvent?.('ERROR', 'downloader:tasks failed', { reason }); } catch { /* ignore */ }
      return { ok: false, type: 'builtin', builtin: true, reason, info: await service.downloaderInfo().catch(() => null) };
    }
  });
  handle('downloader:pause', async (_event, gid) => (aria2 ? aria2.pauseTask(String(gid || '')) : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:resume', async (_event, gid) => (aria2 ? aria2.resumeTask(String(gid || '')) : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:remove', async (_event, gid) => (aria2 ? aria2.removeTask(String(gid || '')) : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:openFolder', async (_event, gid) => {
    if (!aria2) return { ok: false, reason: '内置下载器未初始化' };
    const r = await aria2.taskFolder(String(gid || ''));
    if (!r || !r.ok) return r || { ok: false, reason: '找不到任务目录' };
    const err = await shell.openPath(r.folder);
    return err ? { ok: false, reason: err } : { ok: true, folder: r.folder };
  });
  handle('downloader:logInfo', () => (aria2 && aria2.getLogInfo ? aria2.getLogInfo() : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:autoSeedGet', () => ({ ok: true, autoSeed: Boolean(aria2 && aria2.getAutoSeed ? aria2.getAutoSeed() : false) }));
  handle('downloader:autoSeedSet', async (_event, enabled) => (aria2 && aria2.setAutoSeed ? aria2.setAutoSeed(Boolean(enabled)) : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:seedSet', async (_event, gid, enabled) => (aria2 && aria2.setTaskSeeding ? aria2.setTaskSeeding(String(gid || ''), Boolean(enabled)) : { ok: false, reason: '内置下载器未初始化' }));
  handle('downloader:openLogFolder', async () => {
    const info = aria2 && aria2.getLogInfo ? aria2.getLogInfo() : null;
    const dir = info && info.dir ? info.dir : path.join(BASE_DIR, 'logs');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
    try { aria2?.logEvent?.('INFO', 'user opened log folder', { dir }); } catch { /* ignore */ }
    const err = await shell.openPath(dir);
    return err ? { ok: false, reason: err } : { ok: true, dir };
  });

  /** 直接下载（插件 /download 的桌面版）：把 hash 直接交给下载器，不经点单。 */
  handle('download:direct', async (_event, payload = {}) => {
    const hashes = Array.isArray(payload.hashes) ? payload.hashes.map(String).filter(Boolean) : [];
    if (hashes.length === 0) return { ok: false, reason: '没有要下载的条目' };
    const cfg = await service.loadConfig();
    if (!cfg.savePath) return { ok: false, reason: '尚未配置下载目录（请先在媒体库部署，或在设置里填下载目录）' };
    const client = await service.downloaderClient();
    const auth = await client.checkAuth();
    if (!auth.ok) return { ok: false, reason: `下载器未就绪：${auth.reason}` };
    const results = [];
    for (const hash of hashes) {
      try {
        const added = await client.addMagnet(service.magnetFromHash(hash, ''), cfg.savePath);
        results.push({ hash, added: Boolean(added && added.ok), message: (added && added.message) || '' });
      } catch (err) {
        results.push({ hash, added: false, message: zhError(err) });
      }
    }
    const done = results.filter((r) => r.added).length;
    return { ok: done > 0, total: results.length, done, results };
  });

  /* ================= 设置 ================= */

  handle('config:setMany', async (_event, patch = {}) => {
    const allowed = ['downloader', 'proxy', 'bitcometBase', 'bitcometUser', 'bitcometPassword', 'qbittorrentBase', 'qbittorrentUser', 'qbittorrentPassword', 'mikanBase', 'mikanAdapterMode', 'bgmBase', 'nyaaBase', 'animesgardenBase', 'bangumimoeBase', 'dmhyBase', 'acgripBase', 'anibtBase', 'savePath', 'checkIntervalMinutes', 'namePreference', 'mkvMergePath', 'ffmpegPath', 'biliCachePath', 'libraries'];
    const clean = {};
    for (const key of allowed) {
      if (!patch || patch[key] === undefined) continue;
      if (key === 'libraries') {
        if (Array.isArray(patch[key])) clean[key] = patch[key].map((v) => String(v || '').trim()).filter(Boolean);
      } else clean[key] = typeof patch[key] === 'string' ? patch[key].trim() : patch[key];
    }
    if (Object.keys(clean).length === 0) return { ok: false, reason: '没有可更新的字段' };
    const out = await service.saveConfig(clean);
    service.resetEnv();
    if ('mkvMergePath' in clean || 'ffmpegPath' in clean) service.resetMkvCache();
    scheduleSubscriptionTimer();
    return { ok: true, config: out };
  });

  handle('clipboard:write', async (_event, text = '') => { clipboard.writeText(String(text)); return { ok: true }; });

  /* ================= 媒体库 ================= */

  handle('media:op', async (_event, args = {}) => {
    const action = String(args.action || '');
    if (action !== 'deploy' && action !== 'organize') return { ok: false, reason: '不支持的动作' };
    const r = await service.deployLibrary(action, { library: String(args.library || ''), apply: args.apply === true });
    return { ok: r?.ok !== false, action, ...r };
  });

  /** 季表索引（catalog）：build=true 重建，否则只报状态。 */
  handle('media:catalog', async (_event, args = {}) => {
    if (args.build === true) {
      const r = await service.buildCatalog({ years: args.years, force: args.force === true });
      return { ok: true, ...r };
    }
    const catalog = await loadCatalog();
    const seasons = indexedSeasons(catalog).sort();
    let series = 0;
    for (const key of seasons) series += (catalog.seasons[key] || []).length;
    return {
      ok: true,
      updatedAt: catalog.updatedAt || '',
      seasons: seasons.length,
      series,
      names: Object.keys(catalog.names || {}).length,
      latest: seasons.slice(-4),
    };
  });

  /** 名称库（bangumi-data）：rebuild=true 重新下载并建索引，否则只报状态。 */
  handle('media:names', async (_event, args = {}) => {
    if (args.rebuild !== true) return { ok: true, ...(await service.bgmIndexStatus()) };
    const e = await service.detectEnv();
    const cfg = await service.loadConfig();
    const proxy = e.proxy || cfg.proxy || '';
    // 国内直连实测：jsdmirror 最快，gcore 也可用；raw / jsdelivr 常被重置；
    // fastly 与 api.github 慢一些，放最后兜底。有代理时全部走代理。
    const sources = [
      { name: 'jsdmirror', url: 'https://cdn.jsdmirror.com/gh/bangumi-data/bangumi-data@master/dist/data.json', timeout: 25000 },
      { name: 'gcore.jsdelivr.net', url: 'https://gcore.jsdelivr.net/gh/bangumi-data/bangumi-data@master/dist/data.json', timeout: 45000 },
      { name: 'raw.githubusercontent.com', url: 'https://raw.githubusercontent.com/bangumi-data/bangumi-data/master/dist/data.json', timeout: 20000 },
      { name: 'cdn.jsdelivr.net', url: 'https://cdn.jsdelivr.net/gh/bangumi-data/bangumi-data@master/dist/data.json', timeout: 20000 },
      { name: 'fastly.jsdelivr.net', url: 'https://fastly.jsdelivr.net/gh/bangumi-data/bangumi-data@master/dist/data.json', timeout: 45000 },
      { name: 'api.github.com', url: 'https://api.github.com/repos/bangumi-data/bangumi-data/contents/dist/data.json', headers: { Accept: 'application/vnd.github.raw' }, timeout: 60000 },
    ];
    const errors = [];
    for (const src of sources) {
      try {
        const res = await service.fetchText(src.url, { proxy, timeout: src.timeout, headers: src.headers || { Accept: '*/*' } });
        if (res.status !== 200) { errors.push(`${src.name}：HTTP ${res.status}`); continue; }
        const index = service.buildIndexFromData(JSON.parse(res.body));
        await service.saveBgmIndex(index);
        return { ok: true, entries: Object.keys(index).length, source: src.url, used: src.name, warnings: errors };
      } catch (err) {
        errors.push(`${src.name}：${zhError(err)}`);
      }
    }
    return {
      ok: false,
      reason: `名称库数据下载失败（${errors.length} 个源都失败）——${errors.join('；')}。可在「设置 → 网络 / 镜像」里填可用的代理后重试。`,
      errors,
    };
  });

  /** 对齐（align）：把本地媒体库/下载目录扫描出的番，和订阅、名称库比对。只读，不动文件。 */
  handle('media:align', async (_event, args = {}) => {
    const e = await service.detectEnv();
    const cfg = await service.loadConfig();
    const rawRoots = Array.isArray(args.root)
      ? args.root
      : String(args.root || '').split(',').map((s) => s.trim()).filter(Boolean);
    // 所有已保存的媒体库都参与对齐；额外填的目录也并进来（去重）
    const savedLibs = Array.isArray(cfg.libraries) ? cfg.libraries.map((s) => String(s || '').trim()).filter(Boolean) : [];
    const merged = [...new Set([...savedLibs, ...rawRoots.map((s) => String(s || '').trim()).filter(Boolean)])];
    const fallback = (await service.stagingDir()) || cfg.savePath || '';
    const roots = merged.length > 0 ? merged : (fallback ? [fallback] : []);
    if (roots.length === 0) return { ok: false, reason: '未配置下载目录（savePath），请先部署媒体库或填扫描目录' };
    const scan = service.scanLibrary(roots, { maxDepth: Number(args.maxDepth) || 6 });
    const subs = await service.store.listSubscriptions();
    const index = await service.loadBgmIndex();
    const { matched, usedLocal } = await matchSubscriptions(subs, scan.series, index, async (title) => {
      try {
        const resolved = await service.resolveNames(title, {
          base: e.bgmBase || cfg.bgmBase || '',
          proxy: e.bgmViaProxy ? (e.proxy || '') : '',
          detail: true,
          limit: 1,
        });
        return resolved.matches?.[0]?.en || '';
      } catch {
        return '';
      }
    });
    const unsubscribed = scan.series
      .filter((s) => !usedLocal.has(normTitle(s.title)))
      .slice(0, 30)
      .map((s) => ({
        title: s.title,
        totalEpisodes: s.totalEpisodes,
        groups: s.groups.map((g) => ({ group: g.group, count: g.count, range: g.range })),
      }));
    service.setLastAlign({
      at: new Date().toISOString(),
      roots,
      counts: {
        matched: matched.length,
        confirmed: matched.filter((m) => m.found && !m.needsConfirm).length,
        suspected: matched.filter((m) => m.needsConfirm).length,
      },
      decisions: matched.slice(0, 40).map((m) => ({
        title: m.title,
        localTitle: m.localTitle,
        confidence: m.confidence,
        matchedKey: m.matchedKey,
        needsConfirm: m.needsConfirm,
        suspectedTitle: m.suspectedTitle,
      })),
    });
    return {
      ok: true,
      roots,
      scanned: { files: scan.files, unparsed: scan.unparsed, series: scan.series.length },
      matched,
      unsubscribed,
    };
  });

  /* ================= 配置导出 / 导入（订阅 + 镜像） ================= */

  handle('config:exportFile', async () => {
    const bundle = await service.exportConfig();
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
    const defaultPath = path.join(app.getPath('documents'), `dsh-mikan-config-${stamp}.json`);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出配置（订阅 + 镜像）',
      defaultPath,
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    writeFileSync(r.filePath, JSON.stringify(bundle, null, 2), 'utf8');
    return { ok: true, path: r.filePath, subscriptions: bundle.subscriptions.length, mirrors: Object.keys(bundle.mirrors || {}).length };
  });

  handle('config:importFile', async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '导入配置（订阅 + 镜像）',
      properties: ['openFile'],
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const file = r.filePaths[0];
    let text = '';
    try {
      const st = statSync(file);
      if (st.size > 20 * 1024 * 1024) return { ok: false, reason: '配置文件超过 20MB，已拒绝导入' };
      text = readFileSync(file, 'utf8');
    } catch (err) {
      return { ok: false, reason: '读取配置文件失败：' + zhError(err) };
    }
    let parsed = null;
    try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch {
      return { ok: false, reason: '配置文件不是合法的 JSON' };
    }
    const res = await service.importConfig(parsed);
    if (res && res.ok) {
      statusCache = { at: 0, data: null };
      try { service.resetEnv(); } catch { /* ignore */ }
    }
    return { ...res, path: file };
  });

  /* ================= Agent（AI 交互） ================= */

  handle('shell:openExternal', (_event, url) => {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return { ok: false, reason: '只支持打开 http/https 链接' };
    shell.openExternal(u).catch(() => {});
    return { ok: true };
  });
  handle('ai:settings:get', () => aiGetSettings());
  handle('ai:settings:save', (_event, patch = {}) => aiSaveSettings(patch));
  handle('ai:settings:test', (_event, form = {}) => aiTestSettings(form));
  handle('ai:chats:list', () => aiListChats());
  handle('ai:chats:get', (_event, id) => aiGetChat(id));
  handle('ai:chats:create', () => aiCreateChat());
  handle('ai:chats:delete', (_event, id) => aiDeleteChat(id));
  handle('ai:send', (_event, args = {}) => aiSendMessage(args));
  handle('ai:stop', (_event, runId) => aiStopRun(runId));
  handle('ai:confirm', (_event, args = {}) => aiResolveConfirm(args));
}

/* ================= 托盘 / 后台定时检查 / 自动更新 ================= */

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  try { mainWindow.moveTop(); } catch { /* ignore */ }
  try { float?.onMainWindowShown?.(); } catch { /* ignore */ }
}

/** 悬浮窗「打开主窗口」：按需唤起并把主窗口切到指定页。 */
function openMainWithTab(tab = 'follow') {
  mainLog.info('window', 'openMainWithTab', { tab });
  const sendTab = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:switch-tab', tab); } catch { /* ignore */ } };
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow().then(sendTab).catch(() => {});
    return;
  }
  showMainWindow();
  sendTab();
}

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function notify({ title, body, onClick }) {
  try {
    if (!Notification.isSupported()) return;
    mainLog.info('notify', { title: title || '追番助手', body: String(body || '').slice(0, 240) });
    const n = new Notification({ title: title || '追番助手', body: body || '' });
    if (onClick) n.on('click', onClick);
    n.show();
  } catch { /* 通知失败不影响主流程 */ }
}

/** 手动 / 定时 / 托盘触发共用：检查订阅更新 → 有更新就发系统通知并通知页面刷新。 */
async function runSubscriptionCheck(source = 'manual') {
  if (subCheckRunning) return null;
  subCheckRunning = true;
  const startedAt = Date.now();
  mainLog.info('subscriptions', 'check start', { source });
  try {
    const subs = await service.store.listSubscriptions();
    if (subs.length === 0) {
      mainLog.info('subscriptions', 'check skipped (no subscriptions)', { source, ms: Date.now() - startedAt });
      return { ok: true, subscriptions: 0, updates: [], skipped: true };
    }
    const result = await service.checkAll();
    const updates = result.updates || [];
    // 0.4.4-beta.4：按「已推送水位」去重 —— 挂起/旧水位反复被自动检查扫到也不再推送
    const pushed = loadPushState(UPDATE_PUSH_FILE);
    const { fresh, next: nextPushed } = filterNewUpdates(updates, pushed);
    mainLog.info('subscriptions', 'check done', { source, ms: Date.now() - startedAt, subscriptions: result.subscriptions, updates: updates.length, fresh: fresh.length });
    if (fresh.length > 0) {
      try { float?.addUpdates?.(fresh); } catch { /* ignore */ }
      savePushState(UPDATE_PUSH_FILE, nextPushed);
      if (source !== 'manual') {
        const brief = fresh.slice(0, 3).map((u) => `${u.title}（新 ${u.count} 集）`).join('、');
        notify({ title: '追番助手', body: `有 ${fresh.length} 条订阅更新：${brief}${fresh.length > 3 ? ' 等' : ''}`, onClick: () => showMainWindow() });
      }
    } else if (source === 'tray') {
      notify({ title: '追番助手', body: updates.length > 0 ? '没有新的更新（已有挂起的更新未处理）。' : '订阅已是最新，没有新集。' });
    }
    sendToWindow('updates:changed', { at: new Date().toISOString(), count: updates.length });
    return { ok: true, subscriptions: result.subscriptions, updates };
  } catch (err) {
    mainLog.error('subscriptions', 'check failed', { source, ms: Date.now() - startedAt, reason: zhError(err), stack: err && err.stack ? String(err.stack).slice(0, 2000) : '' });
    if (source === 'tray' || source === 'timer') notify({ title: '追番助手', body: '订阅检查失败：' + zhError(err) });
    sendToWindow('updates:check-error', { message: zhError(err) });
    return { ok: false, reason: zhError(err) };
  } finally {
    subCheckRunning = false;
  }
}

/** 按 checkIntervalMinutes 排下一次订阅检查；保存设置后会重新排。 */
async function scheduleSubscriptionTimer() {
  if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
  if (SMOKE) return;
  let minutes = 30;
  try {
    const cfg = await service.loadConfig();
    minutes = Math.max(5, Number(cfg.checkIntervalMinutes) || 30);
  } catch { /* 用默认间隔 */ }
  checkTimer = setTimeout(async () => {
    try { await runSubscriptionCheck('timer'); } catch { /* ignore */ }
    scheduleSubscriptionTimer();
  }, minutes * 60 * 1000);
  if (checkTimer.unref) checkTimer.unref();
}

/** 托盘与悬浮窗共用的右键菜单；withHideFloat 只在悬浮窗上出现「隐藏悬浮窗」。 */
function appContextMenuTemplate(withHideFloat = false) {
  const items = [
    { label: '打开追番助手', click: () => showMainWindow() },
    { label: '检查订阅更新', click: () => { showMainWindow(); runSubscriptionCheck('tray'); } },
    { label: '检查应用更新', click: () => { showMainWindow(); appUpdate.runCheck('tray'); } },
    { type: 'separator' },
  ];
  if (withHideFloat) {
    items.push({ label: '隐藏悬浮窗', click: () => { try { float?.setEnabled?.(false); } catch { /* ignore */ } } });
  }
  items.push({ label: '设置', click: () => { openMainWithTab('settings'); } });
  items.push({ label: '退出', click: () => { isQuitting = true; app.quit(); } });
  return items;
}

function createTray() {
  if (tray) return;
  let img = nativeImage.createFromPath(path.join(ROOT, 'build', 'icon.ico'));
  if (img.isEmpty()) img = nativeImage.createFromPath(path.join(ROOT, 'assets', 'icon-180.png'));
  if (img.isEmpty()) return;
  try {
    tray = new Tray(img);
    tray.setToolTip(`追番助手${VERSION ? '\nv' + VERSION : ''}`);
    tray.setContextMenu(Menu.buildFromTemplate(appContextMenuTemplate()));
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    mainLog.info('tray', 'created');
  } catch (err) {
    mainLog.error('tray', 'init failed', { message: err && err.message ? err.message : String(err) });
    console.error('[dsh-mikan] tray init failed:', err);
  }
}

async function createWindow() {
  mainLog.info('window', 'create start');
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 860,
    minHeight: 560,
    title: '追番助手',
    frame: false,
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await mainWindow.loadFile(path.join(HERE, 'renderer', 'index.html'));
  mainLog.info('window', 'loaded');
  mainWindow.on('closed', () => { mainLog.info('window', 'closed'); mainWindow = null; });
  mainWindow.on('focus', () => { try { float?.onMainWindowShown?.(); } catch { /* ignore */ } });
  try {
    mainWindow.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => mainLog.error('window', 'did-fail-load', { errorCode, errorDescription, url: String(validatedURL || '').slice(0, 200) }));
    mainWindow.webContents.on('render-process-gone', (_e, details) => mainLog.error('window', 'render-process-gone', { reason: details && details.reason, exitCode: details && details.exitCode }));
  } catch { /* ignore */ }
  mainWindow.on('maximize', () => { try { mainWindow?.webContents.send('window:maximized', { maximized: true }); } catch { /* ignore */ } });
  mainWindow.on('unmaximize', () => { try { mainWindow?.webContents.send('window:maximized', { maximized: false }); } catch { /* ignore */ } });
  // 关闭窗口 = 隐藏到托盘（仍在后台按间隔检查订阅）；真正退出走托盘菜单 / 应用退出
  mainWindow.on('close', (event) => {
    if (SMOKE || isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    mainLog.info('window', 'hidden to tray');
    if (!hideHintShown) {
      hideHintShown = true;
      notify({ title: '追番助手', body: '已最小化到系统托盘，订阅检查仍在后台运行。右键托盘图标可退出。' });
    }
  });
}

if (gotSingleInstanceLock) {
  // 第二次运行 exe / 快捷方式：Electron 会把请求转发到这里的原实例
  app.on('second-instance', () => {
    mainLog.info('app', 'second-instance');
    if (mainWindow && !mainWindow.isDestroyed()) {
      showMainWindow();
    }
  });
}

if (gotSingleInstanceLock) app.whenReady().then(async () => {
  mainLog.info('app', 'ready');
  appearance.load();
  appUpdate.loadPrefs();
  initService();
  initAi({
    baseDir: BASE_DIR, service,
    send: (payload) => {
      sendToWindow('ai:event', payload);
      try { float?.send?.('ai:event', payload); } catch { /* ignore */ }
    },
  });
  registerIpc();
  mainLog.info('app', 'ipc registered');
  await createWindow();
  mainLog.info('app', 'main window ready');
  float = createFloat({
    baseDir: BASE_DIR,
    rendererDir: path.join(HERE, 'renderer'),
    preloadPath: path.join(HERE, 'preload.cjs'),
    smoke: SMOKE,
    getAria2: () => aria2,
    service,
    log: diagLog.child('float'),
    openMain: (tab) => openMainWithTab(tab),
    openAgentSettings: () => {
      openMainWithTab('agent');
      setTimeout(() => { try { mainWindow?.webContents.send('app:open-agent-settings', {}); } catch { /* ignore */ } }, 260);
    },
    showWindowMenu: (win) => {
      try { Menu.buildFromTemplate(appContextMenuTemplate(true)).popup({ window: win }); } catch { /* ignore */ }
    },
    onEnabledChange: (enabled) => { try { sendToWindow('float:enabled', { enabled: Boolean(enabled) }); } catch { /* ignore */ } },
  });
  mainLog.info('float', 'created');
  // 0.4.4：更新安装完成并重启后，自动清理旧更新缓存（仅打包版；下载/检查状态时不动）
  if (!SMOKE && app.isPackaged) {
    const t = setTimeout(() => {
      try { if (['idle', 'checking', 'not-available', 'error'].includes(appUpdate.status.state)) appUpdate.clearCache(); } catch { /* ignore */ }
    }, 2500);
    t.unref?.();
  }
  if (SMOKE) {
    await new Promise((r) => setTimeout(r, 1200));
    const probe = await mainWindow.webContents.executeJavaScript(`(async () => {
      const src = await window.dshMikan.sourcesList();
      const ord = await window.dshMikan.orderGet();
      const cat = await window.dshMikan.mediaCatalog({ build: false });
      const nm = await window.dshMikan.mediaNames({ rebuild: false });
      const au = await window.dshMikan.appUpdateState();
      await window.dshMikan.setConfigMany({ libraries: ['C:/libA', 'C:/libB'] });
      const cfg2 = await window.dshMikan.getConfig();
      return JSON.stringify({
        title: document.title,
        sidebar: Boolean(document.querySelector('.sidebar')),
        tabsInSidebar: document.querySelectorAll('.sidebar #tabs .tab').length,
        pageTitle: document.getElementById('pageTitle')?.textContent || '',
        hasApi: typeof window.dshMikan === 'object',
        tabs: document.querySelectorAll('#tabs .tab').length,
        sources: (src.sources || []).length,
        orderItems: (ord.items || []).length,
        hasCover: typeof window.dshMikan.coverList === 'function',
        hasBili: typeof window.dshMikan.biliScan === 'function',
        hasStatus: typeof window.dshMikan.statusOverview === 'function',
        hasOps: typeof window.dshMikan.mediaAlign === 'function' && typeof window.dshMikan.mediaCatalog === 'function' && typeof window.dshMikan.mediaNames === 'function',
        hasAppUpdate: typeof window.dshMikan.appUpdateCheck === 'function' && typeof window.dshMikan.appUpdateInstall === 'function',
        hasToolUpdate: typeof window.dshMikan.toolUpdatesCheck === 'function' && typeof window.dshMikan.toolUpdatesRun === 'function',
        toolUpdateUi: Boolean(document.getElementById('cfgCheckToolsBtn') && document.getElementById('cfgUpdateToolsBtn')),
        manualBtn: Boolean(document.getElementById('manualBtn')),
        weekCols: document.querySelectorAll('#subWeek .week-col').length,
        weekDashes: document.querySelectorAll('#subWeek .week-empty').length,
        catalogOk: Boolean(cat && cat.ok),
        namesOk: Boolean(nm && nm.ok),
        libControls: Boolean(document.getElementById('libSelect') && document.getElementById('libAddBtn')),
        librariesSaved: Array.isArray(cfg2 && cfg2.config && cfg2.config.libraries) ? cfg2.config.libraries.length : -1,
        appUpdateState: au && au.state && au.state.state,
        withHashVisible: document.getElementById('searchWithHashWrap')?.style.display !== 'none',
        netVisible: !document.getElementById('netStatus').classList.contains('hidden'),
        toolsVisible: document.getElementById('chipMkv').style.display !== 'none',
        statusChipsVisible: document.getElementById('stMode').style.display !== 'none' && document.getElementById('stDownloader').style.display !== 'none',
        chipMkv: document.getElementById('chipMkv')?.textContent || '',
        chipFfmpeg: document.getElementById('chipFfmpeg')?.textContent || '',
        footerHidden: !document.getElementById('footText'),
        dataDirTextShown: document.body.innerText.includes('数据目录：'),
        refreshBtnTag: document.getElementById('stRefreshBtn')?.className || '',
      });
    })()`);
    console.log(`DSH_MIKAN_DESKTOP_SMOKE_OK version=${VERSION} ${probe}`);
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'toolupdate') {
      try {
        const r = await mainWindow.webContents.executeJavaScript('window.dshMikan.toolUpdatesCheck()');
        console.log('DSH_MIKAN_SMOKE_TOOLUPDATE ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'toolupdateRun') {
      try {
        const r = await mainWindow.webContents.executeJavaScript('window.dshMikan.toolUpdatesRun()');
        console.log('DSH_MIKAN_SMOKE_TOOLUPDATE_RUN ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(run) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'names') {
      try {
        const r = await mainWindow.webContents.executeJavaScript('window.dshMikan.mediaNames({ rebuild: true })');
        console.log('DSH_MIKAN_SMOKE_NAMES ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(names) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'status') {
      try {
        const r = await mainWindow.webContents.executeJavaScript('window.dshMikan.statusOverview(true)');
        console.log('DSH_MIKAN_SMOKE_STATUS ' + JSON.stringify({ env: r.env, sources: (r.sources || []).map((s) => s.id + ':' + s.ok), downloader: r.downloader }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(status) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'browseUi') {      try {
        const keepOpen = process.env.DSH_MIKAN_SMOKE_KEEP_OVERLAY === '1';
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const keepOpen = ${keepOpen ? 'true' : 'false'};
          document.getElementById('openSeasonBtn').click();
          await new Promise((res) => setTimeout(res, 6000));
          const out = { hidden: document.getElementById('overlay').classList.contains('hidden'), title: document.getElementById('overlayTitle').innerText, titles: document.querySelectorAll('#overlayContent .titlelink').length, backBtn: (document.getElementById('overlayActions').innerText || '').trim(), text: document.getElementById('overlayContent').innerText.slice(0, 120) };
          const first = document.querySelector('#overlayContent .titlelink');
          if (first && !keepOpen) {
            first.click();
            await new Promise((res) => setTimeout(res, 9000));
            out.level2Title = document.getElementById('overlayTitle').innerText;
            out.level2Rows = document.querySelectorAll('#overlayContent .browse-row').length;
            out.level2Text = document.getElementById('overlayContent').innerText.slice(0, 120);
            document.getElementById('overlayClose').click();
            out.closedAfter = document.getElementById('overlay').classList.contains('hidden');
          }
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_BROWSEUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(browseUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'manualUi') {
      try {
        const keepOpen = process.env.DSH_MIKAN_SMOKE_KEEP_OVERLAY === '1';
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const keep = ${keepOpen ? 'true' : 'false'};
          document.getElementById('manualBtn').click();
          await new Promise((res) => setTimeout(res, 250));
          const out = { hidden: document.getElementById('overlay').classList.contains('hidden'), title: document.getElementById('overlayTitle').innerText, sections: document.querySelectorAll('#overlayContent .manual-sec').length, lines: document.querySelectorAll('#overlayContent .manual-line').length };
          if (!keep) {
            document.getElementById('overlayClose').click();
            out.closed = document.getElementById('overlay').classList.contains('hidden');
          }
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_MANUALUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(manualUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'updatesUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const banner = document.getElementById('updateBanner');
          const out = { bannerText: banner.innerText, bannerClass: banner.className };
          banner.click();
          await new Promise((res) => setTimeout(res, 300));
          out.dialogTitle = document.getElementById('overlayTitle').innerText;
          out.rows = document.querySelectorAll('#overlayContent .browse-row').length;
          out.actions = (document.querySelector('#overlayContent .action-bar')?.innerText || '').trim();
          const ack = [...document.querySelectorAll('#overlayContent button')].find((b) => b.innerText === '我知道了');
          if (ack) { ack.click(); await new Promise((res) => setTimeout(res, 900)); out.afterAckBanner = banner.innerText; out.overlayHidden = document.getElementById('overlay').classList.contains('hidden'); }
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_UPDATESUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(updatesUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'agentUi') {
      try {
        const mockBase = process.env.DSH_MIKAN_MOCK_AI || '';
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const mockBase = ${JSON.stringify(mockBase)};
          const $ = (id) => document.getElementById(id);
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const out = {};
          document.querySelector('#tabs .tab[data-tab="agent"]').click();
          await sleep(600);
          out.tabVisible = !$('tab-agent').classList.contains('hidden');
          out.pageTitle = $('pageTitle').textContent;
          out.modelLabel = $('agentModelLabel').textContent;
          out.notice = $('agentNotice').textContent;
          $('agentSettingsBtn').click();
          await sleep(800);
          out.settingsTitle = $('overlayTitle').innerText;
          out.hasFields = Boolean($('aiProviderSel') && $('aiBaseUrl') && $('aiModel') && $('aiApiKey') && $('aiProxy') && $('aiToolsEnabled'));
          if (mockBase) {
            $('aiProviderSel').value = 'custom';
            $('aiProviderSel').dispatchEvent(new Event('change'));
            $('aiBaseUrl').value = mockBase;
            $('aiModel').value = 'mock-model';
            $('aiApiKey').value = '';
            $('aiProxy').value = '';
            $('aiToolsEnabled').checked = true;
            $('aiSaveBtn').click();
            await sleep(800);
            out.savedSettings = $('overlay').classList.contains('hidden');
            out.modelLabel2 = $('agentModelLabel').textContent;
            const send = async (text) => { $('agentInput').value = text; $('agentSendBtn').click(); };
            const waitIdle = async () => {
              let w = 0;
              while (w < 20000 && (!$('agentStopBtn').classList.contains('hidden') || document.querySelector('.agent-confirm'))) { await sleep(200); w += 200; }
              await sleep(600);
              return w;
            };
            await send('帮我搜一下并加点单');
            let waited = 0;
            while (!document.querySelector('.agent-confirm') && waited < 15000) { await sleep(200); waited += 200; }
            out.confirmSeen = Boolean(document.querySelector('.agent-confirm'));
            out.confirmTitle = (document.querySelector('.agent-confirm-title')?.textContent || '');
            out.confirmArgs = (document.querySelector('.agent-confirm-args')?.textContent || '').slice(0, 200);
            out.midToolCards = document.querySelectorAll('.agent-toolcard').length;
            out.midToolStatuses = [...document.querySelectorAll('.agent-tool-status')].map((n) => n.innerText);
            out.reasoningSeen = document.querySelectorAll('.agent-reasoning').length;
            const allow = [...document.querySelectorAll('.agent-confirm button')].find((b) => b.innerText === '允许执行');
            if (allow) allow.click();
            out.waitedAllow = await waitIdle();
            out.afterAllowAssistant = [...document.querySelectorAll('.agent-msg.assistant .agent-md')].map((n) => n.innerText).join(' | ');
            out.toolStatuses = [...document.querySelectorAll('.agent-tool-status')].map((n) => n.innerText);
            out.userBubbles = document.querySelectorAll('.agent-msg.user').length;
            out.stopHidden = $('agentStopBtn').classList.contains('hidden');
            await send('这次我拒绝');
            waited = 0;
            while (!document.querySelector('.agent-confirm') && waited < 15000) { await sleep(200); waited += 200; }
            out.confirmSeen2 = Boolean(document.querySelector('.agent-confirm'));
            const deny = [...document.querySelectorAll('.agent-confirm button')].find((b) => b.innerText === '拒绝');
            if (deny) deny.click();
            out.waitedDeny = await waitIdle();
            out.afterDenyAssistant = [...document.querySelectorAll('.agent-msg.assistant .agent-md')].map((n) => n.innerText).join(' | ');
            out.toolStatuses2 = [...document.querySelectorAll('.agent-tool-status')].map((n) => n.innerText);
            out.notice2 = $('agentNotice').textContent;
            out.userBubbles2 = document.querySelectorAll('.agent-msg.user').length;
          } else {
            $('overlayClose').click();
            await sleep(200);
            out.overlayClosed = $('overlay').classList.contains('hidden');
          }
          return out;
        })()`);
        if (mockBase) {
          try {
            const ord = await mainWindow.webContents.executeJavaScript('window.dshMikan.orderGet()');
            r.orderCount = ord && ord.items ? ord.items.length : -1;
            r.runBadge = await mainWindow.webContents.executeJavaScript('document.querySelectorAll(".agent-tool-status.denied").length');
          } catch { /* ignore */ }
        }
        console.log('DSH_MIKAN_SMOKE_AGENTUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(agentUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'floatStuck045b2') {
      try {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        await sleep(700);
        float.state.pinned = false;
        float.showPanel('messages');
        await sleep(300);
        const unpinnedPanelBefore = float.state.panelWin.isVisible();
        const hasCloseBtn = await float.state.panelWin.webContents.executeJavaScript(`Boolean(document.getElementById('floatCloseBtn'))`);
        float.onMainWindowShown();
        await sleep(500);
        const unpinnedPanelAfterFocus = float.state.panelWin.isVisible();
        float.showPanel('messages', { pin: true });
        await sleep(250);
        const pinnedBefore = float.state.panelWin.isVisible();
        float.onMainWindowShown();
        await sleep(400);
        const pinnedAfterFocus = float.state.panelWin.isVisible();
        await float.state.panelWin.webContents.executeJavaScript(`document.getElementById('floatCloseBtn')?.click(); true`);
        await sleep(450);
        const hasDragHead = await float.state.panelWin.webContents.executeJavaScript(`(() => { const h=document.querySelector('.bubble-head'); return Boolean(h) && getComputedStyle(h).cursor === 'grab'; })()`);
        const afterClose = { visible: float.state.panelWin.isVisible(), pinned: float.debugState().pinned };
        console.log('DSH_MIKAN_SMOKE_FLOATSTUCK ' + JSON.stringify({ unpinnedPanelBefore, hasCloseBtn, hasDragHead, unpinnedPanelAfterFocus, pinnedBefore, pinnedAfterFocus, afterClose, state: float.debugState() }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(floatStuck045b2) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'floatUi') {
      try {
        await new Promise((r) => setTimeout(r, 700));
        float.addMessage({ type: 'download', title: '下载完成', body: '测试任务.mp4' });
        await new Promise((r) => setTimeout(r, 500));
        const st1 = float.debugState();
        const panelInfo = await float.state.panelWin.webContents.executeJavaScript(`(() => { const q=(s)=>document.querySelector(s); return { title:q('#floatTitle')?.textContent||'', visibleBody: !q('#tab-messages')?.classList.contains('hidden'), msgs: document.querySelectorAll('#msgRoot .fmsg').length, msgText: q('#msgRoot')?.innerText.slice(0,160)||'', unreadDotHidden: q('#msgDot')?.classList.contains('hidden'), tabs: [...document.querySelectorAll('.ftabbtn')].map(b=>b.textContent.trim()) }; })()`);
        const iconInfo = await float.state.iconWin.webContents.executeJavaScript(`(() => ({ badge: document.getElementById('badge')?.textContent||'', hidden: document.getElementById('badge')?.classList.contains('hidden'), img: document.getElementById('mikan')?.getAttribute('src'), imgLoaded: (document.getElementById('mikan')?.naturalWidth||0) > 0 }))()`);
        await float.state.panelWin.webContents.executeJavaScript(`document.querySelector('.ftabbtn[data-tab="download"]').click(); true`);
        await new Promise((r) => setTimeout(r, 350));
        const dlInfo = await float.state.panelWin.webContents.executeJavaScript(`(() => ({ title: document.getElementById('floatTitle')?.textContent||'', text: document.getElementById('dlRoot')?.innerText.slice(0,200)||'', activeTab: document.querySelector('.ftabbtn.active')?.dataset.tab }))()`);
        await float.state.panelWin.webContents.executeJavaScript(`document.querySelector('.ftabbtn[data-tab="chat"]').click(); true`);
        await new Promise((r) => setTimeout(r, 600));
        const chatInfo = await float.state.panelWin.webContents.executeJavaScript(`(() => ({ title: document.getElementById('floatTitle')?.textContent||'', hasInput: Boolean(document.getElementById('chatInput')), placeholder: document.getElementById('chatInput')?.placeholder||'', inputVisible: !document.getElementById('tab-chat')?.classList.contains('hidden'), chatText: document.getElementById('chatMsgs')?.innerText.slice(0,160)||'' }))()`);
        await float.state.panelWin.webContents.executeJavaScript(`document.querySelector('.ftabbtn[data-tab="messages"]').click(); true`);
        await new Promise((r) => setTimeout(r, 250));
        const unreadAfterClick = float.debugState().unread;
        float.state.pinned = false; float.hidePanel();
        await new Promise((r) => setTimeout(r, 250));
        const hiddenAfterHide = !float.state.panelWin.isVisible();
        await float.state.iconWin.webContents.executeJavaScript(`window.dshMikan.floatHover('icon', true); true`);
        await new Promise((r) => setTimeout(r, 450));
        const visibleOnHover = float.state.panelWin.isVisible();
        const sideInfo = await float.state.panelWin.webContents.executeJavaScript(`({ side: document.body.dataset.side, tail: getComputedStyle(document.documentElement).getPropertyValue('--tail') })`);
        if (process.env.DSH_MIKAN_SMOKE_FLOAT_SHOT) {
          try {
            const fsmod = await import('node:fs');
            const shot = await float.state.panelWin.webContents.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_FLOAT_SHOT, shot.toPNG());
            const shot2 = await float.state.iconWin.webContents.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_FLOAT_SHOT.replace(/\.png$/i, '-icon.png'), shot2.toPNG());
          } catch (e) { console.error('[dsh-mikan] float shot failed:', e?.message || e); }
        }
        await float.state.iconWin.webContents.executeJavaScript(`window.dshMikan.floatHover('icon', false); true`);
        await new Promise((r) => setTimeout(r, 550));
        const hiddenAfterLeave = !float.state.panelWin.isVisible();
        float.hidePanel();
        console.log('DSH_MIKAN_SMOKE_FLOATUI ' + JSON.stringify({ state: st1, panelInfo, iconInfo, dlInfo, chatInfo, unreadAfterClick, hiddenAfterHide, visibleOnHover, sideInfo, hiddenAfterLeave, stateAfter: float.debugState(), menuLabels: appContextMenuTemplate(true).map((i) => i.label || i.type), trayMenuLabels: appContextMenuTemplate().map((i) => i.label || i.type), iconMenuListeners: float.state.iconWin.webContents.listenerCount('context-menu'), panelMenuListeners: float.state.panelWin.webContents.listenerCount('context-menu') }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(floatUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'floatPolishUi') {
      try {
        const fsmod = await import('node:fs');
        const { screen } = await import('electron');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        await sleep(800);
        const readJson = (name, fallback) => { try { return JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, name), 'utf8')); } catch { return fallback; } };
        const st0 = float.debugState();
        float.addMessage({ type: 'download', title: '下载完成', body: 'polish-A.mp4' });
        await sleep(450);
        const st1 = float.debugState();
        float.setEnabled(false);
        await sleep(400);
        const st2 = float.debugState();
        const prefs1 = readJson('float-prefs.json', null);
        float.addMessage({ type: 'updates', title: '订阅更新', body: '隐藏状态下的消息不应弹出' });
        await sleep(300);
        const st3 = float.debugState();
        float.setEnabled(true);
        await sleep(350);
        const st4 = float.debugState();
        float.showPanel('messages');
        await sleep(300);
        const wa = screen.getPrimaryDisplay().workArea;
        const corners = [];
        for (const [name, x, y] of [['tl', wa.x + 8, wa.y + 8], ['tr', wa.x + wa.width - 72, wa.y + 8], ['bl', wa.x + 8, wa.y + wa.height - 72], ['br', wa.x + wa.width - 72, wa.y + wa.height - 72]]) {
          float.state.iconWin.setBounds({ x, y, width: 64, height: 64 });
          float.state.pos = { x, y };
          float.showPanel('messages');
          await sleep(130);
          const ds = float.debugState();
          corners.push({ name, side: ds.side, tail: ds.tail, panelBounds: float.state.panelWin.getBounds(), iconBounds: float.state.iconWin.getBounds() });
        }
        // 模拟拖拽：真实入口仍是图标渲染进程的 floatDragStart/Move/End → 主进程用 DIP 光标坐标移动并落盘
        ipcMain.emit('float:dragStart');
        await sleep(60);
        const cp = screen.getCursorScreenPoint();
        if (float.state.drag) {
          float.state.drag.dx = cp.x - (wa.x + 300);
          float.state.drag.dy = cp.y - (wa.y + 300);
          float.state.drag.moved = true;
          ipcMain.emit('float:dragMove');
          await sleep(120);
        }
        ipcMain.emit('float:dragEnd');
        await sleep(180);
        const st5 = float.debugState();
        const posFile = readJson('float-pos.json', null);
        float.setEnabled(true);
        await mainWindow.webContents.executeJavaScript(`document.querySelector('#tabs .tab[data-tab="settings"]').click(); true`);
        await sleep(500);
        const ui = await mainWindow.webContents.executeJavaScript(`(() => { const cb=document.getElementById('cfgFloatEnabled'); return { checked: cb.checked, hasCard: Boolean(document.getElementById('cfgFloatMsg')), hint: document.getElementById('cfgFloatMsg').textContent }; })()`);
        await mainWindow.webContents.executeJavaScript(`document.getElementById('cfgFloatEnabled').click(); true`);
        await sleep(600);
        const st6 = float.debugState();
        const ui2 = await mainWindow.webContents.executeJavaScript(`({ checked: document.getElementById('cfgFloatEnabled').checked, msg: document.getElementById('cfgFloatMsg').textContent })`);
        const prefs2 = readJson('float-prefs.json', null);
        await mainWindow.webContents.executeJavaScript(`document.getElementById('cfgFloatEnabled').click(); true`);
        await sleep(500);
        const st7 = float.debugState();
        const ui3 = await mainWindow.webContents.executeJavaScript(`({ checked: document.getElementById('cfgFloatEnabled').checked, msg: document.getElementById('cfgFloatMsg').textContent })`);
        const prefs3 = readJson('float-prefs.json', null);
        console.log('DSH_MIKAN_SMOKE_FLOATPOLISH ' + JSON.stringify({ st0, st1, st2, prefs1, st3, st4, corners, st5, posFile, ui, st6, ui2, prefs2, st7, ui3, prefs3 }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(floatPolishUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'floatChatUi') {
      try {
        const mockBase = process.env.DSH_MIKAN_MOCK_AI || '';
        if (mockBase) aiSaveSettings({ provider: 'custom', baseUrl: mockBase, model: 'mock-model', apiKey: '', proxy: '', toolsEnabled: true });
        await new Promise((r) => setTimeout(r, 400));
        const r = await float.state.panelWin.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const $ = (id) => document.getElementById(id);
          const out = {};
          document.querySelector('.ftabbtn[data-tab="chat"]').click();
          await sleep(700);
          out.hasInput = Boolean($('chatInput'));
          out.inputVisible = !$('tab-chat').classList.contains('hidden');
          $('chatInput').value = '帮我看看工具状态并加点单';
          $('chatSend').click();
          let waited = 0;
          while (!document.querySelector('.fconfirm') && waited < 15000) { await sleep(200); waited += 200; }
          out.confirmSeen = Boolean(document.querySelector('.fconfirm'));
          out.confirmText = (document.querySelector('.fconfirm')?.innerText || '').slice(0, 200);
          out.msgsBeforeAllow = $('chatMsgs').innerText.slice(0, 400);
          const allow = [...document.querySelectorAll('.fconfirm button')].find((b) => (b.textContent || '').includes('允许'));
          if (allow) allow.click();
          waited = 0;
          while (waited < 15000) {
            const sendBtn = $('chatSend');
            const idle = sendBtn && !sendBtn.disabled && !document.querySelector('.fconfirm');
            if (idle) break;
            await sleep(200); waited += 200;
          }
          await sleep(600);
          out.msgsAfterAllow = $('chatMsgs').innerText.slice(0, 600);
          out.confirmAfter = Boolean(document.querySelector('.fconfirm'));
          out.sendDisabled = $('chatSend').disabled;
          out.stopHidden = $('chatStop').classList.contains('hidden');
          out.notice = $('chatNotice').textContent;
          return out;
        })()`);
        const ord = await mainWindow.webContents.executeJavaScript('window.dshMikan.orderGet()');
        r.orderCount = ord && ord.items ? ord.items.length : -1;
        console.log('DSH_MIKAN_SMOKE_FLOATUI_CHAT ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(floatChatUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'aria2Ui') {
      try {
        const saveDir = path.join(BASE_DIR, 'aria2-smoke-dl');
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const $ = (id) => document.getElementById(id);
          const out = {};
          await window.dshMikan.setConfigMany({ downloader: 'builtin', savePath: ${JSON.stringify(saveDir)} });
          document.querySelector('#tabs .tab[data-tab="order"]').click();
          await sleep(900);
          out.pageTitle = $('pageTitle').textContent;
          out.tabText = document.querySelector('#tabs .tab[data-tab="order"]').textContent;
          out.netHidden = $('netStatus').classList.contains('hidden');
          out.modeChipHidden = $('stMode').style.display === 'none';
          out.engineChip = $('dlEngineChip').textContent;
          out.subTabs = [...document.querySelectorAll('#orderSubtabs .subtab')].map((b) => b.textContent.trim());
          out.activeSub = document.querySelector('#orderSubtabs .subtab.active')?.dataset.sub || '';
          out.orderSubVisible = !$('orderSubOrder').classList.contains('hidden');
          out.dlSubHidden = $('orderSubDownload').classList.contains('hidden');
          await window.dshMikan.orderAdd([{ hash: 'a'.repeat(40), title: '测试资源', episode: '1', size: '1 MB' }]);
          await sleep(200);
          $('orderRefreshBtn').click();
          await sleep(400);
          $('orderConfirmBtn').click();
          await sleep(2500);
          out.activeSubAfter = document.querySelector('#orderSubtabs .subtab.active')?.dataset.sub || '';
          out.dlSubVisibleAfter = !$('orderSubDownload').classList.contains('hidden');
          out.orderSubHiddenAfter = $('orderSubOrder').classList.contains('hidden');
          out.orderSubMeta = $('orderSubMeta')?.textContent || '';
          out.orderMsg = $('orderMsg').textContent;
          out.orderLog = $('orderLog').innerText.slice(0, 160);
          const t = await window.dshMikan.downloaderTasks();
          out.tasksOk = Boolean(t && t.ok);
          out.builtin = Boolean(t && t.builtin);
          out.taskCount = t && t.tasks ? t.tasks.length : -1;
          out.task0 = t && t.tasks && t.tasks[0] ? { name: t.tasks[0].name, raw: t.tasks[0].rawStatus, label: t.tasks[0].statusLabel } : null;
          out.info = t && t.info ? { type: t.info.type, ok: t.info.ok, version: t.info.version } : null;
          await sleep(1200);
          out.taskRows = document.querySelectorAll('#dlTaskList .dl-task').length;
          out.taskListText = $('dlTaskList').innerText.slice(0, 240);
          const gid = t && t.tasks && t.tasks[0] ? t.tasks[0].gid : '';
          if (gid) {
            const p = await window.dshMikan.downloaderPause(gid); out.pause = Boolean(p && p.ok);
            await sleep(400);
            const t2 = await window.dshMikan.downloaderTasks(); out.pausedStatus = t2 && t2.tasks && t2.tasks[0] ? t2.tasks[0].rawStatus : '';
            const u = await window.dshMikan.downloaderResume(gid); out.resume = Boolean(u && u.ok);
            await sleep(400);
            const rm = await window.dshMikan.downloaderRemove(gid); out.remove = Boolean(rm && rm.ok);
            await sleep(600);
            const t3 = await window.dshMikan.downloaderTasks(); out.afterRemoveCount = t3 && t3.tasks ? t3.tasks.length : -1;
          }
          await sleep(400);
          out.taskRowsAfter = document.querySelectorAll('#dlTaskList .dl-task').length;
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_ARIA2UI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(aria2Ui) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'searchUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const d = await window.dshMikan.statusOverview(true);
          await sleep(300);
          document.querySelector('#tabs .tab[data-tab="search"]').click();
          await sleep(600);
          const sel = document.getElementById('searchSource');
          const opts = [...sel.options].map((o) => ({ value: o.value, text: o.textContent }));
          const okIds = (d.sources || []).filter((s) => s.id !== 'bgm' && s.ok).map((s) => s.id);
          const badIds = (d.sources || []).filter((s) => s.id !== 'bgm' && !s.ok).map((s) => s.id);
          return {
            okIds, badIds, opts,
            allListedAreOk: opts.every((o) => o.value === '' || okIds.includes(o.value)),
            noBadListed: opts.every((o) => !badIds.includes(o.value)),
            selectDisabled: sel.disabled,
            searchBtnDisabled: document.getElementById('searchBtn').disabled,
            selected: sel.value,
            placeholder: opts[0] ? opts[0].text : '',
            withHashDisplay: document.getElementById('searchWithHashWrap').style.display,
            hint: document.getElementById('searchHint').textContent,
          };
        })()`);
        console.log('DSH_MIKAN_SMOKE_SEARCHUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(searchUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'searchCallUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(300);
          try { await window.dshMikan.statusOverview(true); } catch { /* ignore */ }
          await sleep(400);
          document.querySelector('#tabs .tab[data-tab="search"]').click();
          await sleep(500);
          let sel = document.getElementById('searchSource');
          let waited0 = 0;
          while (waited0 < 10000 && ![...sel.options].some((o) => o.value)) { await sleep(300); waited0 += 300; }
          sel = document.getElementById('searchSource');
          const ok = [...sel.options].find((o) => o.value);
          const out = { picked: ok ? ok.value : '', options: [...sel.options].map((o) => o.textContent) };
          if (!ok) return out;
          sel.value = ok.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('searchKeyword').value = '黑执事';
          document.getElementById('searchBtn').click();
          let waited = 0;
          while (waited < 25000) {
            await sleep(250); waited += 250;
            const msg = document.getElementById('searchMsg').textContent || '';
            const open = !document.getElementById('overlay').classList.contains('hidden');
            if (open || (msg && msg !== '搜索中…')) break;
          }
          out.msg = document.getElementById('searchMsg').textContent || '';
          out.overlayOpen = !document.getElementById('overlay').classList.contains('hidden');
          out.overlayTitle = document.getElementById('overlayTitle').innerText || '';
          out.overlayHead = (document.getElementById('overlayContent').innerText || '').slice(0, 200);
          out.hasObjectObject = (document.body.innerText || '').includes('[object Object]');
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_SEARCHCALL ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(searchCallUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'aria2QuitSession') {
      try {
        const httpmod = await import('node:http');
        const data = Buffer.alloc(8 * 1024 * 1024, 0x41);
        const srv = httpmod.createServer((req, res) => {
          const range = req.headers.range;
          const m = /bytes=(\d+)-(\d*)/.exec(String(range || ''));
          if (m) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
            let pos = start;
            res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${data.length}`, 'Content-Length': end - start + 1 });
            const pump = () => {
              if (pos > end) { res.end(); return; }
              const chunk = data.subarray(pos, Math.min(pos + 32768, end + 1));
              pos += chunk.length;
              if (res.write(chunk)) setTimeout(pump, 70); else res.once('drain', () => setTimeout(pump, 70));
            };
            pump();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': data.length });
            let pos = 0;
            const pump = () => {
              if (pos >= data.length) { res.end(); return; }
              const chunk = data.subarray(pos, Math.min(pos + 32768, data.length));
              pos += chunk.length;
              if (res.write(chunk)) setTimeout(pump, 70); else res.once('drain', () => setTimeout(pump, 70));
            };
            pump();
          }
        });
        await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const port = srv.address().port;
        const dlDir = path.join(BASE_DIR, 'quitsession-dl');
        await new Promise((r) => setTimeout(r, 250));
        const client = await service.downloaderClient();
        const res = await client.addMagnet(`http://127.0.0.1:${port}/slow.bin`, dlDir);
        await new Promise((r) => setTimeout(r, 1500));
        let tasks = [];
        try { tasks = await client.listTasks(); } catch { /* ignore */ }
        console.log('DSH_MIKAN_SMOKE_ARIA2QUIT ' + JSON.stringify({ add: res, sessionFile: path.join(BASE_DIR, 'aria2.session'), tasks: tasks.map((t) => ({ gid: t.gid, status: t.rawStatus, completed: t.completedLength, total: t.totalLength })) }));
        srv.unref();
      } catch (err) { console.error('[dsh-mikan] smoke extra(aria2QuitSession) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'ui044') {
      try {
        const fsmod = await import('node:fs');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const evalMain = (code) => mainWindow.webContents.executeJavaScript(code);
        await sleep(400);
        // 更新下载中时缓存不可清理
        appUpdate.status.state = 'downloading';
        const guard = await evalMain(`(async () => ({ info: await window.dshMikan.appUpdateCacheInfo(), clear: await window.dshMikan.appUpdateCacheClear() }))()`);
        appUpdate.status.state = 'idle';
        const stage1 = await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const out = {};
          document.querySelector('#tabs .tab[data-tab="agent"]').click();
          await sleep(650);
          out.onboardVisible = !document.getElementById('agentOnboard').classList.contains('hidden');
          out.onboardText = (document.getElementById('agentOnboard').innerText || '').slice(0, 140);
          out.agentPlaceholder = document.getElementById('agentInput').placeholder;
          document.querySelector('#tabs .tab[data-tab="settings"]').click();
          await sleep(450);
          document.querySelector('#uiThemeList .theme-swatch[data-theme="midnight"]').click();
          await sleep(350);
          out.theme = document.documentElement.dataset.theme;
          out.accentMidnight = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
          const ai = document.getElementById('uiAccent');
          ai.value = '#22aa88';
          ai.dispatchEvent(new Event('input', { bubbles: true }));
          ai.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(400);
          out.customAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
          const fit = document.getElementById('uiBgFit');
          fit.value = 'tile'; fit.dispatchEvent(new Event('change', { bubbles: true }));
          for (const [id, val] of [['uiBgBlur', '8'], ['uiBgDim', '55'], ['uiCardOpacity', '72']]) {
            const n = document.getElementById(id); n.value = val;
            n.dispatchEvent(new Event('input', { bubbles: true })); n.dispatchEvent(new Event('change', { bubbles: true }));
          }
          await sleep(400);
          out.titlebar = Boolean(document.getElementById('titlebar'));
          out.titlebarHeight = getComputedStyle(document.getElementById('titlebar')).height;
          out.titlebarDrag = getComputedStyle(document.getElementById('titlebar')).getPropertyValue('-webkit-app-region') || getComputedStyle(document.getElementById('titlebar')).webkitAppRegion || '';
          const mx1 = await window.dshMikan.windowToggleMaximize(); await sleep(250);
          const mxs1 = await window.dshMikan.windowIsMaximized();
          const mx2 = await window.dshMikan.windowToggleMaximize(); await sleep(250);
          const mxs2 = await window.dshMikan.windowIsMaximized();
          out.max = { mx1, mxs1, mx2, mxs2 };
          const up1 = await window.dshMikan.appUpdatePrefsSet({ silentInstall: true });
          const up2 = await window.dshMikan.appUpdatePrefsGet();
          out.silent = { set: up1.silentInstall, get: up2.silentInstall };
          out.cacheBefore = await window.dshMikan.appUpdateCacheInfo();
          out.clearIdle = await window.dshMikan.appUpdateCacheClear();
          await sleep(200);
          out.cacheAfter = await window.dshMikan.appUpdateCacheInfo();
          return out;
        })()`);
        const float1 = await float.state.panelWin.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('.ftabbtn[data-tab="chat"]').click();
          await sleep(800);
          const tip = document.getElementById('chatMsgs');
          return { text: (tip.innerText || '').slice(0, 180), hasBtn: [...tip.querySelectorAll('button')].some((b) => (b.textContent || '').includes('模型设置')), inputDisabled: document.getElementById('chatInput').disabled, placeholder: document.getElementById('chatInput').placeholder };
        })()`);
        // 模拟选中背景图片（真实场景由「选择图片…」文件对话框完成同一份复制/保存逻辑）
        fsmod.writeFileSync(path.join(BASE_DIR, 'ui-background.png'), fsmod.readFileSync(path.join(ROOT, 'assets', 'mikan.png')));
        appearance.getPrefs().background = 'ui-background.png'; appearance.persist();
        // 配置 Agent（本地地址无需 Key），随后重载页面验证持久化 / 引导消失
        await evalMain(`window.dshMikan.aiSettingsSave({ provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', model: 'mock', toolsEnabled: true })`);
        mainWindow.reload();
        await sleep(2800);
        const stage2 = await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const out = {};
          out.theme = document.documentElement.dataset.theme;
          out.accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
          out.bgImage = getComputedStyle(document.getElementById('uiBg')).backgroundImage;
          out.bgSize = getComputedStyle(document.documentElement).getPropertyValue('--bg-size').trim();
          out.bgRepeat = getComputedStyle(document.documentElement).getPropertyValue('--bg-repeat').trim();
          out.bgBlur = getComputedStyle(document.documentElement).getPropertyValue('--bg-blur').trim();
          out.bgDim = getComputedStyle(document.documentElement).getPropertyValue('--bg-dim').trim();
          out.cardOpacity = getComputedStyle(document.documentElement).getPropertyValue('--card-opacity').trim();
          out.bgName = document.getElementById('uiBgName').textContent;
          out.fit = document.getElementById('uiBgFit').value;
          out.blurRange = document.getElementById('uiBgBlur').value;
          out.dimRange = document.getElementById('uiBgDim').value;
          out.opacityRange = document.getElementById('uiCardOpacity').value;
          out.accentInput = document.getElementById('uiAccent').value;
          out.silentChecked = document.getElementById('cfgUpdateSilent').checked;
          out.agentOnboardHidden = document.getElementById('agentOnboard').classList.contains('hidden');
          out.cacheText = document.getElementById('appUpdateCacheInfo').textContent;
          document.querySelector('#tabs .tab[data-tab="agent"]').click();
          await sleep(650);
          out.agentOnboardHiddenAfterTab = document.getElementById('agentOnboard').classList.contains('hidden');
          out.agentPlaceholder = document.getElementById('agentInput').placeholder;
          document.querySelector('#tabs .tab[data-tab="settings"]').click();
          await sleep(350);
          return out;
        })()`);
        const float2 = await float.state.panelWin.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('.ftabbtn[data-tab="messages"]').click();
          await sleep(200);
          document.querySelector('.ftabbtn[data-tab="chat"]').click();
          await sleep(850);
          return { inputDisabled: document.getElementById('chatInput').disabled, placeholder: document.getElementById('chatInput').placeholder, onboarding: (document.getElementById('chatMsgs').innerText || '').includes('还没配置 Agent 模型'), panelTheme: getComputedStyle(document.documentElement).getPropertyValue('--float-accent').trim() };
        })()`);
        const files = {
          ui: fsmod.existsSync(path.join(BASE_DIR, 'ui-prefs.json')) ? JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'ui-prefs.json'), 'utf8')) : null,
          update: fsmod.existsSync(path.join(BASE_DIR, 'update-prefs.json')) ? JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'update-prefs.json'), 'utf8')) : null,
          bgExists: fsmod.existsSync(path.join(BASE_DIR, 'ui-background.png')),
          cacheDirGone: !fsmod.existsSync(appUpdate.cacheDir),
        };
        console.log('DSH_MIKAN_SMOKE_UI044 ' + JSON.stringify({ guard, stage1, float1, stage2, float2, files }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(ui044) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'ui044b2') {
      try {
        const fsmod = await import('node:fs');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const evalMain = (code) => mainWindow.webContents.executeJavaScript(code);
        // 预置背景图 + 羊皮纸主题 + 默认卡片不透明度，验证层级透明度与文字对比度
        fsmod.writeFileSync(path.join(BASE_DIR, 'ui-background.png'), fsmod.readFileSync(path.join(ROOT, 'assets', 'mikan.png')));
        appearance.replacePrefs({ ...appearance.defaults, theme: 'paper', background: 'ui-background.png', bgFit: 'cover', bgBlur: 6, bgDim: 20, cardOpacity: 92 });
        appearance.persist();
        mainWindow.reload();
        await sleep(2800);
        const paper = await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('#tabs .tab[data-tab="follow"]').click();
          await sleep(350);
          const wrap = document.createElement('div'); wrap.id = '__testWeek'; wrap.className = 'card'; wrap.style.marginTop = '8px';
          wrap.innerHTML = '<div class="week-col"><div class="week-item"><div class="week-item-title">测试番剧卡片</div><div class="week-item-sub">字幕组 · 已到 12 / 全番 12</div><div class="week-item-actions"><button class="btn small" type="button">静默</button></div></div></div>';
          (document.getElementById('subWeek') || document.getElementById('tab-follow')).appendChild(wrap);
          await sleep(150);
          const cs = (s) => getComputedStyle(document.querySelector(s));
          const alpha = (c) => { const m = c.match(/rgba\\([^)]*,\\s*([0-9.]+)\\)/); return m ? Number(m[1]) : 1; };
          const out = { theme: document.documentElement.dataset.theme };
          out.colors = {
            card: cs('#__testWeek').backgroundColor, col: cs('#__testWeek .week-col').backgroundColor, item: cs('#__testWeek .week-item').backgroundColor,
            itemText: cs('#__testWeek .week-item-title').color, subText: cs('#__testWeek .week-item-sub').color,
            itemBtnBg: cs('#__testWeek .week-item .btn').backgroundColor, itemBtnText: cs('#__testWeek .week-item .btn').color,
            inputBg: cs('#cfgProxy').backgroundColor, inputColor: cs('#cfgProxy').color, btnGhostColor: cs('#subRefreshBtn').color,
          };
          out.alphas = { card: alpha(out.colors.card), col: alpha(out.colors.col), item: alpha(out.colors.item) };
          out.agentHintExists = Boolean(document.querySelector('#tab-agent .agent-head .hint'));
          out.preBtn = Boolean(document.getElementById('appUpdatePreBtn'));
          out.titlebarBg = getComputedStyle(document.getElementById('titlebar')).backgroundColor;
          return out;
        })()`);
        if (process.env.DSH_MIKAN_SMOKE_THEME_SHOTS) {
          try {
            const shot = await mainWindow.webContents.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_THEME_SHOTS + '_paper.png', shot.toPNG());
          } catch { /* ignore */ }
        }
        await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(300);
          document.querySelector('#uiThemeList .theme-swatch[data-theme="sakura"]').click(); await sleep(350);
          document.querySelector('#tabs .tab[data-tab="follow"]').click(); await sleep(350);
          return true;
        })()`);
        await evalMain(`(() => {
          if (!document.getElementById('__testWeek')) {
            const wrap = document.createElement('div'); wrap.id = '__testWeek'; wrap.className = 'card'; wrap.style.marginTop = '8px';
            wrap.innerHTML = '<div class="week-col"><div class="week-item"><div class="week-item-title">测试番剧卡片</div><div class="week-item-sub">字幕组 · 已到 12 / 全番 12</div><div class="week-item-actions"><button class="btn small" type="button">静默</button></div></div></div>';
            (document.getElementById('subWeek') || document.getElementById('tab-follow')).appendChild(wrap);
          }
          return true;
        })()`);
        const sakura = await evalMain(`(() => {
          const cs = (s) => getComputedStyle(document.querySelector(s));
          const alpha = (c) => { const m = c.match(/rgba\\([^)]*,\\s*([0-9.]+)\\)/); return m ? Number(m[1]) : 1; };
          const out = { theme: document.documentElement.dataset.theme };
          out.colors = { card: cs('#__testWeek').backgroundColor, col: cs('#__testWeek .week-col').backgroundColor, item: cs('#__testWeek .week-item').backgroundColor, itemText: cs('#__testWeek .week-item-title').color, subText: cs('#__testWeek .week-item-sub').color, itemBtnBg: cs('#__testWeek .week-item .btn').backgroundColor, itemBtnText: cs('#__testWeek .week-item .btn').color };
          out.alphas = { card: alpha(out.colors.card), col: alpha(out.colors.col), item: alpha(out.colors.item) };
          return out;
        })()`);
        if (process.env.DSH_MIKAN_SMOKE_THEME_SHOTS) {
          try {
            const shot = await mainWindow.webContents.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_THEME_SHOTS + '_sakura.png', shot.toPNG());
          } catch { /* ignore */ }
        }
        console.log('DSH_MIKAN_SMOKE_UI044B2 ' + JSON.stringify({ paper, sakura }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(ui044b2) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'preCheckUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('#tabs .tab[data-tab="settings"]').click();
          await sleep(400);
          const btn = document.getElementById('appUpdatePreBtn');
          const out = { exists: Boolean(btn), api: typeof window.dshMikan.appUpdateCheckPrerelease };
          if (btn) { btn.click(); await sleep(800); }
          out.msg = document.getElementById('appUpdateMsg')?.textContent || '';
          out.disabled = btn ? btn.disabled : null;
          out.hasStableBtn = Boolean(document.getElementById('appUpdateBtn'));
          out.hasInstallBtn = Boolean(document.getElementById('appUpdateInstallBtn'));
          return out;
        })()`);
        console.log('DSH_MIKAN_SMOKE_PRECHECK ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(preCheckUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'tools044b3') {
      try {
        const fsmod = await import('node:fs');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        await sleep(500);
        const tp = tools.paths; const state = fsmod.existsSync(tp.ACTIVE_TOOLS_STATE_FILE) ? JSON.parse(fsmod.readFileSync(tp.ACTIVE_TOOLS_STATE_FILE, 'utf8')) : null;
        const [mkv, ff] = await Promise.all([service.mkvInfo(), service.ffmpegInfo()]);
        const baseMkvMerge = path.join(BIN_DIR, 'mkvmerge.exe');
        console.log('DSH_MIKAN_SMOKE_TOOLS044B3 ' + JSON.stringify({
          effectiveToolsDir: tools.getEffectiveDir(), userBinDir: tp.USER_TOOLS_BIN_DIR, baseBinDir: BIN_DIR, state,
          baseMkvExists: fsmod.existsSync(baseMkvMerge), stateFileExists: fsmod.existsSync(tp.ACTIVE_TOOLS_STATE_FILE),
          mkv: { ok: mkv.ok, version: mkv.version, path: mkv.path, source: mkv.source, propeditExists: Boolean(mkv.mkvpropedit && fsmod.existsSync(mkv.mkvpropedit)) },
          ffmpeg: { ok: ff.ok, version: ff.version, path: ff.path, source: ff.source },
          activeInside: Boolean(mkv.path && mkv.path.startsWith(tp.ACTIVE_TOOLS_DIR)),
        }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(tools044b3) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'floatBg044b3') {
      try {
        const fsmod = await import('node:fs');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const evalMain = (code) => mainWindow.webContents.executeJavaScript(code);
        const evalFloat = (code) => float.state.panelWin.webContents.executeJavaScript(code);
        await sleep(500);
        const up0 = appearance.getPrefs(); const defaults = { floatBgEnabled: up0.floatBgEnabled, floatBgSource: up0.floatBgSource, floatBackground: up0.floatBackground };
        const initial = await evalFloat(`(() => { const cs = (s) => getComputedStyle(document.querySelector(s)); const r = getComputedStyle(document.documentElement); return { theme: document.documentElement.dataset.theme, hasBg: document.body.classList.contains('has-bg'), bubbleBg: cs('.bubble').backgroundColor, titleColor: cs('.bubble-title').color, accent: r.getPropertyValue('--fb-accent').trim(), inputBg: cs('#chatInput').backgroundColor, inputColor: cs('#chatInput').color }; })()`);
        // 启用：羊皮纸主题 + 悬浮窗独立背景图 + 裁切 + 遮罩/模糊/卡片透明度
        fsmod.writeFileSync(path.join(BASE_DIR, 'float-background.png'), fsmod.readFileSync(path.join(ROOT, 'assets', 'mikan.png')));
        appearance.replacePrefs({
          ...appearance.getPrefs(), theme: 'paper', accent: '', floatBgEnabled: true, floatBgSource: 'custom', floatBackground: 'float-background.png',
          floatBgCrop: { x: 0.05, y: 0.1, w: 0.6, h: 0.6 }, floatBgBlur: 4, floatBgDim: 40, floatCardOpacity: 70,
        });
        appearance.persist();
        mainWindow.reload();
        await sleep(3200);
        const paper = await evalFloat(`(() => { const cs = (s) => getComputedStyle(document.querySelector(s)); const r = getComputedStyle(document.documentElement); const bgLayer = document.getElementById('floatBgLayer'); return { theme: document.documentElement.dataset.theme, hasBg: document.body.classList.contains('has-bg'), bubbleBg: cs('.bubble').backgroundColor, bubbleColor: cs('.bubble').color, titleColor: cs('.bubble-title').color, inputBg: cs('#chatInput').backgroundColor, inputColor: cs('#chatInput').color, activeTabBg: cs('.ftabbtn.active').backgroundColor, activeTabColor: cs('.ftabbtn.active').color, bgImage: r.getPropertyValue('--fb-bg-image').trim(), bgSize: r.getPropertyValue('--fb-bg-size').trim(), bgPos: r.getPropertyValue('--fb-bg-pos').trim(), bgBlur: r.getPropertyValue('--fb-bg-blur').trim(), bgDim: r.getPropertyValue('--fb-bg-dim').trim(), cardOpacity: r.getPropertyValue('--fb-card-opacity').trim(), bgLayerDisplay: cs('#floatBgLayer').display, accent: r.getPropertyValue('--fb-accent').trim() }; })()`);
        if (process.env.DSH_MIKAN_SMOKE_FLOATBG_SHOT) {
          try {
            float.showPanel('messages');
            await sleep(400);
            const shot = await float.state.panelWin.webContents.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_FLOATBG_SHOT, shot.toPNG());
          } catch { /* ignore */ }
        }
        // 打开裁切编辑器，模拟拖动选区 + 拖右下手柄缩放 + 保存
        const editor = await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(400);
          const btn = document.getElementById('uiFloatBgCropBtn');
          const out = { exists: Boolean(btn), disabled: btn ? btn.disabled : null, pickHidden: document.getElementById('uiFloatPickBgBtn').classList.contains('hidden'), floatEnabledChecked: document.getElementById('uiFloatBgEnabled').checked, optionsHidden: document.getElementById('uiFloatBgOptions').classList.contains('hidden'), followMainExists: Boolean(document.getElementById('uiFloatFollowMain')), followMainChecked: document.getElementById('uiFloatFollowMain')?.checked, bgName: document.getElementById('uiFloatBgName')?.textContent || '' };
          btn.click(); await sleep(900);
          const ov = document.getElementById('overlay');
          out.overlayOpen = !ov.classList.contains('hidden');
          const box = ov.querySelector('.crop-box'); const handle = ov.querySelector('.crop-handle'); const img = ov.querySelector('.crop-stage img');
          out.editorRendered = Boolean(box && handle && img);
          out.cropHint = (ov.querySelector('.crop-hint')?.textContent || '').slice(0, 100);
          if (box && handle) {
            const br = box.getBoundingClientRect();
            const sx = br.left + br.width / 2, sy = br.top + br.height / 2;
            box.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: sx, clientY: sy, button: 0 }));
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: sx + 22, clientY: sy + 12, button: 0 }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: sx + 22, clientY: sy + 12, button: 0 }));
            await sleep(80);
            const hr = handle.getBoundingClientRect();
            const hx = hr.left + hr.width / 2, hy = hr.top + hr.height / 2;
            handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: hx, clientY: hy, button: 0 }));
            window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: hx + 24, clientY: hy - 12, button: 0 }));
            window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: hx + 24, clientY: hy - 12, button: 0 }));
            await sleep(100);
            out.afterDrag = { left: box.style.left, top: box.style.top, width: box.style.width, height: box.style.height };
            out.hintAfter = (ov.querySelector('.crop-hint')?.textContent || '').slice(0, 100);
            const save = [...ov.querySelectorAll('.crop-toolbar button')].find((b) => b.textContent.includes('保存裁切'));
            out.hasSave = Boolean(save);
            if (save) save.click();
            await sleep(700);
            out.overlayClosed = ov.classList.contains('hidden');
          }
          return out;
        })()`);
        const savedPrefs = JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'ui-prefs.json'), 'utf8'));
        const afterCrop = await evalFloat(`(() => { const r = getComputedStyle(document.documentElement); return { bgSize: r.getPropertyValue('--fb-bg-size').trim(), bgPos: r.getPropertyValue('--fb-bg-pos').trim(), bgImage: r.getPropertyValue('--fb-bg-image').trim() }; })()`);
        // 切到樱花主题：深底浅字 + 主题主色跟随
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(300); document.querySelector('#uiThemeList .theme-swatch[data-theme="sakura"]').click(); await sleep(500); return true; })()`);
        const sakura = await evalFloat(`(() => { const cs = (s) => getComputedStyle(document.querySelector(s)); const r = getComputedStyle(document.documentElement); return { theme: document.documentElement.dataset.theme, hasBg: document.body.classList.contains('has-bg'), bubbleBg: cs('.bubble').backgroundColor, titleColor: cs('.bubble-title').color, inputBg: cs('#chatInput').backgroundColor, inputColor: cs('#chatInput').color, accent: r.getPropertyValue('--fb-accent').trim(), bgSize: r.getPropertyValue('--fb-bg-size').trim() }; })()`);
        // 取消勾选：悬浮窗背景关闭，默认不启用
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(300); document.getElementById('uiFloatBgEnabled').click(); await sleep(500); return true; })()`);
        const off = await evalFloat(`(() => { const r = getComputedStyle(document.documentElement); const cs = (s) => getComputedStyle(document.querySelector(s)); return { hasBg: document.body.classList.contains('has-bg'), bubbleBg: cs('.bubble').backgroundColor, titleColor: cs('.bubble-title').color, bgLayerDisplay: cs('#floatBgLayer').display }; })()`);
        const finalPrefs = JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'ui-prefs.json'), 'utf8'));
        // 重新启用背景后勾选「跟随主窗口」：主窗口没有背景图时悬浮窗背景应隐藏；取消勾选应恢复单独上传的悬浮窗图片
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.getElementById('uiFloatBgEnabled').click(); await sleep(500); document.getElementById('uiFloatFollowMain').click(); await sleep(650); return true; })()`);
        const followMainPrefs = JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'ui-prefs.json'), 'utf8'));
        const followMain = await evalFloat(`(() => { const r = getComputedStyle(document.documentElement); return { hasBg: document.body.classList.contains('has-bg'), bgImage: r.getPropertyValue('--fb-bg-image').trim() }; })()`);
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.getElementById('uiFloatFollowMain').click(); await sleep(650); return true; })()`);
        const backCustomPrefs = JSON.parse(fsmod.readFileSync(path.join(BASE_DIR, 'ui-prefs.json'), 'utf8'));
        const backCustom = await evalFloat(`(() => { const r = getComputedStyle(document.documentElement); return { hasBg: document.body.classList.contains('has-bg'), bgImage: r.getPropertyValue('--fb-bg-image').trim() }; })()`);
        console.log('DSH_MIKAN_SMOKE_FLOATBG044B3 ' + JSON.stringify({ defaults, initial, paper, editor, savedPrefs: { theme: savedPrefs.theme, floatBgEnabled: savedPrefs.floatBgEnabled, floatBgSource: savedPrefs.floatBgSource, floatBackground: savedPrefs.floatBackground, floatBgCrop: savedPrefs.floatBgCrop, floatBgBlur: savedPrefs.floatBgBlur, floatBgDim: savedPrefs.floatBgDim, floatCardOpacity: savedPrefs.floatCardOpacity }, afterCrop, sakura, off, finalEnabled: finalPrefs.floatBgEnabled, followMainPrefs: { floatBgEnabled: followMainPrefs.floatBgEnabled, floatBgSource: followMainPrefs.floatBgSource }, followMain, backCustomPrefs: { floatBgEnabled: backCustomPrefs.floatBgEnabled, floatBgSource: backCustomPrefs.floatBgSource }, backCustom }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(floatBg044b3) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'pushDedupe044b4') {
      try {
        const fsmod = await import('node:fs');
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const origCheck = service.checkAll;
        const smokeSub = await service.store.upsertSubgroup({ bangumiId: '999999', title: '测试番A', subgroupId: 'grpA', name: '组A', season: '2026冬', weekday: '周一', lastSeen: 0 });
        const uA = { id: smokeSub.id, title: '测试番A', subgroupId: 'grpA', subgroupName: '组A', count: 1, episodes: [{ episode: 5 }] };
        const uB = { id: 'smokeSubB', title: '测试番B', subgroupId: 'grpB', subgroupName: '组B', count: 1, episodes: [{ episode: 1 }] };
        try {
          service.checkAll = async () => ({ subscriptions: 1, updates: [uA] });
          const before = float.state.messages.length;
          await runSubscriptionCheck('manual'); await sleep(120);
          const after1 = float.state.messages.length;
          // 自动/重复检查再次扫到同一批挂起更新 → 不能再推送 / 不能再加未读
          await runSubscriptionCheck('timer'); await sleep(120);
          const after2 = float.state.messages.length;
          // 出现另一条新更新 → 只推送新的这一条
          service.checkAll = async () => ({ subscriptions: 1, updates: [uA, uB] });
          await runSubscriptionCheck('timer'); await sleep(120);
          const after3 = float.state.messages.length;
          const lastMsg = float.state.messages[float.state.messages.length - 1] || {};
          // 再次扫描（模拟后面的检查 / 重启后从持久化文件读取）→ 旧水位不再推送
          await runSubscriptionCheck('manual'); await sleep(120);
          const after4 = float.state.messages.length;
          const state = fsmod.existsSync(UPDATE_PUSH_FILE) ? JSON.parse(fsmod.readFileSync(UPDATE_PUSH_FILE, 'utf8')) : null;
          console.log('DSH_MIKAN_SMOKE_PUSHDEDUPE ' + JSON.stringify({ before, after1, after2, after3, after4, lastMsg: { type: lastMsg.type, body: lastMsg.body || '' }, stateFile: UPDATE_PUSH_FILE, state }));
        } finally {
          service.checkAll = origCheck;
        }
      } catch (err) { console.error('[dsh-mikan] smoke extra(pushDedupe044b4) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'beta4Ui') {
      try {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const evalMain = (code) => mainWindow.webContents.executeJavaScript(code);
        const evalFloat = (code) => float.state.panelWin.webContents.executeJavaScript(code);
        await sleep(700);
        const trayLabels = appContextMenuTemplate(false).map((i) => i.label || i.type);
        const floatLabels = appContextMenuTemplate(true).map((i) => i.label || i.type);
        // 右键菜单：设置恰好在退出上面；点击后唤起主窗口并切到设置页（托盘 & 悬浮窗共用模板）
        const traySettings = appContextMenuTemplate(false).find((i) => i.label === '设置');
        if (traySettings) traySettings.click();
        await sleep(600);
        const afterTraySetting = await evalMain(`({ hidden: document.getElementById('tab-settings').classList.contains('hidden'), pageTitle: document.getElementById('pageTitle').textContent, active: document.querySelector('#tabs .tab.active')?.dataset.tab || '' })`);
        await evalMain(`document.querySelector('#tabs .tab[data-tab="follow"]').click(); true`);
        await sleep(150);
        const floatSettings = appContextMenuTemplate(true).find((i) => i.label === '设置');
        if (floatSettings) floatSettings.click();
        await sleep(600);
        const afterFloatSetting = await evalMain(`({ hidden: document.getElementById('tab-settings').classList.contains('hidden'), pageTitle: document.getElementById('pageTitle').textContent, active: document.querySelector('#tabs .tab.active')?.dataset.tab || '' })`);
        const uiChecks = await evalMain(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(350);
          const firstCard = document.querySelector('#tab-settings > section.card');
          const hint = firstCard ? firstCard.querySelector('.hint') : null;
          const hasLongHint = Boolean(hint && /安装版会在后台自动检查/.test(hint.textContent || ''));
          const out = {
            saveBtnExists: Boolean(document.getElementById('cfgSaveBtn')),
            updateHintExists: Boolean(hint), hasLongHint,
            removedTextHints: !['所有设置更改即时生效并自动保存', '即时生效、自动保存；只作用于桌面端'].some((t) => document.getElementById('tab-settings').innerText.includes(t)),
            autoNote: (document.querySelector('#tab-settings .row:last-child .pair-meta')?.textContent || ''),
            toolActiveInfo: document.getElementById('cfgToolActiveInfo')?.textContent || '',
            hasToolsStatus: typeof window.dshMikan.toolsStatus === 'function',
          };
          const ci = document.getElementById('cfgCheckInterval');
          ci.value = '17'; ci.dispatchEvent(new Event('change', { bubbles: true }));
          const np = document.getElementById('cfgNamePreference');
          np.value = 'jp'; np.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(1100);
          out.cfgMsg = document.getElementById('cfgMsg')?.textContent || '';
          return out;
        })()`);
        const savedCfg = await service.loadConfig();
        // 悬停说明两行：追番助手 + 版本号
        const iconTitle = await float.state.iconWin.webContents.executeJavaScript(`document.getElementById('wrap').title`);
        // 发送按钮主题色（默认深色 / 樱花粉）
        const sendDefault = await evalFloat(`(() => { const b = document.getElementById('chatSend'); const cs = getComputedStyle(b); return { cls: b.className, bg: cs.backgroundColor, color: cs.color, accent: getComputedStyle(document.documentElement).getPropertyValue('--fb-accent').trim(), onAccent: getComputedStyle(document.documentElement).getPropertyValue('--fb-on-accent').trim() }; })()`);
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(250); document.querySelector('#uiThemeList .theme-swatch[data-theme="sakura"]').click(); await sleep(650); return true; })()`);
        const sendSakura = await evalFloat(`(() => { const b = document.getElementById('chatSend'); const cs = getComputedStyle(b); return { bg: cs.backgroundColor, color: cs.color, accent: getComputedStyle(document.documentElement).getPropertyValue('--fb-accent').trim(), onAccent: getComputedStyle(document.documentElement).getPropertyValue('--fb-on-accent').trim() }; })()`);
        await evalMain(`(async () => { const sleep = (ms) => new Promise((res) => setTimeout(res, ms)); document.querySelector('#uiThemeList .theme-swatch[data-theme="paper"]').click(); await sleep(650); return true; })()`);
        const sendPaper = await evalFloat(`(() => { const b = document.getElementById('chatSend'); const cs = getComputedStyle(b); return { bg: cs.backgroundColor, color: cs.color, accent: getComputedStyle(document.documentElement).getPropertyValue('--fb-accent').trim(), onAccent: getComputedStyle(document.documentElement).getPropertyValue('--fb-on-accent').trim() }; })()`);
        console.log('DSH_MIKAN_SMOKE_BETA4UI ' + JSON.stringify({
          trayLabels, floatLabels,
          traySettingAboveExit: trayLabels.indexOf('设置') >= 0 && trayLabels.indexOf('设置') === trayLabels.indexOf('退出') - 1,
          floatSettingAboveExit: floatLabels.indexOf('设置') >= 0 && floatLabels.indexOf('设置') === floatLabels.indexOf('退出') - 1,
          afterTraySetting, afterFloatSetting, uiChecks,
          savedCheckInterval: savedCfg.checkIntervalMinutes, savedNamePreference: savedCfg.namePreference,
          iconTitle, iconTitleLines: iconTitle.split('\n'),
          sendDefault, sendSakura, sendPaper,
        }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(beta4Ui) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'moduleAudit045') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(600);
          const required = ['info', 'getConfig', 'setConfigMany', 'toolsInfo', 'toolsStatus', 'toolUpdatesCheck', 'uiGetPrefs', 'uiSetPrefs', 'appUpdateState', 'appUpdateCheck', 'appUpdatePrefsGet', 'floatApplyTheme', 'aiSettingsGet', 'updatesStatus', 'updatesCheck', 'mediaCatalog'];
          const missing = required.filter((k) => typeof window.dshMikan[k] !== 'function');
          const [ts, ui, au, ti, cfg] = await Promise.all([window.dshMikan.toolsStatus(), window.dshMikan.uiGetPrefs(), window.dshMikan.appUpdateState(), window.dshMikan.toolsInfo(), window.dshMikan.getConfig()]);
          document.querySelector('#tabs .tab[data-tab="settings"]').click(); await sleep(300);
          return { missing, toolsState: ts && ts.state, activeDir: ts && ts.activeDir, uiOk: Boolean(ui && ui.ok && ui.prefs), updaterState: au && au.state && au.state.state, mkvVersion: ti && ti.mkv && ti.mkv.version, ffmpegVersion: ti && ti.ffmpeg && ti.ffmpeg.version, configOk: Boolean(cfg && cfg.ok), toolActiveInfo: document.getElementById('cfgToolActiveInfo')?.textContent || '' };
        })()`);
        console.log('DSH_MIKAN_SMOKE_MODULEAUDIT045 ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(moduleAudit045) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'searchPaging045') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(500);
          const hook = window.__dshSmokeSearch;
          if (!hook) return { hook: false };
          const mk = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), title: '测试结果 ' + (i + 1), hash: String(i).padStart(40, 'a'), magnet: 'magnet:?xt=urn:btih:' + String(i).padStart(40, 'a') }));
          const snap = () => {
            const box = document.getElementById('overlayContent');
            const buttons = [...box.querySelectorAll('.action-bar button')].map((b) => b.textContent);
            return { rows: box.querySelectorAll('.browse-row').length, buttons, meta: box.querySelector('.pair-meta')?.textContent || '' };
          };
          const open = (n, limit, total, allTotal, withHash = false) => {
            const source = withHash ? 'nyaa' : 'mikan';
            return hook.openSearchOverlay(
              { ok: true, source, query: '测试', items: mk(n), total, allTotal },
              { source, keyword: '测试', filters: {}, withHash, initialLimit: limit, fetchedLimit: withHash ? limit : (source === 'mikan' ? 1000 : 100) },
            );
          };
          const clickMore = () => document.querySelectorAll('#overlayContent .action-bar button')[0]?.click();
          const clickAll = () => document.querySelectorAll('#overlayContent .action-bar button')[1]?.click();
          // 10 条首屏 + 25 条结果：应显示按钮；点两次「显示更多」逐步 10→20→25
          open(25, 10, 25, 25); const a0 = snap(); clickMore(); const a1 = snap(); clickMore(); const a2 = snap();
          // 20 条首屏 + 25 条结果：应有「显示更多 / 显示全部」，点「显示全部」直接 25 且按钮消失
          open(25, 20, 25, 25); const b0 = snap(); clickAll(); const b1 = snap();
          // 蜜柑搜索页一次可取 1000 条：150 条结果、首屏 20 条时，点「显示全部」应显示全部 150 条（不再卡 100）
          open(150, 20, 150, 150); const c0 = snap(); clickAll(); const c1 = snap();
          // nyaa 取 hash：首屏 10 条、total 50，应出现「继续获取」按钮
          open(10, 10, 50, 50, true); const d0 = snap();
          return { hook: true, a0, a1, a2, b0, b1, c0, c1, d0 };
        })()`);
        console.log('DSH_MIKAN_SMOKE_SEARCHPAGING045 ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(searchPaging045) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'mikanToolSwitchUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(500);
          document.querySelector('#tabs .tab[data-tab="settings"]').click();
          await sleep(700);
          const sel = document.getElementById('cfgMikanAdapterMode');
          if (!sel) return { exists: false };
          const before = sel.value;
          const optValues = [...sel.options].map((o) => o.value);
          sel.value = 'legacy'; sel.dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 40; i++) { await sleep(150); const r = await window.dshMikan.getConfig(); const c = r && r.config; if (c && c.mikanAdapterMode === 'legacy' && !sel.disabled) break; }
          const legacy = (await window.dshMikan.getConfig()).config;
          sel.value = 'public'; sel.dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 40; i++) { await sleep(150); const r = await window.dshMikan.getConfig(); const c = r && r.config; if (c && c.mikanAdapterMode === 'public' && !sel.disabled) break; }
          const pub = (await window.dshMikan.getConfig()).config;
          return { exists: true, before, optValues, legacy: legacy && legacy.mikanAdapterMode, public: pub && pub.mikanAdapterMode, final: sel.value };
        })()`);
        console.log('DSH_MIKAN_SMOKE_MIKANTOOL ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(mikanToolSwitchUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'mikanAccountUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(400);
          document.querySelector('#tabs .tab[data-tab="follow"]').click();
          await sleep(350);
          const btn = document.getElementById('mikanAccountBtn');
          const authChip = document.getElementById('stMikanLogin');
          const inNetStatus = Boolean(btn && btn.closest('#netStatus'));
          const leftOfRefresh = Boolean(btn && btn.nextElementSibling && btn.nextElementSibling.id === 'stRefreshBtn');
          const chipBeforeMode = Boolean(authChip && authChip.nextElementSibling && authChip.nextElementSibling.id === 'stMode');
          const guestChip = Boolean(authChip && authChip.textContent === '游客模式' && authChip.className.includes('mikan-guest') && authChip.style.display !== 'none');
          const guestButton = Boolean(btn && btn.textContent === '登录蜜柑');
          const syncBtn = document.getElementById('syncMikanBtn');
          const guestSyncHidden = Boolean(syncBtn && syncBtn.style.display === 'none');
          const syncBeforeSeason = Boolean(syncBtn && syncBtn.nextElementSibling && syncBtn.nextElementSibling.id === 'openSeasonBtn');
          const followShowsNet = !document.getElementById('netStatus').classList.contains('hidden');
          document.querySelector('#tabs .tab[data-tab="search"]').click();
          await sleep(350);
          const searchShowsNet = !document.getElementById('netStatus').classList.contains('hidden');
          const inSearchVisible = Boolean(document.getElementById('mikanAccountBtn') && document.getElementById('mikanAccountBtn').closest('#netStatus') && !document.getElementById('netStatus').classList.contains('hidden'));
          const searchChipVisible = Boolean(document.getElementById('stMikanLogin') && document.getElementById('stMikanLogin').style.display !== 'none');
          document.querySelector('#tabs .tab[data-tab="follow"]').click();
          await sleep(250);
          const present = { mikanAccountBtn: Boolean(btn), syncMikanBtn: Boolean(syncBtn), inNetStatus, leftOfRefresh, chipBeforeMode, guestChip, guestButton, guestSyncHidden, syncBeforeSeason, followShowsNet, searchShowsNet, inSearchVisible, searchChipVisible };
          if (btn) btn.click();
          await sleep(350);
          const ids = ['mikanModalUser', 'mikanModalPass', 'mikanModalLoginBtn', 'mikanModalLogoutBtn', 'mikanModalStatus'];
          const modal = Object.fromEntries(ids.map((id) => [id, Boolean(document.getElementById(id))]));
          const overlayOpen = !document.getElementById('overlay').classList.contains('hidden');
          const settingsCardRemoved = !document.getElementById('mikanAccountCard');
          const status = await window.dshMikan.mikanAccountStatus();
          const cfg = await window.dshMikan.getConfig();
          return { present, modal, overlayOpen, settingsCardRemoved, statusOk: Boolean(status && status.ok), configured: Boolean(status && status.configured), connected: Boolean(status && status.connected), passwordInConfig: JSON.stringify(cfg && cfg.config || {}).includes('password') };
        })()`);
        console.log('DSH_MIKAN_SMOKE_MIKANACCOUNT ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(mikanAccountUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'mikanAccountStorage') {
      try {
        const available = safeStorage.isEncryptionAvailable();
        let roundtrip = false;
        let encryptedOnDisk = false;
        let removed = false;
        if (available) {
          const dummy = { username: '__smoke_user__', password: '__smoke_secret_not_real__' };
          saveMikanSavedAccount(dummy);
          const raw = fs.readFileSync(mikanAccountFile());
          encryptedOnDisk = !raw.toString('utf8').includes(dummy.password) && !raw.toString('latin1').includes(dummy.password);
          mikanSavedAccount = null;
          mikanAccountLoaded = false;
          const loaded = getMikanSavedAccount();
          roundtrip = Boolean(loaded && loaded.username === dummy.username && loaded.password === dummy.password);
          clearMikanSavedAccount();
          removed = !fs.existsSync(mikanAccountFile());
        }
        console.log('DSH_MIKAN_SMOKE_MIKANSTORAGE ' + JSON.stringify({ available, encryptedOnDisk, roundtrip, removed }));
      } catch (err) { console.error('[dsh-mikan] smoke extra(mikanAccountStorage) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'mikanLoggedUi' && process.env.DSH_MIKAN_SMOKE_USER && process.env.DSH_MIKAN_SMOKE_PASS) {
      try {
        const payload = JSON.stringify({ user: process.env.DSH_MIKAN_SMOKE_USER, pass: process.env.DSH_MIKAN_SMOKE_PASS });
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const creds = ${payload};
          await sleep(400);
          document.querySelector('#tabs .tab[data-tab="follow"]').click();
          await sleep(350);
          document.getElementById('mikanAccountBtn').click();
          await sleep(350);
          const user = document.getElementById('mikanModalUser');
          const pass = document.getElementById('mikanModalPass');
          user.value = creds.user; pass.value = creds.pass;
          document.getElementById('mikanModalLoginBtn').click();
          let logged = false;
          for (let i = 0; i < 80; i++) { await sleep(250); if (document.getElementById('mikanAccountBtn').textContent === '退出登录') { logged = true; break; } }
          const loginState = { logged, button: document.getElementById('mikanAccountBtn').textContent, chip: document.getElementById('stMikanLogin').textContent, chipClass: document.getElementById('stMikanLogin').className, passCleared: pass.value === '', modalNotice: document.getElementById('overlayNotice').textContent, syncVisible: document.getElementById('syncMikanBtn').style.display !== 'none', syncBeforeSeason: document.getElementById('syncMikanBtn').nextElementSibling && document.getElementById('syncMikanBtn').nextElementSibling.id === 'openSeasonBtn' };
          if (logged) {
            document.getElementById('overlayClose').click();
            await sleep(200);
            document.getElementById('mikanAccountBtn').click();
            await sleep(800);
          }
          const afterLogout = { button: document.getElementById('mikanAccountBtn').textContent, chip: document.getElementById('stMikanLogin').textContent, chipClass: document.getElementById('stMikanLogin').className, syncHidden: document.getElementById('syncMikanBtn').style.display === 'none' };
          return { loginState, afterLogout };
        })()`);
        console.log('DSH_MIKAN_SMOKE_MIKANLOGGED ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(mikanLoggedUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'bangumiDetailUi') {
      try {
        try {
          await service.store.upsertSubgroup({
            bangumiId: '4063', title: '魔法少女育成计划 restart', subgroupId: '583', name: 'ANi', weekday: '星期一',
          });
        } catch { /* smoke still exercises season path */ }
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const waitFor = async (fn, tries = 100) => { for (let i = 0; i < tries; i++) { const v = fn(); if (v) return v; await sleep(250); } return null; };
          await sleep(350);
          document.querySelector('#tabs .tab[data-tab="follow"]').click();
          await sleep(350);
          const refresh = document.getElementById('subRefreshBtn'); if (refresh) refresh.click();
          const weekItem = await waitFor(() => document.querySelector('.week-item'));
          let weekPath = false;
          if (weekItem) {
            weekItem.click();
            weekPath = Boolean(await waitFor(() => document.querySelector('.bangumi-detail')));
          }
          let detailState = null;
          if (weekPath) {
            const cover = document.querySelector('.bangumi-cover');
            detailState = {
              side: Boolean(document.querySelector('.bangumi-side')),
              cover: Boolean(cover),
              coverKind: cover ? cover.tagName + (cover.tagName === 'IMG' ? ':' + cover.getAttribute('src') : '') : '',
              title: document.querySelector('.bangumi-side-title')?.textContent || '',
              meta: [...document.querySelectorAll('.bangumi-side-meta-row')].map((row) => row.textContent.trim()),
              dateRemovedFromMain: !document.querySelector('#overlayContent > .pair-meta'),
              groups: document.querySelectorAll('.browse-row').length,
              wide: document.getElementById('overlay').classList.contains('bangumi-detail-mode'),
            };
            const worksBtn = document.querySelector('.browse-row .btn:last-child');
            if (worksBtn) worksBtn.click();
            await sleep(900);
          }
          const worksNoDetail = !document.querySelector('.bangumi-detail');
          const backBtn = document.querySelector('#overlayActions button');
          if (backBtn) backBtn.click();
          const backShowsDetail = Boolean(await waitFor(() => document.querySelector('.bangumi-detail')));
          const closeBtn = document.getElementById('overlayClose'); if (closeBtn) closeBtn.click();
          await sleep(250);
          const openSeason = document.getElementById('openSeasonBtn'); if (openSeason) openSeason.click();
          const firstTitle = await waitFor(() => document.querySelector('.titlelink'));
          let seasonPath = false;
          if (firstTitle) { firstTitle.click(); seasonPath = Boolean(await waitFor(() => document.querySelector('.bangumi-detail'))); }
          const seasonDateRemoved = !document.querySelector('#overlayContent > .pair-meta');
          if (closeBtn) closeBtn.click();
          return { weekPath, detailState, worksNoDetail, backShowsDetail, seasonPath, seasonDateRemoved };
        })()`);
        console.log('DSH_MIKAN_SMOKE_BANGUMIDETAIL ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(bangumiDetailUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'aria2SeedUi') {
      try {
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          await sleep(600);
          document.querySelector('#tabs .tab[data-tab="settings"]').click();
          await sleep(700);
          const cb = document.getElementById('cfgAria2AutoSeed');
          const msg = () => document.getElementById('cfgAria2AutoSeedMsg')?.textContent || '';
          if (!cb) return { exists: false };
          const before = await window.dshMikan.downloaderAutoSeedGet();
          cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 40; i++) { await sleep(150); const g = await window.dshMikan.downloaderAutoSeedGet(); if (g && g.ok && g.autoSeed === true && !cb.disabled) break; }
          const on = await window.dshMikan.downloaderAutoSeedGet();
          const onState = { autoSeed: Boolean(on && on.autoSeed), checked: cb.checked, msg: msg() };
          cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 40; i++) { await sleep(150); const g = await window.dshMikan.downloaderAutoSeedGet(); if (g && g.ok && g.autoSeed === false && !cb.disabled) break; }
          const off = await window.dshMikan.downloaderAutoSeedGet();
          const tabSettings = document.getElementById('tab-settings');
          const layout = {
            noDownloadLogBtn: !document.getElementById('dlOpenLogBtn'),
            noDownloadLogPath: !document.getElementById('dlLogPath'),
            settingsLogIsLastRow: tabSettings && tabSettings.lastElementChild && tabSettings.lastElementChild.id === 'settingsLogRow',
            hasSettingsLogBtn: Boolean(document.getElementById('settingsOpenLogBtn')),
            settingsLogPath: (document.getElementById('settingsLogPath')?.textContent || '').slice(0, 140),
          };
          const seedApi = await window.dshMikan.downloaderSeedSet('no-such-gid', true);
          return { exists: true, initial: Boolean(before && before.autoSeed), onState, offState: { autoSeed: Boolean(off && off.autoSeed), checked: cb.checked, msg: msg() }, layout, seedApi: { ok: Boolean(seedApi && seedApi.ok), hasReason: Boolean(seedApi && seedApi.reason) } };
        })()`);
        console.log('DSH_MIKAN_SMOKE_ARIA2SEEDUI ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(aria2SeedUi) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_EXTRA === 'titlebar044b4') {
      try {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        await sleep(400);
        const r = await mainWindow.webContents.executeJavaScript(`(async () => {
          const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
          const b = document.getElementById('winMaxBtn');
          const measure = () => {
            const svg = b.querySelector('svg');
            const rc = svg ? svg.querySelector('rect') : null;
            const rr = rc ? rc.getBoundingClientRect() : null;
            const br = b.getBoundingClientRect();
            return { svg: Boolean(svg), shapes: svg ? svg.querySelectorAll('rect,path').length : 0, rectW: rr ? Number(rr.width.toFixed(1)) : 0, rectH: rr ? Number(rr.height.toFixed(1)) : 0, btnW: br.width, btnH: br.height, title: b.title, aria: b.getAttribute('aria-label') };
          };
          const cv = document.createElement('canvas').getContext('2d');
          cv.font = getComputedStyle(document.getElementById('winCloseBtn')).font;
          const cm = cv.measureText('✕');
          const mm = cv.measureText('—');
          const glyphs = { closeW: Number((cm.actualBoundingBoxLeft + cm.actualBoundingBoxRight).toFixed(2)), closeH: Number((cm.actualBoundingBoxAscent + cm.actualBoundingBoxDescent).toFixed(2)), minW: Number((mm.actualBoundingBoxLeft + mm.actualBoundingBoxRight).toFixed(2)), minH: Number((mm.actualBoundingBoxAscent + mm.actualBoundingBoxDescent).toFixed(2)), font: cv.font };
          const before = measure();
          b.click(); await sleep(450);
          const after = measure();
          const afterMax = await window.dshMikan.windowIsMaximized();
          b.click(); await sleep(450);
          const restored = measure();
          const restoredMax = await window.dshMikan.windowIsMaximized();
          return { glyphs, before, after, afterMax, restored, restoredMax };
        })()`);
        if (process.env.DSH_MIKAN_SMOKE_TITLEBAR_SHOT) {
          try {
            const fsmod = await import('node:fs');
            await sleep(300);
            const shot = await mainWindow.capturePage();
            fsmod.writeFileSync(process.env.DSH_MIKAN_SMOKE_TITLEBAR_SHOT, shot.toPNG());
          } catch { /* ignore */ }
        }
        console.log('DSH_MIKAN_SMOKE_TITLEBAR044B4 ' + JSON.stringify(r));
      } catch (err) { console.error('[dsh-mikan] smoke extra(titlebar044b4) failed:', err?.message || err); }
    }
    if (process.env.DSH_MIKAN_SMOKE_SHOT) {
      try {
        const shotTab = process.env.DSH_MIKAN_SMOKE_SHOT_TAB;
        if (shotTab) {
          await mainWindow.webContents.executeJavaScript(`document.querySelector('#tabs .tab[data-tab="${shotTab}"]')?.click(); true`);
          await new Promise((r) => setTimeout(r, 300));
        }
        if (process.env.DSH_MIKAN_SMOKE_SHOT_BOTTOM === '1') {
          await mainWindow.webContents.executeJavaScript("document.querySelector('.main').scrollTop = document.querySelector('.main').scrollHeight; true");
          await new Promise((r) => setTimeout(r, 200));
        }
        mainWindow.showInactive();
        await new Promise((r) => setTimeout(r, 500));
        const shot = await mainWindow.webContents.capturePage();
        (await import('node:fs')).writeFileSync(process.env.DSH_MIKAN_SMOKE_SHOT, shot.toPNG());
      } catch (err) { console.error('[dsh-mikan] smoke screenshot failed:', err?.message || err); }
    }
    app.quit();
    return;
  }
  createTray();
  appUpdate.setup();
  mainLog.info('app', 'startup complete');
  scheduleSubscriptionTimer();
  if (app.isPackaged) {
    setTimeout(() => { appUpdate.runCheck('startup'); }, 20000);
    const appUpdateTimer = setInterval(() => { appUpdate.runCheck('interval'); }, 6 * 60 * 60 * 1000);
    appUpdateTimer.unref?.();
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', (event) => {
  mainLog.info('app', 'before-quit', { quitReady, updateState: appUpdate.status.state, updateDownloaded: appUpdate.isDownloaded() });
  isQuitting = true;
  if (appUpdate.handleBeforeQuit(event)) return;
  if (quitReady) return;
  let engineRunning = false;
  try { engineRunning = Boolean(aria2 && aria2.engineInfo && aria2.engineInfo().running); } catch { /* ignore */ }
  if (!engineRunning) {
    quitReady = true;
    try { float?.destroy?.(); } catch { /* ignore */ }
    return;
  }
  event.preventDefault();
  if (quitStopping) return;
  const finish = () => {
    if (quitReady) return;
    quitReady = true;
    try { float?.destroy?.(); } catch { /* ignore */ }
    try { app.quit(); } catch { /* ignore */ }
  };
  const safety = setTimeout(finish, 5000);
  safety.unref?.();
  quitStopping = Promise.resolve()
    .then(() => aria2.stop())
    .catch(() => {})
    .then(() => { try { aria2?.stopNow?.(); } catch { /* ignore */ } })
    .finally(() => { clearTimeout(safety); finish(); });
});

app.on('will-quit', () => {
  mainLog.info('app', 'will-quit');
  try { aria2?.stopNow?.(); } catch { /* ignore */ }
});

app.on('window-all-closed', () => {
  // 非 smoke：关窗口只是隐藏进托盘，进程由托盘「退出」结束
  if (SMOKE) app.quit();
});
