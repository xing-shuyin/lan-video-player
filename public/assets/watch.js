// 播放页：自定义控制条、进度记忆、外挂字幕、拖动预览、结束页
/** @typedef {import('./types.js').Item} Item */
/** @typedef {import('./types.js').ItemResponse} ItemResponse */
/** @typedef {import('./types.js').Rendition} Rendition */

import { icon, esc, fmtTime, fmtSize, epLabel, resolutionLabel, getJSON, postJSON, requestJSON, store, profileId, apiFetch } from './common.js';
import { createToast, createHud, copyText } from './ui.js';
import { mediaUrl, posterUrl, previewUrl, subUrl } from './media.js';
import { createClipPanel } from './clip.js';
import { createTagPanel } from './tag.js';
import { openMoveDialog } from './move.js';
import { mountBookmarksBar } from './bookmarks-bar.js';
import { seriesKeyOf, compareEpisodes } from './series-model.js';

/**
 * @param {string} id
 * @returns {HTMLElement}
 */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const stage = $('stage');
const video = /** @type {HTMLVideoElement} */ ($('video'));
const seek = $('seek');
const seekPlayed = $('seekPlayed');
const seekBuffer = $('seekBuffer');
const seekHandle = $('seekHandle');
const preview = $('preview');
const previewImg = /** @type {HTMLImageElement} */ ($('previewImg'));
const previewTime = $('previewTime');
const curTime = $('curTime');
const durTime = $('durTime');
const playBtn = $('playBtn');
const prevBtn = /** @type {HTMLButtonElement} */ ($('prevBtn'));
const nextBtn = /** @type {HTMLButtonElement} */ ($('nextBtn'));
const muteBtn = $('muteBtn');
const volumeInput = /** @type {HTMLInputElement} */ ($('volume'));
const ccBtn = /** @type {HTMLButtonElement} */ ($('ccBtn'));
const ccMenu = $('ccMenu');
const speedBtn = $('speedBtn');
const speedMenu = $('speedMenu');
const pipBtn = $('pipBtn');
const fsBtn = $('fsBtn');
const vtitle = $('vtitle');
const vmeta = $('vmeta');
const toasts = $('toasts');
const toast = createToast(toasts);
const hud = createHud(stage);
const downloadBtn = $('downloadBtn');
const shotBtn = $('shotBtn');
const copyBtn = $('copyBtn');
const shareBtn = $('shareBtn');
const watchedBtn = $('watchedBtn');
const subFile = /** @type {HTMLInputElement} */ ($('subFile'));
const helpSheet = /** @type {HTMLDialogElement} */ ($('helpSheet'));
const helpGrid = $('helpGrid');
const ends = $('ends');
const endsTitle = $('endsTitle');
const endsText = $('endsText');
const endsReplay = $('endsReplay');
const endsNext = /** @type {HTMLAnchorElement} */ ($('endsNext'));
const errorPanel = $('error');
const errText = $('errText');
const errPath = $('errPath');
const errRetry = $('errRetry');
const errDownload = /** @type {HTMLAnchorElement} */ ($('errDownload'));
const loading = $('loading');
const bigPlay = $('bigPlay');
const qualityBtn = /** @type {HTMLButtonElement} */ ($('qualityBtn'));
const qualityMenu = $('qualityMenu');
const loadingText = $('loadingText');
const subtitlesEl = $('subtitles');
const moreBtn = $('moreBtn');
const moreMenu = $('moreMenu');
const modeBtn = $('modeBtn');
const sheet = /** @type {HTMLDialogElement} */ ($('sheet'));
const sheetTitle = $('sheetTitle');
const sheetNote = $('sheetNote');
const sheetInput = /** @type {HTMLInputElement} */ ($('sheetInput'));
const sheetOk = /** @type {HTMLButtonElement} */ ($('sheetOk'));

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SAVE_INTERVAL = 5000;
const IDLE_MS = 2600;

const itemId = (() => {
  const segs = location.pathname.split('/').filter(Boolean);
  if (segs[0] === 'watch' && segs[1]) return decodeURIComponent(segs[1]);
  return new URLSearchParams(location.search).get('id') ?? '';
})();

/** 分享链接模式下，下载权限由令牌决定 */
const shareToken = new URLSearchParams(location.search).get('share') ?? '';

const clipPanel = createClipPanel({
  getTime: () => uiPosition(),
  itemId: () => state.item?.id ?? '',
  toast: (message) => toast(message),
  ask: (opts) => askSheet(opts),
});

const tagPanel = createTagPanel({
  getTime: () => uiPosition(),
  itemId: () => state.item?.id ?? '',
  seek: (time) => seekTo(time),
  toast: (message) => toast(message),
  ask: (opts) => askSheet(opts),
});

const state = {
  /** @type {Item|null} */ item: null,
  /** @type {Item|null} */ prev: null,
  /** @type {Item|null} */ next: null,
  subIndex: -1,
  subOffset: 0,
  /** @type {string|null} 当前字幕的稳定标识，用于记住选择 */
  subKey: null,
  /** @type {{key: string|null, offset: number, size: 'sm'|'md'|'lg'}|null} */
  subPrefs: null,
  /** @type {'sm'|'md'|'lg'} */ subSize: /** @type {any} */ (store.get('subSize', 'md')),
  /** @type {number|undefined} 单击的延迟定时器（等一等看是不是双击） */
  tapTimer: undefined,
  /** @type {number} 上一次单击的时间，用来认双击 */
  lastTapAt: 0,
  /** @type {boolean} 手指落下那一刻控制层是不是收起的（要在 poke 之前记下来） */
  idleAtDown: false,
  /** @type {boolean} */
  suppressClick: false,
  /** @type {string} */
  lastPointerType: 'mouse',
  /** @type {boolean} */
  longPress: false,
  /** @type {number} */
  brightness: 1,
  /** @type {number} */
  lastMediaUpdate: 0,
  /** @type {boolean} */
  exporting: false,
  dragging: false,
  pendingSeek: 0,
  lastSaved: -1,
  previewSecond: -1,
  previewEnabled: true,
  /** @type {HTMLTrackElement|null} */ trackEl: null,
  /** @type {number|undefined} */ rafId: undefined,
  /** @type {number|undefined} */ idleTimer: undefined,
  /** @type {number|undefined} */ frameWatch: undefined,
  /** @type {number|undefined} */ autoNextTimer: undefined,
  countdown: 0,
  /** @type {number|undefined} */ durationFixTimer: undefined,
  hinted: false,
  /** 锁屏防误触：只留侧边栏的解锁按钮 */
  locked: false,
  /** 新页面第一次就绪时自动开播 */
  expectAutoplay: false,

  // ── 转码相关 ──
  /** @type {{available: boolean, encoder: string|null, hardware: boolean, qualities: Array<{value: string, label: string}>}|null} */
  caps: null,
  /** @type {'native'|'hls'|'cache'} */
  mode: 'native',
  /** @type {any} */
  hls: null,
  /** @type {{sid: string, playlist?: string, start: number, mode: string, quality: string, encoder: string, hardware: boolean, cached?: boolean, file?: string}|null} */
  session: null,
  /** @type {Rendition[]} */
  renditions: [],
  /** @type {{key: string, itemId: string, title: string, duration: number, progress: number, done: boolean, error: string|null}|null} */
  cacheJob: null,
  /** @type {number|undefined} */
  cachePoll: undefined,
  /** @type {number|null} 换源瞬间钉住的旧位置：pause 事件是异步的，不钉住就会拿新时间轴写旧进度 */
  switchPos: null,
  /** HLS 时间轴原点：转码后的 video.currentTime=0 对应源文件的第几秒 */
  baseTime: 0,
  quality: 'auto',
  /** 选中的内嵌音轨序号（0 = 默认音轨；>0 时必须转码） */
  audio: 0,
  /** 下一次就绪后要落的播放位置（展示时间轴） */
  /** @type {number|null} */
  pendingLanding: null,
  hlsToken: 0,
  hlsRetries: 0,
  autoPlay: false,
  /** 剪辑还在服务端准备时的重试次数 */
  clipRetries: 0,
  /** @type {'list'|'repeat-all'|'repeat-one'|'shuffle'} */
  playMode: 'list',
  /** @type {Item[]|null} 媒体库顺序，播放模式靠它找"下一个" */
  queue: null,
};

/** 播放模式：顺序 → 列表循环 → 单曲循环 → 随机 */
const PLAY_MODES = /** @type {const} */ ([
  { key: 'list', icon: 'list', label: '顺序播放' },
  { key: 'repeat-all', icon: 'repeat', label: '列表循环' },
  { key: 'repeat-one', icon: 'repeat-one', label: '单曲循环' },
  { key: 'shuffle', icon: 'shuffle', label: '随机播放' },
]);

/* ────────────────────────────── 启动 ────────────────────────────── */

void boot();
// 播放页没有顶栏，所以只挂 ⌘K 面板（收藏条留给媒体库/保险箱/收藏页）
void mountBookmarksBar({ bar: false });

async function boot() {
  console.info('[player] ui rev 20261117f: side rail + lock + autoplay + seamless next');
  layoutControls();
  const mq = window.matchMedia('(max-width: 720px)');
  if (typeof mq.addEventListener === 'function') mq.addEventListener('change', layoutControls);
  else if (typeof mq.addListener === 'function') mq.addListener(layoutControls);
  for (const node of document.querySelectorAll('[data-icon]')) {
    setIcon(node, node.getAttribute('data-icon') ?? 'play');
  }
  bindGlobalEvents();

  if (!itemId) {
    return fail('地址里缺少视频 ID', '请从列表页重新打开一个视频。');
  }

  let data;
  try {
    data = /** @type {ItemResponse} */ (await getJSON(`/api/item/${encodeURIComponent(itemId)}?profile=${encodeURIComponent(profileId())}`));
  } catch (err) {
    return fail('找不到这个视频', `可能是媒体库已更新，或文件被移动。${err instanceof Error ? `（${err.message}）` : ''}`);
  }

  state.item = data.item;
  if (shareToken) document.body.classList.add('is-share');
  clipPanel.resetMarks();
  tagPanel.resetForItem();
  state.prev = data.prev;
  state.next = data.next;
  state.caps = data.transcode ?? null;
  state.renditions = data.renditions ?? [];

  applyMeta();
  applyStoredSettings();
  applySubtitlePrefs();
  applyPlayMode();
  renderQualityMenu();
  void loadQueue();

  // 打开即播：新页面无条件尝试自动开播（被浏览器拦截则静默失败，点一下即可）
  state.expectAutoplay = true;

  // 容器/音频/编码铁定解不了的，直接走转码，省一次失败的加载
  if (shouldTranscodeFirst()) {
    const target = resumeTarget();
    if (target > 5) toast(`已从 ${fmtTime(target)} 继续播放`);
    void startTranscode({ start: target, seekTo: target, play: true, reason: 'auto' }).catch((err) => {
      toast(`转码启动失败，尝试直接播放：${err instanceof Error ? err.message : err}`);
      startPlayback();
    });
  } else {
    startPlayback();
  }
  setupSubtitles();

  updateNavButtons();

  setupMediaSession();
  renderWatchedButton();

  loading.hidden = true;
  showFirstHint();
}

function applyMeta() {
  const item = state.item;
  if (!item) return;
  const ep = epLabel(item.season, item.episode);
  const shown = ep ? `${item.title} · ${ep}` : item.title;
  vtitle.textContent = shown;
  document.title = `${shown} · 局域网影院`;

  renderMeta();
  errPath.textContent = item.rel ?? item.name ?? '';
  errDownload.href = mediaUrl(item.id, { download: true, share: shareToken });
}

/** 标题下方的信息行（转码时会实时变化，所以单独抽出来） */
function renderMeta() {
  const item = state.item;
  if (!item) return;

  /** @type {string[]} */
  const bits = [];
  if (item.source === 'clip') bits.push('剪辑');
  if (item.source === 'link') bits.push('原位');
  if (state.mode === 'hls') bits.push(`转码 ${qualityLabel(state.quality)}`);
  if (state.mode === 'cache') bits.push(`缓存直读 ${qualityLabel(state.quality)}`);
  if (item.year) bits.push(String(item.year));
  const res = resolutionLabel(item.width ?? 0, item.height ?? 0);
  if (res) bits.push(res);
  if (item.size) bits.push(fmtSize(item.size));
  if (item.vcodec) bits.push(item.vcodec.toUpperCase());
  const audioCount = item.audios?.length ?? 0;
  if (audioCount > 1) {
    const now = currentAudioLabel();
    bits.push(now ? `音轨 ${now}` : `${audioCount} 条音轨`);
  }
  const subCount = item.subs?.length ?? 0;
  if (subCount) bits.push(`${subCount} 条字幕`);
  if (item.playback !== 'ok' && state.mode === 'native') bits.push('编码兼容性未知');
  vmeta.textContent = bits.join(' · ');
}

