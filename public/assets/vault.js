// 文件保险箱页：浏览本地目录 → 批量导入（移动+隐藏）→ 播放 / 还原 / 删除
/** @typedef {import('./types.js').VaultItem} VaultItem */
/** @typedef {import('./types.js').WatchDir} WatchDir */

import { icon, esc, fmtSize, getJSON, postJSON, store, apiFetch } from './common.js';
import { mountBookmarksBar } from './bookmarks-bar.js';
import { authStatus, unlock } from './auth.js';
import { createUploader, enableDropZone } from './upload.js';

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const els = {
  drives: $('drives'),
  crumbs: $('crumbs'),
  upBtn: /** @type {HTMLButtonElement} */ ($('upBtn')),
  fsList: $('fsList'),
  fsMeta: $('fsMeta'),
  selAll: /** @type {HTMLInputElement} */ ($('selAll')),
  importSel: /** @type {HTMLButtonElement} */ ($('importSel')),
  importAll: /** @type {HTMLButtonElement} */ ($('importAll')),
  importStore: /** @type {HTMLInputElement} */ ($('importStore')),
  vaultList: $('vaultList'),
  vaultEmpty: $('vaultEmpty'),
  vaultMeta: $('vaultMeta'),
  vaultStat: $('vaultStat'),
  watchList: $('watchList'),
  watchModeNote: $('watchModeNote'),
  watchRecursive: /** @type {HTMLInputElement} */ ($('watchRecursive')),
  watchCurrent: /** @type {HTMLButtonElement} */ ($('watchCurrent')),
  collectNow: /** @type {HTMLButtonElement} */ ($('collectNow')),
  collectNote: $('collectNote'),
  toasts: $('toasts'),
  playerModal: $('playerModal'),
  pmVideo: /** @type {HTMLVideoElement} */ ($('pmVideo')),
  pmTitle: $('pmTitle'),
  pmDownload: /** @type {HTMLAnchorElement} */ ($('pmDownload')),
  pmClose: $('pmClose'),
};

const state = {
  cwd: '',
  parent: /** @type {string|null} */ (null),
  /** @type {Array<{name: string, path: string, label: string}>} */
  drives: [],
  /** @type {Array<{name: string, path: string}>} */
  dirs: [],
  /** @type {Array<{name: string, path: string, size: number, mtime: number}>} */
  files: [],
  /** @type {Set<string>} */
  selected: new Set(),
  /** @type {VaultItem[]} */
  items: [],
  /** @type {WatchDir[]} */
  watch: [],
  /** @type {string|null} */
  confirmId: null,
  /** @type {number|undefined} */
  confirmTimer: undefined,
  busy: false,
};

void boot();
void mountBookmarksBar();

async function boot() {
  bind();
  const uploader = createUploader({
    panel: $('uploadPanel'),
    root: () => 'vault',
    notify: (message) => toast(message),
    onDone: () => { void loadVault(); },
  });
  uploader.bind($('vaultUpload'));
  enableDropZone(uploader);

  const status = await authStatus();
  if (status.admin) {
    try {
      const data = await getJSON('/api/fs/drives');
      state.drives = data.drives ?? [];
    } catch {
      state.drives = [];
    }
    renderDrives();
    await loadVault();
  } else {
    // 没权限就别主动拉目录：否则一进页面就吃 401，看着像坏了
    els.fsList.innerHTML = `<div class="state" style="padding:40px 10px">
      <p>浏览本地目录需要管理权限。</p>
      <p class="muted">在顶栏设置访问密码，或用管理令牌解锁后再来。</p>
    </div>`;
    renderVaultLocked();
  }

  const saved = String(store.get('vaultCwd', '') ?? '');
  const fromUrl = new URLSearchParams(location.search).get('dir') ?? '';
  const start = fromUrl || saved || state.drives.find((d) => d.path !== 'C:\\')?.path || state.drives[0]?.path || '';
  if (status.admin && start) await nav(start);
}

