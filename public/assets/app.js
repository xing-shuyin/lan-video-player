// 媒体库页面：加载 /api/library，渲染"继续观看"与海报墙，本地搜索与排序
/** @typedef {import('./types.js').Item} Item */
/** @typedef {import('./types.js').LibraryResponse} LibraryResponse */

import {
  icon, esc, fmtTime, fmtSize, fmtRemain, epLabel, resolutionLabel,
  getJSON, postJSON, requestJSON, naturalCompare, store, toast, profileId, setProfileId,
} from './common.js';
import { mountBookmarksBar } from './bookmarks-bar.js';
import { buildSeries, seriesKeyOf, resumeItem, seasonLabel } from './series-model.js';
import { createUploader, enableDropZone } from './upload.js';
import { unlock } from './auth.js';

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const el = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const els = {
  q: /** @type {HTMLInputElement} */ (el('q')),
  sort: /** @type {HTMLSelectElement} */ (el('sort')),
  watchFilter: /** @type {HTMLSelectElement} */ (el('watchFilter')),
  grid: el('grid'),
  empty: el('empty'),
  chips: el('chips'),
  tagBar: el('tagBar'),
  tagBarLabel: el('tagBarLabel'),
  tagChips: el('tagChips'),
  tagManage: el('tagManage'),
  tagsDialog: /** @type {HTMLDialogElement} */ (el('tagsDialog')),
  tagsList: el('tagsList'),
  tagsClose: el('tagsClose'),
  stat: el('stat-pill'),
  scanPill: el('scan-pill'),
  libCount: el('lib-count'),
  refresh: el('refresh'),
  refreshLabel: el('refresh-label'),
  rail: el('continue-rail'),
  railTrack: el('continue-track'),
  railCount: el('continue-count'),
  profile: /** @type {HTMLSelectElement} */ (el('profile')),
  profileManage: el('profileManage'),
  profilesDialog: /** @type {HTMLDialogElement} */ (el('profilesDialog')),
  profileList: el('profileList'),
  profileName: /** @type {HTMLInputElement} */ (el('profileName')),
  profileAdd: el('profileAdd'),
  profileClose: el('profileClose'),
  uploadBtn: el('uploadBtn'),
  uploadPanel: el('uploadPanel'),
  qrBtn: el('qrBtn'),
  qrDialog: /** @type {HTMLDialogElement} */ (el('qrDialog')),
  qrImg: /** @type {HTMLImageElement} */ (el('qrImg')),
  qrUrl: el('qrUrl'),
  qrClose: el('qrClose'),
  exportBtn: el('exportBtn'),
  importBtn: el('importBtn'),
  importFile: /** @type {HTMLInputElement} */ (el('importFile')),
};

const state = {
  /** @type {Item[]} */
  items: [],
  /** @type {Array<{name: string, path: string}>} */
  roots: [],
  scanning: false,
  progress: { done: 0, total: 0 },
  error: /** @type {string|null} */ (null),
  query: '',
  /** @type {'path'|'recent'|'name'|'duration'|'size'|'series'} */
  sort: 'path',
  /** @type {'all'|'unwatched'|'watching'|'watched'} */
  filter: 'all',
  root: 'all',
  /** @type {number|undefined} */
  pollTimer: undefined,
  /** @type {string} */
  rootsKey: '',
  /** @type {import('./types.js').TranscodeCaps|null} */
  caps: null,
  /** @type {Array<{id: string, name: string, color: string}>} */
  profiles: [],
  locked: false,
  /** @type {Array<{id: string, name: string, color: string, createdAt: string}>} */
  tags: [],
  /** @type {Array<{id: string, itemId: string, tagId: string, time: number, note: string, createdAt: string}>} */
  marks: [],
  /** @type {Record<string, number>} */
  tagCounts: {},
  /** @type {string} 当前按哪个标签筛选（空 = 不筛） */
  tagFilter: '',
};

void main();
void mountBookmarksBar();