/** @param {string} value */
function qualityLabel(value) {
  const found = state.caps?.qualities.find((q) => q.value === value);
  return found ? found.label : value;
}

function applyStoredSettings() {
  const vol = Number(store.get('volume', 1));
  video.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 1;
  volumeInput.value = String(video.volume);

  const speed = Number(store.get('speed', 1));
  video.playbackRate = SPEEDS.includes(speed) ? speed : 1;

  applyCueSize(/** @type {'sm'|'md'|'lg'} */ (['sm', 'md', 'lg'].includes(String(state.subSize)) ? state.subSize : 'md'));
  updateVolumeIcon();
  updateSpeedButton();
  renderSpeedMenu();
}

/** 字幕选择/延迟/字号按片记忆：换片不串，换设备也不互相影响 */
function applySubtitlePrefs() {
  const item = state.item;
  if (!item) return;
  const saved = store.get(`subPrefs:${item.id}`, null);
  if (!saved || typeof saved !== 'object') {
    state.subPrefs = null;
    return;
  }
  if (Number.isFinite(Number(saved.offset))) {
    state.subOffset = Math.max(-30, Math.min(30, Number(saved.offset)));
  }
  if (['sm', 'md', 'lg'].includes(String(saved.size))) {
    state.subSize = /** @type {'sm'|'md'|'lg'} */ (saved.size);
  }
  state.subPrefs = {
    key: typeof saved.key === 'string' ? saved.key : null,
    offset: state.subOffset,
    size: state.subSize,
  };
  state.subKey = state.subPrefs.key;
}

/** 当前选中的字幕（没有则 null） */
function currentSub() {
  if (state.subIndex < 0) return null;
  return state.item?.subs?.find((s) => s.i === state.subIndex) ?? null;
}

function persistSubPrefs() {
  const item = state.item;
  if (!item) return;
  const sub = currentSub();
  state.subKey = sub?.key ?? null;
  state.subPrefs = { key: state.subKey, offset: state.subOffset, size: state.subSize };
  store.set(`subPrefs:${item.id}`, state.subPrefs);
}

function startPlayback() {
  const item = state.item;
  if (!item) return;
  state.switchPos = uiPosition();
  state.mode = 'native';
  state.baseTime = 0;
  video.src = `/media/${item.id}`;
  video.load();

  video.addEventListener('loadedmetadata', onMetadata, { once: true });
}

/** 该从哪儿接着看（秒） */
function resumeTarget() {
  const saved = state.item?.progress;
  if (!saved || saved.finished) return 0;
  return saved.position > 5 ? saved.position : 0;
}

function onMetadata() {
  state.switchPos = null;
  hideLoading();
  updateProgressUI();

  const pending = state.pendingLanding;
  state.pendingLanding = null;
  if (pending != null) {
    if (Number.isFinite(video.duration)) video.currentTime = Math.min(pending, Math.max(0, video.duration - 0.2));
  } else {
    const saved = state.item?.progress;
    const target = resumeTarget();
    if (target > 1 && Number.isFinite(video.duration)) {
      const at = Math.min(target, Math.max(0, video.duration - 3));
      video.currentTime = at;
      toast(`已从 ${fmtTime(at)} 继续播放`);
    } else if (saved?.finished) {
      video.currentTime = 0;
    }
  }

  // 个别 MKV 的时长会被读成 Infinity：跳一次极大值逼浏览器算出真实时长，再回到原位
  if (video.duration === Infinity) {
    const resumeAt = video.currentTime;
    try {
      video.currentTime = 1e7;
      const restore = () => {
        if (!Number.isFinite(video.duration)) return;
        video.removeEventListener('durationchange', restore);
        video.currentTime = resumeAt;
      };
      video.addEventListener('durationchange', restore);
      state.durationFixTimer = window.setTimeout(() => video.removeEventListener('durationchange', restore), 3000);
    } catch {
      /* 浏览器可能直接抛错，忽略 */
    }
  }

  renderMeta();
  // 字幕必须在 video 有 src 之后挂，否则 Chrome 会丢掉 cues
  if (state.subIndex >= 0) applySubtitle();

  // 切源/切画质时保持原来的播/停状态；新打开的页面无条件尝试开播
  if (state.autoPlay || state.expectAutoplay) {
    state.autoPlay = false;
    state.expectAutoplay = false;
    attemptPlay();
    return;
  }

  // 继续观看入口：尝试自动开播（被浏览器策略拦截时静默失败，用户点一下即可）
  if (resumeTarget() > 1) attemptPlay();
}

/* ────────────────────────────── 转码播放 ────────────────────────────── */

/** 一开始就判定为必须转码的情况 */
function shouldTranscodeFirst() {
  const caps = state.caps;
  const item = state.item;
  // 剪辑是服务端现拼的 H.264 MP4，转码只会绕远路
  if (item?.source === 'clip') return false;
  if (!caps?.available || !item) return false;
  const n = item.native ?? { container: true, video: true, audio: true };
  // 容器或音频肯定不行 → 直接转，避免先失败一次
  if (!n.container || !n.audio) return true;
  if (item.playback === 'no' && !n.video) return true;
  // 编码器探测：HEVC 特别虚，浏览器经常"报得出名字但解不了"，那样就是黑屏 + 有声
  return !nativeCodecSupported(item);
}

/**
 * 这个浏览器到底能不能真解这个视频编码
 * @param {Item} item
 */
function nativeCodecSupported(item) {
  const codec = (item.vcodec ?? '').toLowerCase();
  if (!codec) return true;

  // 本浏览器之前已经暴露过解不了（黑屏 / 零帧），直接认账
  if (unsupportedCodecs().includes(codec)) return false;

  /** @type {Record<string, string>} */
  const probeTypes = {
    hevc: 'video/mp4; codecs="hvc1"',
    h264: 'video/mp4; codecs="avc1.42E01E"',
    av1: 'video/mp4; codecs="av01.0.05M.08"',
    vp9: 'video/webm; codecs="vp9"',
    vp8: 'video/webm; codecs="vp8"',
  };
  const type = probeTypes[codec];
  if (!type) return true;
  const probe = document.createElement('video');
  return probe.canPlayType(type) !== '';
}

/** 本浏览器解不了的编码列表（存本地，下次直接转码，不再黑屏一遍） */
function unsupportedCodecs() {
  const list = store.get('badCodecs', []);
  return Array.isArray(list) ? list.map(String) : [];
}

/** @param {string} codec */
function rememberBadCodec(codec) {
  if (!codec) return;
  const list = unsupportedCodecs();
  if (list.includes(codec)) return;
  store.set('badCodecs', [...list, codec].slice(-12));
}

/* ── 画面看门狗：有声音但一帧都没解出来时自动转码 ── */

function startFrameWatch() {
  stopFrameWatch();
  if (state.mode !== 'native' || !state.caps?.available) return;

  let emptyChecks = 0;
  state.frameWatch = window.setInterval(() => {
    if (state.mode !== 'native' || video.paused || video.ended) {
      emptyChecks = 0;
      return;
    }
    if (video.currentTime < 0.3) return;

    const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;
    const frames = quality ? quality.totalVideoFrames : video.videoWidth > 0 ? 1 : 0;
    if (frames > 0 && video.videoWidth > 0) {
      emptyChecks = 0;
      return;
    }

    emptyChecks += 1;
    if (emptyChecks >= 2) {
      stopFrameWatch();
      void fallbackToTranscode('这个视频的画面编码浏览器解不了');
    }
  }, 700);
}

function stopFrameWatch() {
  if (state.frameWatch) window.clearInterval(state.frameWatch);
  state.frameWatch = undefined;
}

/** @param {string} reason */
async function fallbackToTranscode(reason) {
  if (!state.caps?.available) {
    showPlaybackError(4);
    return;
  }
  rememberBadCodec(state.item?.vcodec ?? '');
  const at = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  toast(`${reason}，正在自动转码…`);
  try {
    await startTranscode({ start: Math.max(0, at - 0.5), seekTo: at, play: true, reason: 'error' });
  } catch {
    showPlaybackError(4);
  }
}

/** 懒加载 hls.js（只在真需要时拉，不影响原生播放的开销） */
const HLS_URL = '/vendor/hls.light.min.mjs';
/** @type {Promise<any>|null} */
let hlsModule = null;
function loadHlsLib() {
  if (!hlsModule) {
    hlsModule = import(HLS_URL)
      .then((mod) => mod.default ?? mod.Hls)
      .catch((err) => {
        hlsModule = null; // 失败不缓存，下次还能重试
        throw err;
      });
  }
  return hlsModule;
}

/**
 * 开启（或重开）一个转码会话并接到播放器上
 * @param {{start?: number, seekTo?: number|null, quality?: string, mode?: string, audio?: number, play?: boolean, reason?: string}} [opts]
 */
async function startTranscode(opts = {}) {
  const caps = state.caps;
  const item = state.item;
  if (!caps?.available || !item) throw new Error('转码不可用');

  const { quality = state.quality, mode = undefined, audio = state.audio } = opts;
  const start = Math.max(0, opts.start ?? 0);
  const play = opts.play ?? !video.paused;
  const token = ++state.hlsToken;
  stopFrameWatch();

  setLoading(start > 0.5 ? `正在转码…（从 ${fmtTime(start)} 开始）` : '正在转码…');

  /** @type {any} */
  let res;
  try {
    res = await postJSON('/api/transcode', { id: item.id, start, quality, mode, audio });
  } catch (err) {
    hideLoading();
    throw err;
  }
  if (token !== state.hlsToken) {
    // 已被更新的请求取代，丢掉这个会话
    void stopSession(res.sid);
    return;
  }

  // 切源之前先把「现在播到哪」钉住：后面 state.mode/baseTime 一变，算出来的位置就不一样了
  const fromPosition = uiPosition();
  const previous = state.session;
  state.session = res;
  state.mode = res.cached ? 'cache' : 'hls';
  // 缓存是整片文件，时间轴就是原片时间轴（baseTime 0）；实时会话从 0 开始编码
  state.baseTime = res.cached ? 0 : (res.start ?? start);
  state.quality = res.quality ?? quality;
  state.audio = Number.isInteger(res.audio) ? res.audio : audio;
  state.pendingLanding = opts.seekTo ?? (res.cached ? start : res.start ?? start);
  state.autoPlay = play;

  destroyHls();
  if (previous && previous.sid !== res.sid) void stopSession(previous.sid);

  renderMeta();
  renderQualityMenu();

  // 命中缓存：直接把这个 MP4 交给 <video>，不加载 hls.js、不起 ffmpeg
  if (res.cached) {
    attachFile(res.file, fromPosition);
    return;
  }
  await attachHls(res.playlist);
}

/**
 * 把一个普通 MP4（原片或转码缓存）接到播放器上
 * @param {string} url
 * @param {number} [from] 切源前的位置（默认取当前展示位置）
 */
function attachFile(url, from) {
  state.switchPos = Number.isFinite(from) ? /** @type {number} */ (from) : uiPosition();
  video.pause();
  video.src = url;
  video.load();
  video.addEventListener('loadedmetadata', onMetadata, { once: true });
}

