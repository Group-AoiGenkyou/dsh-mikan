/**
 * Mikan adapter layer (beta3: public / guest-safe endpoints only).
 *
 * The legacy Mikan interface remains in lib/mikan.js + core/mikan-api.js.
 * This adapter is the new normalized boundary: beta3 exposes endpoints whose
 * responses are the same for guests and logged-in users. Session-only features
 * (MyBangumi / personalized CoverFlow / ExpandBangumi.showSubscribed /
 * EpisodeUpdateRows / private RSS / weekly-table sync) are intentionally not
 * part of this adapter yet.
 */
import {
  parseBangumiPage,
  parseBangumiWorks,
  parseExpandBangumi,
  parseRss,
  parseSearchPage,
  parseSeasonFlow,
} from '../lib/mikan.js';

export const PUBLIC_MIKAN_CAPABILITIES = Object.freeze({
  searchPage: true,
  seasonFlow: true,
  bangumi: true,
  subgroups: true,
  episodes: true,
  rssClassic: true,
  rssBangumi: true,
  login: false,
  personalization: false,
  myBangumi: false,
  updates: false,
  weeklySync: false,
});

/**
 * @param {{ getClient: () => (Promise<{get:(path:string)=>Promise<string>}>|{get:(path:string)=>Promise<string>}) }} deps
 */
export function createPublicMikanAdapter({ getClient }) {
  if (typeof getClient !== 'function') throw new TypeError('createPublicMikanAdapter 需要 getClient');

  async function getText(pathname) {
    const client = await getClient();
    if (!client || typeof client.get !== 'function') throw new Error('Mikan 客户端不可用');
    return client.get(pathname);
  }

  return {
    id: 'mikan-public',
    mode: 'public',
    auth: 'none',
    capabilities: PUBLIC_MIKAN_CAPABILITIES,
    endpoints: Object.freeze({
      search: '/Home/Search?searchstr={keyword}',
      seasonFlow: '/Home/BangumiCoverFlowByDayOfWeek?year={year}&seasonStr={season}',
      bangumi: '/Home/Bangumi/{id}',
      subgroups: '/Home/ExpandBangumi?bangumiId={id}&showSubscribed=false',
      episodes: '/Home/ExpandEpisodeTable?bangumiId={id}&subtitleGroupId={subgroupId}&take={take}',
      rssClassic: '/RSS/Classic',
      rssBangumi: '/RSS/Bangumi?bangumiId={id}',
    }),
    supports(name) { return Boolean(this[name]) && this.capabilities[name] === true; },

    /** Public search page HTML -> normalized bangumi/resource lists. */
    async searchPage(keyword) {
      const kw = String(keyword === undefined || keyword === null ? '' : keyword).trim();
      if (!kw) return { bangumi: [], resources: [] };
      return parseSearchPage(await getText('/Home/Search?searchstr=' + encodeURIComponent(kw)));
    },

    /** Public season flow (guest == logged in). */
    async seasonFlow(year, season) {
      const y = String(year || '').trim();
      const s = String(season || '').trim();
      return parseSeasonFlow(await getText(`/Home/BangumiCoverFlowByDayOfWeek?year=${encodeURIComponent(y)}&seasonStr=${encodeURIComponent(s)}`));
    },

    /** Public bangumi detail page (title / weekday / start date / subgroups). */
    async bangumi(bangumiId) {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      if (!id) throw new Error('缺少番剧 ID');
      return parseBangumiPage(await getText(`/Home/Bangumi/${encodeURIComponent(id)}`), id);
    },

    /** Public subgroup fragment; never requests showSubscribed=true. */
    async subgroups(bangumiId) {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      if (!id) throw new Error('缺少番剧 ID');
      return (parseExpandBangumi(await getText(`/Home/ExpandBangumi?bangumiId=${encodeURIComponent(id)}&showSubscribed=false`))).subgroups;
    },

    /** Public complete episode table for one subgroup (take capped at 1000). */
    async episodes(bangumiId, subgroupId, { take = 1000 } = {}) {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      const sg = String(subgroupId === undefined || subgroupId === null ? '' : subgroupId).trim();
      if (!id || !sg) throw new Error('缺少番剧或字幕组 ID');
      const n = Math.max(1, Math.min(1000, Math.floor(Number(take) || 1000)));
      return parseBangumiWorks(await getText(`/Home/ExpandEpisodeTable?bangumiId=${encodeURIComponent(id)}&subtitleGroupId=${encodeURIComponent(sg)}&take=${n}`));
    },

    /** Public latest release RSS (Classic, up to 100 items). */
    async rssClassic() {
      return parseRss(await getText('/RSS/Classic'));
    },

    /** Public bangumi RSS, optionally filtered by subgroupid. */
    async rssBangumi(bangumiId, subgroupId = '') {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      if (!id) throw new Error('缺少番剧 ID');
      const sg = String(subgroupId === undefined || subgroupId === null ? '' : subgroupId).trim();
      const q = `/RSS/Bangumi?bangumiId=${encodeURIComponent(id)}${sg ? `&subgroupid=${encodeURIComponent(sg)}` : ''}`;
      return parseRss(await getText(q));
    },
  };
}

