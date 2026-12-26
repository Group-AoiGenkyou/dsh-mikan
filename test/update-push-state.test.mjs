import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filterNewUpdates, loadPushState, newestEpisodeOf, savePushState, updateGroupKey } from '../desktop/update-push-state.js';

const u = (id, group, eps) => ({ id, title: 'T' + id, subgroupName: group, episodes: eps.map((episode) => ({ episode })) });

test('update-push-state：挂起水位重复扫到时不重复推送，新集/新字幕组/新订阅才推送', () => {
  const pending = [u('sub1', 'A', [11, 12])];
  const first = filterNewUpdates(pending, {});
  assert.equal(first.fresh.length, 1);
  assert.equal(first.next['sub1|A'], 12);
  // 自动检查再次扫到同一批挂起更新 → 被抑制
  const second = filterNewUpdates(pending, first.next);
  assert.equal(second.fresh.length, 0);
  assert.equal(second.next['sub1|A'], 12);
  // 同一字幕组出现新的一集 → 只推送变化的那条（新水位 13）
  const third = filterNewUpdates([...pending, u('sub1', 'A', [13])], second.next);
  assert.equal(third.fresh.length, 1);
  assert.equal(third.fresh[0].episodes[0].episode, 13);
  assert.equal(third.next['sub1|A'], 13);
  // 另一个字幕组 / 新订阅的更新 → 推送，而旧挂起项不重复
  const fourth = filterNewUpdates([u('sub1', 'A', [11, 12]), u('sub1', 'B', [2]), u('sub2', 'A', [1])], third.next);
  assert.equal(fourth.fresh.length, 2);
  assert.deepEqual(fourth.fresh.map(updateGroupKey).sort(), ['sub1|B', 'sub2|A']);
});

test('update-push-state：水位持久化文件读写（模拟重启后仍去重）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mikan-push-'));
  try {
    const file = path.join(root, 'update-push-state.json');
    const pending = [u('s1', 'g1', [5, 6])];
    const first = filterNewUpdates(pending, loadPushState(file));
    assert.equal(first.fresh.length, 1);
    assert.equal(savePushState(file, first.next), true);
    // 重启后重新加载，不重复推送
    const restarted = filterNewUpdates(pending, loadPushState(file));
    assert.equal(restarted.fresh.length, 0);
    assert.equal(loadPushState(file)['s1|g1'], 6);
    // 文件损坏时安全回退为空水位
    fs.writeFileSync(file, '{broken', 'utf8');
    assert.deepEqual(loadPushState(file), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('update-push-state：newestEpisodeOf 取 episodes 中最大集数', () => {
  assert.equal(newestEpisodeOf({ episodes: [{ episode: 2 }, { episode: 10 }, { episode: 7 }] }), 10);
  assert.equal(newestEpisodeOf({}), 0);
});