/** @param {string} playlist */
async function attachHls(playlist) {
  const nativeHls = video.canPlayType('application/vnd.apple.mpegurl') !== '';
  // Chrome 对 HLS 的 canPlayType 也返回 "maybe"（其实是解不了），
  // 所以只有 Safari/iOS 这类自带 HLS 引擎的浏览器才走原生，其余一律 hls.js
  const appleWebKit = !/** @type {any} */ (window).chrome;

  if (nativeHls && appleWebKit) {
    video.src = playlist;
    video.addEventListener('loadedmetadata', () => onHlsReady(), { once: true });
    return;
  }

  let Hls = null;
  try {
    Hls = await loadHlsLib();
  } catch {
    /* hls.js 没加载成功，下面降级 */
  }

  if (!Hls || !Hls.isSupported?.()) {
    if (nativeHls) {
      video.src = playlist;
      video.addEventListener('loadedmetadata', () => onHlsReady(), { once: true });
      return;
    }
    throw new Error('当前浏览器不支持 HLS 播放');
  }

  const hls = new Hls({ maxBufferLength: 40, backBufferLength: 20, enableWorker: true });
  state.hls = hls;
  hls.on(Hls.Events.ERROR, onHlsError);
  hls.on(Hls.Events.MANIFEST_PARSED, () => onHlsReady());
  hls.attachMedia(video);
  hls.loadSource(playlist);
}

/** 首次可播（或切源后）的时候定位并开播 */
function onHlsReady() {
  state.switchPos = null;
  const target = state.pendingLanding;
  const play = state.autoPlay || state.expectAutoplay;
  state.pendingLanding = null;
  state.autoPlay = false;
  state.expectAutoplay = false;

  hideLoading();
  if (target != null) {
    const local = Math.max(0, target - state.baseTime);
    if (local > 0.2) video.currentTime = local;
  }
  updateProgressUI();
  renderMeta();
  if (state.subIndex >= 0) applySubtitle();
  if (play) attemptPlay();
}

/**
 * 尝试开播。切源/切模式之后元素常常还没就绪，play() 会被拒，
 * 这里在 canplay 时补一次，避免"恢复成暂停状态"的尴尬。
 * @param {number} [retries]
 */
function attemptPlay(retries = 2) {
  const result = video.play();
  if (!result || typeof result.catch !== 'function') return;
  result.catch(() => {
    if (retries <= 0) {
      setPlayIcon(false);
      stage.classList.remove('is-playing');
      return;
    }
    let done = false;
    const retry = () => {
      if (done) return;
      done = true;
      video.removeEventListener('canplay', retry);
      attemptPlay(retries - 1);
    };
    video.addEventListener('canplay', retry, { once: true });
    window.setTimeout(retry, 2500);
  });
}

/** @param {number} target 展示时间轴上的目标位置 */
async function restartTranscodeAt(target) {
  const play = !video.paused;
  try {
    await startTranscode({
      start: Math.max(0, target - 0.75),
      seekTo: target,
      quality: state.quality,
      mode: state.session?.mode,
      audio: state.audio,
      play,
    });
  } catch (err) {
    toast(`切换失败：${err instanceof Error ? err.message : err}`);
  }
}

/** 切回直接播放原文件 */
function switchToNative() {
  const pos = uiPosition();
  const wasPlaying = !video.paused && !video.ended;
  // 原文件直连只能播容器里的默认音轨，切换过音轨就回不去了
  if (state.audio > 0) {
    state.audio = 0;
    toast('已切回原文件播放，音轨回到默认');
  }
  destroyHls();
  if (state.session) {
    void stopSession(state.session.sid);
    state.session = null;
  }
  // 先把位置钉住：baseTime 归零后 uiPosition() 就算不出原来的时间轴了
  state.switchPos = pos;
  state.mode = 'native';
  state.baseTime = 0;
  state.pendingLanding = pos;
  state.autoPlay = wasPlaying;
  startPlayback();
  renderMeta();
  renderQualityMenu();
  if (state.subIndex >= 0) applySubtitle();
}

function destroyHls() {
  if (!state.hls) return;
  try {
    state.hls.destroy();
  } catch {
    /* 已经销毁 */
  }
  state.hls = null;
}

