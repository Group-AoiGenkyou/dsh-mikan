import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMyBangumiPage, parseEpisodeUpdateRows, parseExpandBangumi } from '../lib/mikan.js';
import { createMikanSession, extractMikanAntiForgeryToken } from '../lib/mikan-session.js';
import { createSessionMikanAdapter } from '../core/mikan-session-adapter.js';
import { syncMyBangumi } from '../core/mikan-sync.js';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);

function myBangumiHtml({ token = 'private-token%2B123' } = {}) {
  return `<div class="sk-col date-text">2026 秋季番组 <span class="caret"></span></div>
  <div class="sk-bangumi"><div class="mine an-box"><ul class="list-inline an-ul">
    <li>
      <span class="js-expand_bangumi b-lazy" data-bangumiid="3883" data-showsubscribed="true"></span>
      <div class="num-node text-center">2</div>
      <div class="an-info"><div class="an-info-group">
        <div class="date-text">2026/12/27 更新</div>
        <a href="/Home/Bangumi/3883" class="an-text" title="&#x540D;&#x4FA6;&#x63A2;&#x5149;&#x4E4B;&#x7F8E;&#x5C11;&#x5973;">标题</a>
      </div></div>
    </li>
    <li>
      <span class="js-expand_bangumi b-lazy" data-bangumiid="3883"></span>
      <a href="/Home/Bangumi/3883" class="an-text" title="重复卡片">重复</a>
    </li>
    <li>
      <span class="js-expand_bangumi b-lazy" data-bangumiid="4078" data-showsubscribed="true"></span>
      <div class="an-info"><div class="an-info-group">
        <div class="date-text">2026/12/26 更新</div>
        <a title="第二个番组" class="an-text" href="/Home/Bangumi/4078">第二个</a>
      </div></div>
    </li>
    <li><a href="/Account/Login">登录</a></li>
  </ul></div></div>
  <a class="my-rss" href="/RSS/MyBangumi?token=${token}">RSS</a>`;
}

function updateRowsHtml() {
  return `<div id="an-list-res">
    <div class="row js-episodeupdate-row" data-itemindex="0">
      <div class="my-rss-item">
        <div class="sk-col rss-name">
          <div><a href="/Home/Bangumi/3883#6" class="w-other-h">&#x540D;&#x4FA6;&#x63A2;&#x5149;&#x4E4B;&#x7F8E;&#x5C11;&#x5973;</a></div>
          <a href="/Download/20261227/a.torrent" class="w-other-c rss-episode-name">[雪飘工作室][标题][1080p][47][简繁日外挂]<span>[592.5MB]</span></a>
          <a data-clipboard-text="magnet:?xt=urn:btih:${H1}&amp;tr=x" class="js-magnet magnet-link rss-episode-name">[复制磁连]</a>
          <div class="sk-col pull-right publish-date">2026/12/27 11:42</div>
        </div>
      </div>
    </div>
    <div class="row js-episodeupdate-row" data-itemindex="1">
      <div class="my-rss-item">
        <div class="sk-col rss-name">
          <div><a href="/Home/Bangumi/4078#1" class="w-other-h">第二个番组</a></div>
          <a href="/Download/20261226/b.torrent" class="w-other-c rss-episode-name">[ANi] 第二个番组 - 01 [1080P]<span>[1.1GB]</span></a>
          <a href="/Home/Episode/${H2}" class="w-other-c rss-episode-name">[资源简介]</a>
          <div class="sk-col pull-right publish-date">2026/12/26 10:00</div>
        </div>
      </div>
    </div>
  </div>`;
}

function expandHtml() {
  return `<ul>
    <li class="js-expand_bangumi-subgroup js-subscribed" data-bangumisubgroupindex="0">
      <div class="sk-col tag-res-name" title="&#x96EA;&#x98D8;&#x5DE5;&#x4F5C;&#x5BA4;">雪飘</div>
      <button data-subtitlegroupid="615">x</button>
    </li>
    <li class="js-expand_bangumi-subgroup" data-bangumisubgroupindex="1">
      <div class="sk-col tag-res-name" title="ANi">ANi</div>
      <button data-subtitlegroupid="583">x</button>
    </li>
  </ul>`;
}

