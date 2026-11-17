// 在线片源列表页：搜索（本地索引 / 实时）、来源抓取、结果网格
import { esc, icon, requestJSON, store } from './common.js';

const els = {
  q: /** @type {HTMLInputElement} */ (document.getElementById('q')),
  statPill: /** @type {HTMLElement} */ (document.getElementById('stat-pill')),
  countPill: /** @type {HTMLElement} */ (document.getElementById('count-pill')),
  modeSeg: /** @type {HTMLElement} */ (document.getElementById('mode-seg')),
  chinese: /** @type {HTMLInputElement} */ (document.getElementById('chinese')),
  grid: /** @type {HTMLElement} */ (document.getElementById('grid')),
  empty: /** @type {HTMLElement} */ (document.getElementById('empty')),
  modeHint: /** @type {HTMLElement} */ (document.getElementById('mode-hint')),
  moreWrap: /** @type {HTMLElement} */ (document.getElementById('more-wrap')),
  more: /** @type {HTMLButtonElement} */ (document.getElementById('more')),
  chips: /** @type {HTMLElement} */ (document.getElementById('quick-chips')),

  toggleIndex: /** @type {HTMLButtonElement} */ (document.getElementById('toggle-index')),
  indexPanel: /** @type {HTMLElement} */ (document.getElementById('index-panel')),
  sourceUrl: /** @type {HTMLInputElement} */ (document.getElementById('source-url')),
  sourceRange: /** @type {HTMLSelectElement} */ (document.getElementById('source-range')),
  sourceResume: /** @type {HTMLInputElement} */ (document.getElementById('source-resume')),
  startIndex: /** @type {HTMLButtonElement} */ (document.getElementById('start-index')),
  progress: /** @type {HTMLElement} */ (document.getElementById('index-progress')),
  progressText: /** @type {HTMLElement} */ (document.getElementById('index-progress-text')),
  progressPct: /** @type {HTMLElement} */ (document.getElementById('index-progress-pct')),
  barFill: /** @type {HTMLElement} */ (document.getElementById('index-bar-fill')),
  sources: /** @type {HTMLElement} */ (document.getElementById('sources')),
};

const state = {
  /** @type {'index'|'live'} */
  mode: /** @type {any} */ (store.get('njav:mode', 'index')) === 'live' ? 'live' : 'index',
  chinese: store.get('njav:chinese', false) === true,
  query: '',
  source: '',
  /** @type {any[]} */
  items: [],
  limit: 40,
  pages: 2,
  loading: false,
  /** 本地索引条数（status 拿到的） */
  indexTotal: 0,
  /** 列表请求序号：晚发的请求作废早发的，打字快或抓取收尾都不会丢掉「最后一屏」 */
  searchSeq: 0,
  /** 抓取任务的轮询次数（隔几轮补一屏新条目） */
  polls: 0,
  /** @type {number|null} */
  pollTimer: null,
};

/** @param {string} name @param {string} extra */
function iconSvg(name, extra = '') {
  return icon(name, extra);
}

/** @param {boolean} busy */
function setBusy(busy) {
  state.loading = busy;
  els.grid.classList.toggle('is-busy', busy);
  if (busy) els.grid.setAttribute('aria-busy', 'true');
  else els.grid.removeAttribute('aria-busy');
}

/** 顶部状态胶囊：索引有多少条 */
async function loadStatus() {
  try {
    const data = await requestJSON('/api/njav/status');
    const total = Number(data.total ?? 0);
    state.indexTotal = total;
    els.statPill.textContent = total ? `索引 ${total}` : '索引为空';
    els.statPill.title = total
      ? `本地索引 ${total} 条，来源 ${data.sources?.length ?? 0} 个`
      : '本地索引为空：可以搜索实时结果，或抓一个来源进来';
    renderSources(data.sources ?? []);
  } catch {
    els.statPill.textContent = '离线';
  }
}

/** 有任务在跑就接上进度：刷新页面后进度条不该消失 */
async function attachJob() {
  const job = await requestJSON('/api/njav/job').then((r) => r.job).catch(() => null);
  if (job?.running) watchJob(job);
}

/** @param {any[]} sources */
function renderSources(sources) {
  if (!sources.length) {
    els.sources.innerHTML = '';
    return;
  }
  els.sources.innerHTML = `
    <div class="njav-sources-head">已收录来源</div>
    ${sources
      .map((s) => {
        const progress = s.lastPage ? `${s.crawledPage}/${s.lastPage} 页` : `${s.crawledPage} 页`;
        return `<div class="njav-source-row">
          <span class="njav-source-label">${esc(s.label)}</span>
          <span class="njav-source-meta tnum">${esc(progress)} · ${s.count} 条</span>
        </div>`;
      })
      .join('')}`;
}

