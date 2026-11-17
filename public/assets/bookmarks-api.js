// 收藏的数据层：/api/bookmarks 的所有请求与展示小工具都收在这里
/** @typedef {import('./types.js').Bookmark} Bookmark */
/** @typedef {import('./types.js').BookmarkList} BookmarkList */

import { getJSON, postJSON, requestJSON } from './common.js';

export const DEFAULT_GROUP = '未分组';

/** @returns {Promise<BookmarkList>} */
export async function loadBookmarks() {
  const data = await getJSON('/api/bookmarks');
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    groups: Array.isArray(data?.groups) ? data.groups : [],
    count: Number(data?.count ?? 0),
  };
}

/**
 * @param {{ url: string, title?: string, group?: string, tags?: string[], note?: string, meta?: boolean }} input
 * @returns {Promise<{ ok: boolean, item: Bookmark, deduped: boolean, groups: BookmarkList['groups'] }>}
 */
export function addBookmark(input) {
  return postJSON('/api/bookmarks', input);
}

/**
 * @param {string} id
 * @param {{ title?: string, group?: string, tags?: string[], note?: string }} patch
 */
export function updateBookmark(id, patch) {
  return requestJSON(`/api/bookmarks/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

/** @param {string} id */
export function removeBookmark(id) {
  return requestJSON(`/api/bookmarks/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** @param {string[]} ids */
export function reorderBookmarks(ids) {
  return postJSON('/api/bookmarks/reorder', { ids });
}

/** @param {string} id */
export function touchBookmark(id) {
  return requestJSON(`/api/bookmarks/${encodeURIComponent(id)}/touch`, { method: 'POST' });
}

/**
 * @param {string} url
 * @returns {Promise<{ preview: { url: string, host: string, title: string, icon: string|null } }>}
 */
export function previewBookmark(url) {
  return postJSON('/api/bookmarks/preview', { url });
}

/**
 * @param {string} html 浏览器导出的书签 HTML 原文
 * @returns {Promise<{ added: number, total: number, items: Bookmark[], groups: BookmarkList['groups'] }>}
 */
export function importBookmarks(html) {
  return postJSON('/api/bookmarks/import', { html });
}

/** 图标统一走服务端缓存，抓不到时前端退回首字母 */
/** @param {Bookmark} item */
export function faviconURL(item) {
  return `/api/favicon?url=${encodeURIComponent(item.url)}`;
}

/** @param {string} url */
export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return String(url ?? '');
  }
}

/** @param {string} title */
export function letterOf(title) {
  const first = [...String(title ?? '').trim()][0] ?? '?';
  return /[\u4e00-\u9fa5]/.test(first) ? first : first.toUpperCase();
}

/** 由域名稳定派生色相：同一个站在任何页面都是同一个颜色 */
/** @param {string} str */
export function hueOf(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) % 360;
  return hash;
}

/** @param {number} ms 毫秒时间戳 */
export function ago(ms) {
  if (!ms) return '从未打开';
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day === 1) return '昨天';
  if (day < 30) return `${day} 天前`;
  return `${Math.round(day / 30)} 个月前`;
}

/** 收藏卡片的图标标记：字母兜底永远在，图片加载成功才盖上去 */
/** @param {Bookmark} item @param {string} [extraClass] */
export function glyphHTML(item, extraClass = '') {
  const hue = hueOf(hostOf(item.url));
  const letter = letterOf(item.title);
  return `<span class="bm-glyph ${extraClass}" style="--h:${hue}" data-letter="${letter}">
    <img src="${faviconURL(item)}" alt="" loading="lazy" decoding="async">
  </span>`;
}
