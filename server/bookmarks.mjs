// 网站收藏：单文件 JSON 持久化 + 网页标题/图标抓取 + 浏览器书签导入
//
// 设计取舍：
// - 列表顺序就是手动顺序（数组下标即 order），拖动排序不需要额外字段
// - id 由 URL 派生，所以「同一条网址重复收藏」天然幂等，不会产生两份
// - 图标由服务端抓取并缓存到 .cache/favicon/，浏览器端只请求 /api/favicon：
//   既躲开跨域限制，也不把「你收藏了什么」泄露给第三方（请求不直接由浏览器发出）
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';

/**
 * @typedef {object} Bookmark
 * @property {string} id
 * @property {string} url
 * @property {string} title
 * @property {string} group
 * @property {string[]} tags
 * @property {string} note
 * @property {string} icon 网页里声明的图标地址（可能为空，前端会退回首字母）
 * @property {number} opens
 * @property {number} createdAt
 * @property {number} lastOpenedAt
 */

/** 用户输入类错误：统一返回 400，不是服务器故障 */
export class BookmarkError extends Error {}

const UA = 'Mozilla/5.0 (compatible; LanVideoPlayer-bookmarks/1.0)';
const FETCH_TIMEOUT = 6000;
const MAX_HTML = 512 * 1024;
const MAX_ICON = 512 * 1024;
const MAX_ITEMS = 5000;
const MAX_TITLE = 200;
const DEFAULT_GROUP = '未分组';
const ICON_EXTS = ['ico', 'png', 'svg', 'webp', 'gif', 'jpg'];
const ICON_TYPES = /** @type {Record<string, string>} */ ({
  ico: 'image/x-icon',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  gif: 'image/gif',
  jpg: 'image/jpeg',
});

export class Bookmarks {
  /** @type {string} */
  #file;
  /** @type {string} */
  #cacheDir;
  /** @type {Bookmark[]} */
  #items = [];
  /** @type {Promise<void>} */
  #writeChain = Promise.resolve();
  /** @type {NodeJS.Timeout|null} */
  #touchTimer = null;
  /** @type {boolean} */
  #touchDirty = false;
  /**
   * 预览页刚抓到的元信息，避免「预览一次 + 保存一次」抓两遍网页
   * @type {Map<string, { title: string, icon: string|null, at: number }>}
   */
  #metaCache = new Map();

  /** @param {{ dataDir: string, cacheDir: string }} opts */
  constructor({ dataDir, cacheDir }) {
    this.#file = path.join(dataDir, 'bookmarks.json');
    this.#cacheDir = path.join(cacheDir, 'favicon');
  }

