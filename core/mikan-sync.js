/**
 * One-way, non-destructive sync: Mikan "我的番组" → local weekly table.
 *
 * - Adds missing bangumi/subgroups and refreshes weekday/season metadata.
 * - Never removes local subscriptions, never lowers lastSeen, and preserves
 *   local silent status / aliases / progress.
 * - Newly added groups are seeded from that group's newest RSS episode so a
 *   first sync does not report the whole backlog as "new".
 */
import { normWeekday } from './util.js';

function maxEpisode(items) {
  return (items || []).reduce((m, r) => Math.max(m, Number(r && r.episode) || 0), 0);
}

export async function syncMyBangumi({ adapter, publicAdapter, store, logger }) {
  if (!adapter || typeof adapter.myBangumi !== 'function') throw new Error('蜜柑会话适配器不可用');
  if (!publicAdapter || typeof publicAdapter.bangumi !== 'function') throw new Error('蜜柑公开适配器不可用');
  const mine = await adapter.myBangumi();
  const cards = Array.isArray(mine.bangumi) ? mine.bangumi : [];
  const existing = await store.listSubscriptions();
  const results = [];
  const warnings = [];
  let addedSubscriptions = 0;
  let mergedSubscriptions = 0;
  let addedGroups = 0;
  let mergedGroups = 0;

  for (const card of cards) {
    const bangumiId = String(card.bangumiId || '').trim();
    if (!bangumiId) continue;
    let info = null;
    try { info = await publicAdapter.bangumi(bangumiId); }
    catch { /* weekday/title are optional metadata; keep syncing */ }

    let allSubgroups = [];
    try { allSubgroups = await adapter.subgroups(bangumiId); }
    catch (err) {
      if (/登录|登录已失效|未登录/.test(String(err && err.message ? err.message : err))) throw err;
      warnings.push({ bangumiId, reason: '字幕组读取失败' });
      continue;
    }
    let subscribed = (allSubgroups || []).filter((g) => g && g.subscribed);
    const title = String(card.title || (info && info.title) || bangumiId).trim();
    const weekday = normWeekday((info && info.weekday) || '') || String((info && info.weekday) || '').trim();
    const season = String(mine.season || '').trim();
    const before = existing.find((s) => (s.bangumiId && String(s.bangumiId) === bangumiId) || (s.title && s.title === title));
    const isNewSub = !before;

    // Mikan can represent a whole-bangumi subscription without a specific
    // subtitle group. Existing local groups already provide update coverage.
    if (subscribed.length === 0) {
      if (before && Array.isArray(before.subgroups) && before.subgroups.length > 0) {
        const patch = {};
        if (weekday) patch.weekday = weekday;
        if (season && !before.season) patch.season = season;
        if (Object.keys(patch).length > 0) await store.updateSubscription(before.id, patch);
        mergedSubscriptions += 1;
        mergedGroups += before.subgroups.length;
        results.push({ bangumiId, title, weekday: weekday || before.weekday || '', groups: before.subgroups.map((g) => g.name) });
        continue;
      }
      subscribed = [{ subgroupId: '', name: '全部字幕组', subscribed: true }];
    }

    let peak = 0;
    try { peak = maxEpisode(await publicAdapter.rssBangumi(bangumiId)); }
    catch { /* peak is reference only */ }

    let lastSub = null;
    let cardAddedGroups = 0;
    let cardMergedGroups = 0;
    const syncedGroups = [];
    for (const group of subscribed) {
      const subgroupId = String(group.subgroupId || '').trim();
      const name = String(group.name || (subgroupId ? subgroupId : '全部字幕组')).trim();
      const had = Boolean(before && Array.isArray(before.subgroups)
        && before.subgroups.some((g) => (subgroupId && String(g.subgroupId) === subgroupId) || (!subgroupId && !g.subgroupId) || (g.name && g.name === name)));
      let lastSeen;
      if (!had) {
        try { lastSeen = maxEpisode(await publicAdapter.rssBangumi(bangumiId, subgroupId)); }
        catch { lastSeen = 0; }
      }
      const sub = await store.upsertSubgroup({
        bangumiId,
        title,
        season,
        weekday,
        subgroupId,
        name,
        ...(had ? {} : { lastSeen }),
        ...(peak > 0 ? { peakEpisode: peak } : {}),
      });
      lastSub = sub;
      syncedGroups.push({ subgroupId, name, lastSeen: had ? undefined : lastSeen });
      if (had) cardMergedGroups += 1; else cardAddedGroups += 1;
    }
    if (lastSub) {
      if (isNewSub) addedSubscriptions += 1; else mergedSubscriptions += 1;
      addedGroups += cardAddedGroups;
      mergedGroups += cardMergedGroups;
      results.push({
        bangumiId,
        title,
        weekday,
        groups: syncedGroups.map((g) => g.name),
      });
    }
  }

  const summary = {
    ok: true,
    season: mine.season || '',
    seasonLabel: mine.seasonLabel || '',
    total: cards.length,
    synced: results.length,
    addedSubscriptions,
    mergedSubscriptions,
    addedGroups,
    mergedGroups,
    warnings,
    items: results,
  };
  try { logger?.info?.('[dsh-mikan] Mikan MyBangumi sync', { total: cards.length, synced: results.length, addedSubscriptions, addedGroups, mergedGroups }); } catch { /* ignore */ }
  return summary;
}
