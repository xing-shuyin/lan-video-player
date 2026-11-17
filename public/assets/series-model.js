// 剧集聚合：只在前端做，服务端不需要新接口。
// 规则：有季集号的条目按「片名 + 年份」归为一部剧；电影/剪辑/解析失败的条目保持单卡。
/** @typedef {import('./types.js').Item} Item */

/**
 * FNV-1a 32 位散列 → 8 位十六进制，用于 /series/:key 的短 URL
 * @param {string} value
 */
export function hashKey(value) {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * 剧集分组键；返回空字符串表示"这不是剧集"
 * @param {Item|null|undefined} item
 */
export function seriesKeyOf(item) {
  if (!item || item.source === 'clip' || item.episode == null) return '';
  const title = String(item.title ?? '').trim();
  if (title.length < 2) return '';
  return hashKey(`${title.toLowerCase()}|${item.year ?? ''}`);
}

/** @param {Item} a @param {Item} b */
export function compareEpisodes(a, b) {
  const sa = a.season ?? 0;
  const sb = b.season ?? 0;
  if (sa !== sb) return sa - sb;
  const ea = a.episode ?? 0;
  const eb = b.episode ?? 0;
  if (ea !== eb) return ea - eb;
  return String(a.rel ?? a.name ?? '').localeCompare(String(b.rel ?? b.name ?? ''));
}

/**
 * @typedef {object} SeriesGroup
 * @property {string} key
 * @property {string} title
 * @property {number|null} year
 * @property {Item[]} items 已按季/集排序
 * @property {number[]} seasons
 * @property {number} count
 * @property {Item} cover
 * @property {number} watched
 */

/**
 * @param {Item[]} items
 * @returns {{ list: SeriesGroup[], map: Map<string, SeriesGroup> }}
 */
export function buildSeries(items) {
  /** @type {Map<string, SeriesGroup>} */
  const map = new Map();
  for (const item of items) {
    const key = seriesKeyOf(item);
    if (!key) continue;
    let group = map.get(key);
    if (!group) {
      group = {
        key,
        title: item.title,
        year: item.year,
        items: [],
        seasons: [],
        count: 0,
        cover: item,
        watched: 0,
      };
      map.set(key, group);
    }
    group.items.push(item);
    // 同剧不同集可能年份为空/有值，优先保留有年份的
    if (group.year == null && item.year != null) group.year = item.year;
  }

  for (const group of map.values()) {
    group.items.sort(compareEpisodes);
    group.count = group.items.length;
    group.cover = group.items[0] ?? group.cover;
    /** @type {Set<number>} */
    const seasons = new Set();
    for (const item of group.items) {
      if (item.progress?.finished) group.watched++;
      seasons.add(item.season ?? 0);
    }
    group.seasons = [...seasons].sort((a, b) => a - b);
  }

  // 按第一部出现的位置保持首页原有顺序
  const list = [...map.values()].sort((a, b) => items.indexOf(a.cover) - items.indexOf(b.cover));
  return { list, map };
}

/**
 * 这部剧最该点开的一集：优先没看完且进度最新的，其次第一集未看的，最后第一集
 * @param {SeriesGroup} group
 * @returns {Item}
 */
export function resumeItem(group) {
  const started = group.items
    .filter((i) => i.progress && !i.progress.finished && i.progress.position > 10)
    .sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0));
  if (started[0]) return started[0];
  const unwatched = group.items.find((i) => !i.progress?.finished);
  return unwatched ?? group.items[0] ?? group.cover;
}

/**
 * 季标签：season 为 null 时显示「未分季」
 * @param {number|null} season
 */
export function seasonLabel(season) {
  if (season == null || season === 0) return '未分季';
  return `第 ${season} 季`;
}