  async load() {
    try {
      const raw = await fsp.readFile(this.#file, 'utf8');
      const data = JSON.parse(raw);
      const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
      /** @type {Bookmark[]} */
      const out = [];
      for (const entry of list) {
        const item = sanitizeStored(entry);
        if (item) out.push(item);
      }
      this.#items = out.slice(0, MAX_ITEMS);
    } catch {
      /* 首次运行 / 文件损坏都不影响使用，收藏可以从头再来 */
    }
  }

  /** @returns {Bookmark[]} 顺序即手动顺序，调用方只读 */
  list() {
    return this.#items;
  }

  /** 分组计数，供前端渲染筛选条 */
  groups() {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const item of this.#items) counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  snapshot() {
    return { items: this.#items, groups: this.groups(), count: this.#items.length };
  }

  /** @param {string} id */
  get(id) {
    return this.#items.find((item) => item.id === id) ?? null;
  }

  /**
   * @param {any} input
   * @returns {Promise<{ item: Bookmark, deduped: boolean }>}
   */
  async add(input) {
    const url = normalizeUrl(input?.url);
    const id = idFor(url);
    const existing = this.get(id);
    if (existing) return { item: existing, deduped: true };
    if (this.#items.length >= MAX_ITEMS) throw new BookmarkError(`最多收藏 ${MAX_ITEMS} 条`);

    let title = cleanTitle(input?.title);
    let icon = /** @type {string|null} */ (null);

    if (!title || input?.meta !== false) {
      const meta = await this.#meta(url);
      icon = meta.icon;
      if (!title) title = meta.title;
    }

    /** @type {Bookmark} */
    const item = {
      id,
      url,
      title: title || titleFromUrl(url),
      group: cleanGroup(input?.group),
      tags: cleanTags(input?.tags),
      note: cleanNote(input?.note),
      icon: icon ?? '',
      opens: 0,
      createdAt: Date.now(),
      lastOpenedAt: 0,
    };
    this.#items.unshift(item);
    await this.#persist();
    return { item, deduped: false };
  }

  /**
   * 只允许改元信息，URL 不可变（改了就不再是同一条收藏了）
   * @param {string} id
   * @param {any} patch
   */
  async update(id, patch) {
    const item = this.get(id);
    if (!item) throw new BookmarkError('收藏不存在');
    if (patch?.title !== undefined) item.title = cleanTitle(patch.title) || item.title;
    if (patch?.group !== undefined) item.group = cleanGroup(patch.group);
    if (patch?.tags !== undefined) item.tags = cleanTags(patch.tags);
    if (patch?.note !== undefined) item.note = cleanNote(patch.note);
    await this.#persist();
    return item;
  }

  /** @param {string} id */
  async remove(id) {
    const idx = this.#items.findIndex((item) => item.id === id);
    if (idx < 0) throw new BookmarkError('收藏不存在');
    const [gone] = this.#items.splice(idx, 1);
    await this.#persist();
    return gone;
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<number>} 实际落盘的条数
   */
  async reorder(ids) {
    if (!Array.isArray(ids)) throw new BookmarkError('缺少排序结果');
    /** @type {Map<string, Bookmark>} */
    const pool = new Map(this.#items.map((item) => [item.id, item]));
    /** @type {Bookmark[]} */
    const next = [];
    for (const id of ids) {
      const item = pool.get(String(id));
      if (!item) continue;
      next.push(item);
      pool.delete(String(id));
    }
    // 前端只提交它看得见的那些（筛选/搜索状态下），剩下的保持原顺序跟在后面
    for (const item of pool.values()) next.push(item);
    this.#items = next;
    await this.#persist();
    return next.length;
  }

  /**
   * 记一次打开：合并写入，连点不会反复落盘
   * @param {string} id
   */
  async touch(id) {
    const item = this.get(id);
    if (!item) throw new BookmarkError('收藏不存在');
    item.opens += 1;
    item.lastOpenedAt = Date.now();
    this.#touchDirty = true;
    if (!this.#touchTimer) {
      this.#touchTimer = setTimeout(() => {
        this.#touchTimer = null;
        if (this.#touchDirty) void this.#persist();
      }, 700);
      this.#touchTimer.unref?.();
    }
    return item;
  }

  /**
   * 新建收藏时的即时预览（抓不到就只回域名，不报错）
   * @param {string} rawUrl
   */
  async preview(rawUrl) {
    const url = normalizeUrl(rawUrl);
    const meta = await this.#meta(url);
    return {
      url,
      host: hostOf(url),
      title: meta.title || titleFromUrl(url),
      icon: meta.icon,
    };
  }

  /**
   * 某个网址对应的图标字节；按「页面声明的图标 → /favicon.ico → /favicon.png」依次尝试
   * @param {string} rawUrl
   * @returns {Promise<{ body: Buffer, type: string }|null>}
   */
  async iconFor(rawUrl) {
    const url = normalizeUrl(rawUrl);
    const item = this.get(idFor(url));
    const origin = new URL(url).origin;
    /** @type {string[]} */
    const sources = [];
    if (item?.icon) sources.push(item.icon);
    sources.push(`${origin}/favicon.ico`, `${origin}/favicon.png`);

    for (const src of sources) {
      const cached = await this.#cacheRead(src);
      if (cached) return cached;
      const fetched = await fetchImage(src);
      if (fetched) {
        void this.#cacheWrite(src, fetched);
        return fetched;
      }
    }
    return null;
  }

  /**
   * 解析 Netscape 书签 HTML（Chrome / Edge / Firefox 导出格式）
   * @param {string} html
   */
  async importHTML(html) {
    const text = String(html ?? '');
    if (!text.trim()) throw new BookmarkError('文件是空的');
    if (text.length > 8 * 1024 * 1024) throw new BookmarkError('文件太大（超过 8MB）');

    /** @type {string[]} */
    const folders = [];
    /** @type {string|null} */
    let pendingFolder = null;
    /** @type {Bookmark[]} */
    const picked = [];
    const seen = new Set(this.#items.map((item) => item.id));
    let skipped = 0;

    const token = /<dl\b[^>]*>|<\/dl\s*>|<h3\b[^>]*>([\s\S]*?)<\/h3\s*>|<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
    /** @type {RegExpExecArray|null} */
    let m;
    while ((m = token.exec(text)) !== null) {
      const tag = m[0].slice(0, 3).toLowerCase();
      if (tag === '<dl') {
        folders.push(pendingFolder ?? '');
        pendingFolder = null;
      } else if (tag === '</d') {
        folders.pop();
      } else if (tag === '<h3') {
        pendingFolder = cleanGroup(decodeEntities(stripTags(m[1] ?? '')).trim());
      } else {
        const href = attrOf(m[2] ?? '', 'href');
        if (!href) continue;
        const url = softNormalize(href);
        if (!url) {
          skipped += 1; // javascript: / place: / 坏链接
          continue;
        }
        const id = idFor(url);
        if (seen.has(id)) {
          skipped += 1; // 已经收藏过
          continue;
        }
        seen.add(id);
        const title = cleanTitle(decodeEntities(stripTags(m[3] ?? '')).trim()) || titleFromUrl(url);
        const group = [...folders].reverse().find((name) => name && name !== DEFAULT_GROUP) ?? DEFAULT_GROUP;
        picked.push({
          id,
          url,
          title,
          group: cleanGroup(group),
          tags: [],
          note: '',
          icon: '',
          opens: 0,
          createdAt: Date.now(),
          lastOpenedAt: 0,
        });
        if (this.#items.length + picked.length >= MAX_ITEMS) break;
      }
    }

    if (!picked.length) throw new BookmarkError('没解析出任何书签，确认是浏览器导出的 HTML 文件');
    this.#items.push(...picked);
    await this.#persist();
    return { added: picked.length, skipped, total: this.#items.length, groups: this.groups() };
  }

  /**
   * 抓网页标题与图标，带 5 分钟缓存
   * @param {string} url
   */
  async #meta(url) {
    const key = url;
    const hit = this.#metaCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit;
    const meta = await fetchMeta(url);
    this.#metaCache.set(key, { ...meta, at: Date.now() });
    if (this.#metaCache.size > 500) {
      const first = this.#metaCache.keys().next();
      if (!first.done) this.#metaCache.delete(first.value);
    }
    return meta;
  }

  async #persist() {
    this.#touchDirty = false;
    const run = async () => {
      const tmp = `${this.#file}.tmp`;
      try {
        await fsp.mkdir(path.dirname(this.#file), { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify({ version: 1, items: this.#items }, null, 1), 'utf8');
        await fsp.rename(tmp, this.#file);
      } catch (err) {
        console.error('[bookmarks] 保存失败:', err instanceof Error ? err.message : err);
      }
    };
    this.#writeChain = this.#writeChain.then(run, run);
    return this.#writeChain;
  }

  /** @param {string} src */
  async #cacheRead(src) {
    const base = path.join(this.#cacheDir, sha1(src));
    for (const ext of ICON_EXTS) {
      try {
        const body = await fsp.readFile(`${base}.${ext}`);
        return { body, type: ICON_TYPES[ext] ?? 'image/png' };
      } catch {
        /* 换下一个扩展名 */
      }
    }
    return null;
  }

  /**
   * @param {string} src
   * @param {{ body: Buffer, type: string }} icon
   */
  async #cacheWrite(src, icon) {
    const ext = Object.keys(ICON_TYPES).find((key) => ICON_TYPES[key] === icon.type) ?? 'png';
    const file = path.join(this.#cacheDir, `${sha1(src)}.${ext}`);
    try {
      await fsp.mkdir(this.#cacheDir, { recursive: true });
      const tmp = `${file}.tmp`;
      await fsp.writeFile(tmp, icon.body);
      await fsp.rename(tmp, file);
    } catch {
      /* 缓存写失败不影响本次响应 */
    }
  }
}

// ── URL / 字段清洗 ─────────────────────────────────────────────

/**
 * @param {unknown} input
 * @returns {string}
 */
export function normalizeUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new BookmarkError('网址不能为空');
  if (raw.length > 2048) throw new BookmarkError('网址太长了');
  /** @type {URL} */
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new BookmarkError('网址格式不对');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BookmarkError('只支持 http / https 网址');
  }
  if (!url.hostname.includes('.')) throw new BookmarkError('网址缺少域名');
  if (url.username || url.password) throw new BookmarkError('不支持带账号密码的网址');
  url.hash = '';
  const text = url.toString();
  return url.pathname === '/' && !url.search && text.endsWith('/') ? text.slice(0, -1) : text;
}

/** 导入时用：不合法就跳过，不打断整个文件 */
/** @param {string} raw */
function softNormalize(raw) {
  try {
    return normalizeUrl(raw);
  } catch {
    return null;
  }
}

/** @param {string} url */
function idFor(url) {
  return `b${sha1(url).slice(0, 12)}`;
}

/** @param {string} value */
function sha1(value) {
  return createHash('sha1').update(value).digest('hex');
}

/** @param {string} url */
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/** 没抓到标题时的兜底：github.com → Github */
/** @param {string} url */
function titleFromUrl(url) {
  const host = hostOf(url);
  const first = host.split('.')[0] ?? host;
  return first.replace(/^./, (c) => c.toUpperCase());
}

/** @param {unknown} value */
function cleanTitle(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, MAX_TITLE);
}

/** @param {unknown} value */
function cleanGroup(value) {
  const name = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
  return name || DEFAULT_GROUP;
}

/** @param {unknown} value */
function cleanNote(value) {
  return String(value ?? '').trim().slice(0, 500);
}

/** @param {unknown} value */
function cleanTags(value) {
  /** @type {unknown[]} */
  const list = Array.isArray(value)
    ? value
    : String(value ?? '')
        .split(/[,，\s]+/)
        .filter(Boolean);
  /** @type {string[]} */
  const out = [];
  for (const raw of list) {
    const tag = String(raw ?? '').replace(/^#/, '').trim().slice(0, 16);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * 从 bookmarks.json 里读出来的对象要重新过一遍，坏数据直接丢掉
 * @param {any} entry
 * @returns {Bookmark|null}
 */
function sanitizeStored(entry) {
  if (!entry || typeof entry !== 'object') return null;
  try {
    const url = normalizeUrl(entry.url);
    return {
      id: idFor(url),
      url,
      title: cleanTitle(entry.title) || titleFromUrl(url),
      group: cleanGroup(entry.group),
      tags: cleanTags(entry.tags),
      note: cleanNote(entry.note),
      icon: typeof entry.icon === 'string' ? entry.icon : '',
      opens: Number.isFinite(entry.opens) ? Math.max(0, Math.floor(entry.opens)) : 0,
      createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : Date.now(),
      lastOpenedAt: Number.isFinite(entry.lastOpenedAt) ? entry.lastOpenedAt : 0,
    };
  } catch {
    return null;
  }
}

// ── 抓网页 ────────────────────────────────────────────────────

/**
 * @param {string} url
 * @returns {Promise<{ title: string, icon: string|null }>}
 */
async function fetchMeta(url) {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    });
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !/html|xml/i.test(type)) return { title: '', icon: null };

    const buf = await readCapped(res, MAX_HTML);
    const html = decodeHtml(buf, charsetOf(type, buf));
    return { title: titleFromHtml(html), icon: iconFromHtml(html, res.url || url) };
  } catch {
    return { title: '', icon: null };
  }
}

/**
 * @param {string} src
 * @returns {Promise<{ body: Buffer, type: string }|null>}
 */
async function fetchImage(src) {
  try {
    const res = await fetch(src, {
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
      headers: { 'user-agent': UA, accept: 'image/*,*/*;q=0.5' },
    });
    if (!res.ok) return null;
    const buf = await readCapped(res, MAX_ICON);
    const type = sniffImage(buf) ?? imageTypeOf(res.headers.get('content-type'));
    return type ? { body: buf, type } : null;
  } catch {
    return null;
  }
}

/**
 * @param {Response} res
 * @param {number} max
 */
async function readCapped(res, max) {
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = Buffer.from(value);
      chunks.push(chunk);
      size += chunk.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {string} contentType
 * @param {Buffer} buf
 */
function charsetOf(contentType, buf) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType);
  if (fromHeader?.[1]) return fromHeader[1].toLowerCase();
  const head = buf.subarray(0, 4096).toString('latin1');
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return (fromMeta?.[1] ?? 'utf-8').toLowerCase();
}

/**
 * @param {Buffer} buf
 * @param {string} charset
 */
function decodeHtml(buf, charset) {
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

/** @param {string} html */
function titleFromHtml(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return '';
  const text = decodeEntities(stripTags(m[1] ?? '')).replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_TITLE);
}

/**
 * @param {string} html
 * @param {string} base
 */
function iconFromHtml(html, base) {
  /** @type {string|null} */
  let best = null;
  let bestScore = -1;
  const re = /<link\b[^>]*>/gi;
  /** @type {RegExpExecArray|null} */
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const rel = (attrOf(tag, 'rel') ?? '').toLowerCase();
    if (!rel.includes('icon')) continue;
    const href = attrOf(tag, 'href');
    if (!href) continue;
    // 优先 32px 以上的图标，其次 shortcut icon / icon，最后才是 apple-touch-icon
    let score = 1;
    if (rel.includes('shortcut')) score = 2;
    if (rel.includes('apple-touch')) score = 3;
    const sizes = attrOf(tag, 'sizes') ?? '';
    const px = Number(/(\d+)x\d+/.exec(sizes)?.[1] ?? 0);
    if (px >= 32 && px <= 192) score = 4;
    if (score <= bestScore) continue;
    try {
      best = new URL(href, base).toString();
      bestScore = score;
    } catch {
      /* 忽略坏地址 */
    }
  }
  return best;
}

/**
 * @param {string} tag
 * @param {string} name
 */
function attrOf(tag, name) {
  const re = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  return m ? m[2] ?? m[3] ?? m[4] ?? null : null;
}

/** @param {string} html */
function stripTags(html) {
  return html.replace(/<[^>]*>/g, '');
}

/** @param {string} text */
function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    const key = String(body).toLowerCase();
    if (key.startsWith('#x')) return safeChar(parseInt(key.slice(2), 16), whole);
    if (key.startsWith('#')) return safeChar(parseInt(key.slice(1), 10), whole);
    const named = /** @type {Record<string, string>} */ ({
      amp: '&',
      lt: '<',
      gt: '>',
      quot: '"',
      apos: "'",
      nbsp: ' ',
      mdash: '—',
      ndash: '–',
      hellip: '…',
      middot: '·',
      laquo: '«',
      raquo: '»',
      copy: '©',
      reg: '®',
      trade: '™',
    });
    return named[key] ?? whole;
  });
}

/**
 * @param {number} code
 * @param {string} fallback
 */
function safeChar(code, fallback) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

/**
 * 用文件头判断图片类型：不信任 content-type，也不接受 404 的 HTML 页
 * @param {Buffer} buf
 */
function sniffImage(buf) {
  if (buf.length < 4) return null;
  const b = buf;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'image/x-icon';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  const head = b.subarray(0, 256).toString('utf8').trim().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

/** @param {string|null} type */
function imageTypeOf(type) {
  const value = String(type ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return Object.values(ICON_TYPES).includes(value) ? value : null;
}