async function main() {
  const savedSort = store.get('sort', 'path');
  if (['path', 'recent', 'name', 'duration', 'size', 'series'].includes(String(savedSort))) {
    state.sort = /** @type {any} */ (savedSort);
  }
  els.sort.value = state.sort;

  const savedFilter = store.get('watchFilter', 'all');
  if (['all', 'unwatched', 'watching', 'watched'].includes(String(savedFilter))) {
    state.filter = /** @type {any} */ (savedFilter);
  }
  els.watchFilter.value = state.filter;

  els.q.addEventListener('input', debounce(() => {
    state.query = els.q.value.trim();
    renderGrid();
  }, 110));

  els.sort.addEventListener('change', () => {
    state.sort = /** @type {any} */ (els.sort.value);
    store.set('sort', state.sort);
    renderGrid();
  });

  els.watchFilter.addEventListener('change', () => {
    state.filter = /** @type {any} */ (els.watchFilter.value);
    store.set('watchFilter', state.filter);
    renderGrid();
  });

  els.refresh.addEventListener('click', triggerRescan);

  els.profile.addEventListener('change', () => {
    setProfileId(els.profile.value);
    // 进度是服务端按档案返回的，重新载入最稳妥
    location.reload();
  });

  els.tagManage.addEventListener('click', openTagsDialog);
  els.tagsClose.addEventListener('click', () => els.tagsDialog.close());
  els.tagsList.addEventListener('click', (ev) => void onTagsListClick(ev));
  els.tagChips.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('button[data-tag]');
    if (!(btn instanceof HTMLElement)) return;
    const id = btn.dataset.tag ?? '';
    state.tagFilter = state.tagFilter === id ? '' : id;
    renderTagBar();
    renderGrid();
  });
  els.profileManage.addEventListener('click', openProfiles);
  els.profileClose.addEventListener('click', () => els.profilesDialog.close());
  els.profileAdd.addEventListener('click', () => void addProfile());
  els.profileList.addEventListener('click', (ev) => void onProfileListClick(ev));

  els.qrBtn.addEventListener('click', () => {
    const url = `${location.origin}/`;
    els.qrImg.src = `/api/qr.svg?u=${encodeURIComponent(url)}`;
    els.qrUrl.textContent = url;
    els.qrDialog.showModal();
  });
  els.qrClose.addEventListener('click', () => els.qrDialog.close());

  els.exportBtn.addEventListener('click', () => {
    location.href = '/api/export';
  });
  els.importBtn.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', async () => {
    const file = els.importFile.files?.[0];
    els.importFile.value = '';
    if (!file) return;
    if (!window.confirm('导入会覆盖当前的书签、剪辑、观看进度与档案，确定继续？')) return;
    try {
      const text = await file.text();
      await requestJSON('/api/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      });
      window.alert('导入完成');
      location.reload();
    } catch (err) {
      window.alert(`导入失败：${err instanceof Error ? err.message : err}`);
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === '/' && document.activeElement !== els.q) {
      ev.preventDefault();
      els.q.focus();
      els.q.select();
    } else if (ev.key === 'Escape' && document.activeElement === els.q) {
      els.q.value = '';
      state.query = '';
      els.q.blur();
      renderGrid();
    }
  });

  renderSkeletons();
  await loadProfiles();
  await load();
  void loadTags();

  const uploader = createUploader({
    panel: els.uploadPanel,
    root: () =>
      state.root === '保险箱'
        ? 'vault'
        : state.root !== 'all'
          ? state.root
          : (state.roots.find((r) => r.name !== '保险箱' && r.name !== '剪辑')?.name ?? ''),
    notify: (message, ok) => toast(esc(message), ok),
    onDone: () => schedulePoll(400),
  });
  uploader.bind(els.uploadBtn);
  enableDropZone(uploader);
}

/* ── 观看档案 ─────────────────────────────────────────────── */

async function loadProfiles() {
  try {
    const res = /** @type {any} */ (await getJSON('/api/profiles'));
    state.profiles = Array.isArray(res?.items) ? res.items : [];
  } catch {
    state.profiles = [];
  }
  renderProfileSelect();
}

