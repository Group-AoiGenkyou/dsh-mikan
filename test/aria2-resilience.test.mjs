import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localizeEngineFailure, createAria2Manager } from '../desktop/aria2.js';

test('aria2：RPC 超时的英文原始错误转成中文，不再直接展示 The operation was aborted due to timeout', () => {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  assert.equal(localizeEngineFailure(err), 'aria2c 响应超时');
  assert.equal(localizeEngineFailure(new Error('fetch failed')), '无法连接 aria2c 引擎');
  assert.equal(localizeEngineFailure(new Error('aria2c 响应超时')), 'aria2c 响应超时');
});

test('aria2：多个界面同时轮询 listTasks 时合并在途请求，并缓存极短时间', async (t) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bin = path.resolve(here, '..', 'desktop', 'resources', 'bin', 'aria2c.exe');
  if (!fs.existsSync(bin)) { t.skip('当前环境没有 desktop/resources/bin/aria2c.exe'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-aria2-pool-'));
  const mgr = createAria2Manager({ binPath: bin, baseDir: dir, fallbackDir: path.join(dir, 'dl') });
  try {
    await mgr.ensureStarted();
    const [a, b, c, d, e, f] = await Promise.all([
      mgr.listTasks(), mgr.listTasks(), mgr.listTasks(), mgr.listTasks(), mgr.listTasks(), mgr.listTasks(),
    ]);
    assert.ok(Array.isArray(a));
    assert.equal(a, b, '并发调用应共享同一个在途 Promise 的结果');
    assert.equal(a, c); assert.equal(a, d); assert.equal(a, e); assert.equal(a, f);
    const again = await mgr.listTasks();
    assert.equal(again, a, '800ms 内的后续轮询应命中短缓存');
    assert.equal((await mgr.listTasks()).length, 0);
    assert.equal(mgr.getAutoSeed(), false);
    const seedOn = await mgr.setAutoSeed(true);
    assert.equal(seedOn.ok, true);
    assert.equal(seedOn.autoSeed, true);
    assert.equal(mgr.getAutoSeed(), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'aria2-prefs.json'), 'utf8')).autoSeed, true);
    const seedOff = await mgr.setAutoSeed(false);
    assert.equal(seedOff.ok, true);
    assert.equal(seedOff.autoSeed, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'aria2-prefs.json'), 'utf8')).autoSeed, false);
    const log = mgr.getLogInfo();
    assert.equal(log.ok, true);
    assert.ok(log.path.endsWith(path.join('logs', 'app.log')));
    assert.equal(log.exists, true);
    const text = fs.readFileSync(log.path, 'utf8');
    assert.ok(text.includes('aria2c local RPC') || text.includes('rpc ok') || text.includes('engine ready'), '应写入诊断日志');
    assert.ok(text.includes('[aria2]'), '日志应带 aria2 作用域');
    assert.ok(text.includes('auto seed setting changed'), '切换自动做种应写入诊断日志');
    assert.ok(text.includes('auto seed setting saved'), '自动做种设置变更应写入诊断日志');
    assert.ok(!text.includes('rpc-secret'), '诊断日志不应包含 RPC secret');
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
