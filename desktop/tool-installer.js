/**
 * 0.4.5-beta.1：工具更新的「校验 → 暂存 → 原子切换 → 失败回滚」闭环。
 *
 * - 先验证暂存目录里的二进制能运行且版本与下载的目标版本一致
 * - 通过后才改动用户工具目录；替换前把旧的有效用户版本备份到 previous/<tool>
 * - 替换中途失败 / 安装后校验失败 → 恢复旧用户文件（或由调用方回退到安装包内置版本）
 */
import fs from 'node:fs';
import path from 'node:path';
import { probeToolVersion, cleanToolVersion } from './tool-dirs.js';

export const TOOL_FILES = {
  ffmpeg: ['ffmpeg.exe'],
  mkvtoolnix: ['mkvmerge.exe', 'mkvpropedit.exe'],
};

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function normVersion(v) {
  return cleanToolVersion(v).toLowerCase();
}

/** 校验一个目录里的工具文件是否完整、可运行，并且（如果给了目标版本）版本一致。 */
export function validateToolDirectory(tool, dir, { expectedVersion = '', probe = probeToolVersion } = {}) {
  const files = TOOL_FILES[tool];
  if (!files) return { ok: false, version: '', reason: '未知工具：' + tool };
  if (!dir) return { ok: false, version: '', reason: '缺少工具目录' };
  for (const f of files) {
    if (!isFile(path.join(dir, f))) return { ok: false, version: '', reason: `缺少 ${f}` };
  }
  let version = '';
  if (tool === 'ffmpeg') {
    version = probe(path.join(dir, 'ffmpeg.exe'), 'ffmpeg');
    if (!version) return { ok: false, version: '', reason: 'ffmpeg.exe 无法运行或版本探测失败' };
  } else {
    const mv = probe(path.join(dir, 'mkvmerge.exe'), 'mkvtoolnix');
    const pv = probe(path.join(dir, 'mkvpropedit.exe'), 'mkvtoolnix');
    if (!mv) return { ok: false, version: '', reason: 'mkvmerge.exe 无法运行或版本探测失败' };
    if (!pv) return { ok: false, version: '', reason: 'mkvpropedit.exe 无法运行或版本探测失败' };
    if (normVersion(mv) !== normVersion(pv)) return { ok: false, version: mv, reason: `mkvmerge（${mv}）与 mkvpropedit（${pv}）版本不一致` };
    version = mv;
  }
  if (expectedVersion && normVersion(version) !== normVersion(expectedVersion)) {
    return { ok: false, version, reason: `版本不匹配：期望 ${expectedVersion}，实际 ${version}` };
  }
  return { ok: true, version, reason: '' };
}

function copyToolFiles(files, srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const f of files) fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
}

/** 把当前有效的用户版本复制到 previous/<tool>（保留上一版可回滚）；当前无效时不动已有 previous。 */
export function backupCurrentToPrevious(tool, { installDir, previousRoot, probe = probeToolVersion } = {}) {
  if (!previousRoot || !installDir) return { ok: false, skipped: true, reason: '未配置回滚目录' };
  const current = validateToolDirectory(tool, installDir, { probe });
  if (!current.ok) return { ok: false, skipped: true, reason: current.reason || '当前用户版本无效' };
  const files = TOOL_FILES[tool];
  const dest = path.join(previousRoot, tool);
  const tmp = dest + '.new-' + process.pid;
  const old = dest + '.old-' + process.pid;
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    copyToolFiles(files, installDir, tmp);
    let movedOld = false;
    try {
      if (fs.existsSync(dest)) { fs.renameSync(dest, old); movedOld = true; }
      fs.renameSync(tmp, dest);
    } catch (err) {
      if (movedOld && !fs.existsSync(dest)) { try { fs.renameSync(old, dest); } catch { /* ignore */ } }
      throw err;
    }
    if (movedOld) { try { fs.rmSync(old, { recursive: true, force: true }); } catch { /* ignore */ } }
    return { ok: true, version: current.version };
  } catch (err) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    try { if (fs.existsSync(old) && !fs.existsSync(dest)) fs.renameSync(old, dest); } catch { /* ignore */ }
    return { ok: false, skipped: false, reason: err?.message || String(err) };
  }
}

