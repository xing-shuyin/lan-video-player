// 前端共享工具：图标、格式化、请求封装
/** @typedef {import('./types.js').Item} Item */

/** 内联 SVG 图标（Feather 风格） */
const ICONS = /** @type {Record<string, string>} */ ({
  play: '<path d="M7 4.6c0-.8.9-1.3 1.6-.9l10.2 6.4c.6.4.6 1.3 0 1.7L8.6 18.3c-.7.4-1.6-.1-1.6-.9z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="4.5" width="3.6" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.9" y="4.5" width="3.6" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-.6 4"/><path d="M20 4.5V11h-6.2"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M8 4v16M16 4v16M3 9h5M3 15h5M16 9h5M16 15h5"/>',
  home: '<path d="M4 10.5L12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.4 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.4-3.6-8.5S9.6 5.9 12 3.5z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.6V12l3 2"/>',
  'arrow-left': '<path d="M15 5l-7 7 7 7"/>',
  'chevron-left': '<path d="M14.5 6l-6 6 6 6"/>',
  'chevron-right': '<path d="M9.5 6l6 6-6 6"/>',
  next: '<path d="M6 5.6c0-.8.9-1.3 1.6-.9l9.2 6.1c.6.4.6 1.3 0 1.7l-9.2 6.1c-.7.4-1.6-.1-1.6-.9z" fill="currentColor" stroke="none"/><rect x="18" y="5" width="2.2" height="14" rx="1" fill="currentColor" stroke="none"/>',
  prev: '<rect x="3.8" y="5" width="2.2" height="14" rx="1" fill="currentColor" stroke="none"/><path d="M18 5.6c0-.8-.9-1.3-1.6-.9l-9.2 6.1c-.6.4-.6 1.3 0 1.7l9.2 6.1c.7.4 1.6-.1 1.6-.9z" fill="currentColor" stroke="none"/>',
  volume: '<path d="M4 9.5h3.2L12 5.7v12.6L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6M18.2 6.6a7.6 7.6 0 0 1 0 10.8"/>',
  'volume-low': '<path d="M4 9.5h3.2L12 5.7v12.6L7.2 14.5H4z"/><path d="M15.6 9.2a4 4 0 0 1 0 5.6"/>',
  mute: '<path d="M4 9.5h3.2L12 5.7v12.6L7.2 14.5H4z"/><path d="M16 9.8l5 4.4M21 9.8l-5 4.4"/>',
  fullscreen: '<path d="M4 9V5.6c0-.9.7-1.6 1.6-1.6H9M15 4h3.4c.9 0 1.6.7 1.6 1.6V9M20 15v3.4c0 .9-.7 1.6-1.6 1.6H15M9 20H5.6c-.9 0-1.6-.7-1.6-1.6V15"/>',
  'fullscreen-exit': '<path d="M9 4v3.4c0 .9-.7 1.6-1.6 1.6H4M20 9h-3.4c-.9 0-1.6-.7-1.6-1.6V4M15 20v-3.4c0-.9.7-1.6 1.6-1.6H20M4 15h3.4c.9 0 1.6.7 1.6 1.6V20"/>',
  pip: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><rect x="12" y="11.5" width="7" height="6" rx="1.4" fill="currentColor" stroke="none"/>',
  cc: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 10.4a2.4 2.4 0 1 0 0 3.2M17 10.4a2.4 2.4 0 1 0 0 3.2"/>',
  speed: '<path d="M12 20a8 8 0 1 1 8-8"/><path d="M12 12l4.2-3.4"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  check: '<path d="M5 12.8l4.4 4.2L19 6.6"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  alert: '<path d="M12 4.5l8.6 15H3.4z"/><path d="M12 9.6v4.2M12 16.6v.1"/>',
  replay: '<path d="M4 11a8 8 0 1 1 2.4 6.3"/><path d="M4 4.5V11h6.2"/>',
  backward: '<path d="M4 11a8 8 0 1 1 2.4 6.3"/><path d="M4 4.5V11h6.2"/>',
  forward: '<path d="M20 11a8 8 0 1 0-2.4 6.3"/><path d="M20 4.5V11h-6.2"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>',
  key: '<circle cx="8" cy="15.5" r="4.5"/><path d="M11.2 12.3L20 3.5M16.5 7l3 3M13.5 10l2.2 2.2"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="9.5" rx="2.4"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/>',
  unlock: '<rect x="4.5" y="10.5" width="15" height="9.5" rx="2.4"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 6.7-1.3"/>',
  share: '<circle cx="6" cy="12" r="2.4"/><circle cx="18" cy="6" r="2.4"/><circle cx="18" cy="18" r="2.4"/><path d="M8.2 10.9l7.6-3.7M8.2 13.1l7.6 3.7"/>',
  download: '<path d="M12 4v10.5"/><path d="M7.6 10.4L12 14.8l4.4-4.4"/><path d="M4.5 19.5h15"/>',
  keyboard: '<rect x="2.5" y="6.5" width="19" height="11" rx="2.5"/><path d="M7 10h.01M11 10h.01M15 10h.01M17 10h.01M7 14h10"/>',
  grid: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.6"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.6"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.6"/>',
  folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h3.2l1.8 2.2h7.9a2 2 0 0 1 2 2v8.3a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  subtitle: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M6.5 14.5h4M13 14.5h4.5"/>',
  quality: '<path d="M4 7h5M13 7h7M4 12h11M19 12h1M4 17h3M11 17h9"/><circle cx="11" cy="7" r="2"/><circle cx="17" cy="12" r="2"/><circle cx="9" cy="17" r="2"/>',
  scissors: '<circle cx="6.2" cy="6.6" r="2.6"/><circle cx="6.2" cy="17.4" r="2.6"/><path d="M8.4 8.2L19 18M19 6L8.4 15.8"/>',
  tag: '<path d="M11.2 4H5.6A1.6 1.6 0 0 0 4 5.6v5.6l8.5 8.5a1.6 1.6 0 0 0 2.3 0l5.6-5.6a1.6 1.6 0 0 0 0-2.3z"/><circle cx="8.4" cy="8.4" r="1.4" fill="currentColor" stroke="none"/>',
  more: '<circle cx="5.5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  pencil: '<path d="M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  trash: '<path d="M4 7h16"/><path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7"/><path d="M6 7l1 12.2A1.8 1.8 0 0 0 8.8 21h6.4a1.8 1.8 0 0 0 1.8-1.8L18 7"/><path d="M10.5 11v6M13.5 11v6"/>',
  list: '<path d="M4 6.5h9M4 12h9M4 17.5h5"/><path d="M15.5 12l5-3.5v7z" fill="currentColor" stroke="none"/>',
  repeat: '<path d="M17 3.5l3.5 3.5-3.5 3.5"/><path d="M3.5 12.5v-2A3.5 3.5 0 0 1 7 7h13.5"/><path d="M7 20.5L3.5 17 7 13.5"/><path d="M20.5 11.5v2A3.5 3.5 0 0 1 17 17H3.5"/>',
  'repeat-one': '<path d="M17 3.5l3.5 3.5-3.5 3.5"/><path d="M3.5 12.5v-2A3.5 3.5 0 0 1 7 7h13.5"/><path d="M7 20.5L3.5 17 7 13.5"/><path d="M20.5 11.5v2A3.5 3.5 0 0 1 17 17H3.5"/><path d="M10.4 10.6l1.5-1v5"/>',
  shuffle: '<path d="M16 3.5h4.5V8"/><path d="M3.5 20.5L20.5 3.5"/><path d="M20.5 16v4.5H16"/><path d="M14.5 14.5l6 6"/><path d="M3.5 3.5l5.5 5.5"/>',
  star: '<path d="M12 3.6l2.5 5.1 5.6.8-4 3.9 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4-3.9 5.6-.8z" fill="currentColor" stroke="none"/>',
  'star-outline': '<path d="M12 3.6l2.5 5.1 5.6.8-4 3.9 1 5.6-5.1-2.7-5.1 2.7 1-5.6-4-3.9 5.6-.8z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  external: '<path d="M8 16L16 8M9 8h7v7"/>',
  upload: '<path d="M12 16V4.5m0 0L7.5 9M12 4.5L16.5 9"/><path d="M4.5 20h15"/>',
  grip: '<circle cx="9" cy="6.5" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="6.5" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="9" cy="17.5" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="17.5" r="1.4" fill="currentColor" stroke="none"/>',
});

