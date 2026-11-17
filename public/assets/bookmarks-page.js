// 方案 A：收藏夹页面（/bookmarks）
// 分组筛选 + 搜索 + 网格/列表 + 拖动排序 + 新建/导入/撤销
/** @typedef {import('./types.js').Bookmark} Bookmark */
/** @typedef {import('./types.js').BookmarkGroup} BookmarkGroup */

import { esc, icon, toast, store } from './common.js';
import { authStatus, unlock } from './auth.js';
import {
  loadBookmarks, addBookmark, updateBookmark, removeBookmark, reorderBookmarks, touchBookmark,
  previewBookmark, importBookmarks, hostOf, ago, letterOf, hueOf, glyphHTML, faviconURL, DEFAULT_GROUP,
} from './bookmarks-api.js';

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const el = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const dom = {
  q: /** @type {HTMLInputElement} */ (el('q')),
  stat: el('stat'),
  grid: el('grid'),
  empty: el('empty'),
  emptyTitle: el('empty-title'),
  emptyText: el('empty-text'),
  emptyActions: el('empty-actions'),
  filters: el('filters'),
  chips: el('chips'),
  sort: /** @type {HTMLSelectElement} */ (el('sort')),
  rail: el('rail'),
  railTrack: el('rail-track'),
  railCount: el('rail-count'),
  viewSeg: el('view-seg'),
  file: /** @type {HTMLInputElement} */ (el('file')),
  importBtn: el('import'),
  importLabel: el('import-label'),
  modal: el('modal'),
  form: /** @type {HTMLFormElement} */ (el('add-form')),
  fUrl: /** @type {HTMLInputElement} */ (el('f-url')),
  fTitle: /** @type {HTMLInputElement} */ (el('f-title')),
  fGroup: /** @type {HTMLInputElement} */ (el('f-group')),
  groupList: el('group-list'),
  preview: el('preview'),
  previewGlyph: el('preview-glyph'),
  previewTitle: el('preview-title'),
  previewHost: el('preview-host'),
  previewBadge: el('preview-badge'),
  save: el('modal-save'),
};

const state = {
  /** @type {Bookmark[]} */
  items: [],
  /** @type {BookmarkGroup[]} */
  groups: [],
  query: '',
  group: '全部',
  /** @type {'manual'|'recent'|'opens'|'name'} */
  sort: 'manual',
  /** @type {'grid'|'list'} */
  view: 'grid',
};

/** @type {{ url: string, title: string, host: string, icon: string|null }|null} */
let previewResult = null;
/** @type {string|null} */
let editingId = null;

void main();

async function main() {
  const savedView = store.get('bm-view', 'grid');
  if (savedView === 'list' || savedView === 'grid') state.view = savedView;
  const savedSort = store.get('bm-sort', 'manual');
  if (['manual', 'recent', 'opens', 'name'].includes(String(savedSort))) {
    state.sort = /** @type {any} */ (savedSort);
  }
  dom.sort.value = state.sort;
  applyView();

  dom.q.addEventListener('input', () => {
    state.query = dom.q.value.trim();
    renderGrid();
  });

  document.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      dom.q.focus();
      dom.q.select();
      return;
    }
    if (ev.key === '/' && document.activeElement !== dom.q && !isModalOpen()) {
      ev.preventDefault();
      dom.q.focus();
      dom.q.select();
    } else if (ev.key === 'Escape' && document.activeElement === dom.q) {
      dom.q.value = '';
      state.query = '';
      dom.q.blur();
      renderGrid();
    }
  });

  dom.chips.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const chip = target.closest('[data-group]');
    if (!(chip instanceof HTMLElement)) return;
    state.group = chip.dataset.group ?? '全部';
    renderChips();
    renderGrid();
  });

  dom.sort.addEventListener('change', () => {
    state.sort = /** @type {any} */ (dom.sort.value);
    store.set('bm-sort', state.sort);
    renderGrid();
  });

  dom.viewSeg.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('[data-view]');
    if (!(btn instanceof HTMLElement)) return;
    state.view = btn.dataset.view === 'list' ? 'list' : 'grid';
    store.set('bm-view', state.view);
    applyView();
    renderGrid();
  });

  dom.grid.addEventListener('click', onGridClick);
  dom.grid.addEventListener('error', onGlyphError, true);
  bindDrag();

  el('add').addEventListener('click', () => openModal());
  el('import').addEventListener('click', () => dom.file.click());
  dom.file.addEventListener('change', onImportFile);
  bindModal();
  bindFilters();

  await reload();
}

function isModalOpen() {
  return !dom.modal.hidden;
}