/**
 * beta3 工具层 switch 的旧版实现：保留迁移前的直接页面/RSS 解析路线。
 * 它不读取登录态；`subgroups` 走旧的番剧详情页，而不是 ExpandBangumi。
 */
export function createLegacyMikanAdapter({ getClient }) {
  if (typeof getClient !== 'function') throw new TypeError('createLegacyMikanAdapter 需要 getClient');
  async function getText(pathname) {
    const client = await getClient();
    if (!client || typeof client.get !== 'function') throw new Error('Mikan 客户端不可用');
    return client.get(pathname);
  }
  async function bangumi(bangumiId) {
    const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
    if (!id) throw new Error('缺少番剧 ID');
    return parseBangumiPage(await getText(`/Home/Bangumi/${encodeURIComponent(id)}`), id);
  }
  return {
    id: 'mikan-legacy',
    mode: 'legacy',
    auth: 'none',
    capabilities: PUBLIC_MIKAN_CAPABILITIES,
    endpoints: Object.freeze({
      search: '/Home/Search?searchstr={keyword}',
      seasonFlow: '/Home/BangumiCoverFlowByDayOfWeek?year={year}&seasonStr={season}',
      bangumi: '/Home/Bangumi/{id}',
      subgroups: '/Home/Bangumi/{id}',
      episodes: '/Home/ExpandEpisodeTable?bangumiId={id}&subtitleGroupId={subgroupId}&take={take}',
      rssClassic: '/RSS/Classic',
      rssBangumi: '/RSS/Bangumi?bangumiId={id}',
    }),
    supports(name) { return Boolean(this[name]) && this.capabilities[name] === true; },
    async searchPage(keyword) {
      const kw = String(keyword === undefined || keyword === null ? '' : keyword).trim();
      if (!kw) return { bangumi: [], resources: [] };
      return parseSearchPage(await getText('/Home/Search?searchstr=' + encodeURIComponent(kw)));
    },
    async seasonFlow(year, season) {
      const y = String(year || '').trim();
      const s = String(season || '').trim();
      return parseSeasonFlow(await getText(`/Home/BangumiCoverFlowByDayOfWeek?year=${encodeURIComponent(y)}&seasonStr=${encodeURIComponent(s)}`));
    },
    bangumi,
    async subgroups(bangumiId) {
      const page = await bangumi(bangumiId);
      return (page.subgroups || []).map((s) => ({ subgroupId: String(s.subgroupId), name: s.name, subscribed: false }));
    },
    async episodes(bangumiId, subgroupId, { take = 1000 } = {}) {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      const sg = String(subgroupId === undefined || subgroupId === null ? '' : subgroupId).trim();
      if (!id || !sg) throw new Error('缺少番剧或字幕组 ID');
      const n = Math.max(1, Math.min(1000, Math.floor(Number(take) || 1000)));
      return parseBangumiWorks(await getText(`/Home/ExpandEpisodeTable?bangumiId=${encodeURIComponent(id)}&subtitleGroupId=${encodeURIComponent(sg)}&take=${n}`));
    },
    async rssClassic() {
      return parseRss(await getText('/RSS/Classic'));
    },
    async rssBangumi(bangumiId, subgroupId = '') {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      if (!id) throw new Error('缺少番剧 ID');
      const sg = String(subgroupId === undefined || subgroupId === null ? '' : subgroupId).trim();
      const q = `/RSS/Bangumi?bangumiId=${encodeURIComponent(id)}${sg ? `&subgroupid=${encodeURIComponent(sg)}` : ''}`;
      return parseRss(await getText(q));
    },
  };
}

/**
 * Runtime switch for the settings selector (`mikanAdapterMode`).
 * Routes each call to the selected adapter; metadata is obtained with getInfo().
 */
export function createSwitchableMikanAdapter({ publicAdapter, legacyAdapter, getMode }) {
  async function active() {
    let mode = 'public';
    try { mode = String(await getMode() || 'public').toLowerCase(); } catch { /* default */ }
    return mode === 'legacy' ? legacyAdapter : publicAdapter;
  }
  const facade = {
    async getMode() { return (await active()).mode; },
    async getInfo() {
      const a = await active();
      return { id: a.id, mode: a.mode, auth: a.auth, capabilities: a.capabilities, endpoints: a.endpoints };
    },
    async supports(name) { return (await active()).supports(name); },
  };
  for (const method of ['searchPage', 'seasonFlow', 'bangumi', 'subgroups', 'episodes', 'rssClassic', 'rssBangumi']) {
    facade[method] = async (...args) => (await active())[method](...args);
  }
  return facade;
}
