// 媒体库：递归扫描 + 元数据缓存 + 字幕配对 + 稳定 ID
//
// id 只由绝对路径决定；文件被搬到别处的「认回旧 id」由 Identity 负责，
// 扫描末尾把 relink 交给调用方去迁移剪辑/进度/字幕（本模块不碰这些存储）。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { watch } from 'node:fs';
import { sha1, Pool } from './util.mjs';
import { probe } from './ffmpeg.mjs';
import { parseEntry } from './title.mjs';
import { pickArtwork, pickNfo, parseNfo, mergeNfo } from './artwork.mjs';
import { inferLanguage, SUB_EXTS, languageLabel } from './subtitles.mjs';
import { TEXT_SUB_CODECS } from './ffmpeg.mjs';
import { playbackHint } from './thumbs.mjs';
import { fingerprint } from './identity.mjs';

/**
 * 媒体条目的稳定 ID：只由绝对路径决定
 * @param {string} absPath
 */
export function idForPath(absPath) {
  return sha1(absPath.toLowerCase()).slice(0, 16);
}

export const VIDEO_EXTS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ts', '.m2ts', '.flv',
  '.wmv', '.mpg', '.mpeg', '.ogv', '.3gp', '.rmvb', '.asf', '.vob',
]);

/** 不进入的目录名（系统/工具噪音） */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '$RECYCLE.BIN', 'System Volume Information',
  '@eaDir', '#recycle', '.Trash', '.Trashes', 'lost+found', 'Thumbs.db',
]);

/**
 * @typedef {object} SubFile
 * @property {string} absPath
 * @property {string} label
 * @property {string} lang
 * @property {string} ext
 * @property {string} key 稳定标识（目录外挂 vs 用户上传）
 * @property {'sidecar'|'local'|'embedded'|'clip'} source
 * @property {number} [streamIndex] 内嵌字幕：-map 0:s:N 里的 N
 * @property {Array<{segmentIndex: number, itemId: string, subIndex: number}>} [map] 仅剪辑字幕：按段的源字幕映射
 */

/**
 * 内嵌轨道信息的缓存版本：改探测字段时递增，旧缓存会自动重探。
 * v2：v1 的缓存可能是 ffprobe 被系统拦截时写下的（duration/width/codec 全 0），
 * 这种“空元数据”必须重探，否则永远命中坏缓存。
 */
const STREAMS_VERSION = 2;

/**
 * @typedef {object} MediaItem
 * @property {string} id
 * @property {string} title
 * @property {number|null} year
 * @property {number|null} season
 * @property {number|null} episode
 * @property {string} rel 相对路径（用于显示/搜索）
 * @property {string} root 媒体库名称
 * @property {string} folder 相对目录
 * @property {string} absPath
 * @property {string} name 文件名
 * @property {string} ext
 * @property {number} size
 * @property {number} mtime
 * @property {number} duration
 * @property {number} width
 * @property {number} height
 * @property {string} vcodec
 * @property {string} acodec
 * @property {number} fps
 * @property {import('./ffmpeg.mjs').StreamInfo[]} audioStreams 内嵌音轨（含语言/声道）
 * @property {import('./ffmpeg.mjs').StreamInfo[]} subStreams 内嵌字幕轨（含位图字幕，仅用于提示）
 * @property {'ok'|'maybe'|'no'} playback
 * @property {'library'|'vault'|'clip'|'link'} source 来自扫描目录、保险箱、剪辑，还是原位添加
 * @property {string|null} artwork 本地海报绝对路径（无则 null）
 * @property {SubFile[]} subs
 */

/**
 * @typedef {object} Relink 文件被搬到别处后认回的条目：旧 id 的关联数据要迁到新 id
 * @property {string} oldId
 * @property {string} newId
 * @property {string} oldPath
 * @property {string} newPath
 */

/** @typedef {{ size: number, mtime: number, duration: number, width: number, height: number, vcodec: string, acodec: string, fps?: number, streams?: { v: number, audio: import('./ffmpeg.mjs').StreamInfo[], subs: import('./ffmpeg.mjs').StreamInfo[] } }} MetaEntry */