async function reload() {
  try {
    const data = await loadBookmarks();
    state.items = data.items;
    state.groups = data.groups;
    if (state.group !== '全部' && !data.groups.some((g) => g.name === state.group)) {
      state.group = '全部';
    }
    renderAll();
  } catch (err) {
    const status = await authStatus(true);
    if (!status.admin) {
      dom.stat.textContent = '需要解锁';
      dom.stat.classList.add('pill--warn');
      dom.grid.innerHTML = '';
      dom.empty.hidden = false;
      dom.emptyTitle.textContent = '收藏需要解锁';
      dom.emptyText.textContent = '收藏夹里是私人网址，输入管理 PIN 或启动令牌后就能查看。';
      dom.emptyActions.innerHTML = '<button class="btn btn--primary" id="bmUnlock" type="button">解锁</button>';
      document.getElementById('bmUnlock')?.addEventListener('click', () => void unlock());
      return;
    }
    dom.stat.textContent = '连接失败';
    dom.stat.classList.add('pill--warn');
    dom.grid.innerHTML = '';
    dom.empty.hidden = false;
    dom.emptyTitle.textContent = '连不上服务';
    dom.emptyText.textContent = err instanceof Error ? err.message : String(err);
    dom.emptyActions.innerHTML = '';
  }
}

// ── 渲染 ──────────────────────────────────────────────────────

function renderAll() {
  dom.stat.textContent = `${state.items.length} 个`;
  dom.filters.hidden = state.items.length === 0;
  renderRail();
  renderChips();
  renderGrid();
  syncGroupList();
}

function renderRail() {
  const list = state.items
    .filter((item) => item.lastOpenedAt > 0)
    .sort((a, b) => b.lastOpenedAt - a.lastOpenedAt)
    .slice(0, 8);
  dom.rail.hidden = list.length === 0;
  dom.railCount.textContent = `${list.length} 个`;
  dom.railTrack.innerHTML = list.map((item) => `
    <a class="rail-card bm-rail-card" href="${esc(item.url)}" target="_blank" rel="noreferrer noopener" data-open="${item.id}">
      ${glyphHTML(item, 'bm-glyph--sm')}
      <span class="rail-card-text">
        <b>${esc(item.title)}</b>
        <span>${esc(hostOf(item.url))} · ${ago(item.lastOpenedAt)}</span>
      </span>
    </a>`).join('');
}

function renderChips() {
  if (!state.items.length) {
    dom.chips.innerHTML = '';
    return;
  }
  const total = state.items.length;
  const chips = [{ name: '全部', count: total }, ...state.groups];
  dom.chips.innerHTML = chips.map((group) => `
    <button class="chip" type="button" data-group="${esc(group.name)}"
            aria-pressed="${group.name === state.group}">
      ${esc(group.name)}<span class="bm-chip-count tnum">${group.count}</span>
    </button>`).join('');
}

/** @returns {Bookmark[]} */
function visibleItems() {
  const query = state.query.toLowerCase();
  const list = state.items.filter((item) => {
    if (state.group !== '全部' && item.group !== state.group) return false;
    if (!query) return true;
    const haystack = `${item.title} ${item.url} ${item.tags.join(' ')} ${item.group}`.toLowerCase();
    return haystack.includes(query);
  });
  if (state.sort === 'recent') list.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0));
  if (state.sort === 'opens') list.sort((a, b) => b.opens - a.opens);
  if (state.sort === 'name') list.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  return list;
}

/** 只有「手动排序 + 无筛选」时拖动才有确定含义 */
function canDrag() {
  return state.sort === 'manual' && state.group === '全部' && !state.query && state.items.length > 1;
}

function renderGrid() {
  const list = visibleItems();
  const drag = canDrag();
  dom.grid.classList.toggle('is-list', state.view === 'list');
  dom.grid.innerHTML = list.map((item) => cardHTML(item, drag)).join('');
  dom.grid.hidden = list.length === 0;
  renderEmpty(list.length);
}

/** @param {number} shown */
function renderEmpty(shown) {
  if (shown > 0) {
    dom.empty.hidden = true;
    return;
  }
  dom.empty.hidden = false;
  if (!state.items.length) {
    dom.emptyTitle.textContent = '还没有收藏';
    dom.emptyText.textContent = '把常逛的网站收进来，像浏览器书签栏一样，只是它属于这台机器。';
    dom.emptyActions.innerHTML = `
      <button class="btn btn--primary" type="button" data-empty="add">添加第一个</button>
      <button class="ghost-btn" type="button" data-empty="import">导入浏览器书签</button>`;
  } else {
    dom.emptyTitle.textContent = '没有匹配的收藏';
    dom.emptyText.textContent = '换个关键词，或者清掉分组筛选再看看。';
    dom.emptyActions.innerHTML = `<button class="ghost-btn" type="button" data-empty="clear">清除筛选</button>`;
  }
}

