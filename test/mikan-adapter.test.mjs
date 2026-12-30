import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicMikanAdapter, createLegacyMikanAdapter, createSwitchableMikanAdapter } from '../core/mikan-adapter.js';
import { DEFAULT_CONFIG } from '../lib/constants.js';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const H3 = 'c'.repeat(40);

function makeFixtures() {
  return new Map([
    ['/Home/Search?searchstr=%E6%B5%8B%E8%AF%95%E7%95%AA', `
      <div class="search-page">
        <a href="/Home/Bangumi/4063">测试番</a>
        <table>
          <tr><td>2026-10-01 12:00</td><td>1.2 GB</td><td><a href="/Home/Episode/${H1}">[ANi] 测试番 - 12 [1080P][CHS].mp4</a></td></tr>
          <tr><td>2026-09-01 12:00</td><td>1.1 GB</td><td><a href="/Home/Episode/${H2}">[LoliHouse] 测试番 - 11 [1080P][CHS].mp4</a></td></tr>
        </table>
      </div>
    `],
    ['/Home/BangumiCoverFlowByDayOfWeek?year=2026&seasonStr=%E7%A7%8B', `
      <div class="sk-bangumi" data-dayofweek="1">
        <ul>
          <li><a href="/Home/Bangumi/4063" title="测试番" data-bangumiid="4063">测试番</a><span class="date-text">2026-10-01</span><span class="num-node">12</span><img data-src="/images/cover.jpg"></li>
        </ul>
      </div>
    `],
    ['/Home/Bangumi/4063', `
      <html><head><title>Mikan Project - 测试番</title></head><body>
        <div class="bangumi-poster" style="background-image: url('/images/Bangumi/202610/test.jpg?width=400&height=560&format=webp');"></div>
        <p>放送日期：周五</p><p>总集数：12</p><p>放送开始：2026-10-01</p><p>番组名</p>
        <a href="/Home/PublishGroup/359">ANi</a>
        <a href="/Home/Bangumi/4063?subgroupid=583">订阅</a>
      </body></html>
    `],
    ['/Home/ExpandBangumi?bangumiId=4063&showSubscribed=false', `
      <ul class="res-ul">
        <li class="js-expand_bangumi-subgroup" data-bangumisubgroupindex="0">
          <div class="sk-col tag-res-name" title="&#x7EFF;&#x8336;字幕组">&#x7EFF;&#x8336;字幕组</div>
          <button data-subtitlegroupid="615" data-bangumiid="4063">订阅</button>
        </li>
        <li class="js-expand_bangumi-subgroup" data-bangumisubgroupindex="1">
          <div class="sk-col tag-res-name" title="ANi">ANi</div>
          <button data-subtitlegroupid="583" data-bangumiid="4063">订阅</button>
        </li>
      </ul>
    `],
    ['/Home/ExpandEpisodeTable?bangumiId=4063&subtitleGroupId=583&take=5', `
      <table><tbody>
        <tr><td>1</td><td><a class="magnet-link-wrap" href="/Home/Episode/${H1}">[ANi] 测试番 - 12 [1080P][CHS]</a></td><td>1.2 GB</td></tr>
        <tr><td>2</td><td><a class="magnet-link-wrap" href="/Home/Episode/${H2}">[ANi] 测试番 - 11 [1080P][CHS]</a></td><td>1.1 GB</td></tr>
      </tbody></table>
    `],
    ['/Home/ExpandEpisodeTable?bangumiId=4063&subtitleGroupId=583&take=1000', `
      <table><tbody>
        <tr><td><a class="magnet-link-wrap" href="/Home/Episode/${H1}">[ANi] 测试番 - 12 [1080P][CHS]</a></td><td>1.2 GB</td></tr>
      </tbody></table>
    `],
    ['/RSS/Classic', rssXml(H1, '测试番 - 12')],
    ['/RSS/Bangumi?bangumiId=4063&subgroupid=583', rssXml(H2, '测试番 - 11')],
    ['/RSS/Bangumi?bangumiId=4063', rssXml(H3, '测试番 - 10')],
  ]);
}

