// 剧集页：一部剧的季标签 + 集列表。数据仍然来自 /api/library，前端重新聚合。
import { icon, esc, fmtTime, epLabel, resolutionLabel, getJSON, profileId } from './common.js';
import { buildSeries, resumeItem, seasonLabel, compareEpisodes } from './series-model.js';

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const el = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const headEl = el('seriesHead');
const tabsEl = el('seasonTabs');
const listEl = el('epList');
const emptyEl = el('empty');

const key = (() => {
  const segs = location.pathname.split('/').filter(Boolean);
  return segs[0] === 'series' ? decodeURIComponent(segs[1] ?? '') : '';
})();

/** @type {import('./series-model.js').SeriesGroup|null} */
let group = null;
/** @type {Array<number|null>} */
let seasons = [];
/** @type {number|null} */
let activeSeason = null;
/** @type {import('./types.js').Item|null} */
let resume = null;

void main();

async function main() {
  if (!key) return empty('缺少剧集标识', '请从媒体库的剧集卡片进入。');

  /** @type {import('./types.js').LibraryResponse} */
  let data;
  try {
    data = /** @type {any} */ (await getJSON(`/api/library?profile=${encodeURIComponent(profileId())}`));
  } catch (err) {
    return empty('加载失败', err instanceof Error ? err.message : String(err));
  }

  const { map } = buildSeries(data.items ?? []);
  group = map.get(key) ?? null;
  if (!group) return empty('找不到这部剧', '可能媒体库已更新，或文件被移动。');

  document.title = `${group.title} · 局域网影院`;
  seasons = group.seasons.length ? group.seasons : [null];
  resume = resumeItem(group);
  activeSeason = resume.season ?? seasons[0] ?? null;

  renderHead();
  renderTabs();
  renderEpisodes();
}

function renderHead() {
  if (!group) return;
  const total = group.items.reduce((sum, i) => sum + (i.duration || 0), 0);
  const bits = [
    group.year ? String(group.year) : '',
    seasons.length > 1 ? `${seasons.length} 季` : seasonLabel(seasons[0] ?? null),
    `${group.count} 集`,
    total > 0 ? `共 ${Math.round(total / 60)} 分钟` : '',
  ].filter(Boolean);
  const ep = resume ? epLabel(resume.season, resume.episode) : '';

  headEl.innerHTML = `<section class="series-head">
    <div class="series-cover">
      <img src="/thumb/${group.cover.id}?v=${group.cover.mtime ?? 0}" alt="" decoding="async">
    </div>
    <div class="series-info">
      <h1>${esc(group.title)}</h1>
      <p class="series-meta">${bits.map((b) => esc(b)).join('<span class="sep">·</span>')}</p>
      <div class="series-actions">
        ${resume ? `<a class="btn btn--primary" href="/watch/${resume.id}">${icon('play')}${resume.progress && !resume.progress.finished ? '继续观看' : '开始观看'}${ep ? ` · ${esc(ep)}` : ''}</a>` : ''}
        <a class="btn" href="/">返回媒体库</a>
      </div>
    </div>
  </section>`;
}

function renderTabs() {
  if (seasons.length <= 1) {
    tabsEl.hidden = true;
    return;
  }
  tabsEl.hidden = false;
  tabsEl.innerHTML = seasons
    .map((season) => {
      const count = group?.items.filter((i) => (i.season ?? 0) === (season ?? 0)).length ?? 0;
      return `<button class="season-tab${season === activeSeason ? ' is-on' : ''}" type="button" data-season="${season ?? ''}">
        ${esc(seasonLabel(season))}<span class="season-count">${count}</span>
      </button>`;
    })
    .join('');
  tabsEl.querySelectorAll('[data-season]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.getAttribute('data-season') ?? '';
      activeSeason = raw === '' ? null : Number(raw);
      renderTabs();
      renderEpisodes();
    });
  });
}

function renderEpisodes() {
  if (!group) return;
  const items = group.items
    .filter((i) => (i.season ?? 0) === (activeSeason ?? 0))
    .sort(compareEpisodes);

  if (!items.length) {
    listEl.innerHTML = '';
    emptyEl.hidden = false;
    emptyEl.textContent = '这一季还没有视频';
    return;
  }
  emptyEl.hidden = true;
  listEl.innerHTML = items.map(episodeHTML).join('');
}

/** @param {import('./types.js').Item} item */
function episodeHTML(item) {
  const p = item.progress;
  const pct = p && p.duration > 0 ? Math.min(100, (p.position / p.duration) * 100) : 0;
  const finished = Boolean(p?.finished);
  const res = resolutionLabel(item.width ?? 0, item.height ?? 0);
  const meta = [
    epLabel(item.season, item.episode),
    item.duration > 0 ? fmtTime(item.duration) : '',
    res,
    finished ? '已看完' : p && p.position > 10 ? '看到一半' : '',
  ].filter(Boolean);

  return `<a class="ep-row${finished ? ' is-finished' : ''}" href="/watch/${item.id}">
  <div class="ep-thumb">
    <img src="/thumb/${item.id}?v=${item.mtime ?? 0}" alt="" loading="lazy" decoding="async">
    <span class="ep-num">${esc(epLabel(item.season, item.episode) || '—')}</span>
  </div>
  <div class="ep-main">
    <div class="ep-title">第 ${item.episode ?? '?'} 集</div>
    <div class="ep-meta">${meta.map((m) => esc(m)).join('<span class="sep">·</span>')}</div>
    ${pct > 0.4 && !finished ? `<div class="ep-progress"><i style="width:${pct.toFixed(2)}%"></i></div>` : ''}
  </div>
  <span class="ep-flag">${finished ? icon('check') : icon('play')}</span>
</a>`;
}

/**
 * @param {string} title
 * @param {string} detail
 */
function empty(title, detail) {
  emptyEl.hidden = false;
  emptyEl.innerHTML = `<div class="empty-card"><h2>${esc(title)}</h2><p>${esc(detail)}</p><a class="btn" href="/">返回媒体库</a></div>`;
}