function renderProfileSelect() {
  if (!state.profiles.length) {
    els.profile.hidden = true;
    return;
  }
  els.profile.hidden = false;
  const current = profileId();
  if (!state.profiles.some((p) => p.id === current)) setProfileId('default');
  els.profile.innerHTML = state.profiles
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`)
    .join('');
  els.profile.value = profileId();
}

function openProfiles() {
  renderProfileList();
  els.profileName.value = '';
  els.profilesDialog.showModal();
}

function renderProfileList() {
  const current = profileId();
  els.profileList.innerHTML = state.profiles
    .map(
      (p) => `<li class="profile-row" data-id="${esc(p.id)}">
        <span class="profile-dot" style="background:${esc(p.color)}"></span>
        <span class="profile-name">${esc(p.name)}${p.id === current ? '（当前）' : ''}</span>
        <button class="mini-btn" type="button" data-act="rename">改名</button>
        <button class="mini-btn" type="button" data-act="delete"${p.id === 'default' ? ' disabled' : ''}>删除</button>
      </li>`,
    )
    .join('');
}

async function addProfile() {
  const name = els.profileName.value.trim();
  if (!name) return;
  try {
    await postJSON('/api/profiles', { action: 'create', name });
    els.profileName.value = '';
    await loadProfiles();
    renderProfileList();
    toast(`已新建档案：${esc(name)}`);
  } catch (err) {
    toast(esc(err instanceof Error ? err.message : String(err)), false);
  }
}

/** @param {MouseEvent} ev */
async function onProfileListClick(ev) {
  const target = /** @type {HTMLElement} */ (ev.target);
  const btn = target.closest('button[data-act]');
  if (!(btn instanceof HTMLElement)) return;
  const row = btn.closest('[data-id]');
  const id = row instanceof HTMLElement ? row.dataset.id ?? '' : '';
  const profile = state.profiles.find((p) => p.id === id);
  if (!profile) return;

  if (btn.dataset.act === 'rename') {
    const name = window.prompt('档案名称', profile.name);
    if (!name || name === profile.name) return;
    try {
      await postJSON('/api/profiles', { action: 'rename', id, name });
      await loadProfiles();
      renderProfileList();
    } catch (err) {
      toast(esc(err instanceof Error ? err.message : String(err)), false);
    }
    return;
  }

  if (btn.dataset.act === 'delete') {
    if (!window.confirm(`删除「${profile.name}」？这个档案的观看进度会一起清除。`)) return;
    try {
      await postJSON('/api/profiles', { action: 'delete', id });
      if (profileId() === id) setProfileId('default');
      await loadProfiles();
      renderProfileList();
      void load();
    } catch (err) {
      toast(esc(err instanceof Error ? err.message : String(err)), false);
    }
  }
}

/* ── 时间点标签 ───────────────────────────────────────────── */

async function loadTags() {
  try {
    applyTagSnapshot(await getJSON('/api/tags'));
  } catch {
    /* 标签加载失败不影响看片 */
  }
}

/** @param {any} data */
function applyTagSnapshot(data) {
  state.tags = Array.isArray(data?.tags) ? data.tags : [];
  state.marks = Array.isArray(data?.marks) ? data.marks : [];
  state.tagCounts = data?.counts && typeof data.counts === 'object' ? data.counts : {};
  if (state.tagFilter && !state.tags.some((t) => t.id === state.tagFilter)) state.tagFilter = '';
  renderTagBar();
  renderGrid();
  if (els.tagsDialog.open) renderTagsList();
}

/** @param {string} itemId */
function marksOf(itemId) {
  return state.marks.filter((m) => m.itemId === itemId);
}

/** 条目上出现过的标签（去重） @param {string} itemId */
function markTagsOf(itemId) {
  const seen = new Set(marksOf(itemId).map((m) => m.tagId));
  return state.tags.filter((t) => seen.has(t.id));
}

/** 条目上出现过的标签名（搜索用） @param {string} itemId */
function itemTagNames(itemId) {
  return markTagsOf(itemId)
    .map((t) => t.name)
    .join(' ');
}

function renderTagBar() {
  if (!state.tags.length) {
    els.tagBar.hidden = true;
    els.tagChips.innerHTML = '';
    return;
  }
  els.tagBar.hidden = false;
  els.tagBarLabel.innerHTML = `${icon('tag')}标签`;
  els.tagChips.innerHTML = state.tags
    .map((tag) => {
      const count = state.tagCounts[tag.id] ?? 0;
      const on = tag.id === state.tagFilter;
      return `<button class="chip chip--tag" type="button" data-tag="${esc(tag.id)}" aria-pressed="${on}" title="按「${esc(tag.name)}」筛选">
        <i class="tag-dot" style="background:${esc(tag.color)}"></i>${esc(tag.name)}<span class="chip-count">${count}</span>
      </button>`;
    })
    .join('');
}

function openTagsDialog() {
  renderTagsList();
  els.tagsDialog.showModal();
}

function renderTagsList() {
  if (!state.tags.length) {
    els.tagsList.innerHTML = '<li class="tag-empty">还没有标签，在播放页按 T 就能新建</li>';
    return;
  }
  els.tagsList.innerHTML = state.tags
    .map(
      (tag) => `<li class="profile-row" data-id="${esc(tag.id)}">
        <span class="profile-dot" style="background:${esc(tag.color)}"></span>
        <span class="profile-name">${esc(tag.name)}<span class="sep">·</span>${state.tagCounts[tag.id] ?? 0} 个标记</span>
        <button class="mini-btn" type="button" data-act="rename">改名</button>
        <button class="mini-btn" type="button" data-act="delete">删除</button>
      </li>`,
    )
    .join('');
}

/** @param {MouseEvent} ev */
async function onTagsListClick(ev) {
  const target = /** @type {HTMLElement} */ (ev.target);
  const btn = target.closest('button[data-act]');
  if (!(btn instanceof HTMLElement)) return;
  const row = btn.closest('[data-id]');
  const id = row instanceof HTMLElement ? row.dataset.id ?? '' : '';
  const tag = state.tags.find((t) => t.id === id);
  if (!tag) return;

  if (btn.dataset.act === 'rename') {
    const name = window.prompt('标签名称', tag.name);
    if (!name || name.trim() === tag.name) return;
    try {
      applyTagSnapshot(
        await requestJSON(`/api/tags/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name.trim() }),
        }),
      );
    } catch (err) {
      toast(esc(err instanceof Error ? err.message : String(err)), false);
    }
    return;
  }

  if (btn.dataset.act === 'delete') {
    const count = state.tagCounts[tag.id] ?? 0;
    if (!window.confirm(`删除标签「${tag.name}」？${count ? `它的 ${count} 个时间点标记也会一起删掉。` : ''}`)) return;
    try {
      applyTagSnapshot(await requestJSON(`/api/tags/${encodeURIComponent(id)}`, { method: 'DELETE' }));
      toast(`已删除标签：${esc(tag.name)}`);
    } catch (err) {
      toast(esc(err instanceof Error ? err.message : String(err)), false);
    }
  }
}

