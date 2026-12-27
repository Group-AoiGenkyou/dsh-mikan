/**
 * 内置 aria2c 下载器引擎（桌面端）：
 * - 子进程启动 aria2c，仅监听 127.0.0.1 的随机端口，JSON-RPC 用随机 secret 鉴权
 * - 对上层暴露与 BitComet / qBittorrent 兼容的 { checkAuth, addMagnet } 接口
 * - 额外提供任务列表 / 暂停 / 继续 / 移除 / 打开目录，供「点单下载」页合并展示
 * - 会话文件 aria2.session 定期保存，重启后可恢复未完成任务
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { fetch as undiciFetch, Agent } from 'undici';
import { zhError } from '../lib/zh.js';
import { createDiagLog } from './diag-log.js';

const TASK_KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'uploadLength', 'downloadSpeed', 'uploadSpeed',
  'infoHash', 'numSeeders', 'seeder', 'connections', 'errorCode', 'errorMessage', 'followedBy', 'following',
  'belongsTo', 'dir', 'files', 'bittorrent', 'verifiedLength',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function infoHashOf(magnet) {
  const m = /[?&]xt=urn:btih:([a-zA-Z0-9]+)/i.exec(String(magnet || ''));
  if (!m) return '';
  const v = m[1];
  if (v.length === 40 && /^[0-9a-fA-F]+$/.test(v)) return v.toLowerCase();
  return '';
}

/** aria2 退出/错误码 → 中文说明（界面不直接展示一大串英文原始报错）。 */
const ARIA2_ERROR_TEXT = {
  1: '未知错误',
  2: '连接超时',
  3: '资源不存在（链接失效或服务器返回 404）',
  4: '连续多次找不到资源，下载已停止',
  5: '下载速度过慢，已中止',
  6: '网络错误（连接中断或被重置）',
  7: '下载尚未完成',
  8: '服务器不支持断点续传',
  9: '磁盘空间不足',
  10: '分片长度与控制文件不一致',
  11: '同一个文件正在下载中',
  12: '同一个 BT 任务正在下载中',
  13: '下载目录已有同名文件，aria2 没有覆盖（可能之前已经下载过）；如需重新下载，请先移走旧文件',
  14: '文件重命名失败',
  15: '无法打开已有文件（可能被其他程序占用）',
  16: '无法创建或覆盖文件',
  17: '文件读写错误',
  18: '无法创建下载目录',
  19: '域名解析失败',
  20: 'Metalink 文档解析失败',
  21: 'FTP 命令失败',
  22: 'HTTP 响应异常',
  23: '重定向次数过多',
  24: 'HTTP 认证失败',
  25: 'torrent 文件解析失败',
  26: 'torrent 文件损坏或缺少必要信息',
  27: '磁力链接无效',
  28: 'aria2 选项错误',
  29: '服务器暂时无法处理请求',
  30: 'RPC 请求解析失败',
};

export function localizeAria2Error(code, rawMessage) {
  const key = code === undefined || code === null ? '' : String(code).trim();
  if (key && ARIA2_ERROR_TEXT[key]) return ARIA2_ERROR_TEXT[key];
  // 未收录的错误码：只给中文 + 码，不把原始英文（可能很长）直接丢到界面上
  if (key) return `aria2 下载出错（错误码 ${key}）`;
  const raw = String(rawMessage || '').trim();
  if (/^[\u4e00-\u9fff]/.test(raw)) return raw; // 已经是中文的保留
  if (/file.*exist/i.test(raw)) return ARIA2_ERROR_TEXT[13];
  if (/timeout|timed out/i.test(raw)) return ARIA2_ERROR_TEXT[2];
  if (/no space|disk full/i.test(raw)) return ARIA2_ERROR_TEXT[9];
  if (/network|connection|reset/i.test(raw)) return ARIA2_ERROR_TEXT[6];
  if (/not found|404/i.test(raw)) return ARIA2_ERROR_TEXT[3];
  return 'aria2 下载出错';
}

function localizeStderr(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (/^[\u4e00-\u9fff]/.test(s)) return s.slice(0, 160);
  if (/failed to bind|address already in use|bind/i.test(s)) return '无法监听本机端口';
  if (/permission denied|access is denied/i.test(s)) return '权限不足，无法写入文件';
  if (/no such file|cannot find|not found/i.test(s)) return '找不到 aria2c 可执行文件';
  if (/timeout|timed out/i.test(s)) return '启动超时';
  return 'aria2c 进程异常退出';
}

