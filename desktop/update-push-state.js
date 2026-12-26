/**
 * 0.4.4-beta.4：订阅更新推送去重（已推送水位）。
 *
 * 挂起（暂时挂起）只关闭对话框，不推进订阅水位；下一次自动检查还会扫到同一批挂起更新。
 * 这里按「订阅 + 字幕组」记录已经推送过的最高集数（持久化到桌面端数据目录），
 * 只有最高集数高于已推送水位（或出现新的订阅 / 字幕组）时才允许再次推送。
 */
import fs from 'node:fs';
import path from 'node:path';

export function newestEpisodeOf(update) {
  return (update && Array.isArray(update.episodes) ? update.episodes : []).reduce(
    (max, e) => Math.max(max, Number(e && e.episode) || 0), 0,
  );
}

export function updateGroupKey(update) {
  if (!update) return '';
  const sub = String(update.id || update.title || '').trim();
  const group = String(update.subgroupId || update.subgroupName || '').trim();
  if (!sub && !group) return '';
  return `${sub}|${group}`;
}

/**
 * 过滤出相对已推送水位真正的新更新；返回 { fresh, next }。
 * next 已合并本次 fresh 的已推送水位（不含被抑制的旧挂起项）。
 */
export function filterNewUpdates(updates, pushed = {}) {
  const fresh = [];
  const next = { ...(pushed && typeof pushed === 'object' ? pushed : {}) };
  for (const u of Array.isArray(updates) ? updates : []) {
    const key = updateGroupKey(u);
    if (!key) continue;
    const newest = newestEpisodeOf(u);
    const prev = Number(next[key]) || 0;
    if (newest > prev) {
      fresh.push(u);
      next[key] = newest;
    }
  }
  return { fresh, next };
}

export function loadPushState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const pushed = raw && raw.pushed && typeof raw.pushed === 'object' ? raw.pushed : {};
    const out = {};
    for (const [key, val] of Object.entries(pushed)) {
      const n = Number(val);
      if (n > 0 && Number.isFinite(n)) out[key] = n;
    }
    return out;
  } catch { return {}; }
}

export function savePushState(file, pushed) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, pushed }, null, 2), 'utf8');
    return true;
  } catch { return false; }
}
