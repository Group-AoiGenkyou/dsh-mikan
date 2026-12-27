import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDiagLog } from '../desktop/diag-log.js';

test('diag-log：统一 app.log 写入、作用域/行内数据单行化并清理 ANSI', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-diag-'));
  try {
    const log = createDiagLog({ baseDir: dir });
    log.info('main', 'hello\nworld', { a: 1 });
    log.warn('aria2', '\x1b[31mslow\x1b[0m', { ms: 1200 });
    const info = log.getInfo();
    assert.equal(info.ok, true);
    assert.equal(info.exists, true);
    assert.ok(info.path.endsWith(path.join('logs', 'app.log')));
    const lines = fs.readFileSync(info.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /Z \[INFO\] \[main\] hello world \{"a":1\}$/);
    assert.match(lines[1], /Z \[WARN\] \[aria2\] slow \{"ms":1200\}$/);
    assert.ok(!lines[1].includes('\x1b'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('diag-log：超过大小上限轮转为 .1 文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-diag-'));
  try {
    const log = createDiagLog({ baseDir: dir, maxBytes: 300 });
    for (let i = 0; i < 10; i++) log.info('main', 'line ' + i, { payload: 'x'.repeat(80) });
    assert.ok(fs.existsSync(log.file));
    assert.ok(fs.existsSync(log.file + '.1'), '应生成轮转文件 app.log.1');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