export function localizeEngineFailure(err) {
  const m = String(err && err.message ? err.message : (err || '')).trim();
  if (!m) return 'aria2c 操作失败';
  if (/[\u4e00-\u9fff]/.test(m)) return m; // 我们自己拼的中文 / 已经本地化的信息
  if (/unauthorized|secret/i.test(m)) return 'aria2c 鉴权失败';
  if (/could not parse|could not recognize|invalid|magnet|uri/i.test(m)) return '磁力链接或地址格式不正确';
  if (/timeout|timed out/i.test(m)) return 'aria2c 响应超时';
  if (/fetch failed|econnrefused|econnreset|socket|network/i.test(m)) return '无法连接 aria2c 引擎';
  if (err && err.rpcCode !== undefined) return `aria2c 操作失败（RPC 错误码 ${err.rpcCode}）`;
  return 'aria2c 操作失败';
}

/** AbortSignal.timeout 抛出的原始英文（The operation was aborted due to timeout）统一成可展示的中文瞬时错误。 */
function normalizeRpcError(err) {
  const msg = String(err && err.message ? err.message : (err || ''));
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError'
    || /aborted due to timeout|operation was aborted/i.test(msg))) {
    const e = new Error('aria2c 响应超时');
    e.code = 'ARIA2_RPC_TIMEOUT';
    e.transient = true;
    return e;
  }
  return err;
}

