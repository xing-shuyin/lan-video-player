// njav 片源库：列表解析 / 全量索引 / 实时抓取 / 直链解析
//
// 两个工作模式（对应 CLI 的 --mode）：
//   index  一次把某个来源（分类、频道、搜索词）的所有分页抓到本地，之后搜索是纯内存/本地文件，秒回
//   live   每次现抓页面，不落地；结果永远是最新的，但每次都要付网络成本
//
// 直链不存索引：列表页给的 UUID 不是 surrit URI（实测 403 BucketPunish），
// 真正的 m3u8 只有详情页里才有，所以按需解析（1 次请求，约 300ms）。
import path from 'node:path';
import { execFile } from 'node:child_process';

import { PROJECT_ROOT } from './config.mjs';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';

export const NJAV_BASE = 'https://njavtv.com';
/** surrit 的 m3u8 必须带这个 Referer 才给，否则 Cloudflare 直接 403 */
export const NJAV_REFERER = 'https://njavtv.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** @typedef {object} NjavItem
 * @property {string} dvdId        番号，如 pbd-530（小写，主键）
 * @property {string} title        标题
 * @property {string} cover        列表缩略图
 * @property {string} preview      预览小视频 mp4
 * @property {string} duration     时长文本，如 4:00:57
 * @property {string} pageUrl      详情页
 * @property {boolean} chineseSubtitle 带中文字幕标记
 */

/** @typedef {object} IndexedItem 索引里的条目：元数据 + 来源与时间
 * @property {string} dvdId
 * @property {string} title
 * @property {string} cover
 * @property {string} preview
 * @property {string} duration
 * @property {string} pageUrl
 * @property {boolean} chineseSubtitle
 * @property {string[]} sources    收录它的来源 URL
 * @property {string} firstSeen
 * @property {string} lastSeen
 */

/** @typedef {object} SourceMeta
 * @property {string} url
 * @property {string} kind        genre | search | channel | manual
 * @property {string} label       给人看的名字
 * @property {number} lastPage    站上最后一页（0=未知）
 * @property {number} crawledPage 本地已抓到第几页
 * @property {number} count       这个来源贡献的条目数
 * @property {string} fetchedAt
 */

/** @typedef {object} NjavIndexData
 * @property {number} _v
 * @property {string} updatedAt
 * @property {Record<string, SourceMeta>} sources
 * @property {Record<string, IndexedItem>} items
 */

const INDEX_VERSION = 1;

/** @param {number} ms */
export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 用系统 curl 抓文本。
 *
 * 为什么不用 fetch：njavtv 的 Cloudflare 按 TLS 指纹判定，Node 原生 fetch 稳定 403，
 * curl 反而能过；surrit 也只在带对 Referer 时才给内容。统一走 curl 省掉一堆特判。
 *
 * @param {string} url
 * @param {{ referer?: string, timeoutSec?: number, retries?: number }} [opts]
 * @returns {Promise<string>}
 */
export async function fetchText(url, opts = {}) {
  const { referer = NJAV_REFERER, timeoutSec = 30, retries = 2 } = opts;
  /** @type {Error|null} */
  let lastErr = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await curlText(url, referer, timeoutSec);
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt < retries) await sleep(500 * (attempt + 1));
    }
  }
  throw lastErr ?? new Error(`抓取失败 ${url}`);
}

/**
 * @param {string} url
 * @param {string} referer
 * @param {number} timeoutSec
 * @returns {Promise<string>}
 */
function curlText(url, referer, timeoutSec) {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      [
        '-L', '-sS', '--compressed',
        '--max-time', String(timeoutSec),
        '-A', UA,
        '-H', `Referer: ${referer}`,
        '-H', 'Origin: https://njavtv.com',
        '-H', 'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
        '-w', '\n__HTTP_STATUS__%{http_code}',
        url,
      ],
      { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          reject(new Error(`curl 失败 ${url}: ${err.message}`));
          return;
        }
        const raw = String(stdout ?? '');
        const at = raw.lastIndexOf('__HTTP_STATUS__');
        const status = at >= 0 ? Number.parseInt(raw.slice(at + '__HTTP_STATUS__'.length), 10) || 0 : 0;
        const body = at >= 0 ? raw.slice(0, at) : raw;

        if (status === 0) {
          reject(new Error(`无 HTTP 状态 ${url}`));
          return;
        }
        if (status === 403 && looksLikeChallenge(body)) {
          reject(new Error(`Cloudflare 拦截（换出口 IP 或稍后重试）: ${url}`));
          return;
        }
        if (status >= 400) {
          reject(new Error(`HTTP ${status} ${url}`));
          return;
        }
        resolve(body);
      },
    );
  });
}