function applyView() {
  [...dom.viewSeg.querySelectorAll('[data-view]')].forEach((btn) => {
    const on = btn instanceof HTMLElement && btn.dataset.view === state.view;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  dom.grid.classList.toggle('is-list', state.view === 'list');
}

/**
 * @param {Bookmark} item
 * @param {boolean} drag
 */
function cardHTML(item, drag) {
  const tags = item.tags.map((tag) => `<span class="bm-tag">#${esc(tag)}</span>`).join('');
  return `<article class="bm-card" data-id="${item.id}" draggable="${drag}">
    <div class="bm-card-tools">
      <button type="button" data-edit="${item.id}" aria-label="编辑 ${esc(item.title)}" title="重命名 / 换分组">${icon('pencil')}</button>
      <button type="button" data-remove="${item.id}" aria-label="取消收藏 ${esc(item.title)}" title="取消收藏">${icon('star')}</button>
    </div>
    <a class="bm-card-hit" href="${esc(item.url)}" target="_blank" rel="noreferrer noopener" data-open="${item.id}" draggable="false">
      <span class="bm-card-top">
        ${glyphHTML(item)}
        <span class="bm-card-group">${esc(item.group)}</span>
      </span>
      <span class="bm-card-main">
        <b class="bm-card-title">${esc(item.title)}</b>
        <span class="bm-card-host">${esc(hostOf(item.url))}</span>
      </span>
      <span class="bm-card-foot">
        <span class="bm-card-tags">${tags}</span>
        <span class="bm-card-time tnum">${item.opens ? `${item.opens} 次 · ${ago(item.lastOpenedAt)}` : ago(item.lastOpenedAt)}</span>
        <span class="bm-card-open">打开${icon('external')}</span>
      </span>
    </a>
  </article>`;
}

/** @param {Event} ev */
function onGlyphError(ev) {
  const target = ev.target;
  if (target instanceof HTMLImageElement && target.closest('.bm-glyph')) target.remove();
}

function syncGroupList() {
  dom.groupList.innerHTML = [DEFAULT_GROUP, ...state.groups.map((group) => group.name)]
    .filter((name, index, all) => all.indexOf(name) === index)
    .map((name) => `<option value="${esc(name)}"></option>`)
    .join('');
}

// ── 卡片交互 ──────────────────────────────────────────────────

/** @param {MouseEvent} ev */
function onGridClick(ev) {
  const target = ev.target;
  if (!(target instanceof Element)) return;

  const edit = target.closest('[data-edit]');
  if (edit instanceof HTMLElement) {
    ev.preventDefault();
    const item = state.items.find((entry) => entry.id === edit.dataset.edit);
    if (item) openModal(item);
    return;
  }

  const star = target.closest('[data-remove]');
  if (star instanceof HTMLElement) {
    ev.preventDefault();
    void removeItem(star.dataset.remove ?? '');
    return;
  }

  const open = target.closest('[data-open]');
  if (open instanceof HTMLElement) {
    const id = open.dataset.open ?? '';
    const item = state.items.find((entry) => entry.id === id);
    if (!item) return;
    item.opens += 1;
    item.lastOpenedAt = Date.now();
    void touchBookmark(id).catch(() => undefined);
    // 等新标签页拿到这次点击再重绘，避免把 <a> 的默认跳转一起拆掉
    window.setTimeout(() => {
      renderGrid();
      renderRail();
    }, 120);
  }
}

/** @param {string} id */
async function removeItem(id) {
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0) return;
  const item = state.items[index];
  try {
    await removeBookmark(id);
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '删除失败', false);
    return;
  }
  state.items.splice(index, 1);
  state.groups = groupOf(state.items);
  renderAll();
  toast(`已取消收藏 <b>${esc(item.title)}</b> <button class="toast-action" type="button">撤销</button>`);
  const undo = document.querySelector('.toast-action');
  if (undo) {
    undo.addEventListener('click', () => {
      void undoRemove(item, index);
    });
  }
}

/**
 * @param {Bookmark} item
 * @param {number} index
 */
async function undoRemove(item, index) {
  try {
    const result = await addBookmark({
      url: item.url,
      title: item.title,
      group: item.group,
      tags: item.tags,
      meta: false,
    });
    const ids = state.items.map((entry) => entry.id);
    ids.splice(Math.min(index, ids.length), 0, result.item.id);
    await reorderBookmarks(ids).catch(() => undefined);
    await reload();
    toast(`已恢复 <b>${esc(item.title)}</b>`);
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '恢复失败', false);
  }
}