export function createAria2Manager({ binPath, baseDir, fallbackDir = '', log = null }) {
  const sessionFile = path.join(baseDir, 'aria2.session');
  const defaultDir = fallbackDir || path.join(baseDir, 'downloads');
  const state = { child: null, port: 0, secret: '', starting: null, version: '', lastErr: '' };
  const pollStats = { from: Date.now(), calls: 0, cache: 0, coalesced: 0, fetches: 0, failures: 0 };
  const diag = log || createDiagLog({ baseDir });

  function diagLog(level, msg, data) {
    if (typeof diag.write === 'function') diag.write(level, 'aria2', msg, data);
    else if (diag[String(level || 'INFO').toLowerCase()]) diag[String(level || 'INFO').toLowerCase()](msg, data);
  }
  function flushPollStats(force = false) {
    const now = Date.now();
    if (!force && now - pollStats.from < 10000) return;
    if (pollStats.calls <= 0) { pollStats.from = now; return; }
    diagLog('INFO', 'poll stats', { windowMs: now - pollStats.from, calls: pollStats.calls, cacheHits: pollStats.cache, coalesced: pollStats.coalesced, fetches: pollStats.fetches, failures: pollStats.failures, childPid: state.child ? state.child.pid : null });
    pollStats.from = now; pollStats.calls = 0; pollStats.cache = 0; pollStats.coalesced = 0; pollStats.fetches = 0; pollStats.failures = 0;
  }
  function getLogInfo() {
    if (typeof diag.getInfo === 'function') return diag.getInfo();
    return { ok: false, reason: '日志未初始化' };
  }
  diagLog('INFO', 'aria2 manager initialized', { binPath, baseDir, defaultDir, sessionFile, hasBin: Boolean(binPath && fs.existsSync(binPath)) });
  // 专用短 keep-alive 连接池：休眠/唤醒或网络切换后不长时间复用可能已失效的本地 RPC 连接
  const rpcAgent = new Agent({ connections: 8, pipelining: 0, keepAliveTimeout: 1000, keepAliveMaxTimeout: 2000 });
  const RPC_POLL_TIMEOUT = 8000;
  const TASK_CACHE_MS = 800;
  const seedPrefFile = path.join(baseDir, 'aria2-prefs.json');
  const taskSourcesFile = path.join(baseDir, 'aria2-task-sources.json');
  let autoSeed = (() => { try { return JSON.parse(fs.readFileSync(seedPrefFile, 'utf8')).autoSeed === true; } catch { return false; } })();
  let taskSources = (() => { try { const o = JSON.parse(fs.readFileSync(taskSourcesFile, 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; } })();
  function persistSeedPref() {
    try { fs.mkdirSync(baseDir, { recursive: true }); fs.writeFileSync(seedPrefFile, JSON.stringify({ autoSeed }, null, 2), 'utf8'); } catch { /* ignore */ }
  }
  function persistTaskSources() {
    try { fs.mkdirSync(baseDir, { recursive: true }); fs.writeFileSync(taskSourcesFile, JSON.stringify(taskSources, null, 2), 'utf8'); } catch { /* ignore */ }
  }
  function rememberTaskSource(infoHash, magnet, dir, manualSeed = null) {
    const h = String(infoHash || '').toLowerCase();
    if (!h || !/^[0-9a-f]{40}$/.test(h)) return;
    const prev = taskSources[h] && typeof taskSources[h] === 'object' ? taskSources[h] : {};
    const entry = { magnet: String(magnet || prev.magnet || ''), dir: String(dir || prev.dir || ''), at: Date.now() };
    if (manualSeed === true) entry.manualSeed = true;
    else if (manualSeed === false) entry.manualSeed = false;
    else if (prev.manualSeed !== undefined) entry.manualSeed = prev.manualSeed;
    taskSources[h] = entry;
    // 只保留最近 300 条，避免文件无限增长
    const keys = Object.keys(taskSources);
    if (keys.length > 300) {
      keys.sort((a, b) => Number(taskSources[b].at || 0) - Number(taskSources[a].at || 0));
      for (const k of keys.slice(300)) delete taskSources[k];
    }
    persistTaskSources();
  }
  /**
   * 全局始终让 aria2 具备做种能力（--seed-ratio=0.0），每个任务用 per-task 选项决定是否做种：
   * 自动做种关：seed-time='0'（完成即停）；自动做种开：seed-ratio='0.0'（不限分享率继续做种）。
   * 这样单个任务的「开始做种 / 暂停做种」不依赖全局开关切换（实测 aria2 从 --seed-time=0 运行中改全局无法重新开启做种）。
   */
  function seedArgs() {
    return ['--seed-ratio=0.0', '--bt-detach-seed-only=true'];
  }
  function taskSeedOptions() {
    return autoSeed ? { 'seed-ratio': '0.0' } : { 'seed-time': '0' };
  }
  /** 自动做种关闭时，会话恢复的旧任务可能继承全局做种能力；对未手动标记为做种的完成任务自动暂停。 */
  function enforceAutoSeedOnTasks(tasks) {
    if (autoSeed) return;
    for (const t of tasks) {
      if (!t || !t.seeding || !t.gid) continue;
      const h = String(t.infoHash || '').toLowerCase();
      if (h && taskSources[h] && taskSources[h].manualSeed === true) continue;
      rpc('aria2.forcePause', [String(t.gid)], 4000).then(() => {
        invalidateTaskCache();
        diagLog('INFO', 'auto-paused unmanaged seeding task', { gid: String(t.gid), infoHash: h });
      }).catch(() => { /* ignore */ });
    }
  }
  let listCache = { at: 0, tasks: null };
  let listInFlight = null;
  let listGeneration = 0;
  function invalidateTaskCache() { listGeneration += 1; listCache = { at: 0, tasks: null }; listInFlight = null; }

  async function rpc(method, params = [], timeoutMs = 15000) {
    if (!state.port || !state.secret) throw new Error('aria2c 尚未启动');
    const startedAt = Date.now();
    let res;
    let text;
    try {
      res = await undiciFetch(`http://127.0.0.1:${state.port}/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params: [`token:${state.secret}`, ...params] }),
        signal: AbortSignal.timeout(timeoutMs),
        dispatcher: rpcAgent,
      });
      text = await res.text();
    } catch (err) {
      const ne = normalizeRpcError(err);
      diagLog('ERROR', 'rpc failed', { method, ms: Date.now() - startedAt, timeoutMs, code: ne && ne.code ? ne.code : '', message: ne && ne.message ? ne.message : String(ne) });
      throw ne;
    }
    let j;
    try { j = JSON.parse(text); }
    catch {
      diagLog('ERROR', 'rpc invalid json', { method, ms: Date.now() - startedAt, status: res.status, bytes: text ? text.length : 0 });
      throw new Error('aria2c RPC 响应无法解析（HTTP ' + res.status + '）');
    }
    if (j.error) {
      diagLog('ERROR', 'rpc error result', { method, ms: Date.now() - startedAt, rpcCode: j.error.code, message: j.error.message });
      const e = new Error(j.error.message || ('aria2c RPC 错误 ' + j.error.code));
      e.rpcCode = j.error.code;
      throw e;
    }
    const ms = Date.now() - startedAt;
    if (ms >= 1000) diagLog('WARN', 'rpc slow', { method, ms, timeoutMs });
    else diagLog('INFO', 'rpc ok', { method, ms, timeoutMs });
    return j.result;
  }

  async function ensureStarted() {
    if (state.child && state.child.exitCode === null && state.port) {
      return { port: state.port, version: state.version };
    }
    if (state.starting) return state.starting;
    state.starting = (async () => {
      if (!binPath || !fs.existsSync(binPath)) {
        diagLog('ERROR', 'aria2c binary missing', { binPath: binPath || '' });
        throw new Error('未找到内置 aria2c.exe（' + (binPath || '未配置') + '）');
      }
      const port = await getFreePort();
      const secret = randomBytes(18).toString('hex');
      fs.mkdirSync(baseDir, { recursive: true });
      try { fs.mkdirSync(defaultDir, { recursive: true }); } catch { /* ignore */ }
      const args = [
        '--no-conf=true',
        '--enable-rpc=true',
        `--rpc-listen-port=${port}`,
        '--rpc-listen-all=false',
        '--rpc-allow-origin-all=false',
        `--rpc-secret=${secret}`,
        `--dir=${defaultDir}`,
        `--save-session=${sessionFile}`,
        '--save-session-interval=30',
        '--continue=true',
        ...seedArgs(),
        '--enable-dht=true',
        '--enable-peer-exchange=true',
        '--bt-enable-lpd=true',
        '--max-concurrent-downloads=3',
        '--bt-max-peers=80',
        '--file-allocation=none',
        '--bt-save-metadata=false',
        '--console-log-level=notice',
        '--summary-interval=0',
      ];
      try { if (fs.statSync(sessionFile).size > 0) args.push(`--input-file=${sessionFile}`); } catch { /* no session yet */ }
      diagLog('INFO', 'spawning aria2c', { binPath, port, dir: defaultDir, sessionFile, sessionBytes: (() => { try { return fs.statSync(sessionFile).size; } catch { return 0; } })(), autoSeed, options: ['max-concurrent-downloads=3', 'bt-max-peers=80', 'console-log-level=notice', 'enable-dht=true', 'file-allocation=none', ...seedArgs()] });
      state.lastErr = '';
      let child;
      try {
        child = spawn(binPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        diagLog('ERROR', 'spawn aria2c failed', { message: err && err.message ? err.message : String(err) });
        throw new Error('启动 aria2c 失败：' + zhError(err));
      }
      state.child = child; state.port = port; state.secret = secret; state.version = '';
      invalidateTaskCache();
      const pipeLines = (stream, isErr) => {
        let buf = '';
        stream.on('data', (d) => {
          try {
            buf += String(d || '');
            if (buf.length > 16000) buf = buf.slice(-8000);
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || '';
            for (const line of lines) {
              const s = line.trim();
              if (!s) continue;
              if (isErr) state.lastErr = s.split(' | ').slice(-3).join(' | ').slice(0, 400);
              diagLog(isErr ? 'ARIA2-ERR' : 'ARIA2', s.slice(0, 1600));
            }
          } catch { /* ignore log errors */ }
        });
      };
      pipeLines(child.stderr, true);
      pipeLines(child.stdout, false);
      child.on('error', (err) => {
        state.lastErr = String(err && err.message ? err.message : err);
        diagLog('ERROR', 'aria2c process error', { pid: child.pid, message: state.lastErr });
      });
      child.on('exit', (code, signal) => {
        diagLog(code === 0 && state.child === child ? 'INFO' : 'WARN', 'aria2c exited', { pid: child.pid, code, signal, version: state.version });
        if (state.child === child) { state.child = null; state.port = 0; state.secret = ''; invalidateTaskCache(); }
      });
      const startedAt = Date.now();
      let lastPingErr = '';
      while (Date.now() - startedAt < 12000) {
        if (child.exitCode !== null) {
          diagLog('ERROR', 'aria2c exited during startup', { pid: child.pid, code: child.exitCode, lastErr: state.lastErr });
          throw new Error('aria2c 启动失败：' + (localizeStderr(state.lastErr) || ('进程异常退出（退出码 ' + child.exitCode + '）')));
        }
        try {
          const res = await undiciFetch(`http://127.0.0.1:${port}/jsonrpc`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 'ping', method: 'aria2.getVersion', params: [`token:${secret}`] }),
            signal: AbortSignal.timeout(1000),
            dispatcher: rpcAgent,
          });
          if (res.ok) {
            const j = await res.json();
            if (j && j.result && j.result.version) {
              state.version = String(j.result.version);
              diagLog('INFO', 'engine ready', { pid: child.pid, port, version: state.version, startupMs: Date.now() - startedAt });
              return { port, version: state.version };
            }
          }
        } catch (err) { lastPingErr = err && err.message ? err.message : String(err); }
        await sleep(180);
      }
      try { child.kill(); } catch { /* ignore */ }
      state.child = null; state.port = 0; state.secret = '';
      diagLog('ERROR', 'aria2c startup timeout', { pid: child.pid, lastErr: state.lastErr, lastPingErr });
      throw new Error('aria2c 启动超时' + (state.lastErr ? '：' + localizeStderr(state.lastErr) : (lastPingErr ? '：' + localizeEngineFailure(lastPingErr) : '')));
    })();
    try { return await state.starting; } finally { state.starting = null; }
  }

  async function rpcCall(method, params = [], timeoutMs = 15000) {
    await ensureStarted();
    return rpc(method, params, timeoutMs);
  }

  /** 与 BitComet / qBittorrent 客户端一致：{ ok, version?, reason? } */
  async function checkAuth() {
    try {
      await ensureStarted();
      return { ok: true, version: state.version ? 'v' + state.version : '' };
    } catch (err) {
      return { ok: false, reason: localizeEngineFailure(err) };
    }
  }

  async function addMagnet(magnet, savePath) {
    try {
      const text = String(magnet === undefined || magnet === null ? '' : magnet).trim();
      if (!text) return { ok: false, message: '磁力链接不能为空' };
      await ensureStarted();
      const hash = infoHashOf(text);
      if (hash) {
        try {
          const [active, waiting] = await Promise.all([
            rpc('aria2.tellActive', [['gid', 'status', 'infoHash']]),
            rpc('aria2.tellWaiting', [0, 200, ['gid', 'status', 'infoHash']]),
          ]);
          const hit = [...active, ...waiting].find((t) => String(t.infoHash || '').toLowerCase() === hash);
          if (hit) {
            rememberTaskSource(hash, text, String(savePath || '').trim() || defaultDir, null);
            return { ok: true, gid: String(hit.gid), existed: true, message: '任务已在下载队列中' };
          }
        } catch { /* dedupe 失败不影响新增 */ }
      }
      const dir = String(savePath || '').trim() || defaultDir;
      try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
      const addOptions = { dir, ...taskSeedOptions() };
      const gid = await rpc('aria2.addUri', [[text], addOptions], 30000);
      if (hash) rememberTaskSource(hash, text, dir, false);
      diagLog('INFO', 'task added', { gid: String(gid), infoHash: hash || '', dir, autoSeed, options: addOptions });
      invalidateTaskCache();
      return { ok: true, gid: String(gid), message: '已加入 aria2c 下载队列' };
    } catch (err) {
      return { ok: false, message: '加入 aria2c 失败：' + localizeEngineFailure(err) };
    }
  }

  function normalizeTask(t) {
    const rawStatus = String(t.status || '');
    const bt = t.bittorrent || {};
    const btName = bt && bt.info && bt.info.name ? String(bt.info.name) : '';
    let name = btName;
    if (!name) {
      const first = Array.isArray(t.files) && t.files[0] ? String(t.files[0].path || '') : '';
      if (first && !/^\[METADATA\]/i.test(first)) name = path.basename(first);
    }
    const metaPending = rawStatus === 'active' && !btName && !(Number(t.totalLength) > 0);
    if (metaPending || !name) name = '获取元数据中…';
    const total = Number(t.totalLength) || 0;
    const completed = Number(t.completedLength) || 0;
    // 只有已经有 BT 元数据的真实做种任务才算「做种中」；磁力元数据占位任务即使 totalLength>0 也不算
    const isBt = Boolean(btName || t.infoHash);
    const seeding = rawStatus === 'active' && isBt && Boolean(btName) && total > 0 && completed >= total;
    const pausedSeeding = rawStatus === 'paused' && isBt && Boolean(btName) && total > 0 && completed >= total;
    const errorCode = t.errorCode === undefined || t.errorCode === null ? '' : String(t.errorCode);
    const errorMessage = rawStatus === 'error' ? localizeAria2Error(errorCode, t.errorMessage) : '';
    const statusLabels = {
      active: metaPending ? '获取元数据中…' : (seeding ? '做种中' : '下载中'),
      waiting: '排队等待',
      paused: pausedSeeding ? '做种已暂停' : '已暂停',
      complete: '已完成',
      error: errorCode === '13' ? '文件已存在' : '出错',
      removed: '已移除',
    };
    return {
      gid: String(t.gid || ''),
      status: rawStatus === 'active' && metaPending ? 'meta' : rawStatus,
      rawStatus,
      seeding,
      pausedSeeding,
      isBt,
      statusLabel: statusLabels[rawStatus] || rawStatus || '未知',
      name,
      totalLength: total,
      completedLength: completed,
      progress: total > 0 ? Math.min(100, Math.round((completed / total) * 1000) / 10) : 0,
      downloadSpeed: Number(t.downloadSpeed) || 0,
      uploadSpeed: Number(t.uploadSpeed) || 0,
      connections: Number(t.connections) || 0,
      numSeeders: Number(t.numSeeders) || 0,
      seeder: t.seeder === true,
      dir: String(t.dir || ''),
      fileCount: Array.isArray(t.files) ? t.files.length : 0,
      errorCode,
      errorMessage,
      infoHash: String(t.infoHash || ''),
    };
  }

  async function listRawTasks(timeoutMs = 15000) {
    const [active, waiting, stopped] = await Promise.all([
      rpc('aria2.tellActive', [TASK_KEYS], timeoutMs),
      rpc('aria2.tellWaiting', [0, 100, TASK_KEYS], timeoutMs),
      rpc('aria2.tellStopped', [0, 100, TASK_KEYS], timeoutMs),
    ]);
    // magnet 元数据下载完成后会派生一个 followedBy 的真实任务：隐藏元数据占位任务，只显示真实任务
    return [...active, ...waiting, ...stopped].filter((t) => !(Array.isArray(t.followedBy) && t.followedBy.length > 0));
  }

  async function fetchTaskList() {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      const startedAt = Date.now();
      try {
        await ensureStarted();
        const raw = await listRawTasks(RPC_POLL_TIMEOUT);
        const rank = { active: 0, meta: 0, waiting: 1, paused: 2, error: 3, complete: 4, removed: 5 };
        const tasks = raw.map(normalizeTask).sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
        enforceAutoSeedOnTasks(tasks);
        diagLog('INFO', 'tasks snapshot', {
          ms: Date.now() - startedAt, attempt: attempt + 1, rawCount: raw.length,
          tasks: tasks.map((t) => ({ gid: String(t.gid || '').slice(0, 10), name: String(t.name || '').slice(0, 90), status: t.rawStatus, pct: t.progress, dl: t.downloadSpeed, ul: t.uploadSpeed, conn: t.connections, peers: t.numSeeders, err: t.errorCode || '', errText: t.errorMessage || '' })),
        });
        return tasks;
      } catch (err) {
        lastErr = normalizeRpcError(err);
        const m = String(lastErr && lastErr.message ? lastErr.message : lastErr || '');
        const transient = lastErr && (lastErr.code === 'ARIA2_RPC_TIMEOUT' || lastErr.transient)
          || /timeout|timed out|fetch failed|ECONN|socket|network|无法连接|响应超时/i.test(m);
        diagLog(attempt === 0 ? 'WARN' : 'ERROR', 'task list fetch failed', { attempt: attempt + 1, ms: Date.now() - startedAt, transient: Boolean(transient), code: lastErr && lastErr.code ? lastErr.code : '', message: m, childPid: state.child ? state.child.pid : null, childExitCode: state.child ? state.child.exitCode : null });
        if (!transient || attempt === 1) throw lastErr;
        await sleep(220);
      }
    }
    throw lastErr;
  }

  /**
   * 内置任务列表会被主窗口、悬浮窗界面、悬浮窗通知轮询同时调用。
   * 合并并发请求并缓存极短时间，避免每次轮询都打三轮 aria2 RPC、在高速下载/磁盘忙时把引擎问超时。
   */
  async function listTasks() {
    const now = Date.now();
    pollStats.calls += 1;
    if (Array.isArray(listCache.tasks) && now - listCache.at < TASK_CACHE_MS) {
      pollStats.cache += 1; flushPollStats();
      return listCache.tasks;
    }
    if (listInFlight) {
      pollStats.coalesced += 1; flushPollStats();
      return listInFlight;
    }
    pollStats.fetches += 1; flushPollStats();
    const generation = listGeneration;
    let p;
    p = fetchTaskList().then((tasks) => {
      if (generation === listGeneration) listCache = { at: Date.now(), tasks };
      return tasks;
    }).catch((err) => {
      pollStats.failures += 1; flushPollStats(true);
      throw err;
    }).finally(() => {
      if (listInFlight === p) listInFlight = null;
    });
    listInFlight = p;
    return p;
  }

  async function pauseTask(gid) {
    try { await rpcCall('aria2.pause', [String(gid)]); invalidateTaskCache(); return { ok: true }; }
    catch (err) {
      try { await rpcCall('aria2.forcePause', [String(gid)]); invalidateTaskCache(); return { ok: true }; }
      catch (err2) { return { ok: false, reason: localizeEngineFailure(err2) }; }
    }
  }

  async function resumeTask(gid) {
    try { await rpcCall('aria2.unpause', [String(gid)]); invalidateTaskCache(); return { ok: true }; }
    catch (err) { return { ok: false, reason: localizeEngineFailure(err) }; }
  }

  async function removeTask(gid) {
    const id = String(gid || '');
    if (!id) return { ok: false, reason: '缺少任务 id' };
    try {
      await ensureStarted();
      let status = '';
      try { const st = await rpc('aria2.tellStatus', [id, ['status']]); status = String((st && st.status) || ''); } catch { /* 已不存在 */ }
      if (status === 'active' || status === 'waiting' || status === 'paused') {
        try { await rpc('aria2.forceRemove', [id]); } catch { try { await rpc('aria2.remove', [id]); } catch { /* ignore */ } }
        await sleep(120);
      }
      try { await rpc('aria2.removeDownloadResult', [id]); } catch { /* 可能在 removed 后已自动清理 */ }
      invalidateTaskCache();
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: localizeEngineFailure(err) };
    }
  }

  async function taskFolder(gid) {
    try {
      const t = await rpcCall('aria2.tellStatus', [String(gid), ['dir', 'files']]);
      let folder = String((t && t.dir) || '');
      const first = t && Array.isArray(t.files) && t.files[0] ? String(t.files[0].path || '') : '';
      if (first) {
        if (path.isAbsolute(first)) folder = path.dirname(first);
        else if (folder) folder = path.dirname(path.join(folder, first));
      }
      if (!folder) return { ok: false, reason: '任务没有下载目录信息' };
      return { ok: true, folder };
    } catch (err) {
      return { ok: false, reason: localizeEngineFailure(err) };
    }
  }

  function getAutoSeed() { return autoSeed; }

  /** 自动做种只影响之后新加入的 BT 任务（per-task 选项）；关闭时同时暂停当前正在做种的任务。 */
  async function setAutoSeed(enabled) {
    const on = Boolean(enabled);
    if (on === autoSeed) return { ok: true, autoSeed, applied: true, unchanged: true };
    autoSeed = on;
    persistSeedPref();
    diagLog('INFO', 'auto seed setting changed', { autoSeed });
    invalidateTaskCache();
    let pausedSeeding = 0;
    if (!on && state.child && state.child.exitCode === null && state.port && state.secret) {
      try {
        const active = await rpc('aria2.tellActive', [['gid', 'status', 'completedLength', 'totalLength', 'bittorrent']], 8000);
        for (const t of active) {
          const total = Number(t.totalLength) || 0; const completed = Number(t.completedLength) || 0;
          const btName = t.bittorrent && t.bittorrent.info && t.bittorrent.info.name ? String(t.bittorrent.info.name) : '';
          if (btName && total > 0 && completed >= total) {
            try { await rpc('aria2.forcePause', [String(t.gid)], 5000); pausedSeeding += 1; }
            catch (err) { diagLog('WARN', 'pause seeding task failed', { gid: String(t.gid || ''), message: err && err.message ? err.message : String(err) }); }
          }
        }
      } catch (err) {
        diagLog('WARN', 'auto seed off pause failed', { message: err && err.message ? err.message : String(err) });
      }
    }
    diagLog('INFO', 'auto seed setting saved', { autoSeed, pausedSeeding });
    return { ok: true, autoSeed, applied: true, pausedSeeding };
  }

  /**
   * 单任务做种开关：
   * - 暂停做种：forcePause（文件保留，重新开始时可 unpause）
   * - 继续/开始做种：暂停中的做种任务直接 unpause；已完成任务用原磁力链接重新挂载（allow-overwrite + check-integrity 复用本地文件）
   * aria2 对已 complete 的 GID 不支持 unpause/changeOption（实测），所以完成态必须重新挂载。
   */
  async function setTaskSeeding(gid, enabled) {
    const id = String(gid || '').trim();
    if (!id) return { ok: false, reason: '缺少任务 id' };
    const on = Boolean(enabled);
    try {
      await ensureStarted();
      const st = await rpc('aria2.tellStatus', [id, TASK_KEYS], 8000);
      const rawStatus = String(st.status || '');
      const total = Number(st.totalLength) || 0;
      const completed = Number(st.completedLength) || 0;
      const btName = st.bittorrent && st.bittorrent.info && st.bittorrent.info.name ? String(st.bittorrent.info.name) : '';
      const infoHash = String(st.infoHash || '').toLowerCase();
      const isBt = Boolean(infoHash || btName);
      if (!on) {
        if (!isBt || rawStatus !== 'active' || total <= 0 || completed < total) return { ok: false, reason: '任务当前不在做种状态' };
        await rpc('aria2.forcePause', [id], 8000);
        if (infoHash) rememberTaskSource(infoHash, (taskSources[infoHash] && taskSources[infoHash].magnet) || ('magnet:?xt=urn:btih:' + infoHash), st.dir || defaultDir, false);
        invalidateTaskCache();
        diagLog('INFO', 'task seeding paused', { gid: id, infoHash });
        return { ok: true, gid: id, seeding: false, paused: true };
      }
      if (!isBt) return { ok: false, reason: '只有 BitTorrent / 磁力任务支持做种' };
      if (rawStatus === 'active') {
        if (btName && total > 0 && completed >= total) {
          if (infoHash) rememberTaskSource(infoHash, (taskSources[infoHash] && taskSources[infoHash].magnet) || ('magnet:?xt=urn:btih:' + infoHash), st.dir || defaultDir, true);
          return { ok: true, gid: id, seeding: true, already: true };
        }
        return { ok: false, reason: '任务尚未下载完成，完成后才能做种' };
      }
      if (rawStatus === 'paused') {
        if (!(total > 0 && completed >= total)) return { ok: false, reason: '任务尚未下载完成，完成后才能做种' };
        await rpc('aria2.unpause', [id], 8000);
        if (infoHash) rememberTaskSource(infoHash, (taskSources[infoHash] && taskSources[infoHash].magnet) || ('magnet:?xt=urn:btih:' + infoHash), st.dir || defaultDir, true);
        invalidateTaskCache();
        diagLog('INFO', 'task seeding resumed', { gid: id, infoHash });
        return { ok: true, gid: id, seeding: true, resumed: true };
      }
      if (rawStatus !== 'complete') return { ok: false, reason: '任务当前状态无法开始做种' };
      const files = (Array.isArray(st.files) ? st.files : []).filter((f) => f && f.path && String(f.selected) !== 'false');
      if (files.length === 0) return { ok: false, reason: '找不到任务文件信息，无法开始做种' };
      const missing = files.filter((f) => { try { return !fs.existsSync(String(f.path)); } catch { return true; } });
      if (missing.length > 0) return { ok: false, reason: '下载文件已移动或不存在，无法开始做种（可以先打开目录确认）' };
      const dir = String(st.dir || '').trim() || defaultDir;
      const saved = infoHash ? taskSources[infoHash] : null;
      const magnet = saved && saved.magnet ? saved.magnet : 'magnet:?xt=urn:btih:' + infoHash;
      const opts = { dir, 'seed-ratio': '0.0', 'allow-overwrite': 'true', 'check-integrity': 'true', 'bt-hash-check-seed': 'true' };
      const newGid = await rpc('aria2.addUri', [[magnet], opts], 30000);
      if (infoHash) rememberTaskSource(infoHash, magnet, dir, true);
      try { await rpc('aria2.removeDownloadResult', [id], 5000); } catch (err) { diagLog('WARN', 'remove old seed result failed', { gid: id, message: err && err.message ? err.message : String(err) }); }
      invalidateTaskCache();
      diagLog('INFO', 'task seeding started', { oldGid: id, newGid: String(newGid), infoHash, dir, reconstructedMagnet: !(saved && saved.magnet) });
      return { ok: true, gid: String(newGid), oldGid: id, seeding: true, message: '已开始做种' };
    } catch (err) {
      diagLog('WARN', 'task seeding action failed', { gid: id, enabled: on, message: err && err.message ? err.message : String(err) });
      return { ok: false, reason: localizeEngineFailure(err) };
    }
  }

  function engineInfo() {
    return { running: Boolean(state.child && state.child.exitCode === null), version: state.version || '' };
  }

  function waitForExit(child, timeoutMs) {
    if (!child || child.exitCode !== null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.removeListener('exit', onExit); } catch { /* ignore */ }
        resolve(ok);
      };
      const onExit = () => finish(true);
      child.once('exit', onExit);
      const timer = setTimeout(() => finish(child.exitCode !== null), timeoutMs);
      timer.unref?.();
    });
  }

  /** 优雅退出：先保存 session，再 shutdown，等进程真正退出；超时才强制 kill。 */
  async function stop() {
    const child = state.child;
    diagLog('INFO', 'stop requested', { pid: child ? child.pid : null, running: Boolean(state.child && state.child.exitCode === null), version: state.version || '' });
    if (!child) {
      state.port = 0; state.secret = '';
      invalidateTaskCache();
      diagLog('INFO', 'stop complete (no child)');
      return;
    }
    if (state.port && state.secret) {
      try { await rpc('aria2.saveSession', [], 2000); } catch { /* ignore */ }
      try { await rpc('aria2.shutdown', [], 1500); } catch { /* ignore */ }
    }
    const exited = await waitForExit(child, 2000);
    diagLog('INFO', 'stop wait result', { pid: child.pid, exited, code: child.exitCode });
    if (!exited) {
      try { child.kill(); } catch { /* ignore */ }
      await waitForExit(child, 600);
      diagLog('WARN', 'stop forced kill', { pid: child.pid, code: child.exitCode });
    }
    if (state.child === child) { state.child = null; state.port = 0; state.secret = ''; }
    invalidateTaskCache();
    flushPollStats(true);
    diagLog('INFO', 'stop complete');
  }

  function stopNow() {
    diagLog('INFO', 'stopNow requested', { pid: state.child ? state.child.pid : null });
    try { if (state.child) state.child.kill(); } catch { /* ignore */ }
    state.child = null; state.port = 0; state.secret = '';
    invalidateTaskCache();
  }

  return {
    checkAuth, addMagnet, listTasks, pauseTask, resumeTask, removeTask, taskFolder,
    engineInfo, stop, stopNow, ensureStarted, getLogInfo, getAutoSeed, setAutoSeed, setTaskSeeding,
    logEvent: (msg, data) => diagLog('INFO', msg, data),
  };
}