/**
 * @param {string} body
 * @returns {boolean}
 */
function looksLikeChallenge(body) {
  return body.includes('Just a moment') || body.includes('challenge-platform') || body.includes('Attention Required!');
}

/**
 * 解 HTML 实体，够列表页用
 * @param {string} s
 * @returns {string}
 */
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

/**
 * 把一句话拆成搜索用的小写 token（番号里的 - 也当分隔）
 * @param {string} q
 * @returns {string[]}
 */
export function tokenize(q) {
  return q
    .toLowerCase()
    .split(/[\s,，、]+/)
    .flatMap((t) => t.split('-').length > 1 ? [t, ...t.split('-')] : [t])
    .filter(Boolean);
}

/**
 * 番号归一化：小写、去空白
 * @param {string} s
 * @returns {string}
 */
export function normalizeDvdId(s) {
  return s.trim().toLowerCase().replace(/\s+/g, '');
}

/** 看起来像番号：字母 + 可选分隔 + 数字（如 pbd-530 / ppbd321） */
const DVD_ID_RE = /^[a-z]{2,10}[-_]?\d{2,6}([-_][a-z0-9]+)*$/i;

/**
 * @param {string} s
 * @returns {boolean}
 */
export function looksLikeDvdId(s) {
  return DVD_ID_RE.test(s.trim());
}

/**
 * 解析一页列表 / 搜索结果。
 *
 * 锚点是每个卡片上的 `@mouseenter="setPreview('…')"`——它一卡一次，天然是切块边界，
 * 比按 div 层级切稳得多。
 *
 * @param {string} html
 * @param {{ page?: number }} [opts]
 * @returns {{ items: NjavItem[], page: number, lastPage: number, hasNext: boolean }}
 */