function bind() {
  els.upBtn.addEventListener('click', () => {
    if (state.parent) void nav(state.parent);
  });
  els.selAll.addEventListener('change', () => {
    state.selected.clear();
    if (els.selAll.checked) for (const f of state.files) state.selected.add(f.path);
    renderFs();
  });
  els.importSel.addEventListener('click', () => {
    void doImport([...state.selected]);
  });
  els.importAll.addEventListener('click', () => {
    void doImport(state.files.map((f) => f.path));
  });
  els.importStore.addEventListener('change', () => void saveStoreMode());
  els.watchCurrent.addEventListener('click', () => {
    void addWatch(state.cwd);
  });
  els.collectNow.addEventListener('click', () => {
    void collectNow();
  });
  els.pmClose.addEventListener('click', closePlayer);
  els.playerModal.addEventListener('click', (ev) => {
    if (ev.target === els.playerModal) closePlayer();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (!els.playerModal.hidden) closePlayer();
    }
  });
}

/* ────────────────────────────── 目录浏览 ────────────────────────────── */

/** @param {string} target */
async function nav(target) {
  try {
    const data = await getJSON(`/api/fs/list?path=${encodeURIComponent(target)}`);
    state.cwd = data.path;
    state.parent = data.parent ?? null;
    state.dirs = data.dirs ?? [];
    state.files = data.files ?? [];
    state.selected.clear();
    els.selAll.checked = false;
    store.set('vaultCwd', state.cwd);
    renderCrumbs();
    renderFs();
  } catch (err) {
    toast(`打不开这个目录：${err instanceof Error ? err.message : err}`);
  }
}

function renderDrives() {
  els.drives.innerHTML = state.drives
    .map((d) => `<button class="chip" type="button" data-drive="${esc(d.path)}">${esc(d.name)}</button>`)
    .join('');
  els.drives.querySelectorAll('[data-drive]').forEach((btn) => {
    btn.addEventListener('click', () => void nav(btn.getAttribute('data-drive') ?? ''));
  });
}

function renderCrumbs() {
  const parts = segmentsOf(state.cwd);
  els.crumbs.innerHTML = parts
    .map((part, i) => {
      const isLast = i === parts.length - 1;
      const sep = i === 0 ? '' : '<span class="crumb-sep">›</span>';
      return `${sep}<button class="crumb" type="button" data-path="${esc(part.path)}" ${isLast ? 'style="color:#fff"' : ''}>${esc(part.label)}</button>`;
    })
    .join('');
  els.crumbs.querySelectorAll('[data-path]').forEach((btn) => {
    btn.addEventListener('click', () => void nav(btn.getAttribute('data-path') ?? ''));
  });
  els.upBtn.disabled = !state.parent;
}

/**
 * 把路径拆成面包屑
 * @param {string} target
 */
function segmentsOf(target) {
  const parts = target.split(/[\\/]+/).filter(Boolean);
  /** @type {Array<{label: string, path: string}>} */
  const out = [];
  const isWin = /^[A-Za-z]:$/.test(parts[0] ?? '');
  if (isWin) {
    out.push({ label: `${parts[0]}\\`, path: `${parts[0]}\\` });
    parts.shift();
  } else {
    out.push({ label: '/', path: '/' });
  }
  let acc = out[0].path;
  for (const part of parts) {
    acc = acc.endsWith('\\') || acc.endsWith('/') ? `${acc}${part}` : `${acc}\\${part}`;
    out.push({ label: part, path: acc });
  }
  return out;
}