/** @param {Bookmark[]} items @returns {BookmarkGroup[]} */
function groupOf(items) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const item of items) counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
}

// ── 拖动排序 ──────────────────────────────────────────────────

function bindDrag() {
  /** @type {HTMLElement|null} */
  let dragged = null;

  dom.grid.addEventListener('dragstart', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const card = target.closest('.bm-card');
    if (!(card instanceof HTMLElement) || !card.draggable) {
      ev.preventDefault();
      return;
    }
    dragged = card;
    card.classList.add('is-dragging');
    if (ev.dataTransfer) {
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('text/plain', card.dataset.id ?? '');
    }
  });

  dom.grid.addEventListener('dragover', (ev) => {
    if (!dragged) return;
    ev.preventDefault();
    const over = eventCard(ev.target);
    if (!over || over === dragged) return;
    const rect = over.getBoundingClientRect();
    const after = ev.clientX > rect.left + rect.width / 2;
    over.parentElement?.insertBefore(dragged, after ? over.nextSibling : over);
  });

  dom.grid.addEventListener('dragend', () => {
    if (!dragged) return;
    dragged.classList.remove('is-dragging');
    dragged = null;
    void persistOrder();
  });

  dom.grid.addEventListener('drop', (ev) => {
    if (dragged) ev.preventDefault();
  });
}

/** @param {EventTarget|null} target */
function eventCard(target) {
  if (!(target instanceof Element)) return null;
  const card = target.closest('.bm-card');
  return card instanceof HTMLElement ? card : null;
}

async function persistOrder() {
  const ids = [...dom.grid.querySelectorAll('.bm-card')].map((card) =>
    card instanceof HTMLElement ? card.dataset.id ?? '' : '',
  ).filter(Boolean);
  if (!ids.length) return;
  /** @type {Map<string, Bookmark>} */
  const pool = new Map(state.items.map((item) => [item.id, item]));
  state.items = ids.map((id) => pool.get(id)).filter((item) => item !== undefined);
  try {
    await reorderBookmarks(ids);
    toast('顺序已保存');
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '排序保存失败', false);
  }
}

// ── 筛选条上的空状态按钮 ─────────────────────────────────────

function bindFilters() {
  dom.emptyActions.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const btn = target.closest('[data-empty]');
    if (!(btn instanceof HTMLElement)) return;
    const action = btn.dataset.empty;
    if (action === 'add') openModal();
    if (action === 'import') dom.file.click();
    if (action === 'clear') {
      state.query = '';
      state.group = '全部';
      dom.q.value = '';
      renderChips();
      renderGrid();
    }
  });
}

// ── 新建收藏 ──────────────────────────────────────────────────

function bindModal() {
  dom.modal.addEventListener('click', (ev) => {
    const target = ev.target;
    if (target instanceof Element && target.closest('[data-close]')) closeModal();
  });
  el('modal-close').addEventListener('click', closeModal);
  el('modal-cancel').addEventListener('click', closeModal);
  dom.form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void saveNew();
  });
  dom.fUrl.addEventListener('input', schedulePreview);
  dom.fUrl.addEventListener('blur', () => {
    if (dom.fUrl.value.trim()) void runPreview();
  });
}

/** @param {Bookmark} [item] 传入表示编辑，不传就是新建 */
function openModal(item) {
  editingId = item?.id ?? null;
  const editing = Boolean(item);
  dom.modal.hidden = false;
  requestAnimationFrame(() => dom.modal.classList.add('is-on'));
  el('bmm-title').textContent = editing ? '编辑收藏' : '新建收藏';
  dom.save.textContent = editing ? '保存修改' : '保存到收藏夹';

  dom.fUrl.value = item?.url ?? '';
  dom.fUrl.disabled = editing;
  dom.fTitle.value = item?.title ?? '';
  dom.fGroup.value = item ? item.group : state.group === '全部' ? '' : state.group;
  previewResult = null;
  syncGroupList();
  if (item) {
    resetPreview();
    dom.previewTitle.textContent = item.title;
    dom.previewHost.textContent = hostOf(item.url);
    dom.previewGlyph.style.setProperty('--h', String(hueOf(hostOf(item.url))));
    dom.previewGlyph.dataset.letter = letterOf(item.title);
    dom.previewGlyph.innerHTML = `<img src="${faviconURL(item)}" alt="">`;
    window.setTimeout(() => dom.fTitle.focus(), 60);
  } else {
    resetPreview();
    window.setTimeout(() => dom.fUrl.focus(), 60);
  }
}

