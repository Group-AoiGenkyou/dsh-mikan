/**
 * 0.4.5-beta.1：桌面端内置工具解析 / 在线更新 / 事务安装回滚模块 + 工具 IPC。
 * 共享 core 不感知这些；只属于 Electron 壳子。
 */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { checkToolUpdates, updateBundledTool } from './tool-updater.js';
import { syncActiveTools, probeToolVersion } from './tool-dirs.js';
import { validateToolDirectory, restorePreviousTool, removeUserToolFiles } from './tool-installer.js';
import { NOOP_LOG } from './diag-log.js';

export function createTools({ baseDir, binDir, getService, sendToWindow, handle, log = null }) {
  const tlog = log || NOOP_LOG;
  const userBinDir = path.join(baseDir, 'tools', 'bin');
  const userLicenseDir = path.join(baseDir, 'tools', 'licenses');
  const userPrevDir = path.join(baseDir, 'tools', 'previous');
  const activeDir = path.join(baseDir, 'tools', 'active');
  const stateFile = path.join(baseDir, 'tools', 'active-state.json');
  const paths = {
    BIN_DIR: binDir, USER_TOOLS_BIN_DIR: userBinDir, USER_TOOLS_LICENSE_DIR: userLicenseDir,
    USER_TOOLS_PREV_DIR: userPrevDir, ACTIVE_TOOLS_DIR: activeDir, ACTIVE_TOOLS_STATE_FILE: stateFile,
  };
  let effectiveToolsDir = binDir;
  let activeToolsState = {};
  const execFileAsync = promisify(execFile);

  function refreshActiveTools(force = false) {
    try {
      const r = syncActiveTools({ baseDir: binDir, userDir: userBinDir, activeDir, stateFile, force });
      effectiveToolsDir = activeDir;
      activeToolsState = r.state || {};
      return true;
    } catch (err) {
      console.error('[dsh-mikan] 同步内置工具目录失败，回退到安装包自带版本：', err && err.message ? err.message : err);
      // service 创建后 bundledDir 固定为 activeDir，不能只改 effectiveToolsDir；
      // 尝试把 active 目录直接重建为安装包自带基础版，保证后续压制仍能启动。
      try {
        const fallback = syncActiveTools({ baseDir: binDir, userDir: '', activeDir, stateFile, force: true });
        effectiveToolsDir = activeDir;
        activeToolsState = fallback.state || {};
      } catch (fallbackErr) {
        console.error('[dsh-mikan] 基础工具回退失败：', fallbackErr && fallbackErr.message ? fallbackErr.message : fallbackErr);
        effectiveToolsDir = binDir;
      }
      return false;
    }
  }

  /** 更新后确认 active 目录里确实是新版本；失败则回滚上一版用户工具，再失败回退安装包内置版。 */
  function recoverActiveToolAfterUpdate(tool, expectedVersion) {
    const activeOk = () => validateToolDirectory(tool, activeDir, { expectedVersion, probe: probeToolVersion }).ok;
    refreshActiveTools(true);
    if (activeOk()) return { ok: true, rolledBack: false, source: activeToolsState[tool]?.source || '' };
    const prev = restorePreviousTool(tool, { previousRoot: userPrevDir, installDir: userBinDir, probe: probeToolVersion });
    if (prev.ok) {
      refreshActiveTools(true);
      if (validateToolDirectory(tool, activeDir, { probe: probeToolVersion }).ok) {
        return { ok: true, rolledBack: true, fallbackToBundled: false, version: prev.version };
      }
    }
    removeUserToolFiles(tool, userBinDir);
    refreshActiveTools(true);
    const fallbackOk = validateToolDirectory(tool, activeDir, { probe: probeToolVersion }).ok;
    return { ok: false, rolledBack: true, fallbackToBundled: fallbackOk, reason: fallbackOk ? '更新后校验失败，已回退到内置版本' : '更新后校验失败，且基础工具不可用' };
  }

  async function bundledVersions() {
    const out = { ffmpeg: '', mkvtoolnix: '' };
    try {
      const r = await execFileAsync(path.join(effectiveToolsDir, 'ffmpeg.exe'), ['-version'], { timeout: 15000, windowsHide: true });
      const m = String(r.stdout || '').match(/ffmpeg version\s+(\S+)/i);
      if (m) out.ffmpeg = m[1].split('-')[0] || m[1];
    } catch { /* 没装/不可用 */ }
    try {
      const r = await execFileAsync(path.join(effectiveToolsDir, 'mkvmerge.exe'), ['--version'], { timeout: 15000, windowsHide: true });
      const m = String(r.stdout || '').match(/mkvmerge\s+(v[\d.]+)/i);
      if (m) out.mkvtoolnix = m[1];
    } catch { /* ignore */ }
    return out;
  }

  let toolUpdateBusy = false;
  function registerIpc(register) {
    register('tools:info', async () => {
      const svc = getService();
      const [mkv, ffmpeg] = await Promise.all([svc.mkvInfo(), svc.ffmpegInfo()]);
      return { ok: true, mkv, ffmpeg, state: activeToolsState };
    });
    register('tools:state', () => ({ ok: true, state: activeToolsState, activeDir }));
    register('tools:updateCheck', async () => {
      const cfg = await getService().loadConfig();
      const startedAt = Date.now();
      tlog.info('update check start', { proxy: cfg.proxy ? 'configured' : '' });
      const r = await checkToolUpdates({ proxy: String(cfg.proxy || ''), current: await bundledVersions() });
      tlog.info('update check done', { ms: Date.now() - startedAt, ffmpeg: r.tools && r.tools.ffmpeg ? { ok: r.tools.ffmpeg.ok, current: r.tools.ffmpeg.current, latest: r.tools.ffmpeg.latest, upToDate: r.tools.ffmpeg.upToDate, reason: r.tools.ffmpeg.reason || '' } : null, mkvtoolnix: r.tools && r.tools.mkvtoolnix ? { ok: r.tools.mkvtoolnix.ok, current: r.tools.mkvtoolnix.current, latest: r.tools.mkvtoolnix.latest, upToDate: r.tools.mkvtoolnix.upToDate, reason: r.tools.mkvtoolnix.reason || '' } : null });
      return { ok: true, ...r };
    });
    register('tools:updateRun', async () => {
      if (toolUpdateBusy) return { ok: false, reason: '正在更新内置工具，请稍候' };
      toolUpdateBusy = true;
      const startedAt = Date.now();
      tlog.info('update run start');
      try {
        const svc = getService();
        const cfg = await svc.loadConfig();
        const proxy = String(cfg.proxy || '');
        const check = await checkToolUpdates({ proxy, current: await bundledVersions() });
        const workDir = path.join(baseDir, 'tool-updates');
        const results = [];
        for (const tool of ['ffmpeg', 'mkvtoolnix']) {
          const info = check.tools[tool];
          if (!info || !info.ok || info.upToDate) continue;
          sendToWindow('tool-update-progress', { tool, phase: 'start', latest: info.latest });
          tlog.info('update tool start', { tool, latest: info.latest, current: info.current || '' });
          const r = await updateBundledTool(tool, {
            proxy,
            bundledDir: binDir,
            installDir: userBinDir,
            previousRoot: userPrevDir,
            licenseDir: userLicenseDir,
            workDir,
            probe: probeToolVersion,
            onProgress: (p) => {
              sendToWindow('tool-update-progress', p);
              if (['download', 'verify', 'extract', 'validate', 'install'].includes(p.phase)) tlog.info('update tool progress', { tool: p.tool, phase: p.phase, latest: p.latest || '', bytes: p.bytes || 0 });
            },
          });
          if (r.ok) {
            const recovery = recoverActiveToolAfterUpdate(tool, r.latest);
            if (recovery.rolledBack) {
              r.ok = false;
              r.rolledBack = true;
              r.fallback = Boolean(recovery.fallbackToBundled);
              r.reason = recovery.ok ? '更新后校验失败，已回滚到上一版用户工具' : (recovery.reason || '更新后校验失败，已回退到内置版本');
            }
          }
          tlog[r.ok ? 'info' : 'warn']('update tool result', { tool, ok: r.ok, version: r.version || '', latest: r.latest || '', rolledBack: Boolean(r.rolledBack), fallback: Boolean(r.fallback), reason: r.reason || '' });
          results.push(r);
        }
        refreshActiveTools();
        svc.resetMkvCache();
        try { svc.resetEnv(); } catch { /* ignore */ }
        const [mkv, ff] = await Promise.all([svc.mkvInfo(), svc.ffmpegInfo()]);
        tlog.info('update run done', { ms: Date.now() - startedAt, ok: results.every((r) => r.ok), results: results.map((r) => ({ tool: r.tool, ok: r.ok, version: r.version || '', reason: r.reason || '' })), state: activeToolsState });
        return { ok: results.every((r) => r.ok), results, tools: { mkv, ffmpeg: ff }, state: activeToolsState };
      } catch (err) {
        tlog.error('update run failed', { ms: Date.now() - startedAt, message: err && err.message ? err.message : String(err) });
        throw err;
      } finally {
        toolUpdateBusy = false;
      }
    });
  }

  return {
    paths, refreshActiveTools, recoverActiveToolAfterUpdate, bundledVersions, registerIpc,
    getEffectiveDir: () => effectiveToolsDir, getActiveState: () => activeToolsState,
    setStateForSmoke: (state) => { activeToolsState = state || {}; },
  };
}