async function load() {
  try {
    /** @type {LibraryResponse} */
    const data = await getJSON(`/api/library?profile=${encodeURIComponent(profileId())}`);
    state.items = data.items ?? [];
    state.roots = data.roots ?? [];
    state.scanning = Boolean(data.scanning);
    state.progress = data.progress ?? { done: 0, total: 0 };
    state.error = data.error ?? null;
    state.caps = data.transcode ?? null;
    state.locked = Boolean(data.locked);
    updateChrome();

    if (state.scanning) {
      if (!state.items.length) renderSkeletons();
      schedulePoll(900);
    } else {
      renderAll();
    }
  } catch (err) {
    els.stat.textContent = '连接失败';
    els.stat.classList.add('pill--warn');
    els.stat.title = err instanceof Error ? err.message : String(err);
    schedulePoll(2500);
  }
}

/** @param {number} delay */
function schedulePoll(delay) {
  if (state.pollTimer) return;
  state.pollTimer = window.setTimeout(() => {
    state.pollTimer = undefined;
    void load();
  }, delay);
}

async function triggerRescan() {
  els.refresh.classList.add('is-busy');
  els.refreshLabel.textContent = '重扫中';
  try {
    await postJSON('/api/rescan', {});
    state.scanning = true;
    updateChrome();
  } catch {
    /* 失败时由下一次轮询纠正状态 */
  }
  schedulePoll(400);
}

