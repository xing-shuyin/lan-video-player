// 在线播放页：解析直链 → 走服务端中转播 HLS，带清晰度切换与上一部/下一部
import { requestJSON } from './common.js';

const HLS_URL = '/vendor/hls.light.min.mjs';

const els = {
  video: /** @type {HTMLVideoElement} */ (document.getElementById('video')),
  stageNote: /** @type {HTMLElement} */ (document.getElementById('stage-note')),
  codePill: /** @type {HTMLElement} */ (document.getElementById('code-pill')),
  watchTitle: /** @type {HTMLElement} */ (document.getElementById('watch-title')),
  quality: /** @type {HTMLSelectElement} */ (document.getElementById('quality')),
  origin: /** @type {HTMLAnchorElement} */ (document.getElementById('origin')),
  prev: /** @type {HTMLAnchorElement} */ (document.getElementById('prev')),
  next: /** @type {HTMLAnchorElement} */ (document.getElementById('next')),
  copy: /** @type {HTMLButtonElement} */ (document.getElementById('copy')),
  copyLabel: /** @type {HTMLElement} */ (document.getElementById('copy-label')),
  cover: /** @type {HTMLImageElement} */ (document.getElementById('cover')),
  detailTitle: /** @type {HTMLElement} */ (document.getElementById('detail-title')),
  detailMeta: /** @type {HTMLElement} */ (document.getElementById('detail-meta')),
  proxied: /** @type {HTMLElement} */ (document.getElementById('proxied')),
};

/** @type {any} */
let hls = null;
/** @type {any} */
let stream = null;
/** @type {any[]} */
let list = [];

/**
 * 把 surrit 的地址包成走本服务的中转地址
 * @param {string} target
 */
function proxyUrl(target) {
  return `/njav/hls?u=${encodeURIComponent(target)}`;
}

/** @param {string} text */
function note(text) {
  els.stageNote.textContent = text;
  els.stageNote.hidden = !text;
}

/**
 * @param {string} name
 */
function qualityLabel(name) {
  const m = /^(\d+)x(\d+)$/.exec(name);
  if (!m) return name || '自动';
  return `${m[2]}p`;
}

async function loadHls() {
  // hls.js 只在需要时加载；Safari/iOS 自带 HLS 引擎，不用它
  if (els.video.canPlayType('application/vnd.apple.mpegurl')) return null;
  const mod = await import(HLS_URL);
  return mod.default ?? mod.Hls ?? null;
}

/**
 * @param {any} info
 */
async function play(info) {
  stream = info;
  els.codePill.textContent = String(info.dvdId ?? '').toUpperCase();
  els.watchTitle.textContent = info.title ?? '';
  els.detailTitle.textContent = info.title ?? info.dvdId ?? '';
  els.origin.href = info.pageUrl ?? '#';
  document.title = `${String(info.dvdId ?? '').toUpperCase()} · 在线播放`;

  const meta = [];
  if (info.dvdId) meta.push(String(info.dvdId).toUpperCase());
  if (info.variants?.length) meta.push(`${info.variants.length} 档清晰度`);
  els.detailMeta.textContent = meta.join(' · ');

  if (info.cover) {
    els.cover.src = info.cover;
    els.cover.hidden = false;
    els.cover.addEventListener('error', () => {
      els.cover.hidden = true;
    }, { once: true });
  }

  const master = proxyUrl(info.master);
  els.proxied.textContent = new URL(master, location.href).toString();

  // 清晰度下拉
  els.quality.innerHTML = '<option value="-1">自动</option>';
  for (let i = 0; i < (info.variants?.length ?? 0); i++) {
    const v = info.variants[i];
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = qualityLabel(v.resolution) || `第 ${i + 1} 档`;
    els.quality.append(opt);
  }
  // 预选最高档，和 resolve 给的 best 一致
  const bestIdx = (info.variants ?? []).findIndex((/** @type {any} */ v) => v.url === info.best);
  if (bestIdx >= 0) els.quality.value = String(bestIdx);
  els.quality.disabled = !(info.variants?.length);

  note('正在加载视频…');

  const Hls = await loadHls().catch(() => null);

  if (!Hls || !Hls.isSupported?.()) {
    if (els.video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari / iOS：原生 HLS，直接给 src
      els.video.src = master;
      note('');
      void els.video.play().catch(() => {});
    } else {
      note('这个浏览器不支持 HLS 播放（试 Chrome / Edge / Safari）。');
    }
    return;
  }

  if (hls) {
    hls.destroy();
    hls = null;
  }
  hls = new Hls({ maxBufferLength: 40, backBufferLength: 20, enableWorker: true });
  hls.attachMedia(els.video);

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    note('');
    if (bestIdx >= 0) hls.currentLevel = bestIdx;
    void els.video.play().catch(() => {
      /* 自动播放被拦是正常的，用户点一下就行 */
    });
  });

  hls.on(Hls.Events.LEVEL_SWITCHED, (/** @type {any} */ _e, /** @type {any} */ data) => {
    const level = hls?.levels?.[data.level];
    if (level?.height) els.quality.value = String(data.level);
  });

  hls.on(Hls.Events.ERROR, (/** @type {any} */ _e, /** @type {any} */ data) => {
    if (!data?.fatal) return;
    const kind = data.type ?? '';
    if (kind === 'networkError') {
      note('取流失败：直链可能已过期，刷新页面重新解析。');
    } else {
      note(`播放出错：${data.details ?? kind}`);
    }
  });

  hls.loadSource(master);
}

