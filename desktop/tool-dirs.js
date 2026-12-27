/**
 * 0.4.4-beta.3：内置工具的「基础版（安装包 resources/bin）」与「用户更新版（用户数据目录 tools/bin）」解析。
 *
 * - 在线更新不再覆盖安装目录，而是写到用户数据目录（跨 App 升级保留）
 * - 启动时比较基础版与用户版版本号，选更高的一组（mkvmerge + mkvpropedit 必须成对）
 * - 把选中文件硬链接（跨盘时复制）到 tools/active，主进程把这个目录作为 bundledDir 传给共享服务
 *   （共享 core 不做改动，插件端完全不受影响）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function cleanToolVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

export function compareToolVersions(a, b) {
  const pa = (cleanToolVersion(a).match(/\d+/g) || []).map(Number);
  const pb = (cleanToolVersion(b).match(/\d+/g) || []).map(Number);
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return -1;
  if (pb.length === 0) return 1;
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** 运行 exe 读取版本（失败返回空字符串）。 */
export function probeToolVersion(exePath, tool) {
  try {
    if (!exePath || !fs.existsSync(exePath)) return '';
    const out = execFileSync(exePath, tool === 'ffmpeg' ? ['-version'] : ['--version'], {
      timeout: 8000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = String(out || '');
    if (tool === 'ffmpeg') {
      const m = text.match(/ffmpeg version\s+(\S+)/i);
      if (!m) return '';
      return m[1].split(/[-_+ ]/)[0] || m[1];
    }
    const m = text.match(/mkv(?:merge|propedit)\s+(v[\d.]+)/i);
    return m ? m[1].replace(/^v/i, '') : '';
  } catch {
    return '';
  }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

/**
 * 纯决策（不写文件）：返回 { ffmpeg, mkvtoolnix }，每项为 { dir, files, version, source } 或 null。
 * source: 'user' | 'bundled'
 */
export function decideToolSources({ baseDir, userDir, probe = probeToolVersion }) {
  const out = { ffmpeg: null, mkvtoolnix: null };
  if (!baseDir && !userDir) return out;

  const chooseSingle = (fileName, tool) => {
    const baseFile = baseDir ? path.join(baseDir, fileName) : '';
    const userFile = userDir ? path.join(userDir, fileName) : '';
    const baseOk = Boolean(baseFile && isFile(baseFile));
    const userOk = Boolean(userFile && isFile(userFile));
    if (!baseOk && !userOk) return null;
    const baseV = baseOk ? probe(baseFile, tool) : '';
    const userV = userOk ? probe(userFile, tool) : '';
    if (userOk && baseOk) {
      if (userV && baseV) {
        return compareToolVersions(userV, baseV) > 0
          ? { dir: userDir, files: [fileName], version: userV, source: 'user' }
          : { dir: baseDir, files: [fileName], version: baseV, source: 'bundled' };
      }
      if (userV) return { dir: userDir, files: [fileName], version: userV, source: 'user' };
      if (baseV) return { dir: baseDir, files: [fileName], version: baseV, source: 'bundled' };
      return { dir: baseDir, files: [fileName], version: '', source: 'bundled' };
    }
    if (userOk) return { dir: userDir, files: [fileName], version: userV, source: 'user' };
    return { dir: baseDir, files: [fileName], version: baseV, source: 'bundled' };
  };

  out.ffmpeg = chooseSingle('ffmpeg.exe', 'ffmpeg');

  // MKVToolNix 需要 mkvmerge.exe + mkvpropedit.exe 成对，版本以 mkvmerge 为准
  const pairValid = (dir) => Boolean(dir && isFile(path.join(dir, 'mkvmerge.exe')) && isFile(path.join(dir, 'mkvpropedit.exe')));
  const baseOk = pairValid(baseDir);
  const userOk = pairValid(userDir);
  if (baseOk || userOk) {
    const baseV = baseOk ? probe(path.join(baseDir, 'mkvmerge.exe'), 'mkvtoolnix') : '';
    const userV = userOk ? probe(path.join(userDir, 'mkvmerge.exe'), 'mkvtoolnix') : '';
    const files = ['mkvmerge.exe', 'mkvpropedit.exe'];
    if (userOk && baseOk) {
      if (userV && baseV) {
        out.mkvtoolnix = compareToolVersions(userV, baseV) > 0
          ? { dir: userDir, files, version: userV, source: 'user' }
          : { dir: baseDir, files, version: baseV, source: 'bundled' };
      } else if (userV) out.mkvtoolnix = { dir: userDir, files, version: userV, source: 'user' };
      else if (baseV) out.mkvtoolnix = { dir: baseDir, files, version: baseV, source: 'bundled' };
      else out.mkvtoolnix = { dir: baseDir, files, version: '', source: 'bundled' };
    } else if (userOk) out.mkvtoolnix = { dir: userDir, files, version: userV, source: 'user' };
    else out.mkvtoolnix = { dir: baseDir, files, version: baseV, source: 'bundled' };
  }
  return out;
}

function readState(stateFile) {
  try { const j = JSON.parse(fs.readFileSync(stateFile, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

function linkOrCopyAtomic(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  try { fs.linkSync(src, tmp); } catch { fs.copyFileSync(src, tmp); }
  try {
    fs.renameSync(tmp, dest);
  } catch {
    try {
      fs.copyFileSync(tmp, dest);
      fs.unlinkSync(tmp);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }
}

/**
 * 把更高版本的工具同步到 activeDir。stateFile 记录每个工具选中的来源/目录/版本，
 * 来源与版本没变且目标文件存在时跳过（避免每次启动重复复制大文件）。
 * 返回 { activeDir, tools: {ffmpeg,mkvtoolnix}, state }；抛错由调用方回退到基础目录。
 */
export function syncActiveTools({ baseDir, userDir, activeDir, stateFile, probe = probeToolVersion, force = false }) {
  fs.mkdirSync(activeDir, { recursive: true });
  const prev = readState(stateFile);
  const choices = decideToolSources({ baseDir, userDir, probe });
  const next = {};
  for (const tool of ['ffmpeg', 'mkvtoolnix']) {
    const ch = choices[tool];
    if (!ch) { if (prev[tool]) next[tool] = prev[tool]; continue; }
    const same = !force && prev[tool]
      && prev[tool].source === ch.source && prev[tool].version === ch.version && prev[tool].dir === ch.dir
      && ch.files.every((f) => isFile(path.join(activeDir, f)));
    if (!same) {
      for (const f of ch.files) linkOrCopyAtomic(path.join(ch.dir, f), path.join(activeDir, f));
    }
    next[tool] = { source: ch.source, dir: ch.dir, version: ch.version, files: ch.files };
  }
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    // active-state 最后写，且先写临时文件再原子替换：文件没切好/进程中断时不会提前指向新版本
    const tmpFile = stateFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    try { fs.renameSync(tmpFile, stateFile); }
    catch { try { fs.copyFileSync(tmpFile, stateFile); } finally { try { fs.unlinkSync(tmpFile); } catch { /* ignore */ } } }
  } catch { /* ignore */ }
  return { activeDir, tools: choices, state: next };
}