// ── 卡片 ────────────────────────────────────────────────────────

/**
 * @param {any} item
 * @param {number} index
 */
function cardHTML(item, index) {
  const duration = item.duration ? `<span class="badge-duration">${esc(item.duration)}</span>` : '';
  const sub = item.chineseSubtitle ? '<span class="badge-tag badge-tag--auto">中字</span>' : '';
  const meta = [item.dvdId?.toUpperCase?.() ?? '', item.duration ?? ''].filter(Boolean);
  return `<a class="card" href="/njav-watch?code=${encodeURIComponent(item.dvdId)}&i=${index}" data-code="${esc(item.dvdId)}" title="${esc(item.title)}">
  <div class="thumb">
    <div class="thumb-fallback">${iconSvg('film')}<span>${esc(item.dvdId)}</span></div>
    ${item.cover ? `<img src="${esc(item.cover)}" alt="" loading="lazy" decoding="async" data-cover>` : ''}
    ${sub}
    ${duration}
  </div>
  <div class="card-body">
    <div class="card-title">${esc(item.title)}</div>
    <div class="card-meta">${meta.map((m, i) => (i === 0 ? esc(m) : `<span class="sep">·</span>${esc(m)}`)).join('')}</div>
  </div>
</a>`;
}

function render() {
  if (!state.items.length) {
    els.grid.innerHTML = '';
    els.moreWrap.hidden = true;
    showEmpty(emptyText());
    return;
  }
  els.empty.hidden = true;
  els.grid.innerHTML = state.items.map((it, i) => cardHTML(it, i)).join('');
  // 外链封面可能挂掉：失败就只留占位块，别让破图标留在那儿
  for (const img of els.grid.querySelectorAll('img[data-cover]')) {
    if (!(img instanceof HTMLImageElement)) continue;
    img.addEventListener('error', () => img.remove(), { once: true });
    if (img.complete && img.naturalWidth === 0) img.remove();
  }
  els.moreWrap.hidden = state.items.length < 20;
  // 实时模式抓满当前页数就别再引诱用户点了：后面还有分页，但一次只抓一页更稳
  els.more.hidden = false;
  // 把列表存下来，播放页要用来做「上一部 / 下一部」
  try {
    sessionStorage.setItem('njav:list', JSON.stringify(state.items.slice(0, 120)));
  } catch {
    /* 隐私模式下可能写不进去，不影响播放 */
  }
}

function emptyText() {
  if (!state.query && !state.source) {
    if (state.mode === 'live') return '输入番号或关键词，从站点现抓。';
    if (!state.indexTotal) return '本地索引还是空的。点右上角「抓取来源」把一个分类抓进来，或者切到「实时」直接搜。';
    if (state.chinese) return `本地索引 ${state.indexTotal} 条，但没有一条带中字。关掉「中字」筛选就能看到全部。`;
    return `本地索引有 ${state.indexTotal} 条，这一屏却没拿到。点「再看一批」再试试。`;
  }
  const label = state.query ? `「${state.query}」` : '这个来源';
  return state.mode === 'index'
    ? `本地索引里没有匹配${label}的条目。试试切到「实时」，或先把相关分类抓进索引。`
    : `站点没有返回${label}的结果。`;
}

/** @param {string} text */
function showEmpty(text) {
  els.empty.hidden = false;
  els.empty.innerHTML = `<div class="njav-empty-inner">
    <span class="njav-empty-icon">${iconSvg('search')}</span>
    <p>${esc(text)}</p>
  </div>`;
}

// ── 搜索 ────────────────────────────────────────────────────────

function updateModeHint() {
  if (state.mode === 'live') {
    els.modeHint.innerHTML = '实时抓取站点搜索页，结果最新但不落盘';
    els.more.textContent = '再多抓一页';
    return;
  }
  // 没有关键词不是「没结果」，是「翻索引」：说清楚这一屏按什么排的
  els.modeHint.innerHTML = state.query
    ? `本地索引搜索，毫秒级${state.indexTotal ? `；索引 ${state.indexTotal} 条` : '；索引还是空的'}`
    : state.indexTotal
      ? `索引 ${state.indexTotal} 条 · 最新收录在前`
      : '索引还是空的，点右上角「抓取来源」搬一个分类进来';
  els.more.textContent = '再看一批';
}