function updateChrome() {
  const total = state.items.length;
  const bytes = state.items.reduce((sum, i) => sum + (i.size ?? 0), 0);
  els.stat.textContent = total ? `${total} 部 · ${fmtSize(bytes)}` : '媒体库为空';
  els.stat.classList.toggle('pill--warn', Boolean(state.error));
  els.stat.title = state.error ?? '';

  els.libCount.textContent = String(total);
  els.refresh.classList.toggle('is-busy', state.scanning);
  els.refreshLabel.textContent = state.scanning ? '扫描中' : '重扫';

  if (state.scanning) {
    els.scanPill.hidden = false;
    els.scanPill.textContent = `扫描中 ${state.progress.done}/${state.progress.total}`;
  } else {
    els.scanPill.hidden = true;
  }
}

function renderAll() {
  renderChips();
  renderContinueRail();
  renderGrid();
}

function renderChips() {
  // 只有真的有多个来源时筛选才有意义（大部分情况下视频都只在保险箱里）
  const active = state.roots.filter((r) => state.items.some((i) => i.root === r.name));
  if (state.root !== 'all' && !active.some((r) => r.name === state.root)) state.root = 'all';

  if (active.length <= 1) {
    els.chips.hidden = true;
    els.chips.innerHTML = '';
    state.rootsKey = '__single__';
    return;
  }

  els.chips.hidden = false;
  const key = active.map((r) => r.name).join('|');
  if (key === state.rootsKey) {
    syncChipState();
    return;
  }
  state.rootsKey = key;

  /** @type {Array<{id: string, label: string}>} */
  const chips = [{ id: 'all', label: '全部' }, ...active.map((r) => ({ id: r.name, label: r.name }))];
  els.chips.innerHTML = chips
    .map(
      (c) =>
        `<button class="chip" type="button" data-root="${esc(c.id)}" aria-pressed="${c.id === state.root}">${esc(c.label)}</button>`,
    )
    .join('');

  els.chips.querySelectorAll('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.root = btn.dataset.root ?? 'all';
      syncChipState();
      renderGrid();
    });
  });
}

function syncChipState() {
  els.chips.querySelectorAll('button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.root === state.root));
  });
}

function renderContinueRail() {
  /** @type {Item[]} */
  const watching = state.items
    .filter((i) => i.progress && !i.progress.finished && i.progress.position > 10 && (i.progress.duration ?? 0) > 0)
    .sort((a, b) => (b.progress?.updatedAt ?? 0) - (a.progress?.updatedAt ?? 0))
    .slice(0, 16);

  if (!watching.length) {
    els.rail.hidden = true;
    return;
  }
  els.rail.hidden = false;
  els.railCount.textContent = `${watching.length} 个未看完`;
  els.railTrack.innerHTML = watching.map((item) => cardHTML(item, 'rail')).join('');
  attachImageStates(els.railTrack);
}

function renderGrid() {
  const list = visibleItems();
  const scanning = state.scanning && !state.items.length;

  if (scanning) {
    renderSkeletons();
    els.empty.hidden = true;
    return;
  }

  if (!list.length) {
    els.grid.innerHTML = '';
    els.empty.hidden = false;
    els.empty.innerHTML = emptyHTML();
    els.empty.querySelector('#emptyUnlock')?.addEventListener('click', () => void unlock());
    return;
  }

  els.empty.hidden = true;
  if (state.sort === 'series') {
    els.grid.innerHTML = seriesGridHTML(list);
  } else {
    els.grid.innerHTML = list.map((item) => cardHTML(item, 'grid')).join('');
  }
  attachImageStates(els.grid);
}

/** @param {Item} item @returns {'unwatched'|'watching'|'watched'} */
function watchState(item) {
  const p = item.progress;
  if (!p || !(p.duration > 0)) return 'unwatched';
  if (p.finished) return 'watched';
  return p.position > 10 ? 'watching' : 'unwatched';
}