/** @param {string} sid */
function stopSession(sid) {
  if (!sid) return Promise.resolve();
  return apiFetch(`/api/transcode/${sid}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

/**
 * hls.js 致命错误处理
 * @param {any} _evt
 * @param {any} data
 */
function onHlsError(_evt, data) {
  if (!data?.fatal) return;

  if (data.type === 'mediaError' && state.hls) {
    try {
      state.hls.recoverMediaError();
      return;
    } catch {
      /* 继续走下面的兜底 */
    }
  }

  if (data.type === 'networkError' && state.session && state.hlsRetries < 2) {
    state.hlsRetries += 1;
    toast('转码流中断，正在重新连接…');
    void restartTranscodeAt(Math.max(state.baseTime, uiPosition()));
    return;
  }

  showPlaybackError(0, data.details ?? '转码播放失败');
}

/** @param {string} text */
function setLoading(text) {
  loadingText.textContent = text;
  loading.hidden = false;
  stage.classList.add('is-loading');
}

function hideLoading() {
  loading.hidden = true;
  stage.classList.remove('is-loading');
}

/* ────────────────────────────── 画质菜单 ────────────────────────────── */

function renderQualityMenu() {
  const caps = state.caps;
  if (!caps?.available) {
    qualityBtn.hidden = true;
    return;
  }
  qualityBtn.hidden = false;
  qualityBtn.classList.toggle('is-active', state.mode !== 'native' || state.audio > 0);
  const audioNow = currentAudioLabel();
  qualityBtn.title = state.mode === 'hls'
    ? `转码播放中（${qualityLabel(state.quality)}${audioNow ? ` · ${audioNow}` : ''} · ${caps.encoder ?? ''}）`
    : state.mode === 'cache'
      ? `播放转码缓存（${qualityLabel(state.quality)}${audioNow ? ` · ${audioNow}` : ''}）`
      : audioNow
        ? `音轨：${audioNow}`
        : '画质 / 转码播放';

  const audios = state.item?.audios ?? [];
  const audioSection = audios.length > 1
    ? `<div class="menu-sep"></div>
      <div class="menu-label">音轨</div>
      ${audios
        .map(
          (a) => `<button class="menu-item" type="button" data-audio="${a.i}" role="menuitemradio" aria-checked="${a.i === state.audio}">
            ${icon('check', 'check')}<span>${esc(a.label)}</span>
          </button>`,
        )
        .join('')}`
    : '';

  // 已经完整转过的版本：画质后面加个「已缓存」，一眼能看出哪些档位能秒开
  const cachedQuality = new Set(state.renditions.filter((r) => r.audio === 0).map((r) => r.quality));
  const cacheSection = cachePanelHTML();

  qualityMenu.innerHTML = `
    <div class="menu-label">播放方式</div>
    <button class="menu-item" type="button" data-mode="native" role="menuitemradio" aria-checked="${state.mode === 'native'}">
      ${icon('check', 'check')}<span>直接播放原文件</span>
    </button>
    ${caps.qualities
      .map(
        (q) => `<button class="menu-item" type="button" data-quality="${q.value}" role="menuitemradio" aria-checked="${state.mode !== 'native' && state.quality === q.value}">
          ${icon('check', 'check')}<span>转码 · ${esc(q.label)}${cachedQuality.has(q.value) ? '<em class="menu-tag">已缓存</em>' : ''}</span>
        </button>`,
      )
      .join('')}
    ${audioSection}
    ${cacheSection}
    <div class="menu-sep"></div>
    <div class="menu-row"><span class="lbl">编码器</span><span class="tnum">${esc(caps.encoder ?? '—')}${caps.hardware ? ' 硬件' : ' 软件'}</span></div>`;

  qualityMenu.querySelector('[data-mode="native"]')?.addEventListener('click', () => {
    closeMenus();
    switchToNative();
  });
  qualityMenu.querySelectorAll('[data-quality]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeMenus();
      const quality = btn.getAttribute('data-quality') ?? 'auto';
      const pos = uiPosition();
      void startTranscode({ start: Math.max(0, pos - 0.75), seekTo: pos, quality, play: !video.paused }).catch((err) => {
        toast(`切换画质失败：${err instanceof Error ? err.message : err}`);
      });
    });
  });
  qualityMenu.querySelectorAll('[data-audio]').forEach((btn) => {
    btn.addEventListener('click', () => {
      closeMenus();
      const audio = Number(btn.getAttribute('data-audio'));
      if (audio === state.audio && state.mode !== 'native') return;
      if (audio === 0 && state.mode === 'native') return;
      // 直连播放无法切轨：选非默认音轨时必定走转码
      const pos = uiPosition();
      void startTranscode({
        start: Math.max(0, pos - 0.75),
        seekTo: pos,
        quality: state.quality,
        audio,
        play: !video.paused,
      }).catch((err) => {
        toast(`切换音轨失败：${err instanceof Error ? err.message : err}`);
      });
    });
  });
  qualityMenu.querySelector('[data-cache]')?.addEventListener('click', () => {
    void startCacheJob();
  });
  qualityMenu.querySelector('[data-replace]')?.addEventListener('click', () => {
    closeMenus();
    void replaceWithCache();
  });
}

/** 画质菜单里的「离线缓存」区：缓存整片 + 已缓存体积 + 替换原片 */
function cachePanelHTML() {
  const item = state.item;
  // 剪辑是服务端现拼的虚拟文件，没有可缓存的源文件
  if (!item || item.source === 'clip' || !state.caps?.available) return '';

  const job = state.cacheJob && state.cacheJob.itemId === item.id ? state.cacheJob : null;
  const ready = state.renditions;
  const total = ready.reduce((sum, r) => sum + r.bytes, 0);

  let status = '未缓存';
  if (job && !job.done) status = `转码中 ${Math.round(job.progress * 100)}%`;
  else if (job?.error) status = `失败：${job.error.slice(0, 40)}`;
  else if (ready.length) status = `${ready.length} 个版本 · ${fmtSize(total)}`;

  // 只有「原画 + 默认音轨」那份能替换原片：换分辨率/换音轨不能变成永久改动
  const canonical = ready.some((r) => r.quality === 'auto' && r.audio === 0);
  const canReplace = canonical && item.source === 'library';

  return `
    <div class="menu-sep"></div>
    <div class="menu-label">离线缓存</div>
    <button class="menu-item" type="button" data-cache="1" data-admin-only ${job && !job.done ? 'disabled' : ''}>
      ${icon('download')}<span>缓存整片（转一次，以后秒开）</span>
    </button>
    ${canReplace ? `<button class="menu-item menu-item--danger" type="button" data-replace="1" data-admin-only>
      ${icon('trash')}<span>用缓存替换原片（原件进回收站）</span>
    </button>` : ''}
    <div class="menu-row"><span class="lbl">缓存</span><span class="tnum" data-cache-state>${esc(status)}</span></div>`;
}

/** 点了「缓存整片」：排一个后台任务，然后轮询进度 */
async function startCacheJob() {
  const item = state.item;
  if (!item) return;
  try {
    const res = await postJSON('/api/rendition', { id: item.id, quality: state.quality, audio: state.audio });
    if (res.skipped) {
      toast('这部片已经缓存过了');
      await refreshRenditions();
      return;
    }
    toast('已在后台开始缓存整片');
    pollCacheJob();
  } catch (err) {
    toast(`缓存失败：${err instanceof Error ? err.message : err}`);
  }
}

/** 轮询缓存任务：任务结束就刷新菜单并提示 */
function pollCacheJob() {
  if (state.cachePoll) return;
  const item = state.item;
  if (!item) return;
  state.cachePoll = window.setInterval(() => {
    void (async () => {
      try {
        const data = await getJSON(`/api/rendition?id=${encodeURIComponent(item.id)}`);
        state.cacheJob = data.job;
        state.renditions = data.items ?? [];
        const row = qualityMenu.querySelector('[data-cache-state]');
        if (row && data.job && data.job.itemId === item.id) {
          row.textContent = data.job.done
            ? data.job.error ? '失败' : '已完成'
            : `转码中 ${Math.round(data.job.progress * 100)}%`;
        }
        if (!data.job || data.job.done) {
          window.clearInterval(state.cachePoll);
          state.cachePoll = undefined;
          if (data.job && !data.job.error) toast('整片缓存好了，下次打开直接播');
          else if (data.job?.error) toast(`缓存失败：${data.job.error.slice(0, 60)}`);
          renderQualityMenu();
        }
      } catch {
        /* 网络抖动就等下一轮 */
      }
    })();
  }, 1500);
}

/** 重新拉一次这部片的缓存列表（打开画质菜单时调） */
async function refreshRenditions() {
  const item = state.item;
  if (!item) return;
  try {
    const data = await getJSON(`/api/rendition?id=${encodeURIComponent(item.id)}`);
    state.renditions = data.items ?? [];
    state.cacheJob = data.job;
    renderQualityMenu();
    // 之前排的任务还在跑：菜单一打开就接着显示进度
    if (data.job && !data.job.done && data.job.itemId === item.id) pollCacheJob();
  } catch {
    /* 拿不到就保持原样 */
  }
}

/** 用缓存 MP4 换掉原片（原件进回收站），成功后跳到新地址 */
async function replaceWithCache() {
  const item = state.item;
  if (!item) return;
  const answer = await askSheet({
    title: '用缓存替换原片？',
    note: `会把转码好的 MP4 换成「${item.title}」的正片，原文件移进 .trash 目录（可手动找回）。只保留默认视频轨和默认音轨，内嵌字幕会丢掉（外挂字幕不受影响）。`,
    value: null,
    okText: '替换',
    danger: true,
  });
  if (answer === null) return;
  try {
    const res = await postJSON('/api/rendition/replace', { id: item.id });
    toast('已替换，正在重新扫描…');
    location.href = `/watch/${res.id}`;
  } catch (err) {
    toast(`替换失败：${err instanceof Error ? err.message : err}`);
  }
}

/** 当前音轨的显示名（只有多轨时才需要展示） */
function currentAudioLabel() {
  const audios = state.item?.audios ?? [];
  if (audios.length <= 1) return '';
  return audios.find((a) => a.i === state.audio)?.label ?? '';
}

/* ────────────────────────────── 事件绑定 ────────────────────────────── */

function bindGlobalEvents() {
  playBtn.addEventListener('click', togglePlay);
  bigPlay.addEventListener('click', togglePlay);
  video.addEventListener('click', () => {
    if (state.locked) return;
    if (state.dragging) return;
    if (state.suppressClick) {
      state.suppressClick = false;
      return;
    }
    // 触屏的单击/双击都交给手势层（单击显示控制层、双击暂停）
    if (state.lastPointerType === 'touch') return;
    togglePlay();
  });
  video.addEventListener('dblclick', () => {
    // 移动端双击由手势层接管（暂停/播放），不要顺带全屏
    if (state.lastPointerType === 'touch') return;
    toggleFullscreen();
  });

  document.addEventListener(
    'pointerdown',
    (ev) => {
      state.lastPointerType = ev.pointerType;
    },
    true,
  );
  bindGestures();

  // 把字幕文件直接拖到画面里也能挂上
  stage.addEventListener('dragover', (ev) => {
    if (Array.from(ev.dataTransfer?.types ?? []).includes('Files')) ev.preventDefault();
  });
  stage.addEventListener('drop', (ev) => {
    const file = ev.dataTransfer?.files?.[0];
    if (!file || !/\.(srt|ass|ssa|vtt)$/i.test(file.name)) return;
    ev.preventDefault();
    void uploadSubtitle(file);
  });

  $('lockBtn').addEventListener('click', () => setLocked(!state.locked));
  $('clipBtn').addEventListener('click', () => {
    if (state.item?.source === 'clip') {
      toast('剪辑里不能再剪，先打开原片');
      return;
    }
    if (tagPanel.visible) tagPanel.close();
    clipPanel.toggle();
  });
  $('tagBtn').addEventListener('click', () => {
    if (clipPanel.visible) clipPanel.toggle();
    tagPanel.toggle();
  });

  video.addEventListener('play', () => {
    stage.classList.add('is-playing');
    setPlayIcon(true);
    startLoop();
    poke();
    // 结束时若用户点了重播/拖动进度后重新播放，结束页要收起
    if (!ends.hidden) hideEnds();
  });
  video.addEventListener('seeking', () => {
    if (!ends.hidden && video.currentTime < (video.duration || 0) - 0.5) hideEnds();
  });
  video.addEventListener('pause', () => {
    stage.classList.remove('is-playing');
    stage.classList.remove('is-idle');
    setPlayIcon(false);
    stopLoop();
    updateProgressUI();
    saveProgress(true);
    hideAutoNextCountdown();
  });
  video.addEventListener('waiting', () => stage.classList.add('is-loading'));
  video.addEventListener('playing', () => {
    state.clipRetries = 0;
    stage.classList.remove('is-loading');
    stage.classList.add('is-playing');
    // 真的播起来了，说明转码链路是通的，重试计数归零
    state.hlsRetries = 0;
    startFrameWatch();
  });
  video.addEventListener('timeupdate', updateProgressUI);
  video.addEventListener('progress', updateProgressUI);
  video.addEventListener('durationchange', updateProgressUI);
  video.addEventListener('ended', onEnded);
  video.addEventListener('error', onVideoError);

  // 拖动与悬停
  seek.addEventListener('pointerdown', onSeekDown);
  seek.addEventListener('pointermove', onSeekMove);
  seek.addEventListener('pointerup', onSeekUp);
  seek.addEventListener('pointercancel', onSeekUp);
  seek.addEventListener('pointerleave', () => {
    if (!state.dragging) hidePreview();
  });
  seek.addEventListener('keydown', onSeekKey);

  // 鼠标/触摸活动 → 显示控件
  for (const ev of /** @type {const} */ (['pointermove', 'pointerdown', 'touchstart', 'keydown'])) {
    stage.addEventListener(ev, poke, { passive: true });
  }
  stage.addEventListener('pointerleave', (ev) => {
    // 触屏上手指抬起就会触发 pointerleave：这里收起的话，点一下刚亮出来就灭掉
    if (ev.pointerType !== 'mouse') return;
    if (!video.paused) stage.classList.add('is-idle');
  });

  // 音量
  muteBtn.addEventListener('click', () => {
    video.muted = !video.muted;
    if (!video.muted && video.volume === 0) video.volume = 0.6;
    volumeInput.value = String(video.volume);
    updateVolumeIcon();
    store.set('volume', video.volume);
  });
  volumeInput.addEventListener('input', () => {
    video.volume = Number(volumeInput.value);
    video.muted = video.volume === 0;
    updateVolumeIcon();
    store.set('volume', video.volume);
  });

  // 字幕 / 倍速 / 画中画 / 全屏
  ccBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleMenu(ccMenu);
  });
  qualityBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleMenu(qualityMenu);
    // 缓存列表可能已经被别的设备/上一次播放改过，打开时重新拉一次
    if (!qualityMenu.hidden) void refreshRenditions();
  });
  speedBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    toggleMenu(speedMenu);
  });
  pipBtn.addEventListener('click', togglePip);
  fsBtn.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', updateFullscreenIcon);

  document.addEventListener('pointerdown', (ev) => {
    const target = /** @type {HTMLElement} */ (ev.target);
    if (!target.closest('.menu-anchor')) closeMenus();
  });

  prevBtn.addEventListener('click', () => navigate(state.prev));
  nextBtn.addEventListener('click', () => navigate(pickNext()));
  modeBtn.addEventListener('click', cyclePlayMode);

  moreBtn.addEventListener('click', () => toggleMenu(moreMenu));
  downloadBtn.addEventListener('click', () => {
    closeMenus();
    void downloadCurrent();
  });
  shotBtn.addEventListener('click', () => {
    closeMenus();
    saveCurrentFrame();
  });
  copyBtn.addEventListener('click', () => {
    closeMenus();
    void copyCurrentLink();
  });
  shareBtn.addEventListener('click', () => {
    closeMenus();
    void shareCurrent();
  });
  watchedBtn.addEventListener('click', () => {
    closeMenus();
    void toggleWatched();
  });
  subFile.addEventListener('change', () => {
    const file = subFile.files?.[0];
    subFile.value = '';
    if (file) void uploadSubtitle(file);
  });
  $('helpClose').addEventListener('click', () => helpSheet.close());
  $('renameBtn').addEventListener('click', () => {
    closeMenus();
    void renameCurrent();
  });
  $('moveBtn').addEventListener('click', () => {
    closeMenus();
    void moveCurrent();
  });
  $('deleteBtn').addEventListener('click', () => {
    closeMenus();
    void deleteCurrent();
  });

  sheetOk.addEventListener('click', () => sheet.close('ok'));
  $('sheetCancel').addEventListener('click', () => sheet.close('cancel'));
  $('sheetForm').addEventListener('submit', (ev) => ev.preventDefault());
  sheetInput.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    sheet.close('ok');
  });

  endsReplay.addEventListener('click', () => {
    hideEnds();
    seekTo(0);
    void video.play().catch(() => {});
  });
  errRetry.addEventListener('click', () => {
    errorPanel.hidden = true;
    if (state.mode === 'hls' && state.session) {
      void restartTranscodeAt(uiPosition());
      return;
    }
    video.load();
    void video.play().catch(() => {});
  });

  document.addEventListener('keydown', onKeyDown);

  // 进度落盘：定时 + 隐藏页面时兜底
  window.setInterval(() => {
    if (!video.paused && !video.ended) saveProgress();
  }, SAVE_INTERVAL);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') beaconProgress();
  });
  window.addEventListener('pagehide', beaconProgress);

  previewImg.addEventListener('load', () => {
    previewImg.classList.add('is-loaded');
    preview.classList.add('is-ready');
  });
  previewImg.addEventListener('error', () => {
    state.previewEnabled = false;
    hidePreview();
  });
}

/* ────────────────────────────── 锁屏 / 耳机控制 ────────────────────────────── */

function setupMediaSession() {
  const item = state.item;
  if (!item || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
  const ep = epLabel(item.season, item.episode);
  const res = resolutionLabel(item.width ?? 0, item.height ?? 0);
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ep ? `${item.title} · ${ep}` : item.title,
      artist: [item.year, res].filter(Boolean).join(' · ') || '局域网影院',
      album: '局域网影院',
      artwork: [{ src: posterUrl(item), sizes: '640x360', type: 'image/jpeg' }],
    });
  } catch {
    /* 老浏览器没有 MediaMetadata */
  }

  const session = navigator.mediaSession;
  /**
   * @param {MediaSessionAction} action
   * @param {MediaSessionActionHandler | null} handler
   */
  const set = (action, handler) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      /* 不支持的动作忽略即可 */
    }
  };
  set('play', () => {
    if (video.paused) void video.play().catch(() => {});
  });
  set('pause', () => video.pause());
  set('seekbackward', (details) => seekTo(uiPosition() - (details.seekOffset ?? 10)));
  set('seekforward', (details) => seekTo(uiPosition() + (details.seekOffset ?? 10)));
  set('seekto', (details) => {
    if (typeof details.seekTime === 'number') seekTo(details.seekTime);
  });
  set('previoustrack', () => navigate(state.prev));
  set('nexttrack', () => navigate(pickNext()));
}

/** 锁屏进度条：节流到 1 秒，duration 未知时直接跳过（Safari 会抛错） */
function updateMediaSessionPosition() {
  if (!('mediaSession' in navigator)) return;
  const now = performance.now();
  if (now - state.lastMediaUpdate < 900) return;
  state.lastMediaUpdate = now;
  const dur = uiDuration();
  if (!(dur > 0) || !Number.isFinite(dur)) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: dur,
      position: Math.min(dur, Math.max(0, uiPosition())),
      playbackRate: video.playbackRate > 0 ? video.playbackRate : 1,
    });
  } catch {
    /* 某些浏览器只允许在播放中设置 */
  }
}

/* ────────────────────────────── 菜单动作 ────────────────────────────── */

/** 剪辑导出前先等“统一参数”完成，否则浏览器会下载到一个 503 文本 */
async function downloadCurrent() {
  const item = state.item;
  if (!item || state.exporting) return;

  if (item.source !== 'clip') {
    location.href = mediaUrl(item.id, { download: true, share: shareToken });
    return;
  }

  state.exporting = true;
  hud.show({ icon: icon('download'), text: '正在准备剪辑…', sub: '参数不一致的片段需要先统一' }, 60_000);
  try {
    for (let i = 0; i < 300; i++) {
      const res = /** @type {any} */ (await getJSON(`/media/${item.id}?probe=1`));
      if (res?.ok) {
        hud.hide();
        location.href = mediaUrl(item.id, { download: true, share: shareToken });
        return;
      }
      if (res?.pending) {
        const total = Number(res.total) || 0;
        const done = Number(res.done) || 0;
        hud.show({ icon: icon('download'), text: '正在准备剪辑…', sub: total ? `${done}/${total} 段` : '请稍等' }, 60_000);
      } else {
        throw new Error(res?.error || '导出准备失败');
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error('准备时间太长了，稍后再试');
  } catch (err) {
    hud.hide();
    toast(`导出失败：${err instanceof Error ? err.message : err}`);
  } finally {
    state.exporting = false;
  }
}

function saveCurrentFrame() {
  const item = state.item;
  if (!item) return;
  location.href = previewUrl(item.id, uiPosition(), { width: 1920, download: true });
}

async function copyCurrentLink() {
  const url = location.href;
  if (await copyText(url)) {
    toast('链接已复制');
    return;
  }
  // HTTP 局域网不是安全上下文，剪贴板 API 不可用：给出可手动复制的窗口
  window.prompt('复制这个链接：', url);
}

/** 生成带有效期的分享链接（需要管理权限） */
async function shareCurrent() {
  const item = state.item;
  if (!item) return;
  const daysRaw = window.prompt('分享链接有效期（天）', '7');
  if (daysRaw == null) return;
  const days = Math.max(1, Math.min(365, Number(daysRaw) || 7));
  const download = window.confirm('允许通过这个链接下载原片？\n点「取消」表示只允许在线观看。');
  try {
    /** @type {any} */
    const res = await postJSON('/api/share', { id: item.id, days, download });
    const url = `${location.origin}${res.path}`;
    if (await copyText(url)) toast('分享链接已复制');
    else window.prompt('分享链接（复制给朋友）：', url);
  } catch (err) {
    toast(`生成分享链接失败：${err instanceof Error ? err.message : err}`);
  }
}

async function toggleWatched() {
  const item = state.item;
  if (!item) return;
  const dur = uiDuration() || item.duration || 0;
  const finished = Boolean(item.progress?.finished);
  try {
    if (finished) {
      await requestJSON(`/api/progress/${item.id}?profile=${encodeURIComponent(profileId())}`, { method: 'DELETE' });
      item.progress = null;
      toast('已标记为未看');
    } else {
      if (!(dur > 0)) return toast('还没拿到时长，稍后再试');
      await postJSON('/api/progress', { id: item.id, position: Math.round(dur), duration: Math.round(dur), profile: profileId() });
      item.progress = { position: dur, duration: dur, finished: true, updatedAt: Date.now() };
      toast('已标记为已看');
    }
    renderWatchedButton();
  } catch (err) {
    toast(`操作失败：${err instanceof Error ? err.message : err}`);
  }
}

function renderWatchedButton() {
  const finished = Boolean(state.item?.progress?.finished);
  const label = watchedBtn.querySelector('span');
  if (label) label.textContent = finished ? '标记为未看' : '标记为已看';
  setIcon(watchedBtn, finished ? 'replay' : 'check');
}

/**
 * 上传本地字幕（.srt/.ass/.ssa/.vtt），服务端统一转成 VTT 保存
 * @param {File} file
 */
async function uploadSubtitle(file) {
  const item = state.item;
  if (!item) return;
  try {
    const res = await apiFetch(`/api/subs/${encodeURIComponent(item.id)}/local?name=${encodeURIComponent(file.name)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (Array.isArray(data.subs)) item.subs = data.subs;
    state.subIndex = Number(data.i) >= 0 ? Number(data.i) : -1;
    applySubtitle();
    persistSubPrefs();
    renderCcMenu();
    toast(`已加载字幕：${data.sub?.label ?? file.name}`);
  } catch (err) {
    toast(`字幕加载失败：${err instanceof Error ? err.message : err}`);
  }
}

/* ────────────────────────────── 手势 ────────────────────────────── */

function suppressNextClick() {
  state.suppressClick = true;
  window.setTimeout(() => {
    state.suppressClick = false;
  }, 400);
}

/** 手机端：单击显示控制层、双击暂停/播放、纵向滑动调音量/亮度、长按 2× */
function bindGestures() {
  /** @type {null | {id: number, x: number, y: number, t: number, mode: 'none'|'volume'|'brightness'|'seek', startVolume: number, startBrightness: number, startPos: number, moved: boolean, wasIdle: boolean}} */
  let g = null;
  /** @type {number|undefined} */
  let longPress;
  let rateBeforeLongPress = 1;

  // 捕获阶段先记一笔：poke 也监听 pointerdown/touchstart，晚一步就读不到「本来是不是收起的」了
  stage.addEventListener(
    'pointerdown',
    (ev) => {
      state.idleAtDown = stage.classList.contains('is-idle');
      // 点到了按钮/菜单/面板：取消待定的“单击收起”。
      // 否则在视频上点一下（300ms 后收起）再马上点按钮，按钮点中了、控制层却随后收起，看起来就像“点一下立马隐藏了”
      const target = /** @type {HTMLElement} */ (ev.target);
      if (target.closest?.('.controls, .titlebar, .side-actions, .menu, .clip-panel, .ends, .error-panel, dialog, .big-play')) {
        if (state.tapTimer) {
          window.clearTimeout(state.tapTimer);
          state.tapTimer = undefined;
        }
        state.lastTapAt = 0;
      }
    },
    { capture: true, passive: true },
  );

  stage.addEventListener(
    'pointerdown',
    (ev) => {
      if (ev.pointerType !== 'touch') return;
      const target = /** @type {HTMLElement} */ (ev.target);
      if (
        target.closest('.controls, .titlebar, .side-actions, .menu, .menu-anchor, .ends, .error-panel, .clip-panel, dialog, .big-play, .player-loading')
      ) {
        return;
      }
      if (!ends.hidden) return;
      g = {
        id: ev.pointerId,
        x: ev.clientX,
        y: ev.clientY,
        t: performance.now(),
        mode: 'none',
        startVolume: video.volume,
        startBrightness: state.brightness,
        startPos: uiPosition(),
        moved: false,
        // 手指落下时控制层是不是收起的：决定单击是「展开」还是「收起」
        wasIdle: state.idleAtDown,
      };
      state.longPress = false;
      longPress = window.setTimeout(() => {
        if (!g || g.moved || video.paused || g.mode !== 'none') return;
        rateBeforeLongPress = video.playbackRate;
        video.playbackRate = 2;
        state.longPress = true;
        poke();
        hud.show({ icon: icon('forward'), text: '2× 倍速', sub: '松开恢复' }, 60_000);
      }, 500);
    },
    { passive: true },
  );

  stage.addEventListener(
    'pointermove',
    (ev) => {
      if (!g || ev.pointerId !== g.id) return;
      const dx = ev.clientX - g.x;
      const dy = ev.clientY - g.y;
      if (!g.moved) {
        if (Math.hypot(dx, dy) < 12) return;
        g.moved = true;
        if (longPress) {
          window.clearTimeout(longPress);
          longPress = undefined;
        }
        if (Math.abs(dy) > Math.abs(dx) * 1.2) {
          g.mode = g.x > window.innerWidth / 2 ? 'volume' : 'brightness';
        } else {
          g.mode = 'seek';
        }
      }

      if (g.mode === 'volume') {
        const v = Math.max(0, Math.min(1, g.startVolume - dy / Math.max(240, stage.clientHeight * 0.7)));
        video.volume = v;
        video.muted = v === 0;
        volumeInput.value = String(v);
        updateVolumeIcon();
        store.set('volume', v);
        hud.show({ icon: icon(v === 0 ? 'mute' : 'volume'), text: `${Math.round(v * 100)}%` });
      } else if (g.mode === 'brightness') {
        state.brightness = Math.max(0.3, Math.min(1.4, g.startBrightness - dy / Math.max(240, stage.clientHeight * 0.8)));
        video.style.filter = `brightness(${state.brightness.toFixed(2)})`;
        hud.show({ icon: icon('sun'), text: `亮度 ${Math.round(state.brightness * 100)}%` });
      } else if (g.mode === 'seek') {
        const total = uiDuration();
        if (!(total > 0)) return;
        const delta = (dx / Math.max(1, stage.clientWidth)) * Math.min(180, total);
        const target = Math.max(0, Math.min(total - 0.2, g.startPos + delta));
        state.pendingSeek = target;
        hud.show(
          {
            icon: icon(delta >= 0 ? 'forward' : 'backward'),
            text: `${delta >= 0 ? '+' : ''}${Math.round(delta)} 秒`,
            sub: fmtTime(target),
          },
          10_000,
        );
        ev.preventDefault();
      }
    },
    { passive: false },
  );

  /** @param {PointerEvent} ev */
  const finish = (ev) => {
    if (state.locked) {
      g = null;
      return;
    }
    if (!g || ev.pointerId !== g.id) return;
    if (longPress) {
      window.clearTimeout(longPress);
      longPress = undefined;
    }
    // 系统把手指抢走了（来电、下拉通知栏）：当成手势作废，不要误判成单击/双击
    if (ev.type === 'pointercancel') {
      if (state.longPress) {
        video.playbackRate = rateBeforeLongPress;
        state.longPress = false;
        hud.hide();
      }
      g = null;
      return;
    }
    const mode = g.mode;
    const moved = g.moved;
    const pending = state.pendingSeek;
    const wasLong = state.longPress;

    if (!moved && !wasLong) {
      // 手机端：单击切换控制层（点一下显示、再点一下隐藏，不自动收起），双击 = 暂停/播放。
      // 显示中的单击要等 300ms 确认没有第二下才收起：这样单击收起不闪烁，双击也不会误收。
      const now = performance.now();
      const lastAt = state.lastTapAt;
      state.lastTapAt = now;

      if (now - lastAt < 300) {
        state.lastTapAt = 0;
        if (state.tapTimer) {
          window.clearTimeout(state.tapTimer);
          state.tapTimer = undefined;
        }
        suppressNextClick();
        // 双击后把控制层保持显示：刚暂停/播放完，用户往往接着就要点下一集/剪辑
        poke();
        togglePlay();
        hud.show({ icon: icon(video.paused ? 'pause' : 'play'), text: video.paused ? '暂停' : '播放' }, 700);
      } else if (g.wasIdle) {
        // 控制层收起时：单击立刻亮出来，静置几秒后自动收起
        poke();
      } else if (!video.paused) {
        state.tapTimer = window.setTimeout(() => {
          state.tapTimer = undefined;
          toggleControls();
        }, 300);
      }
    } else if (moved) {
      if (mode === 'seek' && Number.isFinite(pending)) seekTo(pending);
      // 拖完松手就收起「±N 秒」：它只是拖动时的读数，手指离开后还挂着就是噪声
      if (mode === 'seek') hud.hide();
      suppressNextClick();
    } else if (wasLong) {
      suppressNextClick();
    }

    if (wasLong) {
      video.playbackRate = rateBeforeLongPress;
      state.longPress = false;
      hud.hide();
    }
    g = null;
  };

  stage.addEventListener('pointerup', finish);
  stage.addEventListener('pointercancel', finish);
}

/* ────────────────────────────── 帮助面板 ────────────────────────────── */

/** @type {Array<[string, string]>} */
const HELP_ROWS = [
  ['空格 / K', '播放 / 暂停'],
  ['← / →', '后退 / 前进 5 秒'],
  ['J / L', '后退 / 前进 10 秒'],
  ['↑ / ↓', '音量 ±5%'],
  ['M', '静音'],
  ['F', '全屏'],
  ['C', '开关字幕'],
  ['[ / ]', '标剪辑入点 / 出点'],
  ['T', '在当前时间打标签'],
  ['Enter', '把标好的片段加入剪辑'],
  [', / .', '减速 / 加速'],
  ['0 – 9', '跳到 0% – 90%'],
  ['?', '打开这份快捷键表'],
  ['Esc', '退出全屏 / 返回列表'],
];

function toggleHelp() {
  if (!helpSheet) return;
  if (helpSheet.open) {
    helpSheet.close();
    return;
  }
  helpGrid.innerHTML = HELP_ROWS.map(
    ([key, label]) => `<div class="help-row"><span>${esc(label)}</span><kbd>${esc(key)}</kbd></div>`,
  ).join('');
  helpSheet.showModal();
}

/* ────────────────────────────── 播放控制 ────────────────────────────── */

function togglePlay() {
  if (video.paused || video.ended) {
    if (video.ended) seekTo(0);
    void video.play().catch(() => toast('播放被浏览器拦截，请再点一次'));
  } else {
    video.pause();
  }
}

/** @param {number} delta */
function nudge(delta) {
  const total = uiDuration();
  if (!(total > 0)) return;
  seekTo(uiPosition() + delta);
  toast(delta > 0 ? `快进 ${Math.abs(delta)} 秒` : `后退 ${Math.abs(delta)} 秒`);
  updateProgressUI();
}

async function toggleFullscreen() {
  if (document.fullscreenElement) {
    try {
      await document.exitFullscreen();
    } catch {
      /* 忽略 */
    }
    unlockOrientation();
    return;
  }
  // iPhone Safari 不支持对 div 全屏：退回视频自身的全屏接口，否则按钮点了没反应
  const anyVideo = /** @type {any} */ (video);
  if (typeof stage.requestFullscreen !== 'function' && typeof anyVideo.webkitEnterFullscreen === 'function') {
    try {
      anyVideo.webkitEnterFullscreen();
    } catch {
      toast('当前浏览器不允许全屏');
    }
    return;
  }
  const target = typeof stage.requestFullscreen === 'function' ? stage : video;
  if (typeof target.requestFullscreen === 'function') {
    try {
      await target.requestFullscreen();
      await lockLandscape();
    } catch {
      toast('当前浏览器不允许全屏');
    }
  } else {
    toast('当前浏览器不允许全屏');
  }
}

/** 进全屏后锁横屏：只在手机/平板上试，桌面不管 */
async function lockLandscape() {
  try {
    // Screen Orientation 的 lock() 在 TS 的 DOM 定义里可能缺失，运行时存在即可
    const orientation = /** @type {any} */ (screen.orientation);
    if (isTouchUI() && typeof orientation?.lock === 'function') {
      await orientation.lock('landscape');
    }
  } catch {
    /* 不支持就保持原方向全屏，不打扰 */
  }
}

function unlockOrientation() {
  try {
    screen.orientation?.unlock?.();
  } catch {
    /* 忽略 */
  }
}

async function togglePip() {
  try {
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  } catch {
    toast('这个小窗口模式不可用');
  }
}

/** @param {Item|null} target */
/** @param {{ id: string }|null} target */
function navigate(target) {
  if (!target) return;
  saveProgress(true);
  location.href = `/watch/${target.id}`;
}

/* ────────────────────────────── 进度条 ────────────────────────────── */

/** 展示用的总时长：转码时以源文件时长为准（HLS 的 duration 会随着转码增长） */
function uiDuration() {
  const known = state.item?.duration ?? 0;
  if (state.mode === 'hls') return known > 0 ? known : video.duration || 0;
  return Number.isFinite(video.duration) ? video.duration : known;
}

/** 展示用的当前播放位置（转码时要把时间轴原点加回去） */
function uiPosition() {
  if (state.switchPos != null) return state.switchPos;
  const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
  return state.mode === 'hls' ? state.baseTime + t : t;
}

/** @param {PointerEvent} ev */
function onSeekDown(ev) {
  if (!Number.isFinite(video.duration) || video.duration <= 0) return;
  state.dragging = true;
  seek.classList.add('is-dragging');
  seek.setPointerCapture(ev.pointerId);
  state.pendingSeek = timeAt(ev.clientX);
  updateProgressUI();
  updateHover(ev);
}

/** @param {PointerEvent} ev */
function onSeekMove(ev) {
  if (state.dragging) {
    state.pendingSeek = timeAt(ev.clientX);
    updateProgressUI();
  }
  updateHover(ev);
}

/** @param {PointerEvent} ev */
function onSeekUp(ev) {
  if (!state.dragging) return;
  state.dragging = false;
  seek.classList.remove('is-dragging');
  const t = timeAt(ev.clientX);
  seekTo(t);
  updateProgressUI();
}

/** @param {KeyboardEvent} ev */
function onSeekKey(ev) {
  if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
    ev.preventDefault();
    nudge(ev.key === 'ArrowRight' ? 5 : -5);
  }
}

