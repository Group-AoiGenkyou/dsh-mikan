import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SEARCH_FETCH_MAX, MIKAN_SEARCH_FETCH_MAX, searchFetchMax, clampSearchLimit, searchKnownTotal, initialSearchFetchLimit, createSearchPaging,
  hasMoreSearch, canFetchMoreSearch, searchNextTarget, revealMoreSearch, applySearchResult, searchShownNow,
} from '../desktop/renderer/search-paging.js';

const items = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), title: '结果 ' + i }));

test('search-paging：自定义 10 / 20 条只作为首屏显示数，不再截断后端请求', () => {
  assert.equal(clampSearchLimit(10), 10);
  assert.equal(clampSearchLimit(20), 20);
  assert.equal(clampSearchLimit(0), 20);
  assert.equal(clampSearchLimit(999), SEARCH_FETCH_MAX);
  // 蜜柑搜索页一次最多 1000 条；其他源仍是 100 条
  assert.equal(searchFetchMax('mikan'), MIKAN_SEARCH_FETCH_MAX);
  assert.equal(searchFetchMax('nyaa'), SEARCH_FETCH_MAX);
  assert.equal(initialSearchFetchLimit({ source: 'mikan', withHash: false, initialLimit: 10 }), 1000);
  assert.equal(initialSearchFetchLimit({ source: 'mikan', withHash: false, initialLimit: 20 }), 1000);
  assert.equal(initialSearchFetchLimit({ source: 'nyaa', withHash: false, initialLimit: 20 }), 100);
  assert.equal(initialSearchFetchLimit({ source: 'nyaa', withHash: true, initialLimit: 10 }), 10);
});

test('search-paging：20 条首屏在 25 条结果下显示「显示更多 / 显示全部」，显示全部后按钮消失', () => {
  const s = createSearchPaging({ ok: true, source: 'mikan', items: items(25), total: 25 }, { source: 'mikan', initialLimit: 20, fetchedLimit: 100 });
  assert.equal(searchShownNow(s), 20);
  assert.equal(hasMoreSearch(s), true);
  assert.equal(canFetchMoreSearch(s), false); // 首屏已一次性取到上限 100，25 条都在本地
  assert.equal(revealMoreSearch(s), true);
  assert.equal(searchShownNow(s), 25);
  assert.equal(hasMoreSearch(s), false);
});

test('search-paging：10 条首屏多次显示更多按批展开，直到全部结果', () => {
  const s = createSearchPaging({ ok: true, source: 'dmhy', items: items(34), total: 34 }, { source: 'dmhy', initialLimit: 10, fetchedLimit: 100 });
  assert.equal(searchShownNow(s), 10);
  assert.equal(revealMoreSearch(s), true); assert.equal(searchShownNow(s), 20);
  assert.equal(revealMoreSearch(s), true); assert.equal(searchShownNow(s), 30);
  assert.equal(revealMoreSearch(s), true); assert.equal(searchShownNow(s), 34);
  assert.equal(revealMoreSearch(s), false);
  assert.equal(hasMoreSearch(s), false);
});

test('search-paging：蜜柑首屏取到 1000 条后本地逐步展开，不再卡在 100 条', () => {
  const s = createSearchPaging({ ok: true, source: 'mikan', items: items(1000), total: 1000, allTotal: 1000 }, { source: 'mikan', initialLimit: 20, fetchedLimit: 1000 });
  assert.equal(s.maxLimit, 1000);
  assert.equal(s.fetchedLimit, 1000);
  assert.equal(searchKnownTotal(s.data), 1000);
  assert.equal(searchShownNow(s), 20);
  assert.equal(hasMoreSearch(s), true);
  assert.equal(canFetchMoreSearch(s), false); // 已经取到蜜柑搜索页 1000 条上限，剩下只在本地展开
  applySearchResult(s, s.data, { all: true, targetLimit: 1000 });
  assert.equal(searchShownNow(s), 1000);
  assert.equal(hasMoreSearch(s), false);
});

test('search-paging：非蜜柑普通源保持 100 条源上限，allTotal 大于已获取时提示源最多返回条数', () => {
  const s = createSearchPaging({ ok: true, source: 'nyaa', items: items(100), total: 248 }, { source: 'nyaa', initialLimit: 20, fetchedLimit: 100 });
  assert.equal(s.maxLimit, 100);
  assert.equal(searchKnownTotal(s.data), 248);
  assert.equal(searchShownNow(s), 20);
  assert.equal(hasMoreSearch(s), true); // 本地还有 80 条可展示
  assert.equal(canFetchMoreSearch(s), false); // 已到 nyya RSS 上限 100
  applySearchResult(s, s.data, { all: true, targetLimit: 100 });
  assert.equal(searchShownNow(s), 100);
  assert.equal(hasMoreSearch(s), false);
});

test('search-paging：nyaa 取 hash 首屏只取 10 条；显示更多继续向后端要更多并显示下一批', () => {
  const s = createSearchPaging({ ok: true, source: 'nyaa', items: items(10), total: 50 }, { source: 'nyaa', withHash: true, initialLimit: 10, fetchedLimit: 10 });
  assert.equal(searchShownNow(s), 10);
  assert.equal(hasMoreSearch(s), true);
  assert.equal(canFetchMoreSearch(s), true);
  assert.equal(searchNextTarget(s, false), 20);
  // 模拟后端按 limit=20 返回 20 条带 hash 的结果
  applySearchResult(s, { ok: true, source: 'nyaa', items: items(20), total: 50 }, { all: false, targetLimit: 20 });
  assert.equal(s.fetchedLimit, 20);
  assert.equal(searchShownNow(s), 20);
  assert.equal(hasMoreSearch(s), true);
  // 显示全部：直接要上限 100，并把返回的全部显示
  assert.equal(searchNextTarget(s, true), 100);
  applySearchResult(s, { ok: true, source: 'nyaa', items: items(50), total: 50 }, { all: true, targetLimit: 100 });
  assert.equal(s.fetchedLimit, 100);
  assert.equal(searchShownNow(s), 50);
  assert.equal(hasMoreSearch(s), false);
});

test('search-paging：nyaa 取 hash + 字幕组过滤时，即使 total 看起来已等于已获取数，也允许继续取到上限', () => {
  const s = createSearchPaging({ ok: true, source: 'nyaa', items: items(10), total: 10 }, { source: 'nyaa', withHash: true, initialLimit: 10, fetchedLimit: 10 });
  assert.equal(canFetchMoreSearch(s), true);
  assert.equal(searchNextTarget(s, false), 20);
});