function rssXml(hash, title) {
  return `<rss version="2.0"><channel><title>Mikan Project - 我的番组</title><item>
    <title>[ANi] ${title} [1080P][CHS]</title>
    <link>https://mikanani.me/Home/Episode/${hash}</link>
    <enclosure url="https://mikanani.me/Download/${hash}.torrent" length="123456" type="application/x-bittorrent" />
    <contentLength>123456</contentLength><pubDate>Thu, 01 Oct 2026 12:00:00 +0800</pubDate>
  </item></channel></rss>`;
}

test('parseMyBangumiPage：解析当前季订阅卡片、季节与私人 RSS token（去重）', () => {
  const page = parseMyBangumiPage(myBangumiHtml());
  assert.equal(page.season, '2026秋');
  assert.equal(page.seasonLabel, '2026 秋季番组');
  assert.equal(page.rssToken, 'private-token%2B123');
  assert.equal(page.bangumi.length, 2);
  assert.deepEqual(page.bangumi.map((b) => b.bangumiId), ['3883', '4078']);
  assert.equal(page.bangumi[0].title, '名侦探光之美少女');
  assert.equal(page.bangumi[0].latestEpisode, 2);
  assert.equal(page.bangumi[0].updatedAt, '2026/12/27 更新');
  assert.equal(page.bangumi[1].title, '第二个番组');
  assert.equal(parseMyBangumiPage('<p>添加订阅吧</p>').bangumi.length, 0);
  assert.equal(parseMyBangumiPage('<div class="sk-col date-text"> 2026 &#x79CB;&#x5B63;&#x756A;&#x7EC4;</div>').season, '2026秋');
});

test('parseEpisodeUpdateRows / parseExpandBangumi：解析登录更新行与 js-subscribed 标记', () => {
  const rows = parseEpisodeUpdateRows(updateRowsHtml());
  assert.equal(rows.length, 2);
  assert.equal(rows[0].bangumiId, '3883');
  assert.equal(rows[0].bangumiTitle, '名侦探光之美少女');
  assert.equal(rows[0].hash, H1);
  assert.equal(rows[0].size, '592.5MB');
  assert.equal(rows[0].publishedAt, '2026/12/27 11:42');
  assert.equal(rows[0].subgroup, '雪飘工作室');
  assert.equal(rows[0].episode, '47');
  assert.ok(!rows[0].title.includes('592.5MB'));
  assert.equal(rows[1].hash, H2);
  assert.equal(rows[1].episode, '1');
  const groups = parseExpandBangumi(expandHtml()).subgroups;
  assert.equal(groups.length, 2);
  assert.equal(groups[0].name, '雪飘工作室');
  assert.equal(groups[0].subscribed, true);
  assert.equal(groups[1].subscribed, false);
});

test('createMikanSession：登录 GET/POST、防伪 token、多 Cookie 跳转与退出/失效检测', async () => {
  const calls = [];
  const htmlLogin = '<form><input name="__RequestVerificationToken" type="hidden" value="token-abc"></form>';
  const htmlMine = '<html><body>欢迎回来！<a href="/Account/Logout">退出</a></body></html>';
  const fakeFetch = async (url, opts) => {
    calls.push(opts);
    if (opts.method === 'POST') {
      assert.ok(opts.headers.Cookie.includes('.AspNetCore.Antiforgery.test=af'));
      assert.ok(String(opts.body).includes('__RequestVerificationToken=token-abc'));
      assert.ok(String(opts.body).includes('UserName=testuser'));
      return {
        status: 302,
        headers: { location: '/Home/MyBangumi', 'set-cookie': ['.AspNetCore.Identity.Application=session-cookie; path=/; httponly'] },
        body: '',
        url,
      };
    }
    if (url.endsWith('/Home/MyBangumi')) {
      assert.ok(opts.headers.Cookie.includes('.AspNetCore.Identity.Application=session-cookie'));
      return { status: 200, headers: {}, body: htmlMine, url };
    }
    return {
      status: 200,
      headers: {
        'set-cookie': [
          '.AspNetCore.Antiforgery.test=af; path=/; httponly',
          '.AspNetCore.Mvc.CookieTempDataProvider=tmp; path=/',
        ],
      },
      body: htmlLogin,
      url,
    };
  };
  const session = createMikanSession({ fetchImpl: fakeFetch, proxy: 'http://127.0.0.1:7890' });
  const result = await session.login('testuser', 'test-pass');
  assert.equal(result.username, 'testuser');
  assert.equal(session.authenticated, true);
  assert.equal(session.username, 'testuser');
  assert.equal(extractMikanAntiForgeryToken(htmlLogin), 'token-abc');
  assert.ok(calls[0].headers.Cookie === undefined);
  assert.equal(calls[0].proxy, 'http://127.0.0.1:7890');
  assert.equal(calls[1].method, 'POST');
  const info = session.getInfo();
  assert.ok(!JSON.stringify(info).includes('cookie'));
  assert.ok(!JSON.stringify(info).includes('test-pass'));
  const body = await session.get('/Home/MyBangumi');
  assert.ok(body.includes('Account/Logout'));
  session.logout();
  assert.equal(session.authenticated, false);
  assert.equal(session.username, '');

  const failSession = createMikanSession({
    fetchImpl: async (url, opts) => opts.method === 'POST'
      ? { status: 200, headers: {}, body: htmlLogin, url }
      : { status: 200, headers: {}, body: htmlLogin, url },
  });
  await assert.rejects(() => failSession.login('testuser', 'bad-secret'), (err) => /登录失败/.test(err.message) && !err.message.includes('bad-secret'));
  assert.equal(failSession.authenticated, false);

  const expiredSession = createMikanSession({
    fetchImpl: async (url) => url.includes('/Home/MyBangumi')
      ? { status: 302, headers: { location: '/Account/Login?ReturnUrl=%2FHome%2FMyBangumi' }, body: '', url }
      : { status: 200, headers: {}, body: htmlLogin, url },
  });
  expiredSession.login = async () => { throw new Error('skip'); };
  await assert.rejects(() => expiredSession.get('/Home/MyBangumi'), /登录已失效/);
  assert.equal(expiredSession.authenticated, false);
});