/**
 * 跳转到展示时间轴上的某个位置（转码时会自动判断是直接 seek 还是重开会话）
 * @param {number} target
 */
function seekTo(target) {
  const dur = uiDuration();
  const t = Math.max(0, Math.min(dur > 0 ? dur - 0.2 : target, target));

  // 原片 / 缓存文件都是完整 MP4：直接 seek，不需要重开会话
  if (state.mode !== 'hls') {
    if (Number.isFinite(video.duration)) video.currentTime = Math.min(t, Math.max(0, video.duration - 0.15));
    updateProgressUI();
    return;
  }
  // HLS：落在已转出的窗口内就直接 seek，否则重开一个从目标位置开始的会话
  const local = t - state.baseTime;
  const available = Number.isFinite(video.duration) ? video.duration : 0;
  if (local >= 0 && local <= Math.max(0, available - 0.4)) {
    video.currentTime = local;
    updateProgressUI();
  } else {
    void restartTranscodeAt(t);
  }
}

/** @param {number} clientX */
function timeAt(clientX) {
  const rect = seek.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  return ratio * uiDuration();
}

function updateProgressUI() {
  const dur = uiDuration();
  const pos = state.dragging ? state.pendingSeek : uiPosition();
  const pct = dur > 0 ? Math.max(0, Math.min(100, (pos / dur) * 100)) : 0;

  seekPlayed.style.width = `${pct}%`;
  seekHandle.style.left = `${pct}%`;
  seek.setAttribute('aria-valuenow', String(Math.round(pct)));
  seek.setAttribute('aria-valuetext', `${fmtTime(pos)} / ${fmtTime(dur)}`);
  curTime.textContent = fmtTime(pos);
  durTime.textContent = dur > 0 ? fmtTime(dur) : '--:--';

  if (video.buffered.length > 0 && dur > 0) {
    const start = video.buffered.start(0);
    const end = video.buffered.end(video.buffered.length - 1);
    const offset = state.mode === 'hls' ? state.baseTime : 0;
    const leftPct = Math.max(0, Math.min(100, ((start + offset) / dur) * 100));
    const widthPct = Math.max(0, Math.min(100 - leftPct, ((end - start) / dur) * 100));
    seekBuffer.style.left = `${leftPct}%`;
    seekBuffer.style.width = `${widthPct}%`;
  }
  updateMediaSessionPosition();
}