function closeModal() {
  dom.modal.classList.remove('is-on');
  const node = dom.modal;
  window.setTimeout(() => {
    if (!node.classList.contains('is-on')) node.hidden = true;
  }, 180);
  previewResult = null;
  editingId = null;
  dom.fUrl.disabled = false;
  dom.save.removeAttribute('disabled');
}

function resetPreview() {
  dom.previewGlyph.style.setProperty('--h', '260');
  dom.previewGlyph.dataset.letter = '?';
  dom.previewGlyph.innerHTML = '';
  dom.previewTitle.textContent = '还在等网址…';
  dom.previewHost.textContent = '标题与图标会自动抓取，抓不到也能手动改';
  dom.previewBadge.hidden = true;
  dom.fTitle.placeholder = '留空则用网页标题';
}

/** @type {number|undefined} */
let previewTimer;
function schedulePreview() {
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    void runPreview();
  }, 500);
}

async function runPreview() {
  const raw = dom.fUrl.value.trim();
  if (!raw || !raw.includes('.')) {
    previewResult = null;
    resetPreview();
    return;
  }
  dom.previewTitle.textContent = '正在读取网页…';
  dom.previewHost.textContent = raw;
  try {
    const { preview } = await previewBookmark(raw);
    if (dom.fUrl.value.trim() !== raw) return; // 用户又改了，丢弃这次结果
    previewResult = preview;
    const host = preview.host;
    dom.previewGlyph.style.setProperty('--h', String(hueOf(host)));
    dom.previewGlyph.dataset.letter = letterOf(preview.title || host);
    dom.previewGlyph.innerHTML = `<img src="/api/favicon?url=${encodeURIComponent(preview.url)}" alt="">`;
    dom.previewTitle.textContent = preview.title || host;
    dom.previewHost.textContent = `${host}${preview.icon ? ' · 已读取网页图标' : ''}`;
    dom.previewBadge.hidden = false;
    if (!dom.fTitle.value.trim()) {
      dom.fTitle.placeholder = preview.title || host;
      dom.fTitle.value = preview.title && preview.title !== host ? preview.title : '';
    }
  } catch (err) {
    previewResult = null;
    dom.previewTitle.textContent = '读不到这个网址';
    dom.previewHost.textContent = err instanceof Error ? err.message : '检查一下链接是否完整';
    dom.previewBadge.hidden = true;
  }
}

async function saveNew() {
  const raw = dom.fUrl.value.trim();
  if (!editingId && !raw) {
    dom.fUrl.focus();
    return;
  }
  dom.save.setAttribute('disabled', 'disabled');
  try {
    if (editingId) {
      const id = editingId;
      const result = await updateBookmark(id, {
        title: dom.fTitle.value.trim(),
        group: dom.fGroup.value.trim() || DEFAULT_GROUP,
      });
      closeModal();
      await reload();
      dom.grid.querySelector(`[data-id="${id}"]`)?.classList.add('is-new');
      toast(`已更新 <b>${esc(result.item.title)}</b>`);
      return;
    }
    const result = await addBookmark({
      url: raw,
      title: dom.fTitle.value.trim() || previewResult?.title || '',
      group: dom.fGroup.value.trim() || DEFAULT_GROUP,
    });
    closeModal();
    state.group = '全部';
    await reload();
    const card = dom.grid.querySelector(`[data-id="${result.item.id}"]`);
    if (card instanceof HTMLElement) {
      card.classList.add('is-new');
      card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    toast(result.deduped
      ? `已经在收藏里了：<b>${esc(result.item.title)}</b>`
      : `已收藏 <b>${esc(result.item.title)}</b>`);
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '收藏失败', false);
  } finally {
    dom.save.removeAttribute('disabled');
  }
}

// ── 导入浏览器书签 ────────────────────────────────────────────

/** @param {Event} ev */
async function onImportFile(ev) {
  const input = /** @type {HTMLInputElement} */ (ev.target);
  const file = input.files?.[0];
  if (!file) return;
  dom.importBtn.setAttribute('disabled', 'disabled');
  dom.importLabel.textContent = '导入中…';
  try {
    const text = await file.text();
    const result = await importBookmarks(text);
    await reload();
    toast(`已导入 <b>${result.added}</b> 条收藏，共 ${result.total} 条`);
  } catch (err) {
    toast(err instanceof Error ? esc(err.message) : '导入失败', false);
  } finally {
    input.value = '';
    dom.importBtn.removeAttribute('disabled');
    dom.importLabel.textContent = '导入书签';
  }
}
