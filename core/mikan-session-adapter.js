/**
 * Mikan authenticated adapter (beta4).
 *
 * Implements the same public methods as the guest-safe adapter plus the
 * session-dependent data used for "我的番组" → weekly-table sync.
 * The raw RSS token is never returned by the adapter API.
 */
import {
  parseEpisodeUpdateRows,
  parseExpandBangumi,
  parseMyBangumiPage,
  parseRss,
} from '../lib/mikan.js';
import { PUBLIC_MIKAN_CAPABILITIES } from './mikan-adapter.js';

export function createSessionMikanAdapter({ session, publicAdapter }) {
  if (!session || typeof session.get !== 'function') throw new TypeError('createSessionMikanAdapter 需要已登录的 session');
  if (!publicAdapter) throw new TypeError('createSessionMikanAdapter 需要 publicAdapter');

  const capabilities = {
    ...PUBLIC_MIKAN_CAPABILITIES,
    login: true,
    personalization: true,
    myBangumi: true,
    updates: true,
    rssMyBangumi: true,
    weeklySync: true,
  };

  async function myBangumiPage() {
    return parseMyBangumiPage(await session.get('/Home/MyBangumi'));
  }

  const adapter = {
    id: 'mikan-session',
    mode: 'session',
    auth: 'session',
    capabilities,
    endpoints: Object.freeze({
      search: '/Home/Search?searchstr={keyword}',
      seasonFlow: '/Home/BangumiCoverFlowByDayOfWeek?year={year}&seasonStr={season}',
      bangumi: '/Home/Bangumi/{id}',
      subgroups: '/Home/ExpandBangumi?bangumiId={id}&showSubscribed=true',
      episodes: '/Home/ExpandEpisodeTable?bangumiId={id}&subtitleGroupId={subgroupId}&take={take}',
      rssClassic: '/RSS/Classic',
      rssBangumi: '/RSS/Bangumi?bangumiId={id}',
      myBangumi: '/Home/MyBangumi',
      personalCoverFlow: '/Home/BangumiCoverFlow?year={year}&seasonStr={season}',
      episodeUpdates: '/Home/EpisodeUpdateRows?predate={predate}&enddate={enddate}&maximumitems={maximumItems}',
      rssMyBangumi: '/RSS/MyBangumi?token={private-token}',
    }),
    supports(name) {
      if (name === 'rssMyBangumi') return typeof this.rssMyBangumi === 'function' && capabilities.rssMyBangumi === true;
      if (name === 'login' || name === 'personalization' || name === 'weeklySync') return capabilities[name] === true;
      return Boolean(this[name]) && capabilities[name] === true;
    },
    getInfo() {
      return { id: this.id, mode: this.mode, auth: this.auth, capabilities, endpoints: this.endpoints };
    },

    /** Public methods delegate to the guest-safe adapter. */
    searchPage: (...args) => publicAdapter.searchPage(...args),
    seasonFlow: (...args) => publicAdapter.seasonFlow(...args),
    bangumi: (...args) => publicAdapter.bangumi(...args),
    episodes: (...args) => publicAdapter.episodes(...args),
    rssClassic: () => publicAdapter.rssClassic(),
    rssBangumi: (...args) => publicAdapter.rssBangumi(...args),

    /** Authenticated ExpandBangumi; only subscribed flags are meaningful here. */
    async subgroups(bangumiId) {
      const id = String(bangumiId === undefined || bangumiId === null ? '' : bangumiId).trim();
      if (!id) throw new Error('缺少番剧 ID');
      const html = await session.get(`/Home/ExpandBangumi?bangumiId=${encodeURIComponent(id)}&showSubscribed=true`);
      return parseExpandBangumi(html).subgroups;
    },

    /** Logged-in user's current "我的番组" page (current season cards). */
    async myBangumi() {
      const page = await myBangumiPage();
      return {
        season: page.season,
        seasonLabel: page.seasonLabel,
        bangumi: page.bangumi,
      };
    },

    /** Personalized season cover flow (logged-in only; guests get empty placeholder). */
    async personalCoverFlow(year, season) {
      const y = String(year || '').trim();
      const s = String(season || '').trim();
      const page = parseMyBangumiPage(await session.get(
        `/Home/BangumiCoverFlow?year=${encodeURIComponent(y)}&seasonStr=${encodeURIComponent(s)}`,
      ));
      return {
        season: page.season || `${y}${s}`,
        seasonLabel: page.seasonLabel || `${y} ${s}季番组`.trim(),
        bangumi: page.bangumi,
      };
    },

    /** Session-filtered episode updates (new releases for the user's subscriptions). */
    async episodeUpdates({ predate = 1, enddate = 1, maximumItems = 10 } = {}) {
      const p = Number.isFinite(Number(predate)) ? Math.trunc(Number(predate)) : 1;
      const e = Number.isFinite(Number(enddate)) ? Math.trunc(Number(enddate)) : 1;
      const m = Math.max(1, Math.min(50, Math.floor(Number(maximumItems) || 10)));
      return parseEpisodeUpdateRows(await session.get(
        `/Home/EpisodeUpdateRows?predate=${p}&enddate=${e}&maximumitems=${m}`,
      ));
    },

    /** Private MyBangumi RSS; extracts the token from the logged-in page in memory only. */
    async rssMyBangumi() {
      const token = (await myBangumiPage()).rssToken;
      if (!token) throw new Error('未找到蜜柑私人 RSS token（请先在蜜柑订阅番组后重试）');
      // The token printed in the page is already URL-safe; encoding it again
      // double-encodes '%' sequences and Mikan returns an empty feed.
      if (!/^[A-Za-z0-9._~%+/=-]+$/.test(token)) throw new Error('蜜柑私人 RSS token 格式异常');
      return parseRss(await session.get('/RSS/MyBangumi?token=' + token));
    },
  };
  return adapter;
}
