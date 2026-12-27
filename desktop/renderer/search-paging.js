/**
 * 0.4.5-beta.1（修复）：搜索结果分页状态。
 *
 * 搜索栏的「每次显示」只决定首屏/每次展开显示多少条，不再作为最终结果硬上限：
 * - 蜜柑搜索页一次最多返回 1000 条；蜜柑首屏一次请求到 1000 条上限，本地逐步展开
 * - 其他普通源首屏向后端请求最大可获取量（100），本地逐步展开
 * - nyaa 勾选「取 hash」时逐条详情较慢：首屏只取用户填的条数；点「显示更多 / 显示全部」再按需向后端取更多
 * - 兼容后端返回的 total / allTotal（可能大于已获取条数）；超出源能力时在弹层文案说明
 */
export const SEARCH_FETCH_MAX = 100;
export const MIKAN_SEARCH_FETCH_MAX = 1000;

/** 单源一次可获取的最大条数（蜜柑搜索页 1000 条；其他源 100 条）。 */
export function searchFetchMax(source = '') {
  return String(source) === 'mikan' ? MIKAN_SEARCH_FETCH_MAX : SEARCH_FETCH_MAX;
}

export function clampSearchLimit(value, fallback = 20) {
  const n = Math.floor(Number(value) || fallback);
  return Math.max(1, Math.min(SEARCH_FETCH_MAX, n));
}

/** 已知总条数：items.length / total / allTotal 取最大（mikan 的 total 只等于本次返回数，allTotal 才是源总条数）。 */
export function searchKnownTotal(r) {
  const items = Array.isArray(r && r.items) ? r.items : [];
  let max = items.length;
  for (const key of ['total', 'allTotal']) {
    const n = Number(r && r[key]);
    if (Number.isFinite(n) && n > 0) max = Math.max(max, n);
  }
  return max;
}

/** 初始首屏请求应向后端要多少条。非 nyaa-withHash 一次取到最大可获取量；nyaa-withHash 首屏只取用户条数避免逐条详情过慢。 */
export function initialSearchFetchLimit({ source = '', withHash = false, initialLimit = 20 } = {}) {
  const base = clampSearchLimit(initialLimit, 20);
  if (source === 'nyaa' && withHash) return base;
  return searchFetchMax(source);
}

export function createSearchPaging(result, meta = {}) {
  const items = Array.isArray(result && result.items) ? result.items : [];
  const source = String(meta.source || result?.source || '');
  const initialLimit = clampSearchLimit(meta.initialLimit, 20);
  const maxLimit = searchFetchMax(source);
  const rawFetched = Number(meta.fetchedLimit);
  const fallbackFetched = source === 'nyaa' && meta.withHash ? initialLimit : maxLimit;
  const fetchedLimit = Math.max(1, Math.min(maxLimit, Number.isFinite(rawFetched) && rawFetched > 0 ? Math.floor(rawFetched) : fallbackFetched));
  return {
    initialLimit,
    maxLimit,
    source,
    keyword: String(meta.keyword || result?.query || ''),
    filters: meta.filters && typeof meta.filters === 'object' ? { ...meta.filters } : {},
    withHash: Boolean(meta.withHash),
    fetchedLimit: Math.max(fetchedLimit, Math.min(items.length, maxLimit)),
    showing: Math.min(initialLimit, items.length),
    data: result,
    loading: false,
  };
}

export function searchShownNow(state) {
  const items = Array.isArray(state?.data?.items) ? state.data.items : [];
  return Math.min(Math.max(0, Number(state?.showing) || 0), items.length);
}

/** 还有没有「可显示 / 可继续取」的结果（不依赖 loading；按钮文案由调用方处理加载中）。 */
export function hasMoreSearch(state) {
  if (!state) return false;
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  if ((Number(state.showing) || 0) < items.length) return true;
  if ((Number(state.fetchedLimit) || 0) >= state.maxLimit) return false;
  return Boolean(state.withHash) || searchKnownTotal(state.data) > items.length;
}

/** 是否可以再次向后端请求更多（loading 中不允许并发请求）。 */
export function canFetchMoreSearch(state) {
  if (!state || state.loading) return false;
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  if ((Number(state.fetchedLimit) || 0) >= state.maxLimit) return false;
  return Boolean(state.withHash) || searchKnownTotal(state.data) > items.length;
}

/** 下一次向后端请求的 limit：显示更多按批次递进；显示全部直接到源上限。 */
export function searchNextTarget(state, all = false) {
  if (!state) return SEARCH_FETCH_MAX;
  if (all) return state.maxLimit;
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  const fetchedLimit = Number(state.fetchedLimit) || 0;
  return Math.min(state.maxLimit, Math.max(fetchedLimit + state.initialLimit, items.length + state.initialLimit));
}

/** 本地展开下一批已获取结果；没有更多已获取结果时返回 false。 */
export function revealMoreSearch(state) {
  if (!state) return false;
  const items = Array.isArray(state.data?.items) ? state.data.items : [];
  if ((Number(state.showing) || 0) >= items.length) return false;
  state.showing = Math.min(items.length, Math.max(0, Number(state.showing) || 0) + state.initialLimit);
  return true;
}

/** 应用后端新返回的一页结果：更新已获取上限、已显示条数。 */
export function applySearchResult(state, next, { all = false, targetLimit = null } = {}) {
  if (!state) return state;
  const items = Array.isArray(next && next.items) ? next.items : [];
  const prevShowing = Math.max(0, Number(state.showing) || 0);
  state.data = next;
  const target = Number(targetLimit) || state.fetchedLimit;
  state.fetchedLimit = Math.min(state.maxLimit, Math.max(Number(state.fetchedLimit) || 0, target));
  state.loading = false;
  if (all) state.showing = items.length;
  else state.showing = Math.min(items.length, Math.max(state.initialLimit, prevShowing + state.initialLimit));
  return state;
}