/**
 * 顶部那行提示：有关键词说命中几条，没关键词说清这一屏是什么（最新收录）
 * @param {any} data
 * @param {string} q
 */
function hintFor(data, q) {
  if (data.mode === 'index') {
    const total = Number(data.total ?? 0);
    return q || state.source
      ? `本地命中 ${state.items.length} 条（索引 ${total} 条）`
      : `索引 ${total} 条 · 最新收录在前`;
  }
  const note = data.lastPage ? `，站上共 ${esc(String(data.lastPage))} 页` : '';
  return `实时抓到 ${state.items.length} 条${note}`;
}

async function doSearch({ append = false } = {}) {
  const q = state.query.trim();
  // 慢请求不该盖掉新请求：打字打到一半、抓取刚收尾，都以最后一次为准
  const seq = ++state.searchSeq;

  if (state.mode === 'index' && !state.indexTotal) {
    // 索引可能还没加载好，先刷新一次状态
    await loadStatus();
    if (seq !== state.searchSeq) return;
  }

  if (!append) {
    state.limit = 40;
    state.pages = 2;
  } else if (state.mode === 'index') {
    state.limit = Math.min(200, state.limit + 40);
  } else {
    state.pages = Math.min(6, state.pages + 1);
  }

  // 实时模式没有关键词（也没有来源）就没有可抓的页
  if (state.mode === 'live' && !q && !state.source) {
    state.items = [];
    els.countPill.textContent = '0';
    render();
    return;
  }

  setBusy(true);
  try {
    const params = new URLSearchParams({ mode: state.mode, limit: String(state.limit), pages: String(state.pages) });
    if (q) params.set('q', q);
    if (state.source) params.set('source', state.source);
    if (state.chinese) params.set('chinese', '1');

    const data = await requestJSON(`/api/njav/search?${params}`);
    if (seq !== state.searchSeq) return;
    state.items = Array.isArray(data.items) ? data.items : [];
    els.countPill.textContent = String(state.items.length);
    render();
    els.modeHint.innerHTML = hintFor(data, q);
    syncUrl();
  } catch (err) {
    if (seq !== state.searchSeq) return;
    state.items = [];
    els.countPill.textContent = '0';
    render();
    showEmpty(err instanceof Error ? err.message : String(err));
  } finally {
    if (seq === state.searchSeq) setBusy(false);
  }
}

function syncUrl() {
  const params = new URLSearchParams();
  if (state.query) params.set('q', state.query);
  if (state.mode !== 'index') params.set('mode', state.mode);
  if (state.chinese) params.set('chinese', '1');
  if (state.source) params.set('source', state.source);
  const qs = params.toString();
  history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
}

// ── 索引任务 ────────────────────────────────────────────────────

/** @param {any} job */
function watchJob(job) {
  els.indexPanel.hidden = false;
  els.toggleIndex.setAttribute('aria-expanded', 'true');
  els.progress.hidden = false;
  els.startIndex.disabled = Boolean(job.running);

  const total = job.total || 0;
  const page = job.page || 0;
  const pct = total ? Math.min(100, (page / total) * 100) : 0;
  els.barFill.style.width = `${pct.toFixed(1)}%`;
  els.progressPct.textContent = total ? `${page}/${total} 页` : page ? `${page} 页` : '';
  els.progressText.textContent = job.error
    ? `失败：${job.error}`
    : job.running
      ? `${job.label || '抓取中'} · 已抓 ${page} 页`
      : `完成：新增 ${job.added} 条，索引共 ${job.count} 条`;

  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (job.running) {
    // 索引一直在长，列表也该跟着长：隔几轮补一屏，别让人盯着抓取前的旧屏
    state.polls++;
    if (state.polls % 8 === 0) void refreshIndexView();
    state.pollTimer = window.setTimeout(async () => {
      try {
        const next = await requestJSON('/api/njav/job');
        if (next.job) watchJob(next.job);
      } catch {
        /* 网络抖动，下一轮再说 */
      }
    }, 1200);
  } else {
    els.startIndex.disabled = false;
    // 抓完立刻对齐数字与列表，新条目当场就在，不用手动再搜一次
    void refreshIndexView();
  }
}

/** 索引被改过（抓取中 / 抓完）：数字、提示、列表一起对齐 */
async function refreshIndexView() {
  await loadStatus();
  if (state.mode !== 'index') return;
  updateModeHint();
  await doSearch();
}