/**
 * @param {string} name
 * @param {string} [extraClass]
 * @returns {string}
 */
export function icon(name, extraClass = '') {
  const body = ICONS[name] ?? '';
  return `<svg class="icon ${extraClass}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
}

/**
 * HTML 转义（片名来自文件名，必须转义）
 * @param {unknown} value
 */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) =>
    c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;',
  );
}

/**
 * 秒 → 1:23:45 / 12:34
 * @param {number} sec
 */
export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const total = Math.floor(sec);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  /** @param {number} n */
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * 剩余时间的人话描述
 * @param {number} position
 * @param {number} duration
 */
export function fmtRemain(position, duration) {
  const left = Math.max(0, duration - position);
  if (left < 60) return '不到 1 分钟';
  const mins = Math.round(left / 60);
  if (mins < 60) return `还剩 ${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `还剩 ${h} 小时 ${m} 分` : `还剩 ${h} 小时`;
}

/**
 * @param {number} bytes
 */
export function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/**
 * @param {number|null} season
 * @param {number|null} episode
 */
export function epLabel(season, episode) {
  if (episode == null) return '';
  const e = `E${String(episode).padStart(2, '0')}`;
  return season != null ? `S${String(season).padStart(2, '0')}${e}` : e;
}

/**
 * @param {number} width
 * @param {number} height
 */
export function resolutionLabel(width, height) {
  if (!height) return '';
  if (height >= 2000) return '4K';
  if (height >= 1000) return '1080P';
  if (height >= 700) return '720P';
  if (height >= 500) return '576P';
  if (height >= 400) return '480P';
  return `${height}P`;
}

/**
 * 发请求，顺手带上「记住的管理令牌」。
 * 服务端本来就把 Bearer 与 HttpOnly cookie 当成等价的两种凭证，所以
 * 浏览器把 cookie 清掉（无痕、第三方拦截、换端口）也不会掉登录。
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function apiFetch(url, init = {}) {
  const token = savedAdminToken();
  if (!token) return fetch(url, init);
  const headers = new Headers(init.headers ?? {});
  headers.set('Authorization', `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}

/**
 * 拉取 JSON。网络层错误（服务重启、Wi-Fi 抖动导致连接被重置）会重试一次，
 * 4xx/5xx 之类的业务错误则立即抛出。
 * @param {string} url
 * @returns {Promise<any>}
 */
export async function getJSON(url) {
  /** @type {unknown} */
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await apiFetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      // TypeError 才是 fetch 的网络层失败；HTTP 错误没必要重试
      if (!(err instanceof TypeError) || attempt === 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw lastError;
}

/**
 * @param {string} url
 * @param {unknown} body
 * @returns {Promise<any>}
 */
export async function postJSON(url, body) {
  return requestJSON(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * 发请求并解析 JSON；失败时优先用服务端返回的 error 文案
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
export async function requestJSON(url, init = {}) {
  const res = await apiFetch(url, init);
  if (res.status === 401) window.dispatchEvent(new CustomEvent('auth:required'));
  /** @type {any} */
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应（比如 404 纯文本） */
  }
  if (!res.ok) throw new Error(data?.error || `${res.status} ${res.statusText}`);
  return data;
}

/**
 * 自然序比较（第2集排在第10集前面）
 * @param {string} a
 * @param {string} b
 */
export function naturalCompare(a, b) {
  const ax = a.toLowerCase();
  const bx = b.toLowerCase();
  if (ax === bx) return 0;
  const pa = ax.match(/(\d+)|(\D+)/g) ?? [];
  const pb = bx.match(/(\d+)|(\D+)/g) ?? [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i];
    const y = pb[i];
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return pa.length - pb.length;
}

/**
 * 轻提示。html 由调用方负责转义（要放片名/网址时先 esc()）
 * @param {string} html
 * @param {boolean} [ok]
 */
export function toast(html, ok = true) {
  /** @type {HTMLElement|null} */
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast toast--global';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.innerHTML = `${ok ? '<span class="toast-dot"></span>' : '<span class="toast-dot toast-dot--warn"></span>'}<span>${html}</span>`;
  el.classList.add('is-on');
  const node = el;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove('is-on'), 2400);
}

/** @type {number|undefined} */
let toastTimer;

/** 本设备当前观看档案（只影响请求参数，服务端仍然会做合法性校验） */
export function profileId() {
  const id = String(store.get('profile', 'default') ?? 'default');
  return /^[a-zA-Z0-9_-]{1,32}$/.test(id) ? id : 'default';
}

/** @param {string} id */
export function setProfileId(id) {
  store.set('profile', id);
}


/** 本地存储读写（隐私模式下可能抛异常） */
export const store = {
  /**
   * @param {string} key
   * @param {unknown} [fallback]
   */
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  /** @param {string} key @param {unknown} value */
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* 忽略配额/隐私模式错误 */
    }
  },
};

/** 记住的管理令牌：cookie 靠不住时的第二条腿（点「锁定」会清掉） */
export const ADMIN_TOKEN_KEY = 'lanplay:admin-token';

/** @returns {string} 空字符串表示没记住 */
export function savedAdminToken() {
  const value = store.get(ADMIN_TOKEN_KEY, null);
  return typeof value === 'string' ? value : '';
}

/** @param {string} value 空字符串 = 忘掉这台设备 */
export function saveAdminToken(value) {
  store.set(ADMIN_TOKEN_KEY, value || null);
}