test('createSessionMikanAdapter：登录态方法、能力与公开委托', async () => {
  const requests = [];
  const session = {
    async get(path) {
      requests.push(path);
      if (path === '/Home/MyBangumi') return myBangumiHtml();
      if (path.startsWith('/Home/ExpandBangumi?')) return expandHtml();
      if (path.startsWith('/Home/BangumiCoverFlow?')) return myBangumiHtml();
      if (path.startsWith('/Home/EpisodeUpdateRows?')) return updateRowsHtml();
      if (path.startsWith('/RSS/MyBangumi?token=')) return rssXml(H1, '测试');
      throw new Error('unexpected ' + path);
    },
  };
  const publicAdapter = {
    searchPage: async () => ({ bangumi: [], resources: ['public-result'] }),
    seasonFlow: async () => ({ groups: [] }),
    bangumi: async () => ({ id: '3883', weekday: '周五' }),
    episodes: async () => [],
    rssClassic: async () => [],
    rssBangumi: async () => [],
  };
  const adapter = createSessionMikanAdapter({ session, publicAdapter });
  assert.equal(adapter.id, 'mikan-session');
  assert.equal(adapter.auth, 'session');
  assert.equal(adapter.capabilities.login, true);
  assert.equal(adapter.capabilities.myBangumi, true);
  assert.equal(adapter.capabilities.updates, true);
  assert.equal(adapter.capabilities.rssMyBangumi, true);
  assert.equal(adapter.capabilities.weeklySync, true);
  assert.equal(adapter.supports('myBangumi'), true);
  assert.equal(adapter.supports('rssMyBangumi'), true);
  assert.equal(adapter.supports('login'), true);
  assert.equal((await adapter.searchPage('x')).resources[0], 'public-result');

  const mine = await adapter.myBangumi();
  assert.equal(mine.season, '2026秋');
  assert.equal(mine.bangumi.length, 2);
  assert.equal('rssToken' in mine, false);
  const groups = await adapter.subgroups('3883');
  assert.equal(groups[0].subscribed, true);
  assert.equal(groups[1].subscribed, false);
  assert.equal((await adapter.personalCoverFlow(2026, '秋')).season, '2026秋');
  const updates = await adapter.episodeUpdates({ predate: 1, enddate: 1, maximumItems: 5 });
  assert.equal(updates.length, 2);
  const rss = await adapter.rssMyBangumi();
  assert.equal(rss.length, 1);
  assert.equal(rss[0].hash, H1);
  assert.ok(requests.includes('/RSS/MyBangumi?token=private-token%2B123'));
  assert.ok(requests.includes('/Home/ExpandBangumi?bangumiId=3883&showSubscribed=true'));
  assert.ok(requests.includes('/Home/EpisodeUpdateRows?predate=1&enddate=1&maximumitems=5'));
  assert.ok(!JSON.stringify(mine).includes('private-token%2B123'));
});