function renderFs() {
  const total = state.files.length;
  const toVault = els.importStore.checked;
  els.fsMeta.textContent = `${state.dirs.length} 个文件夹 · ${total} 个视频`;
  els.importAll.disabled = total === 0 || state.busy;
  els.importSel.disabled = state.selected.size === 0 || state.busy;
  if (state.busy) {
    els.importSel.textContent = '处理中…';
    els.importAll.textContent = '处理中…';
    return;
  }
  const sel = `${state.selected.size} 个`;
  els.importSel.textContent = toVault
    ? (state.selected.size ? `导入选中 ${sel}` : '导入选中')
    : (state.selected.size ? `加入选中 ${sel}` : '加入选中');
  els.importAll.textContent = toVault
    ? (total ? `导入本目录全部 ${total} 个` : '导入本目录全部')
    : (total ? `加入本目录全部 ${total} 个` : '加入本目录全部');

  if (!state.dirs.length && !total) {
    els.fsList.innerHTML = `<div class="state" style="padding:40px 10px">
      ${icon('folder')}<p>这个目录里没有子文件夹，也没有视频文件。</p></div>`;
    return;
  }

  const dirRows = state.dirs
    .map(
      (d) => `<button class="fs-row fs-row--dir" type="button" data-dir="${esc(d.path)}">
        ${icon('folder')}<span class="name">${esc(d.name)}</span>${icon('chevron-right')}
      </button>`,
    )
    .join('');

  const fileRows = state.files
    .map(
      (f) => `<label class="fs-row">
        <input type="checkbox" data-file="${esc(f.path)}" ${state.selected.has(f.path) ? 'checked' : ''}>
        ${icon('film')}
        <span class="name">${esc(f.name)}</span>
        <span class="size">${fmtSize(f.size)}</span>
      </label>`,
    )
    .join('');

  els.fsList.innerHTML = dirRows + fileRows;

  els.fsList.querySelectorAll('[data-dir]').forEach((btn) => {
    btn.addEventListener('click', () => void nav(btn.getAttribute('data-dir') ?? ''));
  });
  els.fsList.querySelectorAll('[data-file]').forEach((box) => {
    box.addEventListener('change', () => {
      const path = box.getAttribute('data-file') ?? '';
      const input = /** @type {HTMLInputElement} */ (box);
      if (input.checked) state.selected.add(path);
      else state.selected.delete(path);
      els.selAll.checked = state.files.length > 0 && state.selected.size === state.files.length;
      els.importSel.disabled = state.selected.size === 0 || state.busy;
      els.importSel.textContent = state.selected.size ? `导入选中 ${state.selected.size} 个` : '导入选中';
    });
  });
}

/* ────────────────────────────── 保险箱 ────────────────────────────── */

async function loadVault() {
  try {
    const data = await getJSON('/api/vault');
    state.items = data.items ?? [];
    state.watch = data.watch ?? [];
    if (!els.importStore.disabled) els.importStore.checked = Boolean(data.storeToVault);
    els.vaultStat.textContent = describe(data.count ?? 0, data.bytes ?? 0);
    renderVault();
    renderWatch();
    renderFs();
  } catch (err) {
    const status = await authStatus(true);
    if (!status.admin) {
      renderVaultLocked();
      return;
    }
    els.vaultMeta.textContent = '读取失败';
    toast(`读取保险箱失败：${err instanceof Error ? err.message : err}`);
  }
}

function renderVaultLocked() {
  els.vaultStat.textContent = '需要解锁';
  els.vaultMeta.textContent = '需要解锁';
  els.vaultList.innerHTML = `<div class="state"><p>保险箱里的内容需要管理权限才能查看。</p><button class="btn btn--primary" id="vaultUnlock" type="button">输入访问密码 / 令牌解锁</button></div>`;
  document.getElementById('vaultUnlock')?.addEventListener('click', () => void unlock());
}

