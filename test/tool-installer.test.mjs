import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateToolDirectory, installStagedTool, restorePreviousTool, backupCurrentToPrevious, removeUserToolFiles } from '../desktop/tool-installer.js';

const write = (dir, files) => {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, 'utf8');
};
// 测试用 probe：直接读工具文件的文本内容作为版本
const probe = (exePath) => { try { return fs.readFileSync(exePath, 'utf8').trim(); } catch { return ''; } };
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-install-'));
const mkv = ['mkvmerge.exe', 'mkvpropedit.exe'];

test('tool-installer：暂存缺文件 / 版本不匹配时不改动现有工具', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin');
    const stageDir = path.join(root, 'stage');
    const prevRoot = path.join(root, 'prev');
    write(installDir, { 'ffmpeg.exe': '9.1' });
    write(stageDir, { 'ffmpeg.exe': '9.2' });
    // 目标版本不一致
    const wrong = installStagedTool('ffmpeg', { stageDir, installDir, previousRoot: prevRoot, expectedVersion: '9.3', probe });
    assert.equal(wrong.ok, false);
    assert.equal(fs.readFileSync(path.join(installDir, 'ffmpeg.exe'), 'utf8'), '9.1');
    assert.equal(fs.existsSync(path.join(prevRoot, 'ffmpeg')), false);
    // 暂存目录缺文件
    fs.rmSync(path.join(stageDir, 'ffmpeg.exe'));
    const missing = installStagedTool('ffmpeg', { stageDir, installDir, previousRoot: prevRoot, expectedVersion: '9.2', probe });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /缺少 ffmpeg\.exe/);
    assert.equal(fs.readFileSync(path.join(installDir, 'ffmpeg.exe'), 'utf8'), '9.1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-installer：校验通过才原子切换，保留上一版到 previous，许可随暂存更新', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin');
    const stageDir = path.join(root, 'stage');
    const licStage = path.join(root, 'lic-stage');
    const licDir = path.join(root, 'licenses');
    const prevRoot = path.join(root, 'prev');
    write(installDir, { 'ffmpeg.exe': '9.1' });
    write(stageDir, { 'ffmpeg.exe': '9.2' });
    write(licStage, { 'ffmpeg-LICENSE.txt': 'new license' });
    const r = installStagedTool('ffmpeg', { stageDir, licenseStageDir: licStage, licenseDir: licDir, installDir, previousRoot: prevRoot, expectedVersion: '9.2', probe });
    assert.equal(r.ok, true);
    assert.equal(r.version, '9.2');
    assert.equal(r.previousVersion, '9.1');
    assert.equal(fs.readFileSync(path.join(installDir, 'ffmpeg.exe'), 'utf8'), '9.2');
    assert.equal(fs.readFileSync(path.join(prevRoot, 'ffmpeg', 'ffmpeg.exe'), 'utf8'), '9.1');
    assert.equal(fs.readFileSync(path.join(licDir, 'ffmpeg-LICENSE.txt'), 'utf8'), 'new license');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-installer：MKV 两个 exe 成对校验，任何一个坏了都不切换', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin'); const stageDir = path.join(root, 'stage'); const prevRoot = path.join(root, 'prev');
    write(installDir, { 'mkvmerge.exe': '104.0', 'mkvpropedit.exe': '104.0' });
    write(stageDir, { 'mkvmerge.exe': '105.0', 'mkvpropedit.exe': '104.9' });
    const mismatch = validateToolDirectory('mkvtoolnix', stageDir, { expectedVersion: '105.0', probe });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.reason, /版本不一致/);
    const r = installStagedTool('mkvtoolnix', { stageDir, installDir, previousRoot: prevRoot, expectedVersion: '105.0', probe });
    assert.equal(r.ok, false);
    assert.equal(fs.readFileSync(path.join(installDir, 'mkvmerge.exe'), 'utf8'), '104.0');
    assert.equal(fs.readFileSync(path.join(installDir, 'mkvpropedit.exe'), 'utf8'), '104.0');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-installer：安装后校验失败会恢复替换前文件并保留上一版', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin'); const stageDir = path.join(root, 'stage'); const prevRoot = path.join(root, 'prev');
    write(installDir, { 'ffmpeg.exe': '9.1' });
    write(stageDir, { 'ffmpeg.exe': '9.2' });
    // 暂存校验通过（stageDir 返回 9.2），但新文件进入 installDir 后探测失败 → 触发回滚
    const badProbe = (p) => {
      const c = fs.readFileSync(p, 'utf8').trim();
      if (p.includes(`${path.sep}stage${path.sep}`)) return c;
      if (p.includes(`${path.sep}bin${path.sep}`)) return c === '9.1' ? '9.1' : '';
      return c;
    };
    const r = installStagedTool('ffmpeg', { stageDir, installDir, previousRoot: prevRoot, expectedVersion: '9.2', probe: badProbe });
    assert.equal(r.ok, false);
    assert.match(r.reason, /已回滚/);
    assert.equal(fs.readFileSync(path.join(installDir, 'ffmpeg.exe'), 'utf8'), '9.1');
    assert.equal(fs.readFileSync(path.join(prevRoot, 'ffmpeg', 'ffmpeg.exe'), 'utf8'), '9.1');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-installer：保留的上一版可回滚；损坏的当前工具可删除回退内置', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin'); const stageDir = path.join(root, 'stage'); const prevRoot = path.join(root, 'prev');
    write(installDir, { 'mkvmerge.exe': '104.0', 'mkvpropedit.exe': '104.0' });
    write(stageDir, { 'mkvmerge.exe': '105.0', 'mkvpropedit.exe': '105.0' });
    const r = installStagedTool('mkvtoolnix', { stageDir, installDir, previousRoot: prevRoot, expectedVersion: '105.0', probe });
    assert.equal(r.ok, true);
    assert.equal(fs.readFileSync(path.join(prevRoot, 'mkvtoolnix', 'mkvmerge.exe'), 'utf8'), '104.0');
    // 当前版本损坏 → 恢复到上一版 104.0
    write(installDir, { 'mkvmerge.exe': 'bad', 'mkvpropedit.exe': 'bad' });
    assert.equal(validateToolDirectory('mkvtoolnix', installDir, { expectedVersion: '105.0', probe }).ok, false);
    const restored = restorePreviousTool('mkvtoolnix', { previousRoot: prevRoot, installDir, probe });
    assert.equal(restored.ok, true);
    assert.equal(restored.version, '104.0');
    assert.equal(fs.readFileSync(path.join(installDir, 'mkvmerge.exe'), 'utf8'), '104.0');
    // 删除当前用户工具 → 调用方之后 sync 会选择安装包内置版
    assert.equal(removeUserToolFiles('mkvtoolnix', installDir), true);
    assert.equal(fs.existsSync(path.join(installDir, 'mkvmerge.exe')), false);
    assert.equal(fs.existsSync(path.join(installDir, 'mkvpropedit.exe')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-installer：当前工具无效时不覆盖既有 previous 备份', () => {
  const root = mk();
  try {
    const installDir = path.join(root, 'bin'); const prevRoot = path.join(root, 'prev');
    write(installDir, { 'ffmpeg.exe': '' }); // probe 返回空串（模拟损坏）
    write(path.join(prevRoot, 'ffmpeg'), { 'ffmpeg.exe': '9.0' });
    const b = backupCurrentToPrevious('ffmpeg', { installDir, previousRoot: prevRoot, probe });
    assert.equal(b.ok, false);
    assert.equal(fs.readFileSync(path.join(prevRoot, 'ffmpeg', 'ffmpeg.exe'), 'utf8'), '9.0');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