test('syncMyBangumi：只增不删，保留旧进度/静默，新字幕组按最新 RSS 记水位', async () => {
  const upserts = [];
  const updates = [];
  const existing = [{
    id: 'old-3883', bangumiId: '3883', title: '旧标题', weekday: '周五', season: '2026秋', status: 'silent',
    subgroups: [{ subgroupId: 'g-old', name: '旧字幕组', lastSeen: 5 }],
  }];
  const store = {
    async listSubscriptions() { return existing; },
    async upsertSubgroup(input) { upserts.push(input); return { id: 'upserted', ...input }; },
    async updateSubscription(id, patch) { updates.push({ id, patch }); return { id, ...patch }; },
  };
  const adapter = {
    async myBangumi() {
      return {
        season: '2026秋', seasonLabel: '2026 秋季番组',
        bangumi: [
          { bangumiId: '3883', title: '番A' },
          { bangumiId: '4078', title: '番B' },
        ],
      };
    },
    async subgroups(id) {
      if (id === '3883') return [
        { subgroupId: 'g-old', name: '旧字幕组', subscribed: false },
        { subgroupId: 'g-new', name: '新字幕组', subscribed: true },
      ];
      return [
        { subgroupId: 'g-b', name: 'B字幕组', subscribed: true },
        { subgroupId: 'g-no', name: '未订阅', subscribed: false },
      ];
    },
  };
  const publicAdapter = {
    async bangumi(id) {
      return { id, weekday: id === '3883' ? '星期六' : '星期二' };
    },
    async rssBangumi(id, subgroupId) {
      if (id === '3883' && subgroupId === 'g-new') return [{ episode: '7' }, { episode: '6' }];
      if (id === '3883' && !subgroupId) return [{ episode: '15' }];
      if (id === '4078' && subgroupId === 'g-b') return [{ episode: '12' }];
      if (id === '4078' && !subgroupId) return [{ episode: '13' }];
      return [];
    },
  };
  const summary = await syncMyBangumi({ adapter, publicAdapter, store });
  assert.equal(summary.ok, true);
  assert.equal(summary.total, 2);
  assert.equal(summary.synced, 2);
  assert.equal(summary.addedSubscriptions, 1);
  assert.equal(summary.mergedSubscriptions, 1);
  assert.equal(summary.addedGroups, 2);
  assert.equal(summary.mergedGroups, 0);
  assert.equal(upserts.length, 2);
  assert.equal(upserts[0].subgroupId, 'g-new');
  assert.equal(upserts[0].lastSeen, 7);
  assert.equal(upserts[0].weekday, '周六');
  assert.equal(upserts[0].peakEpisode, 15);
  assert.equal(upserts[0].season, '2026秋');
  assert.equal(upserts[1].subgroupId, 'g-b');
  assert.equal(upserts[1].lastSeen, 12);
  assert.equal(upserts[1].weekday, '周二');
  assert.ok(!upserts.some((u) => u.subgroupId === 'g-old' || u.subgroupId === 'g-no'));
  assert.deepEqual(existing[0].subgroups.map((g) => g.subgroupId), ['g-old']);
  assert.equal(existing[0].status, 'silent');
  assert.equal(existing[0].subgroups[0].lastSeen, 5);

  const full = await syncMyBangumi({
    adapter: {
      myBangumi: async () => ({ season: '', seasonLabel: '', bangumi: [{ bangumiId: '4090', title: '整番订阅' }] }),
      subgroups: async () => [],
    },
    publicAdapter: {
      bangumi: async (id) => ({ id, weekday: '星期日' }),
      rssBangumi: async (id) => id === '4090' ? [{ episode: '3' }] : [],
    },
    store: {
      listSubscriptions: async () => [],
      upsertSubgroup: async (input) => { upserts.push(input); return { id: 'full', ...input }; },
      updateSubscription: async () => null,
    },
  });
  assert.equal(full.addedGroups, 1);
  assert.equal(upserts.at(-1).subgroupId, '');
  assert.equal(upserts.at(-1).name, '全部字幕组');
  assert.equal(upserts.at(-1).lastSeen, 3);
  assert.equal(upserts.at(-1).weekday, '周日');
});