/** @returns {Item[]} */
function visibleItems() {
  const tokens = state.query.toLowerCase().split(/\s+/).filter(Boolean);
  let list = state.items;
  if (state.root !== 'all') list = list.filter((i) => i.root === state.root);
  if (state.filter !== 'all') list = list.filter((i) => watchState(i) === state.filter);
  if (state.tagFilter) list = list.filter((i) => marksOf(i.id).some((m) => m.tagId === state.tagFilter));
  if (tokens.length) {
    list = list.filter((item) => {
      const hay = `${item.title} ${item.rel ?? ''} ${item.name ?? ''} ${itemTagNames(item.id)}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }

  const arr = [...list];
  switch (state.sort) {
    case 'recent':
      arr.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
      break;
    case 'name':
      arr.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
      break;
    case 'duration':
      arr.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
      break;
    case 'size':
      arr.sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
      break;
    default:
      arr.sort((a, b) => naturalCompare(a.rel ?? a.title, b.rel ?? b.title));
  }
  return arr;
}

/**
 * 按剧集折叠后的海报墙：剧卡与单片混排，保持原有顺序
 * @param {Item[]} list 已过滤/排序的条目
 */
function seriesGridHTML(list) {
  const { map } = buildSeries(list);
  /** @type {Set<string>} */
  const rendered = new Set();
  /** @type {string[]} */
  const html = [];
  for (const item of list) {
    const key = seriesKeyOf(item);
    if (!key) {
      html.push(cardHTML(item, 'grid'));
      continue;
    }
    if (rendered.has(key)) continue;
    rendered.add(key);
    const group = map.get(key);
    // 只有一集的“剧”不值得折叠，否则一张卡点进去还是同一集
    if (!group || group.count < 2) {
      html.push(cardHTML(item, 'grid'));
      continue;
    }
    html.push(seriesCardHTML(group));
  }
  return html.join('');
}

/** @param {import('./series-model.js').SeriesGroup} group */
function seriesCardHTML(group) {
  const resume = resumeItem(group);
  const ep = epLabel(resume.season, resume.episode);
  const pct = group.count > 0 ? Math.min(100, (group.watched / group.count) * 100) : 0;
  const seasons = group.seasons.length > 1
    ? `S${group.seasons[0]}–S${group.seasons[group.seasons.length - 1]}`
    : seasonLabel(group.seasons[0] ?? null);
  const meta = [`${group.count} 集`, seasons];
  if (group.year) meta.unshift(String(group.year));
  if (group.watched > 0) meta.push(`已看 ${group.watched}`);

  return `<a class="card card--series" href="/series/${group.key}" title="${esc(group.title)}">
  <div class="thumb">
    <div class="thumb-fallback">${icon('grid')}<span>${esc(group.title)}</span></div>
    <img src="/thumb/${resume.id}?v=${resume.mtime ?? 0}" alt="" loading="lazy" decoding="async">
    <span class="badge-tag badge-tag--series">${icon('grid')}${group.count} 集</span>
    <span class="badge-duration">${esc(seasons)}</span>
    ${pct > 0.4 ? `<div class="progress-track"><i style="width:${pct.toFixed(2)}%"></i></div>` : ''}
  </div>
  <div class="card-body">
    <div class="card-title">${esc(group.title)}</div>
    <div class="card-meta">${meta.map((m) => esc(m)).join('<span class="sep">·</span>')}</div>
    <div class="card-sub">${ep ? `接着看 ${esc(ep)}` : '开始观看'}</div>
  </div>
</a>`;
}

/**
 * @param {Item} item
 * @param {'grid'|'rail'} variant
 */
function cardHTML(item, variant) {
  const p = item.progress;
  const pct = p && p.duration > 0 ? Math.min(100, (p.position / p.duration) * 100) : 0;
  const finished = Boolean(p?.finished);
  const res = resolutionLabel(item.width ?? 0, item.height ?? 0);
  const ep = epLabel(item.season, item.episode);

  /** @type {string[]} */
  const meta = [];
  if (ep) meta.push(ep);
  if (res) meta.push(res);
  if (item.source === 'clip') meta.push(`${item.duration > 0 ? fmtTime(item.duration) : ''}`.trim());
  if (item.source === 'link') meta.push('原位');
  if (variant === 'rail' && p && p.duration > 0) meta.push(fmtRemain(p.position, p.duration));
  else if (finished) meta.push('已看完');
  else if (item.size) meta.push(fmtSize(item.size));

  /** @type {string[]} */
  const tags = [];
  if (item.source === 'clip') tags.push(`<span class="badge-tag badge-tag--clip">${icon('scissors')}剪辑</span>`);
  const markTags = markTagsOf(item.id);
  if (markTags.length) {
    const first = markTags[0];
    const more = markTags.length > 1 ? ` +${markTags.length - 1}` : '';
    tags.push(
      `<span class="badge-tag badge-tag--mark" title="${esc(markTags.map((t) => t.name).join('、'))}"><i class="tag-dot" style="background:${esc(first.color)}"></i>${esc(first.name)}${more}</span>`,
    );
  }
  if (finished) tags.push(`<span class="badge-tag badge-tag--done">${icon('check')}看完</span>`);
  else if (item.playback === 'no') {
    tags.push(
      state.caps?.available
        ? '<span class="badge-tag badge-tag--auto">可转码</span>'
        : '<span class="badge-tag badge-tag--warn">编码不支持</span>',
    );
  }

  const duration = item.duration > 0 && variant === 'grid'
    ? `<span class="badge-duration">${fmtTime(item.duration)}</span>`
    : '';
  const showProgress = pct > 0.4 && !finished;
  const progressBar = showProgress
    ? `<div class="progress-track"><i style="width:${pct.toFixed(2)}%"></i></div>`
    : '';

  return `<a class="card${variant === 'rail' ? ' card--rail' : ''}" href="/watch/${item.id}" title="${esc(item.rel ?? item.title)}">
  <div class="thumb">
    <div class="thumb-fallback">${icon('film')}<span>${esc(item.title)}</span></div>
    <img src="/thumb/${item.id}?v=${item.mtime ?? 0}" alt="" loading="lazy" decoding="async">
    ${tags.join('')}
    ${duration}
    ${progressBar}
  </div>
  <div class="card-body">
    <div class="card-title">${esc(item.title)}</div>
    <div class="card-meta">${meta.map((m, i) => (i === 0 ? esc(m) : `<span class="sep">·</span>${esc(m)}`)).join('')}</div>
  </div>
</a>`;
}

/** @param {HTMLElement} root */
function attachImageStates(root) {
  root.querySelectorAll('img').forEach((img) => {
    if (img.dataset.bound === '1') return;
    img.dataset.bound = '1';
    const reveal = () => img.classList.add('is-loaded');
    if (img.complete && img.naturalWidth > 0) {
      reveal();
      return;
    }
    img.addEventListener('load', reveal, { once: true });
    img.addEventListener('error', () => {
      img.style.visibility = 'hidden';
    }, { once: true });
  });
}

function renderSkeletons(count = 12) {
  els.grid.innerHTML = Array.from(
    { length: count },
    () => `<div><div class="skel skel--thumb"></div><div class="skel skel--line"></div><div class="skel skel--line short"></div></div>`,
  ).join('');
}

function emptyHTML() {
  if (state.query || state.root !== 'all' || state.tagFilter) {
    return `${icon('search')}
      <h3>没有匹配的视频</h3>
      <p>试着换个关键词，或切回"全部"媒体库。</p>`;
  }
  if (state.locked) {
    return `${icon('lock')}
      <h3>保险箱内容需要解锁</h3>
      <p>媒体库里还有视频在保险箱里。输入访问密码或启动令牌后就能看到。</p>
      <button class="btn btn--primary" id="emptyUnlock" type="button" style="margin-top:16px">解锁</button>`;
  }
  if (state.error) {
    return `${icon('alert')}
      <h3>扫描出错</h3>
      <p>${esc(state.error)}</p>`;
  }
  return `${icon('film')}
    <h3>还没有视频</h3>
    <p>打开文件保险箱，把电脑里的视频导进来 —— 导完就会出现在这里，可以直接播。<br>
    MP4 / MKV / WebM 直接播；AVI、H.265、AC3 这类会自动转码。</p>
    <a class="btn btn--primary" href="/vault" style="margin-top:16px">去添加视频</a>`;
}

/**
 * @param {() => void} fn
 * @param {number} wait
 */
function debounce(fn, wait) {
  /** @type {number|undefined} */
  let timer;
  return () => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(fn, wait);
  };
}