function rssXml(hash, title) {
  return `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Mikan Project - 测试</title>
    <item>
      <title>[ANi] ${title} [1080P][CHS].mp4</title>
      <link>https://mikanani.me/Home/Episode/${hash}</link>
      <enclosure url="https://mikanani.me/Download/${hash}.torrent" length="123456" type="application/x-bittorrent" />
      <contentLength>123456</contentLength>
      <pubDate>Thu, 01 Oct 2026 12:00:00 +0800</pubDate>
    </item>
  </channel></rss>`;
}

test('mikan public adapter：只声明公开/游客安全能力，不暴露个人化端点', () => {
  const adapter = createPublicMikanAdapter({ getClient: async () => ({ get: async () => '' }) });
  assert.equal(adapter.id, 'mikan-public');
  assert.equal(adapter.mode, 'public');
  assert.equal(adapter.auth, 'none');
  assert.equal(adapter.capabilities.login, false);
  assert.equal(adapter.capabilities.personalization, false);
  assert.equal(adapter.capabilities.myBangumi, false);
  assert.equal(adapter.capabilities.updates, false);
  assert.equal(adapter.capabilities.weeklySync, false);
  for (const name of ['myBangumi', 'updates', 'publishData', 'rssMyBangumi', 'sync']) assert.equal(typeof adapter[name], 'undefined');
  for (const name of ['searchPage', 'seasonFlow', 'bangumi', 'subgroups', 'episodes', 'rssClassic', 'rssBangumi']) {
    assert.equal(adapter.capabilities[name], true);
    assert.equal(adapter.supports(name), true);
  }
  assert.equal(adapter.supports('login'), false);
  assert.ok(!JSON.stringify(adapter.endpoints).includes('MyBangumi'));
  assert.ok(!JSON.stringify(adapter.endpoints).includes('PublishData'));
  assert.ok(!JSON.stringify(adapter.endpoints).includes('EpisodeUpdateRows'));
  assert.equal(DEFAULT_CONFIG.mikanAdapterMode, 'public');
});

test('mikan public adapter：公开端点参数、解析结果与类型', async () => {
  const fixtures = makeFixtures();
  const calls = [];
  const adapter = createPublicMikanAdapter({
    getClient: async () => ({
      get: async (pathname) => {
        calls.push(pathname);
        if (!fixtures.has(pathname)) throw new Error('unexpected Mikan path: ' + pathname);
        return fixtures.get(pathname);
      },
    }),
  });

  const search = await adapter.searchPage(' 测试番 ');
  assert.equal(calls.at(-1), '/Home/Search?searchstr=%E6%B5%8B%E8%AF%95%E7%95%AA');
  assert.equal(search.resources.length, 2);
  assert.equal(search.resources[0].hash, H1);
  assert.equal(search.resources[0].subgroup, 'ANi');
  assert.equal(search.resources[0].episode, '12');
  assert.equal(search.resources[0].size, '1.2 GB');
  assert.ok(search.bangumi.some((b) => b.id === '4063'));

  const season = await adapter.seasonFlow(2026, '秋');
  assert.equal(calls.at(-1), '/Home/BangumiCoverFlowByDayOfWeek?year=2026&seasonStr=%E7%A7%8B');
  assert.equal(season.groups[0].items[0].id, '4063');
  assert.equal(season.groups[0].items[0].title, '测试番');

  const bangumi = await adapter.bangumi('4063');
  assert.equal(calls.at(-1), '/Home/Bangumi/4063');
  assert.equal(bangumi.title, '测试番');
  assert.equal(bangumi.subgroups[0].subgroupId, '583');
  assert.equal(bangumi.startDate, '2026-10-01');
  assert.equal(bangumi.totalEpisodes, 12);
  assert.equal(bangumi.cover, '/images/Bangumi/202610/test.jpg?width=400&height=560&format=webp');

  const subgroups = await adapter.subgroups('4063');
  assert.equal(calls.at(-1), '/Home/ExpandBangumi?bangumiId=4063&showSubscribed=false');
  assert.deepEqual(subgroups.map((s) => s.subgroupId), ['615', '583']);
  assert.equal(subgroups[0].name, '绿茶字幕组');
  assert.equal(subgroups[0].subscribed, false);

  const episodes = await adapter.episodes('4063', '583', { take: 5 });
  assert.equal(calls.at(-1), '/Home/ExpandEpisodeTable?bangumiId=4063&subtitleGroupId=583&take=5');
  assert.equal(episodes.length, 2);
  assert.equal(episodes[0].hash, H1);
  assert.equal(episodes[0].subgroup, 'ANi');
  assert.equal(episodes[0].episode, '12');
  assert.equal(episodes[0].size, '1.2 GB');

  await adapter.episodes('4063', '583', { take: 99999 });
  assert.equal(calls.at(-1), '/Home/ExpandEpisodeTable?bangumiId=4063&subtitleGroupId=583&take=1000');

  const classic = await adapter.rssClassic();
  assert.equal(calls.at(-1), '/RSS/Classic');
  assert.equal(classic.length, 1);
  assert.equal(classic[0].hash, H1);
  assert.equal(classic[0].torrentUrl, `https://mikanani.me/Download/${H1}.torrent`);

  const rss = await adapter.rssBangumi('4063', '583');
  assert.equal(calls.at(-1), '/RSS/Bangumi?bangumiId=4063&subgroupid=583');
  assert.equal(rss[0].hash, H2);
  const allRss = await adapter.rssBangumi('4063');
  assert.equal(calls.at(-1), '/RSS/Bangumi?bangumiId=4063');
  assert.equal(allRss[0].hash, H3);

  await assert.rejects(() => adapter.episodes('4063', ''), /缺少番剧或字幕组 ID/);
  await assert.rejects(() => adapter.bangumi(''), /缺少番剧 ID/);
});