/**
 * 从 sessionStorage 恢复搜索结果，做上一部/下一部
 * @param {string} code
 */
function restoreNeighbors(code) {
  try {
    const raw = sessionStorage.getItem('njav:list');
    list = raw ? JSON.parse(raw) : [];
  } catch {
    list = [];
  }
  if (!Array.isArray(list) || !list.length) return;
  const i = list.findIndex((/** @type {any} */ it) => it?.dvdId === code);
  if (i < 0) return;

  const prev = list[i - 1];
  const next = list[i + 1];
  if (prev?.dvdId) {
    els.prev.href = `/njav-watch?code=${encodeURIComponent(prev.dvdId)}&i=${i - 1}`;
    els.prev.hidden = false;
  }
  if (next?.dvdId) {
    els.next.href = `/njav-watch?code=${encodeURIComponent(next.dvdId)}&i=${i + 1}`;
    els.next.hidden = false;
  }
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const code = (params.get('code') ?? '').trim();
  if (!code) {
    note('缺少番号：从「在线片源」页点一部进来。');
    return;
  }

  restoreNeighbors(code);
  els.codePill.textContent = code.toUpperCase();

  try {
    const data = await requestJSON(`/api/njav/stream?code=${encodeURIComponent(code)}`);
    if (!data.ok) throw new Error(data.error || '解析失败');
    await play(data);
  } catch (err) {
    note(err instanceof Error ? err.message : String(err));
  }
}

els.quality.addEventListener('change', () => {
  if (!hls) return;
  const idx = Number.parseInt(els.quality.value, 10);
  hls.currentLevel = Number.isFinite(idx) ? idx : -1;
});

els.copy.addEventListener('click', async () => {
  if (!stream?.master) return;
  const url = new URL(proxyUrl(stream.master), location.href).toString();
  try {
    await navigator.clipboard.writeText(url);
    els.copyLabel.textContent = '已复制';
    window.setTimeout(() => (els.copyLabel.textContent = '复制播放地址'), 1600);
  } catch {
    // 非 HTTPS / 无权限时退回到选中文本
    window.prompt('复制这个地址：', url);
  }
});

// 键盘：←/→ 跳 10 秒，空格播放暂停（视频自带控件已处理大部分，这里只补大跳）
document.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
  if (e.key === 'ArrowLeft') {
    els.video.currentTime = Math.max(0, els.video.currentTime - 10);
  } else if (e.key === 'ArrowRight') {
    els.video.currentTime = Math.min(els.video.duration || Infinity, els.video.currentTime + 10);
  }
});

void boot();
