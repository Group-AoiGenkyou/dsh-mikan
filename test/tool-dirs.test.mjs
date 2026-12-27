import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareToolVersions, decideToolSources, syncActiveTools } from '../desktop/tool-dirs.js';

test('tool-dirs：版本比较（ffmpeg 9.1 / mkvtoolnix v104.0）', () => {
  assert.equal(compareToolVersions('104.0', '98.0'), 1);
  assert.equal(compareToolVersions('v104.0', '104.0'), 0);
  assert.equal(compareToolVersions('9.1', '9.2'), -1);
  assert.equal(compareToolVersions('', '9.1'), -1);
});

function mk(base, dir, names) {
  const d = path.join(base, dir);
  fs.mkdirSync(d, { recursive: true });
  for (const n of names) fs.writeFileSync(path.join(d, n), n, 'utf8');
  return d;
}

test('tool-dirs：损坏/缺失的用户版探测失败时回退到安装包内置版', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-tools-'));
  try {
    const base = mk(root, 'base', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const user = mk(root, 'user', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const probe = (p, tool) => {
      if (p.includes('user')) return ''; // 损坏的用户版
      return tool === 'ffmpeg' ? '9.1' : '104.0';
    };
    const d = decideToolSources({ baseDir: base, userDir: user, probe });
    assert.equal(d.ffmpeg.source, 'bundled');
    assert.equal(d.mkvtoolnix.source, 'bundled');
    assert.equal(d.mkvtoolnix.version, '104.0');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-dirs：用户更新更高时选用户版，基础版更高/相等时选内置', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-tools-'));
  try {
    const base = mk(root, 'base', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const user = mk(root, 'user', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const probe = (p) => (p.includes('ffmpeg') ? (p.includes('user') ? '9.2' : '9.1') : (p.includes('user') ? '104.0' : '104.0'));
    let d = decideToolSources({ baseDir: base, userDir: user, probe });
    assert.equal(d.ffmpeg.source, 'user');
    assert.equal(d.mkvtoolnix.source, 'bundled'); // 同版本时用安装包自带
    // 基础版 MKV 新于用户版（模拟 App 升级带新版，用户目录还是旧版）
    const probe2 = (p) => (p.includes('ffmpeg') ? '9.2' : (p.includes('user') ? '104.0' : '105.0'));
    d = decideToolSources({ baseDir: base, userDir: user, probe: probe2 });
    assert.equal(d.mkvtoolnix.source, 'bundled');
    assert.equal(d.mkvtoolnix.version, '105.0');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-dirs：缺少成对文件时忽略不完整的用户版 MKV，缺基础版时用用户版', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-tools-'));
  try {
    const base = mk(root, 'base', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const user = mk(root, 'user', ['ffmpeg.exe', 'mkvmerge.exe']); // 缺 mkvpropedit
    const probe = (p) => (p.includes('ffmpeg') ? (p.includes('user') ? '9.2' : '9.1') : '104.0');
    let d = decideToolSources({ baseDir: base, userDir: user, probe });
    assert.equal(d.ffmpeg.source, 'user');
    assert.equal(d.mkvtoolnix.source, 'bundled');
    // 用户版补齐后，无基础目录时选用户版
    fs.writeFileSync(path.join(user, 'mkvpropedit.exe'), 'x', 'utf8');
    d = decideToolSources({ baseDir: '', userDir: user, probe });
    assert.equal(d.ffmpeg.source, 'user');
    assert.equal(d.mkvtoolnix.source, 'user');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tool-dirs：syncActiveTools 把选中的版本同步到 active 并记录状态；基础版升级后自动切换', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-tools-'));
  try {
    const base = mk(root, 'base', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const user = mk(root, 'user', ['ffmpeg.exe', 'mkvmerge.exe', 'mkvpropedit.exe']);
    const active = path.join(root, 'active');
    const stateFile = path.join(root, 'state.json');
    const probe = (p) => (p.includes('ffmpeg') ? (p.includes('user') ? '9.2' : '9.1') : (p.includes('user') ? '104.0' : '98.0'));
    const r = syncActiveTools({ baseDir: base, userDir: user, activeDir: active, stateFile, probe });
    assert.equal(r.state.ffmpeg.source, 'user');
    assert.equal(r.state.mkvtoolnix.source, 'user');
    assert.equal(fs.readFileSync(path.join(active, 'ffmpeg.exe'), 'utf8'), 'ffmpeg.exe');
    assert.ok(fs.existsSync(path.join(active, 'mkvpropedit.exe')));
    // 模拟 App 升级：基础版 MKV 升到 105.0（高于用户缓存 104.0），再次同步应切回内置新版
    const probe2 = (p) => (p.includes('ffmpeg') ? (p.includes('user') ? '9.2' : '9.1') : (p.includes('user') ? '104.0' : '105.0'));
    const r2 = syncActiveTools({ baseDir: base, userDir: user, activeDir: active, stateFile, probe: probe2 });
    assert.equal(r2.state.mkvtoolnix.source, 'bundled');
    assert.equal(r2.state.mkvtoolnix.version, '105.0');
    assert.equal(r2.state.ffmpeg.source, 'user');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