function renderVault() {
  const bytes = state.items.reduce((s, i) => s + i.size, 0);
  els.vaultMeta.textContent = state.items.length ? describe(state.items.length, bytes) : '空';
  els.vaultEmpty.hidden = state.items.length > 0;

  els.vaultList.innerHTML = state.items
    .map((item) => {
      const when = new Date(item.importedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const confirming = state.confirmId === item.id;
      return `<div class="vault-item" data-id="${esc(item.id)}">
        <span class="vi-icon">${icon('film')}</span>
        <span class="vi-body">
          <span class="vi-name" title="${esc(item.name)}">${esc(item.name)}</span>
          <span class="vi-meta">${fmtSize(item.size)} · ${esc(when)} · 原位置 ${esc(item.originalPath)}</span>
        </span>
        <span class="vi-actions">
          <button class="icon-action" type="button" data-play="${esc(item.id)}" title="播放">${icon('play')}</button>
          <button class="icon-action" type="button" data-restore="${esc(item.id)}" title="还原到原位置">${icon('replay')}</button>
          <button class="icon-action is-danger ${confirming ? 'is-confirm' : ''}" type="button" data-delete="${esc(item.id)}" title="永久删除">
            ${confirming ? '确认删除' : icon('close')}
          </button>
        </span>
      </div>`;
    })
    .join('');

  els.vaultList.querySelectorAll('[data-play]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.items.find((i) => i.id === btn.getAttribute('data-play'));
      if (item) playItem(item);
    });
  });
  els.vaultList.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.addEventListener('click', () => void restoreItem(btn.getAttribute('data-restore') ?? ''));
  });
  els.vaultList.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', () => void deleteItem(btn.getAttribute('data-delete') ?? ''));
  });
}

/**
 * 导入一批文件
 * @param {string[]} paths
 */
async function doImport(paths) {
  if (!paths.length || state.busy) return;
  const toVault = els.importStore.checked;
  state.busy = true;
  els.importSel.disabled = true;
  els.importAll.disabled = true;
  renderFs();

  try {
    const res = await postJSON('/api/vault/import', { paths, store: toVault });
    const okCount = toVault ? (res.imported?.length ?? 0) : (res.linked?.length ?? 0);
    const failed = res.failed ?? [];
    if (okCount) {
      toast(toVault
        ? `已存入保险箱 ${okCount} 个视频，首页已经能看到了`
        : `已加入媒体库 ${okCount} 个视频（原文件留在原位）`);
    }
    if (failed.length) {
      toast(`有 ${failed.length} 个没能添加：${failed[0].error}`);
    }
    await Promise.all([loadVault(), nav(state.cwd)]);
  } catch (err) {
    toast(`导入失败：${err instanceof Error ? err.message : err}`);
  } finally {
    state.busy = false;
    renderFs();
  }
}

/** @param {string} id */
async function restoreItem(id) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  try {
    const res = await postJSON('/api/vault/restore', { ids: [id] });
    if (res.failed?.length) toast(`还原失败：${res.failed[0].error}`);
    else toast(`已还原到原位置，并从媒体库移除`);
    await loadVault();
  } catch (err) {
    toast(`还原失败：${err instanceof Error ? err.message : err}`);
  }
}

/** @param {string} id */
async function deleteItem(id) {
  if (state.confirmId !== id) {
    // 第一次点击只是"上膛"，3 秒内再点才真删
    state.confirmId = id;
    renderVault();
    if (state.confirmTimer) window.clearTimeout(state.confirmTimer);
    state.confirmTimer = window.setTimeout(() => {
      state.confirmId = null;
      renderVault();
    }, 3000);
    return;
  }

  state.confirmId = null;
  if (state.confirmTimer) window.clearTimeout(state.confirmTimer);
  try {
    const res = await postJSON('/api/vault/delete', { ids: [id] });
    toast(`已永久删除 ${res.removed ?? 0} 个文件`);
    await loadVault();
  } catch (err) {
    toast(`删除失败：${err instanceof Error ? err.message : err}`);
  }
}

/** @param {VaultItem} item */
function playItem(item) {
  els.pmTitle.textContent = item.name;
  els.pmDownload.href = `/api/vault/file/${item.id}`;
  els.pmVideo.src = `/api/vault/media/${item.id}`;
  els.playerModal.hidden = false;
  void els.pmVideo.play().catch(() => {});
}

function closePlayer() {
  els.pmVideo.pause();
  els.pmVideo.removeAttribute('src');
  els.pmVideo.load();
  els.playerModal.hidden = true;
}

/* ────────────────────────────── 监视目录 ────────────────────────────── */

