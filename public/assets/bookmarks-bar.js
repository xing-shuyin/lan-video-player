// 方案 B：顶栏下方的收藏条 + ⌘K 命令面板
// 任何带 .topbar 的页面 import 一次即可；收藏夹页面自己不需要这一条，传 { bar: false }
/** @typedef {import('./types.js').Bookmark} Bookmark */

import { esc, icon, toast } from './common.js';
import {
  loadBookmarks, addBookmark, touchBookmark, hostOf, ago, glyphHTML, previewBookmark,
} from './bookmarks-api.js';

const BAR_LIMIT = 8;

/** @type {Bookmark[]} */
let items = [];
/** @type {Bookmark[]} */
let recent = [];
/** @type {Array<{ kind: 'item', item: Bookmark } | { kind: 'url', url: string }>} */
let rows = [];
let active = 0;
let barEl = /** @type {HTMLElement|null} */ (null);
let panel = /** @type {HTMLElement|null} */ (null);
let input = /** @type {HTMLInputElement|null} */ (null);
let listEl = /** @type {HTMLElement|null} */ (null);
let ready = false;

/**
 * @param {{ bar?: boolean }} [opts]
 */
export async function mountBookmarksBar(opts = {}) {
  if (ready) return;
  const data = await loadBookmarks().catch(() => null);
  if (!data) return; // 服务端没这个接口时静默退化，不影响原有页面
  ready = true;
  items = data.items;
  recent = recentOf(items);
  if (opts.bar !== false) renderBar();
  buildPalette();
  document.addEventListener('keydown', onGlobalKey);
}

/** @param {Bookmark[]} list */
function recentOf(list) {
  return list
    .filter((item) => item.lastOpenedAt > 0)
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    .slice(0, 4);
}

// ── 收藏条 ────────────────────────────────────────────────────

function renderBar() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;

  if (!items.length) {
    barEl?.remove();
    barEl = null;
    return;
  }

  if (!barEl) {
    barEl = document.createElement('nav');
    barEl.className = 'bmbar';
    barEl.setAttribute('aria-label', '收藏夹');
    topbar.after(barEl);
    barEl.addEventListener('error', onGlyphError, true);
    barEl.addEventListener('click', (ev) => {
      const target = ev.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-open-palette]')) {
        ev.preventDefault();
        openPalette({ focusAdd: true });
        return;
      }
      const link = target.closest('.bmbar-item');
      const id = link instanceof HTMLElement ? link.dataset.id : '';
      if (!id) return;
      const item = items.find((entry) => entry.id === id);
      if (item) {
        item.lastOpenedAt = Date.now();
        item.opens += 1;
        void touchBookmark(id).catch(() => undefined);
      }
    });
  }

  const shown = items.slice(0, BAR_LIMIT);
  const rest = items.length - shown.length;
  barEl.innerHTML = `
    <span class="bmbar-label">${icon('star', 'icon--sm')}收藏</span>
    <div class="bmbar-track">
      ${shown.map((item) => `
        <a class="bmbar-item" href="${esc(item.url)}" target="_blank" rel="noreferrer noopener"
           data-id="${item.id}" title="${esc(item.title)} · ${esc(hostOf(item.url))}">
          ${glyphHTML(item, 'bm-glyph--xs')}
          <span class="bmbar-name">${esc(item.title)}</span>
        </a>`).join('')}
    </div>
    ${rest > 0 ? `<button class="bmbar-more" type="button" data-open-palette>更多 <span class="tnum">${rest}</span>${icon('chevron-right', 'icon--sm')}</button>` : ''}
    <button class="bmbar-add" type="button" data-open-palette>${icon('plus', 'icon--sm')}收藏网址</button>
    <a class="bmbar-manage" href="/bookmarks" title="整理收藏">管理</a>
  `;
}

/** @param {Event} ev */
function onGlyphError(ev) {
  const el = ev.target;
  if (el instanceof HTMLImageElement && el.closest('.bm-glyph')) el.remove();
}

// ── 命令面板 ──────────────────────────────────────────────────