test('mikan 工具层 switch：public / legacy 走不同旧新路径，输出接口保持一致', async () => {
  const fixtures = makeFixtures();
  const calls = [];
  const client = {
    get: async (pathname) => {
      calls.push(pathname);
      if (!fixtures.has(pathname)) throw new Error('unexpected Mikan path: ' + pathname);
      return fixtures.get(pathname);
    },
  };
  const publicAdapter = createPublicMikanAdapter({ getClient: async () => client });
  const legacyAdapter = createLegacyMikanAdapter({ getClient: async () => client });
  let mode = 'public';
  const facade = createSwitchableMikanAdapter({ publicAdapter, legacyAdapter, getMode: async () => mode });

  const pubInfo = await facade.getInfo();
  assert.equal(pubInfo.id, 'mikan-public');
  assert.equal(pubInfo.mode, 'public');
  assert.equal(await facade.getMode(), 'public');
  const pubSubgroups = await facade.subgroups('4063');
  assert.equal(calls.at(-1), '/Home/ExpandBangumi?bangumiId=4063&showSubscribed=false');
  assert.deepEqual(pubSubgroups.map((s) => s.subgroupId), ['615', '583']);
  const pubEpisodes = await facade.episodes('4063', '583', { take: 5 });
  assert.equal(calls.at(-1), '/Home/ExpandEpisodeTable?bangumiId=4063&subtitleGroupId=583&take=5');
  assert.equal(pubEpisodes[0].hash, H1);

  mode = 'legacy';
  const legInfo = await facade.getInfo();
  assert.equal(legInfo.id, 'mikan-legacy');
  assert.equal(legInfo.mode, 'legacy');
  assert.equal(await facade.getMode(), 'legacy');
  const legSubgroups = await facade.subgroups('4063');
  assert.equal(calls.at(-1), '/Home/Bangumi/4063');
  assert.deepEqual(legSubgroups.map((s) => s.subgroupId), ['583']);
  const legSeason = await facade.seasonFlow(2026, '秋');
  assert.equal(calls.at(-1), '/Home/BangumiCoverFlowByDayOfWeek?year=2026&seasonStr=%E7%A7%8B');
  assert.equal(legSeason.groups[0].items[0].id, '4063');
  const legRss = await facade.rssBangumi('4063', '583');
  assert.equal(calls.at(-1), '/RSS/Bangumi?bangumiId=4063&subgroupid=583');
  assert.equal(legRss[0].hash, H2);
  assert.equal(await facade.supports('login'), false);
  assert.equal(legacyAdapter.capabilities.personalization, false);

  mode = 'not-a-real-mode';
  assert.equal(await facade.getMode(), 'public');
});
