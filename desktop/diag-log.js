/**
 * 0.4.5-beta.2：桌面端统一诊断日志（不是业务日志）。
 * 写入 <BASE_DIR>/logs/app.log，2MB 轮转为 .1/.2；主进程、aria2、工具/更新、Renderer 错误都进同一个文件。
 * 不记录 RPC secret、API Key、密码、AI 对话正文等敏感内容。
 */
import fs from 'node:fs';
import path from 'node:path';

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const LEVELS = new Set(['DEBUG', 'INFO', 'WARN', 'ERROR']);

function safeData(data) {
  if (data === undefined) return '';
  try {
    const s = JSON.stringify(data);
    return s === undefined ? '' : s;
  } catch { return '"' + String(data).replace(/"/g, '\\"') + '"'; }
}

export function createDiagLog({ baseDir, fileName = 'app.log', maxBytes = 2 * 1024 * 1024 } = {}) {
  const dir = path.join(baseDir || '.', 'logs');
  const file = path.join(dir, fileName);

  function rotateIfNeeded() {
    try {
      if (fs.statSync(file).size < maxBytes) return;
    } catch { return; } // 文件还不存在
    try { fs.rmSync(file + '.2', { force: true }); } catch { /* ignore */ }
    try { if (fs.existsSync(file + '.1')) fs.renameSync(file + '.1', file + '.2'); } catch { /* ignore */ }
    try { fs.renameSync(file, file + '.1'); } catch { /* ignore */ }
  }

  function write(level, scope, msg, data) {
    try {
      const lv = String(level || 'INFO').toUpperCase();
      const safeLv = LEVELS.has(lv) ? lv : 'INFO';
      fs.mkdirSync(dir, { recursive: true });
      rotateIfNeeded();
      const cleanMsg = String(msg === undefined ? '' : msg).replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ');
      let tail = safeData(data).replace(ANSI_RE, '').replace(/[\r\n]+/g, ' ');
      if (tail.length > 6000) tail = tail.slice(0, 6000) + '…(truncated)';
      const scopeText = String(scope || 'app').replace(/\s+/g, '_').slice(0, 40);
      fs.appendFileSync(file, `${new Date().toISOString()} [${safeLv}] [${scopeText}] ${cleanMsg}${tail ? ' ' + tail : ''}\n`, 'utf8');
    } catch { /* 诊断日志失败不能影响主功能 */ }
  }

  function child(scope) {
    return {
      debug: (msg, data) => write('DEBUG', scope, msg, data),
      info: (msg, data) => write('INFO', scope, msg, data),
      warn: (msg, data) => write('WARN', scope, msg, data),
      error: (msg, data) => write('ERROR', scope, msg, data),
      write: (level, msg, data) => write(level, scope, msg, data),
    };
  }

  function getInfo() {
    let bytes = 0; let exists = false;
    try { const st = fs.statSync(file); bytes = st.size; exists = true; } catch { /* not yet */ }
    return { ok: true, dir, path: file, exists, bytes };
  }

  return {
    dir, file, write, child, getInfo,
    debug: (scope, msg, data) => write('DEBUG', scope, msg, data),
    info: (scope, msg, data) => write('INFO', scope, msg, data),
    warn: (scope, msg, data) => write('WARN', scope, msg, data),
    error: (scope, msg, data) => write('ERROR', scope, msg, data),
  };
}

export const NOOP_LOG = (() => {
  const noop = () => {};
  const child = { debug: noop, info: noop, warn: noop, error: noop, write: noop };
  return { ...child, child: () => child, write: noop, getInfo: () => ({ ok: false }) };
})();