async function saveStoreMode() {
  const next = els.importStore.checked;
  els.importStore.disabled = true;
  try {
    const res = await postJSON('/api/vault/mode', { store: next });
    els.importStore.checked = Boolean(res.storeToVault);
    renderWatchMode();
    renderFs();
  } catch (err) {
    els.importStore.checked = !next;
    renderFs();
    toast(`保存收纳方式失败：${err instanceof Error ? err.message : err}`);
  } finally {
    els.importStore.disabled = false;
  }
}

function watchModeText() {
  return els.importStore.checked
    ? '放进这些目录的新视频会被自动搬进保险箱'
    : '放进这些目录的新视频只会加入媒体库，留在原位';
}

function renderWatchMode() {
  els.watchModeNote.textContent = watchModeText();
}

function renderWatch() {
  renderWatchMode();
  els.watchList.innerHTML = state.watch.length
    ? state.watch
        .map(
          (w) => `<div class="watch-row">
            ${icon('folder')}
            <span class="path" title="${esc(w.path)}">${esc(w.path)}</span>
            <span class="pill">${w.recursive ? '含子目录' : '仅本层'}</span>
            <button class="mini-btn" type="button" data-unwatch="${esc(w.path)}">停止监视</button>
          </div>`,
        )
        .join('')
    : `<div class="muted" style="font-size:12px;padding:2px 2px 8px">还没有监视任何目录。把当前目录加进来，之后放进去的视频会${els.importStore.checked ? '自动搬进保险箱' : '自动加入媒体库（留在原位）'}。</div>`;

  els.watchList.querySelectorAll('[data-unwatch]').forEach((btn) => {
    btn.addEventListener('click', () => void removeWatch(btn.getAttribute('data-unwatch') ?? ''));
  });
}

/** @param {string} target */
async function addWatch(target) {
  if (!target) return;
  try {
    const res = await postJSON('/api/vault/watch', { path: target, recursive: els.watchRecursive.checked });
    state.watch = res.watch ?? [];
    renderWatch();
    toast(`已监视：${target}`);
  } catch (err) {
    toast(`添加失败：${err instanceof Error ? err.message : err}`);
  }
}

/** @param {string} target */
async function removeWatch(target) {
  try {
    const res = await apiFetch(`/api/vault/watch?path=${encodeURIComponent(target)}`, { method: 'DELETE' });
    const data = await res.json();
    state.watch = data.watch ?? [];
    renderWatch();
    toast('已停止监视');
  } catch (err) {
    toast(`操作失败：${err instanceof Error ? err.message : err}`);
  }
}

async function collectNow() {
  els.collectNow.disabled = true;
  els.collectNote.textContent = '扫描中…';
  try {
    const res = await postJSON('/api/vault/collect', {});
    const imported = (res.report ?? []).reduce((/** @type {number} */ sum, /** @type {{imported?: number}} */ r) => sum + (r.imported ?? 0), 0);
    const toVault = els.importStore.checked;
    els.collectNote.textContent = imported ? `本次${toVault ? '收纳' : '加入'} ${imported} 个` : '没有发现新视频';
    if (imported) {
      toast(toVault ? `收纳完成，${imported} 个视频已存入保险箱` : `加入完成，${imported} 个视频已加入媒体库（留在原位）`);
      await loadVault();
      await nav(state.cwd);
    }
  } catch (err) {
    els.collectNote.textContent = '';
    toast(`收纳失败：${err instanceof Error ? err.message : err}`);
  } finally {
    els.collectNow.disabled = false;
    window.setTimeout(() => {
      els.collectNote.textContent = '';
    }, 5000);
  }
}

/* ────────────────────────────── 小工具 ────────────────────────────── */

/** @param {number} count @param {number} bytes */
function describe(count, bytes) {
  const size = fmtSize(bytes);
  return size ? `${count} 个 · ${size}` : `${count} 个`;
}

/** @param {string} message */
function toast(message) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  els.toasts.appendChild(node);
  window.setTimeout(() => {
    node.style.transition = 'opacity .25s, transform .25s';
    node.style.opacity = '0';
    node.style.transform = 'translateY(-6px)';
    window.setTimeout(() => node.remove(), 260);
  }, 2400);
}