/** 用 rAF 让进度条平滑推进（timeupdate 只有 4Hz） */
function startLoop() {
  if (state.rafId) return;
  const tick = () => {
    if (video.paused || video.ended) {
      state.rafId = undefined;
      return;
    }
    updateProgressUI();
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

function stopLoop() {
  if (state.rafId) cancelAnimationFrame(state.rafId);
  state.rafId = undefined;
}

/** @param {PointerEvent} ev */
function updateHover(ev) {
  if (!state.previewEnabled) return;
  // 用展示时间轴的总长（转码时 video.duration 只是已转出的那段）
  const dur = uiDuration();
  if (!Number.isFinite(dur) || dur <= 0) return;

  const rect = seek.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
  const t = ratio * dur;
  const half = 88;
  const x = Math.max(half, Math.min(rect.width - half, ev.clientX - rect.left));

  preview.style.left = `${x}px`;
  previewTime.textContent = fmtTime(t);
  preview.classList.add('is-on');

  const sec = Math.round(t);
  if (sec !== state.previewSecond) {
    state.previewSecond = sec;
    preview.classList.remove('is-ready');
    previewImg.classList.remove('is-loaded');
    previewImg.src = previewUrl(itemId, sec);
  }
}

function hidePreview() {
  preview.classList.remove('is-on');
  state.previewSecond = -1;
}

/* ────────────────────────────── 字幕 ────────────────────────────── */

function setupSubtitles() {
  const subs = state.item?.subs ?? [];
  ccBtn.disabled = !state.item;
  ccBtn.classList.toggle('is-active', state.subIndex >= 0);
  applyCueSize(state.subSize);

  if (state.subPrefs && 'key' in state.subPrefs) {
    // 用户在这部片上做过选择（包括“关闭”），一律尊重
    const found = state.subPrefs.key ? subs.find((s) => s.key === state.subPrefs?.key) : undefined;
    state.subIndex = found ? found.i : -1;
  } else {
    // 默认开启中文字幕，省一次点击
    const zh = subs.find((s) => s.lang === 'zh');
    if (zh) state.subIndex = zh.i;
  }
  state.subKey = currentSub()?.key ?? null;

  renderCcMenu();
  // 字幕要在 video 有 src 之后挂，否则 Chrome 会丢 cues；转码路径由 onHlsReady 负责
  if (state.subIndex >= 0 && video.getAttribute('src')) applySubtitle();
}

function applySubtitle() {
  if (state.subIndex < 0) {
    state.trackEl?.remove();
    state.trackEl = null;
    subtitlesEl.classList.remove('is-on');
    subtitlesEl.textContent = '';
    ccBtn.classList.remove('is-active');
    return;
  }
  const sub = state.item?.subs?.find((s) => s.i === state.subIndex);
  if (!sub) return;

  if (!state.trackEl) {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.default = true;
    track.addEventListener('load', () => {
      const textTrack = track.track;
      if (!textTrack) return;
      // hidden：cues 仍然可用并触发 cuechange，但不让浏览器自己排版
      textTrack.mode = 'hidden';
      textTrack.addEventListener('cuechange', renderCues);
      renderCues();
    });
    // 剪辑的 layout 可能还在准备，字幕接口会返回 503；这里重试一次
    track.addEventListener('error', () => {
      if (state.item?.source !== 'clip' || track.dataset.retry === '1') return;
      track.dataset.retry = '1';
      window.setTimeout(() => {
        if (state.item?.source === 'clip' && state.subIndex >= 0) {
          track.dataset.retry = '';
          applySubtitle();
        }
      }, 2500);
    });
    video.appendChild(track);
    state.trackEl = track;
  }

  const track = state.trackEl;
  track.srclang = sub.lang || 'und';
  track.label = sub.label;
  // 转码后视频时间轴从 baseTime 开始，字幕要整体前移相同的量（用户手动调的字幕延迟仍然叠加）
  const shift = state.subOffset - (state.mode === 'hls' ? state.baseTime : 0);
  track.src = subUrl(state.item?.id ?? itemId, sub.i, shift);
  ccBtn.classList.add('is-active');
  ccBtn.title = `字幕：${sub.label}`;
}

/** 自绘字幕：把当前活跃 cue 渲染到覆盖层 */
function renderCues() {
  const textTrack = state.trackEl?.track;
  const active = textTrack?.activeCues;
  if (!active || active.length === 0) {
    subtitlesEl.classList.remove('is-on');
    subtitlesEl.textContent = '';
    return;
  }
  const html = [];
  for (const cue of Array.from(active)) {
    const raw = /** @type {VTTCue} */ (cue).text ?? '';
    for (const line of String(raw).split(/\r?\n/)) {
      if (!line.trim()) continue;
      html.push(`<span class="cue-line">${escapeCue(line)}</span>`);
    }
  }
  subtitlesEl.innerHTML = html.join('');
  subtitlesEl.classList.toggle('is-on', html.length > 0);
}

/**
 * 字幕文本转义，只放行 <i> <b> <u> 三种内联标签
 * @param {string} text
 */
function escapeCue(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/&lt;(\/?)(i|b|u)&gt;/gi, '<$1$2>')
    .replace(/\{\\[^}]*\}/g, '');
}

