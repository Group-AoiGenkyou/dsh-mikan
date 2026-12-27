import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMikanSource } from '../core/sources.js';

const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

test('插件端搜索请求按源取上限：蜜柑 1000 条、其他源 100 条（不再固定 limit=60）', () => {
  assert.match(clientSrc, /const maxFetch = source === 'mikan' \? 1000 : 100;/);
  assert.match(clientSrc, /limit: String\(maxFetch\)/);
  assert.ok(!clientSrc.includes("limit: '60'"), '插件端不应再把搜索请求固定为 60 条');
});

test('插件端搜索结果按钮按已获取条数显示「显示更多 / 显示全部」并提示源上限', () => {
  assert.match(clientSrc, /const srcFetched = srcItems\.length;/);
  assert.match(clientSrc, /const srcKnownTotal = Math\.max\(srcFetched, Number\(srcResults && srcResults\.total\) \|\| 0\);/);
  assert.match(clientSrc, /srcFetched > srcShowing/);
  assert.match(clientSrc, /显示更多（已显示 \$\{srcShown\} \/ \$\{srcFetched\}）/);
  assert.match(clientSrc, /显示全部（\$\{srcFetched\}）/);
  assert.match(clientSrc, /当前源最多返回 \$\{srcFetched\} 条/);
});

test('蜜柑 source adapter：limit=1000 原样传给搜索，并保住 1000 条；筛选时 allTotal 等于筛选后总数', async () => {
  const total = 1000;
  const rawItems = Array.from({ length: total }, (_, i) => ({
    hash: String(i).padStart(40, 'a'), title: '测试番剧 - ' + (i + 1), subtitle: i % 2 === 0 ? 'simp' : 'trad',
    publisher: '测试组', episode: String(i + 1), size: '300MB', date: '2026-12-27', url: '/Home/Episode/' + String(i).padStart(40, 'a'),
  }));
  let receivedLimit = 0;
  const source = createMikanSource({
    searchReleases: async (_keyword, limit) => {
      receivedLimit = limit;
      return { items: rawItems, total: rawItems.length, series: [], seriesTotal: 0 };
    },
    getBase: () => 'https://mikanime.test',
  });
  const all = await source.search({ keyword: '测试', limit: 1000 });
  assert.equal(receivedLimit, 1000);
  assert.equal(all.ok, true);
  assert.equal(all.items.length, 1000);
  assert.equal(all.total, 1000);
  assert.equal(all.allTotal, 1000);

  const simp = await source.search({ keyword: '测试', limit: 1000, filters: { subtitle: 'simp' } });
  assert.equal(simp.ok, true);
  assert.equal(simp.items.length, 500);
  assert.equal(simp.total, 500);
  assert.equal(simp.allTotal, 500, '筛选后 allTotal 应等于筛选后总数，不能保留原始的 1000');
});