function buildPalette() {
  panel = document.createElement('div');
  panel.className = 'bmp';
  panel.hidden = true;
  panel.innerHTML = `
    <div class="bmp-scrim" data-close></div>
    <div class="bmp-panel" role="dialog" aria-modal="true" aria-label="搜索收藏">
      <div class="bmp-search">
        ${icon('search')}
        <input id="bmp-q" type="text" placeholder="搜索收藏，或粘贴一个网址…" autocomplete="off" spellcheck="false" aria-label="搜索收藏">
        <kbd>Esc</kbd>
      </div>
      <div class="bmp-list" id="bmp-list" role="listbox" aria-label="收藏结果"></div>
      <div class="bmp-foot">
        <span class="bmp-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
        <span class="bmp-hint"><kbd>↵</kbd> 打开</span>
        <span class="bmp-spacer"></span>
        <span class="bmp-count tnum" id="bmp-count"></span>
      </div>
    </div>`;
  document.body.append(panel);

  input = /** @type {HTMLInputElement} */ (panel.querySelector('#bmp-q'));
  listEl = /** @type {HTMLElement} */ (panel.querySelector('#bmp-list'));
  panel.addEventListener('error', onGlyphError, true);

  panel.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    if (target.closest('[data-close]')) return closePalette();
    const row = target.closest('.bmp-row');
    if (row instanceof HTMLElement) activate(Number(row.dataset.index));
  });

  input.addEventListener('input', () => {
    active = 0;
    renderList();
  });

  panel.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closePalette();
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!rows.length) return;
      active = (active + (ev.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length;
      renderList();
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void activate(active);
    }
  });
}

/** @param {KeyboardEvent} ev */
function onGlobalKey(ev) {
  if ((ev.metaKey || ev.ctrlKey) && (ev.key === 'k' || ev.key === 'K')) {
    ev.preventDefault();
    if (panel?.hidden === false) closePalette();
    else openPalette();
  }
}

/** @param {{ focusAdd?: boolean }} [opts] */
export function openPalette(opts = {}) {
  if (!panel || !input) return;
  panel.hidden = false;
  requestAnimationFrame(() => panel?.classList.add('is-on'));
  input.value = '';
  input.placeholder = opts.focusAdd ? '粘贴网址，回车收进收藏' : '搜索收藏，或粘贴一个网址…';
  active = 0;
  renderList();
  input.focus();
}

function closePalette() {
  if (!panel) return;
  panel.classList.remove('is-on');
  const el = panel;
  window.setTimeout(() => {
    if (!el.classList.contains('is-on')) el.hidden = true;
  }, 180);
  input?.blur();
}

/** @param {string} text */
function looksLikeUrl(text) {
  const value = text.trim();
  if (!value || /\s/.test(value)) return false;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return url.hostname.includes('.');
  } catch {
    return false;
  }
}

/** 子序列匹配：ghb 也能命中 GitHub */
/** @param {string} needle @param {string} haystack */
function fuzzy(needle, haystack) {
  if (!needle) return 1;
  const h = haystack.toLowerCase();
  const i = h.indexOf(needle);
  if (i >= 0) return 100 - i;
  let cursor = 0;
  for (const ch of h) {
    if (ch === needle[cursor]) cursor++;
    if (cursor === needle.length) return 1;
  }
  return 0;
}