export function parseListPage(html, opts = {}) {
  const page = opts.page ?? 1;
  /** @type {Map<string, NjavItem>} */
  const found = new Map();

  const anchors = [...html.matchAll(/@mouseenter="setPreview\('([^']*)'\)"/g)];
  for (let i = 0; i < anchors.length; i++) {
    const start = anchors[i].index ?? 0;
    const nextStart = i + 1 < anchors.length ? (anchors[i + 1].index ?? html.length) : html.length;
    // 无 mouseenter 的卡片（例如纯文本列表）由后面的宽松兜底补；
    // 这里限制窗口上限，避免最后一个 anchor 吞掉整页
    const seg = html.slice(start, Math.min(nextStart, start + 4000));

    // 详情链接：<a href="https://njavtv.com/cn/pbd-530" alt="pbd-530"
    const linkM = seg.match(/href="(https?:\/\/[^"]*?\/[a-z0-9][a-z0-9\-]*)"\s+alt="([^"]+)"/i);
    if (!linkM) continue;

    const pageUrl = linkM[1];
    const dvdId = normalizeDvdId(linkM[2]);
    // 只要详情页形态：末段是番号，且不是导航里的频道
    if (!/^[a-z0-9][a-z0-9\-]*$/.test(dvdId)) continue;
    if (NAV_SEGMENTS.has(dvdId)) continue;

    const cover = seg.match(/data-src="(https:\/\/fourhoi\.com\/[^"]*?\/cover[^"]*?\.jpg)"/)?.[1] ?? '';
    const preview = seg.match(/data-src="(https:\/\/fourhoi\.com\/[^"]*?\/preview\.mp4)"/)?.[1] ?? '';
    const duration = seg.match(/>\s*(\d{1,2}:\d{2}:\d{2})\s*</)?.[1] ?? '';

    // 标题：优先 truncate 块里的纯文本，其次 img 的 alt（那是标题，不是番号）
    let title = '';
    const truncM = seg.match(/class="[^"]*truncate[^"]*"[\s\S]{0,500}?>\s*([^<>][\s\S]{0,400}?)\s*<\/a>/);
    if (truncM) title = decodeEntities(truncM[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (!title) {
      const imgAltM = seg.match(/cover[^"]*\.jpg"[\s\S]{0,300}?alt="([^"]+)"/);
      if (imgAltM) title = decodeEntities(imgAltM[1]).trim();
    }
    if (!title) title = dvdId.toUpperCase();

    if (!found.has(dvdId)) {
      found.set(dvdId, {
        dvdId,
        title,
        cover,
        preview,
        duration,
        pageUrl,
        // 列表页里中字标记是 Alpine 的 x-show 条件渲染（服务端不吐文本），
        // 唯一可靠信号是番号后缀：站内会给带中字的变体单独一个 id
        chineseSubtitle: dvdId.endsWith('-chinese-subtitle'),
      });
    }
  }

  // 分页：页面里出现的最大 page=N 就是最后一页
  const pages = [...html.matchAll(/[?&]page=(\d+)/g)].map((m) => Number.parseInt(m[1], 10)).filter((n) => Number.isFinite(n));
  const lastPage = pages.length ? Math.max(...pages) : 0;
  const hasNext = lastPage > page || html.includes(`page=${page + 1}`);

  return { items: [...found.values()], page, lastPage, hasNext };
}

/** 导航里那些不是番号的路径段 */
const NAV_SEGMENTS = new Set([
  'genres', 'actresses', 'makers', 'search', 'new', 'release', 'saved', 'playlists',
  'history', 'site', 'ads', 'terms', 'contact', 'upload', 'ranking', 'klive', 'clive',
  'uncensored-leak', 'chinese-subtitle', 'today-hot', 'weekly-hot', 'monthly-hot',
]);

/**
 * 给 URL 加上（或替换）page 参数，保留原有 query
 * @param {string} url
 * @param {number} page
 * @returns {string}
 */
export function withPage(url, page) {
  const u = new URL(url);
  u.searchParams.set('page', String(page));
  return u.toString();
}

/**
 * 猜测来源类型，用于索引里的展示与统计
 * @param {string} url
 * @returns {string}
 */
export function sourceKind(url) {
  if (/\/search\//.test(url)) return 'search';
  if (/\/genres\//.test(url)) return 'genre';
  if (/\/actresses\//.test(url)) return 'actress';
  if (/\/makers\//.test(url)) return 'maker';
  return 'channel';
}

/**
 * 抓一页并解析
 * @param {string} url
 * @param {{ page?: number }} [opts]
 * @returns {Promise<{ items: NjavItem[], page: number, lastPage: number, hasNext: boolean, url: string }>}
 */
export async function fetchListPage(url, opts = {}) {
  const page = opts.page ?? 1;
  const target = page > 1 ? withPage(url, page) : url;
  const html = await fetchText(target);
  const parsed = parseListPage(html, { page });
  return { ...parsed, url: target };
}

/**
 * 抓一个来源的所有分页。
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.maxPages]   最多抓几页（1 起始）。不传 = 抓到最后一页
 * @param {number} [opts.startPage]
 * @param {number} [opts.concurrency] 并发请求数，默认 3
 * @param {number} [opts.delayMs]     每次请求之间的抖动间隔，默认 250
 * @param {(p: { page: number, total: number, items: NjavItem[] }) => void} [opts.onPage]
 * @returns {Promise<{ items: NjavItem[], pages: number, lastPage: number, source: string }>}
 */
export async function crawlSource(url, opts = {}) {
  const { maxPages, startPage = 1, concurrency = 3, delayMs = 250, onPage } = opts;

  // 第一页先单独抓：既拿数据，也用来确定总页数
  const first = await fetchListPage(url, { page: startPage });
  /** @type {Map<string, NjavItem>} */
  const merged = new Map();
  for (const it of first.items) merged.set(it.dvdId, it);
  onPage?.({ page: startPage, total: first.lastPage || 1, items: first.items });

  const lastPage = first.lastPage || startPage;
  const end = maxPages ? Math.min(lastPage, startPage + maxPages - 1) : lastPage;

  if (end > startPage) {
    const pages = [];
    for (let p = startPage + 1; p <= end; p++) pages.push(p);

    // 简单的并发池：够用，不需要引依赖
    let cursor = 0;
    /** @type {Promise<void>[]} */
    const workers = [];
    const workerCount = Math.max(1, Math.min(concurrency, pages.length));
    for (let w = 0; w < workerCount; w++) {
      workers.push((async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= pages.length) return;
          const p = pages[idx];
          try {
            const res = await fetchListPage(url, { page: p });
            for (const it of res.items) if (!merged.has(it.dvdId)) merged.set(it.dvdId, it);
            onPage?.({ page: p, total: lastPage, items: res.items });
          } catch (err) {
            onPage?.({ page: p, total: lastPage, items: [] });
            console.warn(`  ! 第 ${p} 页失败：${err instanceof Error ? err.message : err}`);
          }
          if (delayMs > 0) await sleep(delayMs + Math.random() * delayMs);
        }
      })());
    }
    await Promise.all(workers);
  }

  return { items: [...merged.values()], pages: end - startPage + 1, lastPage, source: url };
}

// ── 直链解析 ────────────────────────────────────────────────────

/**
 * 解析详情页：拿到 surrit 的 master m3u8
 *
 * 详情页里有两种线索：
 *   1. seek 缩略图里带 surrit UUID（HTML 里是 \/ 转义）
 *   2. 一段 eval-packed JS，解开就是 source / source842 / source1280
 *
 * @param {string} html
 * @param {string} pageUrl
 * @returns {{ title: string, cover: string, dvdId: string, preview: string, uuid: string, master: string, packed: Record<string, string>|null }}
 */
export function parseDetailPage(html, pageUrl) {
  const title = decodeEntities(
    html.match(/<meta property="og:title" content="([^"]*)"/)?.[1]
    ?? html.match(/<title>([^<]*)<\/title>/)?.[1]
    ?? '',
  ).trim();
  const cover = html.match(/<meta property="og:image" content="([^"]*)"/)?.[1] ?? '';
  const dvdId = normalizeDvdId(
    html.match(/dvd_id:\s*'([^']+)'/)?.[1]
    ?? pageUrl.match(/\/([a-z0-9][a-z0-9\-]*)\/?$/i)?.[1]
    ?? '',
  );
  const preview = dvdId ? `https://fourhoi.com/${dvdId}/preview.mp4` : '';

  // HTML 里是 https:\/\/surrit.com\/UUID...，所以分隔符可能是 \/ 或 /
  let uuid = html.match(/surrit\.com\\{0,2}\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] ?? '';

  /** @type {Record<string, string>|null} */
  let packed = null;
  try {
    packed = extractPackedSources(html);
  } catch {
    packed = null;
  }

  let master = packed?.source ?? (uuid ? `https://surrit.com/${uuid}/playlist.m3u8` : '');
  if (!uuid && master) uuid = master.match(/surrit\.com\/([0-9a-f\-]{36})/i)?.[1] ?? '';
  if (!master && uuid) master = `https://surrit.com/${uuid}/playlist.m3u8`;

  return { title, cover, dvdId, preview, uuid, master, packed };
}