export class Library {
  /** @type {Array<{name:string,path:string}>} */
  #roots;
  /** @type {string} */
  #metaFile;
  /** @type {number} */
  #probeConcurrency;
  /** @type {() => Array<{id: string, absPath: string, name: string, ext: string, size: number, mtime: number}>} */
  #vaultProvider;
  /** @type {(itemId: string) => Array<{absPath: string, label: string, lang: string, ext: string, key: string, source: 'local'}>} */
  #localSubsProvider;
  /** @type {() => Array<{absPath: string, name: string, ext: string}>} */
  #linksProvider;

  /** @type {MediaItem[]} */
  items = [];
  /** @type {Map<string, MediaItem>} */
  #byId = new Map();
  /** @type {Map<string, MetaEntry>} */
  #meta = new Map();

  /** @type {{ scanning: boolean, done: number, total: number, updatedAt: number, error: string|null }} */
  status = { scanning: false, done: 0, total: 0, updatedAt: 0, error: null };

  /** @type {Promise<void>|null} */
  #running = null;
  /** @type {Array<import('node:fs').FSWatcher>} */
  #watchers = [];
  /** @type {NodeJS.Timeout|null} */
  #watchTimer = null;
  /** @type {boolean} */
  #watchStarted = false;
  /** @type {boolean} */
  #watchEnabled;
  /** @type {boolean} 没有 ffmpeg 时内嵌字幕抽不出来，就不要列在菜单里 */
  #embeddedSubs;
  /** @type {import('./identity.mjs').Identity|null} */
  #identity;
  /** @type {((pairs: Relink[]) => Promise<void>|void)|null} */
  #onRelink;

  /**
   * @param {{ roots: Array<{name:string,path:string}>, dataDir: string, probeConcurrency?: number, vaultProvider?: () => Array<{id: string, absPath: string, name: string, ext: string, size: number, mtime: number}>, linksProvider?: () => Array<{absPath: string, name: string, ext: string}>, localSubsProvider?: (itemId: string) => Array<{absPath: string, label: string, lang: string, ext: string, key: string, source: 'local'}>, watchFs?: boolean, embeddedSubs?: boolean, identity?: import('./identity.mjs').Identity|null, onRelink?: (pairs: Relink[]) => Promise<void>|void }} config
   */
  constructor(config) {
    this.#roots = config.roots;
    this.#identity = config.identity ?? null;
    this.#onRelink = config.onRelink ?? null;
    this.#metaFile = path.join(config.dataDir, 'meta.json');
    this.#probeConcurrency = config.probeConcurrency ?? 4;
    // 保险箱里的视频也算媒体库的一部分：导入完就能在首页看到、能直接播
    this.#vaultProvider = config.vaultProvider ?? (() => []);
    this.#linksProvider = config.linksProvider ?? (() => []);
    this.#localSubsProvider = config.localSubsProvider ?? (() => []);
    this.#watchEnabled = config.watchFs !== false;
    this.#embeddedSubs = config.embeddedSubs !== false;
  }