function renderList() {
  if (!listEl || !input) return;
  const query = input.value.trim().toLowerCase();

  /** @type {Bookmark[]} */
  let hits = items;
  if (query) {
    hits = items
      .map((item) => ({
        item,
        score: Math.max(
          fuzzy(query, item.title) * 2,
          fuzzy(query, hostOf(item.url)),
          fuzzy(query, item.tags.join(' ')),
          fuzzy(query, item.group),
        ),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || (b.item.lastOpenedAt || 0) - (a.item.lastOpenedAt || 0))
      .map((entry) => entry.item);
  }

  rows = [];
  /** @type {string} */
  let html = '';

  if (!query) {
    const groups = [
      ['最近打开', recent.filter((item) => items.includes(item))],
      ['收藏条', items.slice(0, BAR_LIMIT)],
    ];
    const seen = new Set();
    for (const [label, list] of groups) {
      const show = /** @type {Bookmark[]} */ (list).filter((item) => !seen.has(item.id));
      if (!show.length) continue;
      html += `<div class="bmp-group">${label}</div>`;
      html += show.map((item) => {
        seen.add(item.id);
        return rowHTML(item);
      }).join('');
    }
  } else {
    if (looksLikeUrl(input.value)) {
      html += `<div class="bmp-group">收藏这个网址</div>${urlRowHTML(input.value)}`;
    }
    if (hits.length) {
      html += `<div class="bmp-group">${looksLikeUrl(input.value) ? '已收藏的相似条目' : '搜索结果'}</div>`;
      html += hits.slice(0, 12).map(rowHTML).join('');
    } else if (!looksLikeUrl(input.value)) {
      html += `<div class="bmp-empty">${icon('search')}<b>没有匹配的收藏</b><span>换个关键词，或直接粘贴一个网址</span></div>`;
    }
  }

  if (!rows.length && !html) {
    html = `<div class="bmp-empty">${icon('star')}<b>还没有收藏</b><span>粘贴一个网址，回车就能收进来</span></div>`;
  }

  active = Math.min(active, Math.max(rows.length - 1, 0));
  listEl.innerHTML = html;
  listEl.querySelectorAll('.bmp-row').forEach((el, index) => {
    el.classList.toggle('is-active', index === active);
    el.setAttribute('aria-selected', String(index === active));
  });
  const count = panel?.querySelector('#bmp-count');
  if (count) count.textContent = rows.length ? `${rows.length} 个` : '';
}

/** @param {Bookmark} item */
function rowHTML(item) {
  rows.push({ kind: 'item', item });
  const index = rows.length - 1;
  return `<button class="bmp-row" type="button" role="option" data-index="${index}" aria-selected="false">
    ${glyphHTML(item, 'bm-glyph--sm')}
    <span class="bmp-row-main">
      <b>${esc(item.title)}</b>
      <span>${esc(hostOf(item.url))} · ${esc(item.group)} · ${ago(item.lastOpenedAt)}</span>
    </span>
    <span class="bmp-row-tags">${item.tags.slice(0, 2).map((tag) => `<em>${esc(tag)}</em>`).join('')}</span>
    <span class="bmp-row-enter"><kbd>↵</kbd></span>
  </button>`;
}

/** @param {string} raw */
function urlRowHTML(raw) {
  rows.push({ kind: 'url', url: raw.trim() });
  const index = rows.length - 1;
  const host = hostOf(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  return `<button class="bmp-row bmp-row--add" type="button" role="option" data-index="${index}" aria-selected="false">
    <span class="bm-glyph bm-glyph--sm" style="--h:${200}" data-letter="">
      ${icon('plus')}
    </span>
    <span class="bmp-row-main">
      <b>收藏 ${esc(host)}</b>
      <span>${esc(raw.trim())}</span>
    </span>
    <span class="bmp-row-enter"><kbd>↵</kbd></span>
  </button>`;
}

/** @param {number} index */
async function activate(index) {
  const row = rows[index];
  if (!row) return;
  if (row.kind === 'url') {
    await addFromPalette(row.url);
    return;
  }
  const item = row.item;
  item.lastOpenedAt = Date.now();
  item.opens += 1;
  openURL(item.url);
  void touchBookmark(item.id).catch(() => undefined);
  closePalette();
}

/** @param {string} url */
function openURL(url) {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noreferrer noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

/** @param {string} raw */
async function addFromPalette(raw) {
  try {
    const preview = await previewBookmark(raw);
    const result = await addBookmark({ url: preview.preview.url, title: preview.preview.title });
    items = [result.item, ...items.filter((item) => item.id !== result.item.id)];
    recent = recentOf(items);
    renderBar();
    closePalette();
    toast(result.deduped ? `已经在收藏里了：<b>${esc(result.item.title)}</b>` : `已收藏 <b>${esc(result.item.title)}</b>`);
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '收藏失败', false);
  }
}