function renderCcMenu() {
  const subs = state.item?.subs ?? [];
  const offsetText = `${state.subOffset > 0 ? '+' : ''}${state.subOffset.toFixed(1)}s`;
  const sizes = /** @type {Array<['sm'|'md'|'lg', string]>} */ ([['sm', '小'], ['md', '中'], ['lg', '大']]);
  const uploadRow = state.item?.source === 'clip'
    ? ''
    : `<div class="menu-sep"></div>
    <button class="menu-item" type="button" data-sub-upload>${icon('upload')}<span>加载本地字幕…</span></button>`;

  if (!subs.length) {
    ccMenu.innerHTML = `<div class="menu-label">字幕</div><div class="menu-row"><span class="lbl">这个视频还没有字幕</span></div>${uploadRow}`;
  } else {
    /** @type {Array<{i: number, label: string}>} */
    const options = [{ i: -1, label: '关闭字幕' }, ...subs.map((s) => ({ i: s.i, label: s.label }))];
    ccMenu.innerHTML = `
      <div class="menu-label">字幕</div>
      ${options
        .map(
          (o) => `<button class="menu-item" type="button" data-sub="${o.i}" role="menuitemradio" aria-checked="${o.i === state.subIndex}">
            ${icon('check', 'check')}<span>${esc(o.label)}</span>
          </button>`,
        )
        .join('')}
      <div class="menu-sep"></div>
      <div class="menu-row">
        <span class="lbl">延迟</span>
        <button class="mini-btn" type="button" data-offset="-0.5">−0.5</button>
        <span class="tnum" style="min-width:46px;text-align:center">${offsetText}</span>
        <button class="mini-btn" type="button" data-offset="0.5">+0.5</button>
      </div>
      <div class="menu-row">
        <span class="lbl">字号</span>
        ${sizes
          .map(([value, label]) => `<button class="mini-btn${state.subSize === value ? ' is-on' : ''}" type="button" data-size="${value}">${label}</button>`)
          .join('')}
      </div>
      ${uploadRow}`;
  }

  ccMenu.querySelectorAll('[data-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subIndex = Number(btn.getAttribute('data-sub'));
      applySubtitle();
      persistSubPrefs();
      renderCcMenu();
    });
  });
  ccMenu.querySelectorAll('[data-offset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const delta = Number(btn.getAttribute('data-offset'));
      state.subOffset = Math.max(-30, Math.min(30, Math.round((state.subOffset + delta) * 10) / 10));
      if (state.subIndex >= 0) applySubtitle();
      persistSubPrefs();
      renderCcMenu();
      toast(`字幕延迟 ${state.subOffset > 0 ? '+' : ''}${state.subOffset.toFixed(1)} 秒`);
    });
  });
  ccMenu.querySelectorAll('[data-size]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const size = /** @type {'sm'|'md'|'lg'} */ (btn.getAttribute('data-size') ?? 'md');
      applyCueSize(size);
      store.set('subSize', size);
      persistSubPrefs();
      renderCcMenu();
    });
  });
  ccMenu.querySelector('[data-sub-upload]')?.addEventListener('click', () => {
    closeMenus();
    subFile.click();
  });
}

/** @param {'sm'|'md'|'lg'} size */
function applyCueSize(size) {
  state.subSize = size;
  subtitlesEl.dataset.size = size;
}

/* ────────────────────────────── 倍速 ────────────────────────────── */

function renderSpeedMenu() {
  speedMenu.innerHTML = `
    <div class="menu-label">播放速度</div>
    ${SPEEDS.map(
      (s) => `<button class="menu-item" type="button" data-speed="${s}" role="menuitemradio" aria-checked="${Math.abs(video.playbackRate - s) < 0.01}">
        ${icon('check', 'check')}<span>${s === 1 ? '1.0× 正常' : `${s}×`}</span>
      </button>`,
    ).join('')}`;

  speedMenu.querySelectorAll('[data-speed]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const speed = Number(btn.getAttribute('data-speed'));
      video.playbackRate = speed;
      store.set('speed', speed);
      updateSpeedButton();
      renderSpeedMenu();
      closeMenus();
      toast(`播放速度 ${speed}×`);
    });
  });
}

function updateSpeedButton() {
  const rate = video.playbackRate;
  speedBtn.classList.toggle('is-active', Math.abs(rate - 1) > 0.01);
  speedBtn.title = `播放速度 ${rate}×（Shift + , / . 调节）`;
}

/* ────────────────────────────── 菜单 / 提示 ────────────────────────────── */

/**
 * @param {HTMLElement} menu
 */
function toggleMenu(menu) {
  const willOpen = menu.hidden;
  closeMenus();
  if (willOpen) {
    menu.hidden = false;
    stage.classList.remove('is-idle');
  }
}

function closeMenus() {
  for (const menu of [ccMenu, speedMenu, qualityMenu, moreMenu]) menu.hidden = true;
}

function showFirstHint() {
  if (state.hinted || store.get('hintShown', false)) return;
  state.hinted = true;
  store.set('hintShown', true);
  window.setTimeout(() => {
    // 触屏没有键盘：把手机上的手势讲一遍，比教人按空格有用
    const touch = window.matchMedia?.('(hover: none)').matches;
    toast(
      touch
        ? '单击显示 / 隐藏按钮 · 双击暂停/播放 · 左右滑快进 · 上下滑音量/亮度 · 长按 2× · 右侧栏可锁屏'
        : '空格 播放/暂停 · ← → 快进 · F 全屏 · C 字幕 · ? 快捷键',
    );
  }, 1400);
}

/** 显示控件并重置自动隐藏计时 */
function poke() {
  if (state.locked) return;
  stage.classList.remove('is-idle');
  if (state.idleTimer) window.clearTimeout(state.idleTimer);
  // 触屏设备不自动收起：点一下显示、再点一下隐藏。自动收起在手机上总跟手势打架
  if (!video.paused && !isTouchUI()) {
    state.idleTimer = window.setTimeout(() => {
      if (!video.paused && ccMenu.hidden && speedMenu.hidden && qualityMenu.hidden && ends.hidden) stage.classList.add('is-idle');
    }, IDLE_MS);
  }
}

/** 是否触屏为主的设备（手机/平板）：控制层不自动收起，手指离开也不收 */
function isTouchUI() {
  try {
    return window.matchMedia?.('(hover: none)').matches ?? false;
  } catch {
    return false;
  }
}

/**
 * 手机端单击画面 = 桌面把鼠标移到画面上：展开 / 收起控制层。
 * 暂停时不收起——控制层里的播放键是唯一入口，藏起来会让人以为卡住了。
 */
function toggleControls() {
  if (state.locked) return;
  if (stage.classList.contains('is-idle')) {
    poke();
    return;
  }
  if (video.paused || !ends.hidden || !errorPanel.hidden) return;
  if (state.idleTimer) window.clearTimeout(state.idleTimer);
  closeMenus();
  stage.classList.add('is-idle');
}

/** 窄屏时把锁定/全屏/剪辑/画中画搬到右侧边栏：底栏只留播放相关，一屏放下 */
function layoutControls() {
  const narrow = window.matchMedia('(max-width: 720px)').matches;
  const bar = /** @type {HTMLElement} */ ($('sideActions'));
  const row = /** @type {HTMLElement} */ ($('ctrlRow'));
  // 侧边栏从上到下：锁定、全屏、剪辑、画中画；回到底栏时恢复原顺序
  const order = narrow ? ['lockBtn', 'fsBtn', 'clipBtn', 'tagBtn', 'pipBtn'] : ['clipBtn', 'tagBtn', 'pipBtn', 'fsBtn', 'lockBtn'];
  for (const id of order) {
    const btn = /** @type {HTMLElement} */ ($(id));
    const home = narrow ? bar : row;
    if (btn.parentElement !== home) home.append(btn);
  }
}

/**
 * 锁屏防误触：锁定时只留侧边栏的解锁按钮，手势和点击全部忽略
 * @param {boolean} locked
 */
function setLocked(locked) {
  state.locked = locked;
  stage.classList.toggle('is-locked', locked);
  if (locked) {
    closeMenus();
    if (state.tapTimer) {
      window.clearTimeout(state.tapTimer);
      state.tapTimer = undefined;
    }
    state.lastTapAt = 0;
  } else {
    poke();
  }
  const btn = /** @type {HTMLElement} */ ($('lockBtn'));
  setIcon(btn, locked ? 'unlock' : 'lock');
  btn.classList.toggle('is-active', locked);
  btn.title = locked ? '解锁屏幕' : '锁定屏幕（防误触）';
  if (locked) toast('已锁定：点右侧按钮解锁');
}

/* ────────────────────────────── 图标状态 ────────────────────────────── */

/**
 * @param {Element} node
 * @param {string} name
 */
function setIcon(node, name) {
  node.querySelector('svg')?.remove();
  node.insertAdjacentHTML('afterbegin', icon(name));
}

/** @param {boolean} playing */
function setPlayIcon(playing) {
  setIcon(playBtn, playing ? 'pause' : 'play');
  playBtn.title = playing ? '暂停（空格）' : '播放（空格）';
  playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
  setIcon(bigPlay, 'play');
}

function updateVolumeIcon() {
  const name = video.muted || video.volume === 0 ? 'mute' : video.volume < 0.5 ? 'volume-low' : 'volume';
  setIcon(muteBtn, name);
}

function updateFullscreenIcon() {
  setIcon(fsBtn, document.fullscreenElement ? 'fullscreen-exit' : 'fullscreen');
  // 用户用系统手势退出全屏时，这里顺手解掉横屏锁定
  if (!document.fullscreenElement) unlockOrientation();
}

/* ────────────────────────────── 进度记忆 ────────────────────────────── */

/** @param {boolean} [force] */
function saveProgress(force = false) {
  const dur = uiDuration();
  if (!state.item || !(dur > 0)) return;
  const pos = video.ended ? dur : uiPosition();
  if (!force && Math.abs(pos - state.lastSaved) < 2) return;
  state.lastSaved = pos;
  void fetch('/api/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: state.item.id, position: Math.round(pos), duration: Math.round(dur), profile: profileId() }),
    keepalive: true,
  }).catch(() => {});
}

function beaconProgress() {
  const dur = uiDuration();
  if (!state.item || !(dur > 0)) return;
  const payload = JSON.stringify({ id: state.item.id, position: Math.round(uiPosition()), duration: Math.round(dur), profile: profileId() });
  try {
    navigator.sendBeacon('/api/progress', new Blob([payload], { type: 'application/json' }));
  } catch {
    /* 忽略 */
  }
  // 关页面时顺手把转码会话关掉，不用等服务端空闲回收
  if (state.session) void stopSession(state.session.sid);
}

/* ────────────────────────────── 播放模式 ────────────────────────────── */

function applyPlayMode() {
  const saved = String(store.get('playMode', 'list'));
  state.playMode = /** @type {any} */ (PLAY_MODES.some((m) => m.key === saved) ? saved : 'list');
  renderPlayMode();
}

function renderPlayMode() {
  const mode = PLAY_MODES.find((m) => m.key === state.playMode) ?? PLAY_MODES[0];
  setIcon(modeBtn, mode.icon);
  modeBtn.title = `播放模式：${mode.label}（点击切换）`;
  modeBtn.classList.toggle('is-active', mode.key !== 'list');
}

function cyclePlayMode() {
  const index = PLAY_MODES.findIndex((m) => m.key === state.playMode);
  const next = PLAY_MODES[(index + 1) % PLAY_MODES.length];
  state.playMode = next.key;
  store.set('playMode', state.playMode);
  renderPlayMode();
  updateNavButtons();
  toast(`播放模式：${next.label}`);
}

/** 媒体库顺序，用来找"下一个" */
async function loadQueue() {
  try {
    const res = await getJSON('/api/queue?profile=' + encodeURIComponent(profileId()));
    state.queue = Array.isArray(res?.items) ? res.items : [];
  } catch {
    state.queue = [];
  }
  updateNavButtons();
}

/**
 * 按当前模式挑下一个视频
 * @returns {Item|null}
 */
function pickNext() {
  const current = state.item;
  if (!current) return null;
  if (state.playMode === 'shuffle') {
    const pool = (state.queue ?? []).filter((x) => x.id !== current.id);
    if (pool.length) return pool[Math.floor(Math.random() * pool.length)];
    return state.next;
  }

  // 同剧下一集优先：跨文件夹/跨季也能接上，不再依赖目录顺序
  const key = seriesKeyOf(current);
  if (key) {
    const nextEpisode = (state.queue ?? [])
      .filter((x) => x.id !== current.id && seriesKeyOf(x) === key)
      .sort(compareEpisodes)
      .find(
        (x) =>
          (x.season ?? 0) > (current.season ?? 0) ||
          ((x.season ?? 0) === (current.season ?? 0) && (x.episode ?? 0) > (current.episode ?? 0)),
      );
    if (nextEpisode) return nextEpisode;
  }

  if (state.next) return state.next;
  if (state.playMode === 'repeat-all') {
    return (state.queue ?? []).find((x) => x.id !== current.id) ?? null;
  }
  return null;
}

function updateNavButtons() {
  prevBtn.disabled = !state.prev;
  if (state.prev) prevBtn.title = `上一个：${state.prev.title}`;
  const next = pickNext();
  nextBtn.disabled = !next;
  nextBtn.title = next ? `下一个：${next.title}` : '没有下一个了';
}

/**
 * 统一的输入 / 确认弹窗
 * @param {{title: string, note?: string, value?: string|null, okText?: string, danger?: boolean}} opts
 * @returns {Promise<string|null>} 取消返回 null
 */