  /**
   * 监听媒体目录：拷进来的文件几秒内出现（网络盘不可靠时保留轮询兜底）
   */
  watchRoots() {
    if (!this.#watchEnabled || this.#watchStarted) return;
    this.#watchStarted = true;
    for (const root of this.#roots) {
      try {
        const watcher = watch(root.path, { recursive: true }, () => this.#scheduleWatchScan());
        watcher.on('error', (err) => {
          console.warn(`[library] 目录监听失败（改用轮询）：${root.path}`, err instanceof Error ? err.message : err);
          watcher.close();
        });
        this.#watchers.push(watcher);
      } catch (err) {
        console.warn(`[library] 不支持目录监听（改用轮询）：${root.path}`, err instanceof Error ? err.message : err);
      }
    }
    if (this.#watchers.length) console.log(`[library] 已监听 ${this.#watchers.length} 个媒体目录`);
  }

  #scheduleWatchScan() {
    if (this.#watchTimer) return;
    this.#watchTimer = setTimeout(() => {
      this.#watchTimer = null;
      void this.startScan();
    }, 900);
    this.#watchTimer.unref?.();
  }

  shutdown() {
    for (const watcher of this.#watchers) watcher.close();
    this.#watchers = [];
    if (this.#watchTimer) clearTimeout(this.#watchTimer);
    this.#watchTimer = null;
  }

  /** @param {string} id */
  /**
   * @param {string} id
   * @returns {MediaItem|null}
   */
  get(id) {
    return this.#byId.get(id) ?? null;
  }

  /**
   * 按路径顺序取相邻条目，用于"上一集/下一集"
   * @param {string} id
   */
  neighbours(id) {
    const idx = this.items.findIndex((x) => x.id === id);
    if (idx < 0) return { prev: null, next: null };
    return {
      prev: this.items[idx - 1] ?? null,
      next: this.items[idx + 1] ?? null,
    };
  }

  /** 启动一次扫描（并发调用会复用同一次） */
  startScan() {
    if (this.#running) return this.#running;
    this.#running = this.#scan()
      .catch((err) => {
        this.status.error = err instanceof Error ? err.message : String(err);
        console.error('[library] 扫描失败:', this.status.error);
      })
      .finally(() => {
        this.status.scanning = false;
        this.#running = null;
      });
    return this.#running;
  }

  async #loadMeta() {
    try {
      /** @type {Record<string, MetaEntry>} */
      const data = JSON.parse(await fsp.readFile(this.#metaFile, 'utf8'));
      for (const [k, v] of Object.entries(data)) this.#meta.set(k, v);
    } catch {
      /* 无缓存 */
    }
  }

  async #saveMeta() {
    try {
      await fsp.mkdir(path.dirname(this.#metaFile), { recursive: true });
      /** @type {Record<string, MetaEntry>} */
      const obj = {};
      for (const [k, v] of this.#meta) obj[k] = v;
      const tmp = `${this.#metaFile}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(obj), 'utf8');
      await fsp.rename(tmp, this.#metaFile);
    } catch (err) {
      console.warn('[library] 元数据缓存写入失败:', err instanceof Error ? err.message : err);
    }
  }

  async #scan() {
    const started = Date.now();
    this.status = { scanning: true, done: 0, total: 0, updatedAt: this.status.updatedAt, error: null };

    await this.#loadMeta();
    sidecarCache.clear();
    dirFiles.clear();
    videoCountByDir.clear();

    /** @type {Array<{absPath:string, relParts:string[], root:string, name:string, ext:string, source?: 'library'|'vault'|'link', fixedId?: string}>} */
    const found = [];
    /** @type {Set<string>} 防止软链接成环 */
    const visited = new Set();

    for (const root of this.#roots) {
      await walk(root.path, root.name, [], found, visited);
    }

    // 保险箱里的条目直接并入索引（带上它们自己的 id，避免和扫描到的文件重复）
    for (const v of this.#vaultProvider()) {
      found.push({
        absPath: v.absPath,
        relParts: [v.name],
        root: '保险箱',
        name: v.name,
        ext: v.ext,
        source: 'vault',
        fixedId: v.id,
      });
    }

    // 原位添加：文件留在原处，只借用媒体库的索引/播放/封面能力
    for (const l of this.#linksProvider()) {
      found.push({
        absPath: l.absPath,
        relParts: [l.name],
        root: '原位添加',
        name: l.name,
        ext: l.ext,
        source: 'link',
      });
    }

    // 去重：同一物理文件被多个媒体库覆盖时只保留第一次出现
    /** @type {Map<string, typeof found[number]>} */
    const unique = new Map();
    for (const f of found) {
      const key = f.absPath.toLowerCase();
      if (!unique.has(key)) unique.set(key, f);
    }
    const entries = [...unique.values()];

    this.status.total = entries.length;
    const pool = new Pool(this.#probeConcurrency);
    /** @type {MediaItem[]} */
    const items = [];
    /** @type {Set<string>} */
    const seenMetaKeys = new Set();
    /** @type {Relink[]} */
    const relinks = [];
    // 先落一次 stat：原位添加 / 保险箱的登记表里可能留着早就被搬走的旧路径。
    // 这些路径既不能进索引，也绝不能报给身份表说「它还在」——否则被搬走的文件永远
    // 不会被判为消失，剪辑与进度就认不回来（「搬完剪辑全失效」就是这么来的）。
    /** @type {Array<{entry: typeof entries[number], stat: import('node:fs').Stats}>} */
    const alive = [];
    await Promise.all(
      entries.map((entry) =>
        pool.run(async () => {
          const stat = await fsp.stat(entry.absPath).catch(() => null);
          if (stat) alive.push({ entry, stat });
        }),
      ),
    );
    // 进入扫描前算出「上轮见过、这轮真的不在磁盘上了」的候选，供被搬走的文件认回旧 id
    await this.#identity?.beginScan(alive.map((a) => a.entry.absPath));
    // 失效的登记路径不算进度量，否则前端会永远停在 x/总数
    this.status.total = alive.length;

    await Promise.all(
      alive.map(({ entry, stat }) =>
        pool.run(async () => {
          const item = await this.#buildItem(entry, stat, seenMetaKeys, relinks);
          if (item) items.push(item);
          this.status.done++;
          if (this.status.done % 100 === 0) {
            console.log(`[library] 已处理 ${this.status.done}/${this.status.total}`);
          }
        }),
      ),
    );

    // 按路径自然序排列（同目录内的剧集天然相邻）
    items.sort((a, b) => cmp(a.rel, b.rel));

    // 重建索引；裁剪已不存在的缓存项
    for (const key of [...this.#meta.keys()]) {
      if (!seenMetaKeys.has(key)) this.#meta.delete(key);
    }

    this.items = items;
    this.#byId = new Map(items.map((i) => [i.id, i]));
    // 索引已经能查到新条目了，才能把关联数据迁过去
    await this.#applyRelinks([...relinks, ...this.#supersedeRelinks(items)]);
    await this.#identity?.endScan();
    this.status.updatedAt = Date.now();
    this.status.scanning = false;

    await this.#saveMeta();
    console.log(
      `[library] 扫描完成：${items.length} 个视频，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`,
    );
  }

  /**
   * 同一份内容的另一个拷贝还在库里（同指纹）→ 把消失那份的关联数据并过去。
   * 指纹相同意味着字节级同内容，所以归并不会让剪辑播到别的片；
   * 多份同指纹时用文件名做最后一道消歧，仍不唯一就放弃（宁可不动）。
   * @param {MediaItem[]} items
   * @returns {Relink[]}
   */
  #supersedeRelinks(items) {
    const identity = this.#identity;
    if (!identity) return [];
    /** @type {Map<string, MediaItem[]>} */
    const byFp = new Map();
    for (const item of items) {
      if (item.source === 'vault') continue;
      const fp = fingerprint(item);
      if (!fp) continue;
      const list = byFp.get(fp) ?? [];
      list.push(item);
      byFp.set(fp, list);
    }

    /** @type {Relink[]} */
    const out = [];
    for (const rec of identity.pendingVanished()) {
      const live = byFp.get(rec.fp) ?? [];
      if (!live.length) continue;
      const name = path.basename(rec.absPath).toLowerCase();
      const hit = live.length === 1 ? live : live.filter((item) => item.name.toLowerCase() === name);
      if (hit.length !== 1) continue;
      const target = hit[0];
      identity.forget(rec.id);
      out.push({ oldId: rec.id, newId: target.id, oldPath: rec.absPath, newPath: target.absPath });
    }
    return out;
  }

  /**
   * 把「认回来的旧 id」交给调用方迁移剪辑/进度/字幕/封面。
   * 失败只警告：媒体库本身已经是对的，关联数据下次还能再认。
   * @param {Relink[]} pairs
   */
  async #applyRelinks(pairs) {
    if (!pairs.length) return;
    for (const pair of pairs) console.log(`[library] 认回 ${pair.newPath}（原 ${pair.oldPath}）`);
    if (!this.#onRelink) return;
    try {
      await this.#onRelink(pairs);
    } catch (err) {
      console.warn('[library] 迁移关联数据失败:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * @param {{absPath:string, relParts:string[], root:string, name:string, ext:string, source?: 'library'|'vault'|'link', fixedId?: string}} entry
   * @param {import('node:fs').Stats} stat 调用方已经 stat 过，避免重复系统调用
   * @param {Set<string>} seenMetaKeys
   * @param {Relink[]} relinks
   * @returns {Promise<MediaItem|null>}
   */
  async #buildItem(entry, stat, seenMetaKeys, relinks) {
    if (entry.source === 'link') await indexDirOnce(path.dirname(entry.absPath));

    const rel = entry.relParts.join('/');
    const metaKey = entry.absPath.toLowerCase();
    seenMetaKeys.add(metaKey);

    /** @type {MetaEntry} */
    let meta = { size: stat.size, mtime: Math.floor(stat.mtimeMs), duration: 0, width: 0, height: 0, vcodec: '', acodec: '', fps: 0 };
    const cached = this.#meta.get(metaKey);
    // streams 是后加的字段：旧缓存没有它，必须重新探测才能拿到内嵌音轨/字幕
    if (cached && cached.size === stat.size && cached.mtime === Math.floor(stat.mtimeMs) && cached.streams?.v === STREAMS_VERSION) {
      meta = cached;
    } else {
      try {
        const probed = await probe(entry.absPath);
        meta = {
          size: stat.size,
          mtime: Math.floor(stat.mtimeMs),
          duration: probed.duration,
          width: probed.width,
          height: probed.height,
          vcodec: probed.vcodec,
          acodec: probed.acodec,
          fps: probed.fps,
          streams: { v: STREAMS_VERSION, audio: probed.audioStreams, subs: probed.subStreams },
        };
      } catch {
        // 探测失败（损坏文件/编码怪）时仍要出现在列表里，只是没有时长
        meta = { ...meta, duration: 0, streams: { v: STREAMS_VERSION, audio: [], subs: [] } };
      }
      this.#meta.set(metaKey, meta);
    }

    // ID 只由绝对路径决定：改媒体库名字、调整 roots 顺序都不会让进度/封面缓存失效
    // 保险箱条目自带 id（保险箱页面用它做还原/删除），直接沿用。
    // 路径变了但指纹对得上 = 文件被搬走，占位用新 id，旧 id 交给调用方 remap（见 #applyRelinks）。
    const id = entry.fixedId ?? idForPath(entry.absPath);
    if (this.#identity && entry.source !== 'vault') {
      const fp = fingerprint(meta);
      const claimed = this.#identity.claim({ absPath: entry.absPath, fp });
      if (claimed && claimed.id !== id) {
        relinks.push({ oldId: claimed.id, newId: id, oldPath: claimed.absPath, newPath: entry.absPath });
      }
      this.#identity.sight(id, { absPath: entry.absPath, fp });
    }

    const base = entry.name.replace(/\.[^.]+$/, '');
    const parsed = mergeNfo(parseEntry([...entry.relParts.slice(0, -1), entry.name]), await readNfoCached(entry.absPath));
    const artwork = artworkCached(entry.absPath);
    const subCandidates = collectSubs(entry.absPath, entry.name);

    /** @type {Map<string, number>} */
    const labelCount = new Map();
    /** @type {SubFile[]} */
    const subs = subCandidates.map((abs) => {
      const subBase = path.basename(abs).replace(/\.[^.]+$/, '');
      const { label, lang } = inferLanguage(subBase, base);
      const n = (labelCount.get(label) ?? 0) + 1;
      labelCount.set(label, n);
      return {
        absPath: abs,
        label: n > 1 ? `${label} ${n}` : label,
        lang,
        ext: path.extname(abs).toLowerCase(),
        key: `side:${sha1(abs).slice(0, 12)}`,
        source: /** @type {'sidecar'} */ ('sidecar'),
      };
    });

    // 用户手动挂的字幕永远排在外挂字幕后面：下标会变，但前端记住的是 key
    for (const local of this.#localSubsProvider(id)) subs.push(local);

    // 内嵌字幕轨（MKV 里的软字幕）：文本类可以直接抽成 VTT，位图类只能提示存在
    for (const stream of this.#embeddedSubs ? (meta.streams?.subs ?? []) : []) {
      if (!TEXT_SUB_CODECS.has(stream.codec)) continue;
      const { label, lang } = languageLabel(stream.lang, stream.title, '内嵌字幕');
      const n = (labelCount.get(label) ?? 0) + 1;
      labelCount.set(label, n);
      subs.push({
        absPath: entry.absPath,
        label: `${n > 1 ? `${label} ${n}` : label}（内嵌）`,
        lang,
        ext: `.${stream.codec}`,
        key: `emb:${stream.ordinal}`,
        source: /** @type {'embedded'} */ ('embedded'),
        streamIndex: stream.ordinal,
      });
    }

    return {
      id,
      title: parsed.title,
      year: parsed.year,
      season: parsed.season,
      episode: parsed.episode,
      rel,
      root: entry.root,
      folder: entry.relParts.slice(0, -1).join('/'),
      absPath: entry.absPath,
      name: entry.name,
      ext: entry.ext,
      size: stat.size,
      mtime: Math.floor(stat.mtimeMs),
      duration: meta.duration,
      width: meta.width,
      height: meta.height,
      fps: meta.fps ?? 0,
      vcodec: meta.vcodec,
      acodec: meta.acodec,
      playback: playbackHint(entry.ext, meta.vcodec, meta.acodec),
      source: entry.source ?? 'library',
      artwork,
      audioStreams: meta.streams?.audio ?? [],
      subStreams: meta.streams?.subs ?? [],
      subs,
    };
  }
}

/**
 * 从扫描时缓存的目录清单里取封面，避免每部片都去 stat 几十个候选
 * @param {string} videoAbsPath
 * @returns {string|null}
 */
function artworkCached(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  const picked = pickArtwork(base, dirFiles.get(dir) ?? new Map());
  return picked ? path.join(dir, picked) : null;
}

/**
 * 读 NFO（同样复用目录清单，只有真的存在才去读文件）
 * @param {string} videoAbsPath
 * @returns {Promise<{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }|null>}
 */
async function readNfoCached(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  const picked = pickNfo(base, dirFiles.get(dir) ?? new Map());
  if (!picked) return null;
  try {
    const parsed = parseNfo(await fsp.readFile(path.join(dir, picked), 'utf8'));
    return Object.keys(parsed).length ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 收集某个视频的外挂字幕
 * @param {string} videoPath
 * @param {string} videoName
 * @returns {string[]} 绝对路径数组
 */
function collectSubs(videoPath, videoName) {
  const dir = path.dirname(videoPath);
  const videoBase = videoName.replace(/\.[^.]+$/, '').toLowerCase();
  return matchSubs(dir, videoBase);
}

/** @type {Map<string, Array<{abs:string, base:string}>>} */
const sidecarCache = new Map();

/** 每个目录的文件清单（小写名 → 真实名），一次 readdir 供字幕/海报/NFO 共用 */
/** @type {Map<string, Map<string, string>>} */
const dirFiles = new Map();

/**
 * 把目录里的字幕文件挂到视频上：
 * 1) 文件名前缀匹配（Movie.mkv ← Movie.chs.srt）
 * 2) 目录里只有一个视频时，剩余字幕全部归它
 * @param {string} dir
 * @param {string} videoBase
 * @returns {string[]}
 */
function matchSubs(dir, videoBase) {
  const entries = sidecarCache.get(dir) ?? [];
  const videoCore = coreName(videoBase);
  /** @type {string[]} */
  const matched = [];
  /** @type {string[]} */
  const rest = [];
  for (const sub of entries) {
    const suffix = sub.base.slice(videoBase.length);
    const prefixHit = sub.base === videoBase
      || (sub.base.startsWith(videoBase) && /^[.\s_\-]/.test(suffix));
    // 站点水印会让视频名带上 [电影天堂-www.xxx.com] 之类的前缀，用清洗后的名字再比一次
    const core = coreName(sub.base);
    const coreHit = core === videoCore
      || (videoCore.length > 1 && core.startsWith(videoCore) && /^[.\s_\-]/.test(core.slice(videoCore.length)));
    if (prefixHit || coreHit) matched.push(sub.abs);
    else rest.push(sub.abs);
  }
  if (!matched.length && videoCountByDir.get(dir) === 1 && rest.length) return rest.sort();
  return matched.sort();
}

/**
 * 去掉方括号分组与站点链接后的"核心名"，用于字幕配对
 * @param {string} base 已转小写的不含扩展名文件名
 */
function coreName(base) {
  return base
    .replace(/\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/(?:www\.[\w-]+(?:\.[\w-]+)+)|(?:https?:\/\/\S+)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** @type {Map<string, number>} */
const videoCountByDir = new Map();

/**
 * 原位添加的文件不经过 walk，按需补一次目录清单：海报、NFO、外挂字幕都靠这三张表。
 * @param {string} dir
 */
async function indexDirOnce(dir) {
  if (dirFiles.has(dir)) return;
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    dirFiles.set(dir, new Map());
    return;
  }
  /** @type {Array<{abs: string, base: string}>} */
  const subs = [];
  /** @type {Map<string, string>} */
  const names = new Map();
  let videoCount = 0;
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (!e.isFile() && !e.isSymbolicLink()) continue;
    names.set(e.name.toLowerCase(), e.name);
    const ext = path.extname(e.name).toLowerCase();
    if (VIDEO_EXTS.has(ext)) videoCount++;
    else if (SUB_EXTS.has(ext)) subs.push({ abs: path.join(dir, e.name), base: e.name.replace(/\.[^.]+$/, '').toLowerCase() });
  }
  sidecarCache.set(dir, subs);
  dirFiles.set(dir, names);
  videoCountByDir.set(dir, videoCount);
}

/**
 * 递归遍历目录
 * @param {string} dir
 * @param {string} rootName
 * @param {string[]} relParts
 * @param {Array<{absPath:string, relParts:string[], root:string, name:string, ext:string}>} out
 * @param {Set<string>} visited
 */
async function walk(dir, rootName, relParts, out, visited) {
  let real;
  try {
    real = await fsp.realpath(dir);
  } catch {
    return;
  }
  if (visited.has(real)) return;
  visited.add(real);

  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  /** @type {Array<{abs:string, base:string}>} */
  const subs = [];
  /** @type {string[]} */
  const subDirs = [];
  /** @type {Map<string, string>} 小写文件名 → 真实名，供海报/NFO 查找复用 */
  const names = new Map();
  let videoCount = 0;

  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      subDirs.push(e.name);
      continue;
    }
    if (!e.isFile() && !e.isSymbolicLink()) continue;
    names.set(e.name.toLowerCase(), e.name);
    const ext = path.extname(e.name).toLowerCase();
    if (VIDEO_EXTS.has(ext)) {
      videoCount++;
      out.push({ absPath: abs, relParts: [...relParts, e.name], root: rootName, name: e.name, ext });
    } else if (SUB_EXTS.has(ext)) {
      subs.push({ abs, base: e.name.replace(/\.[^.]+$/, '').toLowerCase() });
    }
  }

  sidecarCache.set(dir, subs);
  dirFiles.set(dir, names);
  videoCountByDir.set(dir, videoCount);

  for (const name of subDirs) {
    await walk(path.join(dir, name), rootName, [...relParts, name], out, visited);
  }
}

/**
 * 不依赖 localeCompare 的自然序比较：数字按数值比较
 * @param {string} a
 * @param {string} b
 */
function cmp(a, b) {
  const ax = a.toLowerCase();
  const bx = b.toLowerCase();
  if (ax === bx) return 0;
  const re = /(\d+)|(\D+)/g;
  const pa = ax.match(re) ?? [];
  const pb = bx.match(re) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return pa.length - pb.length;
}