/**
 * 用 srcDir 的一组完整工具文件批量替换 installDir；任一步失败会恢复替换前文件。
 * 不是事务性文件系统，但覆盖了 7za 解压失败、文件缺失、版本不对、替换失败等场景。
 */
function applyToolFiles(tool, srcDir, installDir, { expectedVersion = '', probe = probeToolVersion } = {}) {
  const files = TOOL_FILES[tool];
  if (!files) throw new Error('未知工具：' + tool);
  fs.mkdirSync(installDir, { recursive: true });
  const txRoot = path.join(installDir, `.tx-${process.pid}-${Date.now()}`);
  const newDir = path.join(txRoot, 'new');
  const oldDir = path.join(txRoot, 'old');
  fs.mkdirSync(newDir, { recursive: true });
  fs.mkdirSync(oldDir, { recursive: true });
  const installed = [];
  try {
    // 先把暂存文件完整复制进事务目录，复制阶段失败不会碰现有文件
    copyToolFiles(files, srcDir, newDir);
    for (const f of files) {
      const dest = path.join(installDir, f);
      if (fs.existsSync(dest)) fs.renameSync(dest, path.join(oldDir, f));
      fs.renameSync(path.join(newDir, f), dest);
      installed.push(f);
    }
    const check = validateToolDirectory(tool, installDir, { expectedVersion, probe });
    if (!check.ok) throw new Error(check.reason || '安装后校验失败');
    return { ok: true, version: check.version };
  } catch (err) {
    let rollbackOk = true;
    for (const f of files) {
      const dest = path.join(installDir, f);
      try {
        if (installed.includes(f)) { try { fs.unlinkSync(dest); } catch { /* ignore */ } }
        const oldFile = path.join(oldDir, f);
        if (fs.existsSync(oldFile)) fs.renameSync(oldFile, dest);
      } catch { rollbackOk = false; }
    }
    const msg = err?.message || String(err);
    throw new Error((rollbackOk ? '安装失败，已回滚到上一版：' : '安装失败，回滚未完全成功：') + msg);
  } finally {
    try { fs.rmSync(txRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * 安装已暂存的工具：先校验暂存目录，再备份当前有效用户版到 previous，最后原子替换用户目录。
 * 返回 { ok, version, previousVersion, reason }。
 */
export function installStagedTool(tool, {
  stageDir, licenseStageDir = '', installDir, previousRoot = '', licenseDir = '',
  expectedVersion = '', probe = probeToolVersion,
} = {}) {
  try {
    if (!installDir) return { ok: false, reason: '缺少安装目录' };
    const staged = validateToolDirectory(tool, stageDir, { expectedVersion, probe });
    if (!staged.ok) return { ok: false, reason: '暂存工具校验失败：' + staged.reason };
    let prev = { ok: false, skipped: true };
    if (previousRoot) prev = backupCurrentToPrevious(tool, { installDir, previousRoot, probe });
    const applied = applyToolFiles(tool, stageDir, installDir, { expectedVersion, probe });
    // 许可文本更新不阻塞工具二进制本身；失败仅忽略（工具可用性优先）
    if (licenseStageDir && licenseDir && fs.existsSync(licenseStageDir)) {
      try { fs.cpSync(licenseStageDir, licenseDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { ok: true, version: applied.version, previousVersion: prev.ok ? prev.version : '' };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

/** 恢复 previous/<tool> 到用户工具目录；返回校验后的结果。 */
export function restorePreviousTool(tool, { previousRoot, installDir, probe = probeToolVersion } = {}) {
  try {
    if (!previousRoot || !installDir) return { ok: false, reason: '缺少回滚目录' };
    const prevDir = path.join(previousRoot, tool);
    const prev = validateToolDirectory(tool, prevDir, { probe });
    if (!prev.ok) return { ok: false, reason: '上一版工具不可用：' + prev.reason };
    const applied = applyToolFiles(tool, prevDir, installDir, { probe });
    return { ok: true, version: applied.version };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

/** 删除用户目录里的当前工具文件（损坏时回退安装包内置版）。 */
export function removeUserToolFiles(tool, installDir) {
  const files = TOOL_FILES[tool];
  if (!files || !installDir) return false;
  let removed = false;
  for (const f of files) {
    try { fs.unlinkSync(path.join(installDir, f)); removed = true; } catch { /* ignore */ }
  }
  return removed;
}