/**
 * 解详情页里那段 Dean Edwards packer
 * 例：('e=\'8://7.6/5-4-3-2-1/d.0\';…',15,15,'m3u8|…|source'.split('|'),0,{})
 * @param {string} html
 * @returns {Record<string, string>|null}
 */
export function extractPackedSources(html) {
  // payload 里带转义引号（e=\'8://…），所以不能简单地用 [^'] 扫
  const m = html.match(/\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'([^']+)'\.split\('\|'\)/);
  if (!m) return null;

  const p = m[1].replace(/\\'/g, "'");
  const a = Number.parseInt(m[2], 10);
  const c = Number.parseInt(m[3], 10);
  const k = m[4].split('|');

  // packer 的解码表
  /** @param {number} n @returns {string} */
  const e = (n) => (n < a ? '' : e(Math.floor(n / a))) + ((n %= a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  let out = p;
  for (let i = c - 1; i >= 0; i--) {
    if (k[i]) out = out.replace(new RegExp(`\\b${e(i)}\\b`, 'g'), k[i]);
  }

  /** @type {Record<string, string>} */
  const vars = {};
  for (const mm of out.matchAll(/(\w+)='([^']+)'/g)) vars[mm[1]] = mm[2];
  return Object.keys(vars).length ? vars : null;
}

/**
 * 解析 master m3u8 的清晰度列表
 * @param {string} text
 * @param {string} masterUrl
 * @returns {{ resolution: string, bandwidth: number, url: string }[]}
 */
export function parseMasterM3U8(text, masterUrl) {
  const base = masterUrl.slice(0, masterUrl.lastIndexOf('/') + 1);
  /** @type {{ resolution: string, bandwidth: number, url: string }[]} */
  const variants = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const next = (lines[i + 1] ?? '').trim();
    if (!next || next.startsWith('#')) continue;
    variants.push({
      resolution: line.match(/RESOLUTION=(\d+x\d+)/)?.[1] ?? '',
      bandwidth: Number.parseInt(line.match(/BANDWIDTH=(\d+)/)?.[1] ?? '0', 10) || 0,
      url: next.startsWith('http') ? next : base + next,
    });
  }
  return variants;
}

/** @typedef {object} ResolvedStream
 * @property {string} dvdId
 * @property {string} title
 * @property {string} cover
 * @property {string} preview
 * @property {string} pageUrl
 * @property {string} master    master m3u8
 * @property {{ resolution: string, bandwidth: number, url: string }[]} variants
 * @property {string} best      最高清晰度（通常 720p）
 */

/**
 * 番号 / 详情页 URL → 可播的 m3u8
 *
 * @param {string} input 番号（pbd-530）或详情页 URL
 * @param {{ referer?: string }} [opts]
 * @returns {Promise<ResolvedStream>}
 */
export async function resolveStream(input, opts = {}) {
  const pageUrl = /^https?:/.test(input) ? input : `${NJAV_BASE}/cn/${normalizeDvdId(input)}`;
  const html = await fetchText(pageUrl, { referer: opts.referer ?? NJAV_REFERER });
  const info = parseDetailPage(html, pageUrl);
  if (!info.master) throw new Error(`没找到直链（页面可能已下架）: ${pageUrl}`);

  const masterText = await fetchText(info.master, { referer: opts.referer ?? NJAV_REFERER });
  const variants = parseMasterM3U8(masterText, info.master);
  const best = variants.slice().sort((x, y) => y.bandwidth - x.bandwidth)[0]?.url
    ?? info.packed?.source842
    ?? info.packed?.source1280
    ?? info.master;

  return {
    dvdId: info.dvdId,
    title: info.title,
    cover: info.cover,
    preview: info.preview,
    pageUrl,
    master: info.master,
    variants,
    best,
  };
}

// ── 本地索引 ────────────────────────────────────────────────────

export class NjavIndex {
  /**
   * @param {{ file?: string }} [opts]
   */
  constructor(opts = {}) {
    this.file = opts.file ?? path.join(PROJECT_ROOT, '.data', 'njav-index.json');
    /** @type {NjavIndexData} */
    this.data = { _v: INDEX_VERSION, updatedAt: '', sources: {}, items: {} };
    this.loaded = false;
  }

  /** @returns {Promise<this>} */
  async load() {
    const { data, changed } = await readVersioned(this.file, {
      version: INDEX_VERSION,
      empty: () => ({ _v: INDEX_VERSION, updatedAt: '', sources: {}, items: {} }),
      validate: (d) => !!d && typeof d === 'object' && typeof d.items === 'object' && typeof d.sources === 'object',
    });
    this.data = /** @type {NjavIndexData} */ (data);
    this.loaded = true;
    if (changed) await this.save();
    return this;
  }

  /** @returns {Promise<void>} */
  async save() {
    this.data.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.file, this.data);
  }

  /**
   * 写入一页/一批条目
   * @param {NjavItem[]} items
   * @param {string} sourceUrl
   * @returns {number} 新增条数
   */
  upsert(items, sourceUrl) {
    const now = new Date().toISOString();
    let added = 0;
    for (const it of items) {
      const prev = this.data.items[it.dvdId];
      if (prev) {
        // 已有条目：只补空字段，避免旧数据被残缺的新页面冲掉
        prev.title = it.title || prev.title;
        prev.cover = it.cover || prev.cover;
        prev.preview = it.preview || prev.preview;
        prev.duration = it.duration || prev.duration;
        prev.pageUrl = it.pageUrl || prev.pageUrl;
        prev.chineseSubtitle = prev.chineseSubtitle || it.chineseSubtitle;
        prev.lastSeen = now;
        if (!prev.sources.includes(sourceUrl)) prev.sources.push(sourceUrl);
      } else {
        this.data.items[it.dvdId] = {
          ...it,
          sources: [sourceUrl],
          firstSeen: now,
          lastSeen: now,
        };
        added++;
      }
    }
    return added;
  }

  /**
   * 记录来源抓取进度
   * @param {string} sourceUrl
   * @param {object} meta
   * @param {number} meta.lastPage
   * @param {number} meta.crawledPage
   * @param {number} meta.count
   * @returns {void}
   */
  recordSource(sourceUrl, meta) {
    const prev = this.data.sources[sourceUrl];
    this.data.sources[sourceUrl] = {
      url: sourceUrl,
      kind: prev?.kind ?? sourceKind(sourceUrl),
      label: prev?.label ?? sourceLabel(sourceUrl),
      lastPage: Math.max(meta.lastPage, prev?.lastPage ?? 0),
      crawledPage: Math.max(meta.crawledPage, prev?.crawledPage ?? 0),
      count: meta.count,
      fetchedAt: new Date().toISOString(),
    };
  }

  /** @param {string} dvdId @returns {IndexedItem|null} */
  get(dvdId) {
    return this.data.items[normalizeDvdId(dvdId)] ?? null;
  }

  get size() {
    return Object.keys(this.data.items).length;
  }

  /**
   * 本地搜索：番号精确 > 番号前缀 > 标题整串 > 多 token 全命中
   *
   * @param {string} query
   * @param {object} [opts]
   * @param {number} [opts.limit]
   * @param {boolean} [opts.chineseOnly]
   * @param {'relevance'|'added'} [opts.sort]
   * @returns {(IndexedItem & { score: number })[]}
   */
  search(query, opts = {}) {
    const { limit = 50, chineseOnly = false, sort = 'relevance' } = opts;
    const q = query.trim().toLowerCase();
    const exact = normalizeDvdId(q);
    const tokens = tokenize(q);
    // 番号形态只走精确/前缀通道：否则搜 ppr-013 会把 ppr-012 这类"同片商"全带出来
    const byDvdId = looksLikeDvdId(exact);

    /** @type {(IndexedItem & { score: number })[]} */
    const hits = [];
    for (const item of Object.values(this.data.items)) {
      if (chineseOnly && !item.chineseSubtitle) continue;

      let score = 0;
      if (!q) {
        score = 1;
      } else {
        const id = item.dvdId;
        const title = item.title.toLowerCase();
        if (id === exact) score = 1000;
        else if (exact && id.startsWith(exact)) score = 800;
        else if (byDvdId) {
          // 番号查不到时，允许标题里出现完整番号（比如标题写了 PPR-013 但条目 id 带 -uncensored-leak 后缀）
          if (title.includes(exact)) score = 400;
        } else if (title.includes(q)) score = 500;
        else if (tokens.length && tokens.every((t) => title.includes(t) || id.includes(t))) score = 200;
        // 多词搜索是 AND 语义：用户写两个词就是要同时满足，任一命中只会把噪音放大
      }
      if (score > 0) hits.push({ ...item, score });
    }

    if (sort === 'added') hits.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    else hits.sort((a, b) => b.score - a.score || b.lastSeen.localeCompare(a.lastSeen));

    return hits.slice(0, limit);
  }

  /** @returns {{ total: number, sources: number, updatedAt: string, chineseSubtitle: number }} */
  stats() {
    let chineseSubtitle = 0;
    for (const it of Object.values(this.data.items)) if (it.chineseSubtitle) chineseSubtitle++;
    return {
      total: this.size,
      sources: Object.keys(this.data.sources).length,
      updatedAt: this.data.updatedAt,
      chineseSubtitle,
    };
  }

  /** @returns {SourceMeta[]} */
  sourceList() {
    return Object.values(this.data.sources).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
  }
}

/**
 * 来源的简短名字，用于报表
 * @param {string} url
 * @returns {string}
 */
export function sourceLabel(url) {
  try {
    const u = new URL(url);
    const genre = u.pathname.match(/\/genres\/(.+)$/)?.[1];
    if (genre) return `分类:${decodeURIComponent(genre)}`;
    const search = u.pathname.match(/\/search\/(.+)$/)?.[1];
    if (search) return `搜索:${decodeURIComponent(search)}`;
    const actress = u.pathname.match(/\/actresses\/(.+)$/)?.[1];
    if (actress) return `女优:${decodeURIComponent(actress)}`;
    return u.pathname.replace(/^\/(dm\d+)?\/?/, '').replace(/^cn\//, '') || u.pathname;
  } catch {
    return url;
  }
}