function askSheet(opts) {
  const initial = typeof opts.value === 'string' ? opts.value : '';
  const withInput = typeof opts.value === 'string';
  sheetTitle.textContent = opts.title;
  sheetNote.textContent = opts.note ?? '';
  sheetNote.hidden = !opts.note;
  sheetInput.hidden = !withInput;
  sheetInput.value = initial;
  sheetOk.textContent = opts.okText ?? '确定';
  sheetOk.classList.toggle('btn--danger', Boolean(opts.danger));
  sheet.returnValue = '';
  return new Promise((resolve) => {
    sheet.addEventListener(
      'close',
      () => resolve(sheet.returnValue === 'ok' ? (withInput ? sheetInput.value.trim() : '') : null),
      { once: true },
    );
    if (!sheet.open) sheet.showModal();
    if (withInput) {
      sheetInput.focus();
      sheetInput.select();
    } else {
      sheetOk.focus();
    }
  });
}

/** 改名/删除前把进度落盘，避免服务端迁移的是旧值 */
async function flushProgress() {
  const dur = uiDuration();
  if (!state.item || !(dur > 0)) return;
  await fetch('/api/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: state.item.id, position: Math.round(uiPosition()), duration: Math.round(dur), profile: profileId() }),
    keepalive: true,
  }).catch(() => {});
}

async function renameCurrent() {
  const item = state.item;
  if (!item) return;
  const isClip = item.source === 'clip';
  const value = await askSheet({
    title: isClip ? '重命名剪辑' : '重命名视频',
    note: isClip
      ? '只改剪辑的显示名，源视频不受影响。'
      : '会同时改磁盘上的文件名；播放进度、封面和引用它的剪辑都会跟着迁移。',
    value: item.title,
  });
  if (value === null) return;
  if (!value || value === item.title) return;
  try {
    await flushProgress();
    const res = await postJSON(`/api/item/${item.id}/rename`, { title: value });
    if (res.id && res.id !== item.id) location.replace(`/watch/${res.id}`);
    else location.reload();
  } catch (err) {
    toast(`重命名失败：${err instanceof Error ? err.message : err}`);
  }
}

/**
 * 把视频搬到别的目录：磁盘上真的动，剪辑/进度/字幕跟着走（服务端 remap）。
 * 跨盘要复制几十 GB，所以进度在弹层里看，关掉也不会中断。
 */
async function moveCurrent() {
  const item = state.item;
  if (!item) return;
  if (item.source === 'clip') {
    toast('剪辑是虚拟的，没有原文件可以移动');
    return;
  }
  if (item.source === 'vault') {
    toast('保险箱里的文件请用「还原」搬回磁盘');
    return;
  }
  await flushProgress();
  await openMoveDialog({
    item,
    onDone: (job) => {
      if (job.newId && job.newId !== item.id) location.replace(`/watch/${job.newId}`);
      else location.reload();
    },
  });
}

async function deleteCurrent() {
  const item = state.item;
  if (!item) return;
  const isClip = item.source === 'clip';
  const isLink = item.source === 'link';
  const answer = await askSheet({
    title: isClip ? '删除这条剪辑？' : isLink ? '从媒体库移出？' : '删除这个视频？',
    note: isClip
      ? `「${item.title}」会被删除，源视频和其他剪辑不受影响。`
      : isLink
        ? `「${item.title}」只会从媒体库移出，原文件留在原位，不会被删除。`
        : `「${item.title}」会被移到 .trash 目录，需要时可以手动找回。`,
    value: null,
    okText: isLink ? '移出' : '删除',
    danger: true,
  });
  if (answer === null) return;
  try {
    const res = await requestJSON(`/api/item/${item.id}`, { method: 'DELETE' });
    if (res.clips) toast(`已从 ${res.clips} 条剪辑里移除相关片段`);
    location.href = '/';
  } catch (err) {
    toast(`删除失败：${err instanceof Error ? err.message : err}`);
  }
}

/* ────────────────────────────── 结束页 ────────────────────────────── */

async function onEnded() {
  stopLoop();
  closeMenus();
  hidePreview();
  saveProgress(true);

  // 单曲循环：原地重来，连结束页都不显示
  if (state.playMode === 'repeat-one') {
    hideEnds();
    video.currentTime = 0;
    void attemptPlay();
    return;
  }

  const next = pickNext();
  // 锁定时播完先解锁，否则结束页点不了
  if (state.locked) setLocked(false);
  // 无缝连播：有下一集就直接跳，不弹结束页等倒计时
  if (next) {
    navigate(next);
    return;
  }

  endsTitle.textContent = '播放结束';
  endsText.textContent = state.playMode === 'shuffle' ? '没有别的视频了。' : '这是媒体库里的最后一个视频。';
  endsNext.hidden = true;
  ends.hidden = false;
  hideAutoNextCountdown();
}

function renderCountdown() {
  if (state.countdown <= 0) return;
  endsText.textContent = `${endsText.textContent.replace(/（\d+ 秒后自动播放）$/, '')}（${state.countdown} 秒后自动播放）`;
}

function hideAutoNextCountdown() {
  if (state.autoNextTimer) window.clearInterval(state.autoNextTimer);
  state.autoNextTimer = undefined;
  state.countdown = 0;
}

function hideEnds() {
  ends.hidden = true;
  hideAutoNextCountdown();
}

/* ────────────────────────────── 错误 ────────────────────────────── */

function onVideoError() {
  // 新源没起来也不要把位置永久钉在切源前那一刻：否则进度条、分享链接都会停在旧位置
  state.switchPos = null;
  const code = video.error?.code ?? 0;

  // 剪辑的失败原因在服务端（源文件被删、参数不兼容、还在准备…），问一下再报
  if (state.item?.source === 'clip') {
    void getJSON(`/media/${state.item.id}?probe=1`)
      .then((res) => {
        if (res?.ok) {
          state.clipRetries = 0;
          video.load();
          return;
        }
        if (res?.pending) {
          state.clipRetries += 1;
          setLoading(res.message || '正在准备剪辑…');
          if (state.clipRetries <= 160) {
            window.setTimeout(() => {
              if (state.item?.source === 'clip') video.load();
            }, 2500);
          } else {
            fail('剪辑准备超时', '重编码花的时间太长了。稍等片刻再打开这个剪辑。');
          }
          return;
        }
        fail('这个剪辑暂时播不了', res?.error || '源视频可能已经被移动或删除。');
      })
      .catch(() => showPlaybackError(code));
    return;
  }

  // 原生播不了 → 自动切转码（这是“能看”而不是“报错”的关键）
  if (state.mode === 'native' && state.caps?.available && (code === 3 || code === 4)) {
    const at = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    toast('浏览器解不了这个编码，已自动切换为转码播放');
    void startTranscode({ start: Math.max(0, at - 0.5), seekTo: at, play: true, reason: 'error' }).catch(() => {
      showPlaybackError(code);
    });
    return;
  }

  showPlaybackError(code);
}

/**
 * @param {number} code
 * @param {string} [detail]
 */
function showPlaybackError(code, detail) {
  /** @type {Record<number, string>} */
  const reasons = {
    1: '播放被中止。',
    2: '网络中断，读不到后面的数据。',
    3: '视频解码失败，文件可能损坏。',
    4: '浏览器不支持这个视频的容器或编码。',
  };
  const reason = detail || reasons[code] || '播放失败。';
  const hint = state.caps?.available
    ? '已经尝试过自动转码仍然失败，文件可能损坏，或者格式实在特殊。可以先下载到本机用其他播放器看。'
    : '常见原因是 HEVC/H.265、AVI/RMVB/WMV 这类浏览器不支持的编码，或者 10bit 色深。转成 H.264 + AAC 的 MP4 就能直接播。';
  fail(reason, hint);
}

/**
 * @param {string} title
 * @param {string} detail
 */
function fail(title, detail) {
  hideLoading();
  errorPanel.hidden = false;
  const h3 = errorPanel.querySelector('h3');
  if (h3) h3.textContent = title;
  errText.textContent = detail;
  if (!state.item) {
    errPath.hidden = true;
    errDownload.hidden = true;
    errRetry.hidden = true;
  }
}

/* ────────────────────────────── 键盘 ────────────────────────────── */

/** @param {KeyboardEvent} ev */
function onKeyDown(ev) {
  const target = ev.target;
  // 事件目标可能是 document（合成事件 / 焦点丢失），先挡住再谈匹配
  if (!(target instanceof HTMLElement) || target.matches('input, select, textarea')) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  // 模态框内交给浏览器自己处理（Esc 关闭、表单输入）
  if (helpSheet?.open || sheet.open) return;

  switch (ev.key) {
    case ' ':
    case 'k':
    case 'K':
      ev.preventDefault();
      togglePlay();
      break;
    case 'ArrowRight':
      ev.preventDefault();
      nudge(5);
      break;
    case 'ArrowLeft':
      ev.preventDefault();
      nudge(-5);
      break;
    case '[':
      ev.preventDefault();
      if (state.item?.source !== 'clip') clipPanel.mark('a');
      break;
    case ']':
      ev.preventDefault();
      if (state.item?.source !== 'clip') clipPanel.mark('b');
      break;
    case 'Enter':
      // 焦点在按钮/链接上时保留浏览器原生激活，别和“设入点”按钮抢 Enter
      if (clipPanel.visible && state.item?.source !== 'clip' && !target.closest('button, a')) {
        ev.preventDefault();
        void clipPanel.add();
      }
      break;
    case 't':
    case 'T':
      ev.preventDefault();
      tagPanel.mark();
      break;
    case 'l':
    case 'L':
      nudge(10);
      break;
    case 'j':
    case 'J':
      nudge(-10);
      break;
    case 'ArrowUp':
      ev.preventDefault();
      video.muted = false;
      video.volume = Math.min(1, video.volume + 0.05);
      volumeInput.value = String(video.volume);
      updateVolumeIcon();
      store.set('volume', video.volume);
      toast(`音量 ${Math.round(video.volume * 100)}%`);
      break;
    case 'ArrowDown':
      ev.preventDefault();
      video.volume = Math.max(0, video.volume - 0.05);
      volumeInput.value = String(video.volume);
      updateVolumeIcon();
      store.set('volume', video.volume);
      toast(`音量 ${Math.round(video.volume * 100)}%`);
      break;
    case 'm':
    case 'M':
      video.muted = !video.muted;
      updateVolumeIcon();
      toast(video.muted ? '已静音' : '取消静音');
      break;
    case '?':
      ev.preventDefault();
      toggleHelp();
      break;
    case 'f':
    case 'F':
      toggleFullscreen();
      break;
    case 'c':
    case 'C':
      if ((state.item?.subs?.length ?? 0) > 0) {
        state.subIndex = state.subIndex >= 0 ? -1 : (state.item?.subs?.[0]?.i ?? -1);
        applySubtitle();
        renderCcMenu();
        toast(state.subIndex >= 0 ? '字幕已开启' : '字幕已关闭');
      } else {
        toast('这个视频没有外挂字幕');
      }
      break;
    case '<':
    case ',':
      applySpeedStep(-1);
      break;
    case '>':
    case '.':
      applySpeedStep(1);
      break;
    case 'Escape':
      if (!ends.hidden) hideEnds();
      else if (document.fullscreenElement) void document.exitFullscreen();
      else if (tagPanel.visible) tagPanel.close();
      else if (!ccMenu.hidden || !speedMenu.hidden) closeMenus();
      else location.href = '/';
      break;
    default:
      if (/^[0-9]$/.test(ev.key) && Number.isFinite(video.duration)) {
        ev.preventDefault();
        seekTo((Number(ev.key) / 10) * uiDuration());
      }
  }
}

/** @param {number} dir */
function applySpeedStep(dir) {
  const idx = SPEEDS.reduce((best, s, i) => (Math.abs(s - video.playbackRate) < Math.abs(SPEEDS[best] - video.playbackRate) ? i : best), 0);
  const nextIdx = Math.max(0, Math.min(SPEEDS.length - 1, idx + dir));
  video.playbackRate = SPEEDS[nextIdx];
  store.set('speed', video.playbackRate);
  updateSpeedButton();
  renderSpeedMenu();
  toast(`播放速度 ${video.playbackRate}×`);
}