async function startIndex() {
  const source = els.sourceUrl.value.trim();
  if (!source) {
    els.sourceUrl.focus();
    return;
  }
  const range = els.sourceRange.value;
  state.polls = 0;
  els.startIndex.disabled = true;
  els.progress.hidden = false;
  els.progressText.textContent = '提交任务…';
  els.progressPct.textContent = '';
  els.barFill.style.width = '0%';
  try {
    const data = await requestJSON('/api/njav/index', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source,
        all: range === 'all',
        pages: range === 'all' ? 0 : Number.parseInt(range, 10),
        resume: els.sourceResume.checked,
      }),
    });
    if (data.job) watchJob(data.job);
  } catch (err) {
    els.progressText.textContent = err instanceof Error ? err.message : String(err);
    els.startIndex.disabled = false;
  }
}

// ── 事件 ────────────────────────────────────────────────────────

let debounce = 0;
els.q.addEventListener('input', () => {
  state.query = els.q.value;
  state.source = '';
  if (state.mode !== 'index') return; // 实时模式只在回车 / 防抖后搜
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => void doSearch(), 280);
});

els.q.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    state.query = els.q.value;
    state.source = '';
    window.clearTimeout(debounce);
    void doSearch();
  }
});

// "/" 聚焦搜索框
document.addEventListener('keydown', (e) => {
  if (e.key === '/' && document.activeElement !== els.q) {
    e.preventDefault();
    els.q.focus();
    els.q.select();
  }
});

els.modeSeg.addEventListener('click', (e) => {
  const btn = e.target instanceof Element ? e.target.closest('button[data-mode]') : null;
  if (!(btn instanceof HTMLButtonElement)) return;
  const mode = btn.dataset.mode === 'live' ? 'live' : 'index';
  if (mode === state.mode) return;
  state.mode = mode;
  store.set('njav:mode', mode);
  for (const b of els.modeSeg.querySelectorAll('button')) {
    const on = b === btn;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  state.source = '';
  updateModeHint();
  // 空关键词也要拉一次：索引模式翻的是片单，实时模式则清屏并提示
  void doSearch();
});

els.chinese.addEventListener('change', () => {
  state.chinese = els.chinese.checked;
  store.set('njav:chinese', state.chinese);
  void doSearch();
});

els.chips.addEventListener('click', (e) => {
  const chip = e.target instanceof Element ? e.target.closest('.chip') : null;
  if (!(chip instanceof HTMLElement)) return;
  const kind = chip.dataset.kind;
  const value = chip.dataset.value ?? '';
  state.query = '';
  els.q.value = '';
  state.source = kind === 'genre'
    ? `https://njavtv.com/dm796/cn/genres/${encodeURIComponent(value)}`
    : `https://njavtv.com/cn/${encodeURIComponent(value)}`;
  // 分类 / 频道只能实时抓
  if (state.mode !== 'live') {
    state.mode = 'live';
    store.set('njav:mode', 'live');
    for (const b of els.modeSeg.querySelectorAll('button')) {
      const on = b.dataset.mode === 'live';
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    updateModeHint();
  }
  void doSearch();
});

els.more.addEventListener('click', () => void doSearch({ append: true }));

els.toggleIndex.addEventListener('click', () => {
  const open = els.indexPanel.hidden;
  els.indexPanel.hidden = !open;
  els.toggleIndex.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    els.sourceUrl.focus();
    void loadStatus();
    void attachJob();
  }
});

els.startIndex.addEventListener('click', () => void startIndex());

// ── 启动 ────────────────────────────────────────────────────────

async function boot() {
  // 恢复上次的查询
  const params = new URLSearchParams(location.search);
  const q = params.get('q') ?? '';
  const mode = params.get('mode');
  const source = params.get('source') ?? '';

  if (mode === 'live' || mode === 'index') {
    state.mode = mode;
    for (const b of els.modeSeg.querySelectorAll('button')) {
      const on = b.dataset.mode === state.mode;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  if (params.get('chinese') === '1') {
    state.chinese = true;
    els.chinese.checked = true;
  } else {
    els.chinese.checked = state.chinese;
  }

  els.q.value = q;
  state.query = q;
  state.source = source;
  updateModeHint();
  await loadStatus();
  await attachJob();

  // 空关键词不是「没结果」，是「翻索引」：刷新后默认就该看见片单
  await doSearch();
}

void boot();
