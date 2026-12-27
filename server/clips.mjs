// 剪辑项目：只存"引用"，不存媒体。一个项目 = 若干 (源片, 起, 止)。
//
// 播放时把它们拼成一个虚拟 MP4（mp4virtual.mjs），原文件一个字节都不改。
// 两条路线，自动选：
//   指针  所有片段解码参数一致  → 直接引用原文件的字节区间，零拷贝零转码
//   重编码 参数不一致（分辨率/编码/容器）→ 只把这些片段统一转一遍，落 .cache 再拼
import path from 'node:path';
import fsp from 'node:fs/promises';
import { sha1 } from './util.mjs';
import { readMp4Index } from './mp4parse.mjs';
import { buildVirtualMovie } from './mp4virtual.mjs';
import { pickTarget } from './clipencode.mjs';

export const CLIP_PREFIX = 'clip_';
/** 指针路线只认这些容器；其余一律走重编码 */
const ALLOWED_EXT = new Set(['.mp4', '.m4v', '.mov']);
const MAX_SEGMENTS = 200;
const MAX_INDEX_CACHE = 6;
const MAX_LAYOUT_CACHE = 12;

/**
 * @typedef {object} ClipSegment
 * @property {string} itemId
 * @property {number} start 秒
 * @property {number} end 秒
 *
 * @typedef {object} ClipProject
 * @property {string} id
 * @property {string} title
 * @property {ClipSegment[]} segments
 * @property {number} createdAt
 * @property {number} updatedAt
 *
 * @typedef {import('./library.mjs').MediaItem} MediaItem
 * @typedef {import('./mp4parse.mjs').Mp4Index} Mp4Index
 * @typedef {import('./clipencode.mjs').ClipEncoder} ClipEncoder
 *
 * @typedef {object} Probe
 * @property {MediaItem} item
 * @property {ClipSegment} seg
 * @property {Mp4Index|null} index
 */

/** 还在准备（重编码中），调用方应该稍后重试 */
export class PendingError extends Error {
  /**
   * @param {string} message
   * @param {number} done
   * @param {number} total
   */
  constructor(message, done, total) {
    super(message);
    this.name = 'PendingError';
    this.pending = true;
    this.done = done;
    this.total = total;
  }
}

export class Clips {
  /** @type {string} */
  #file;
  /** @type {import('./library.mjs').Library} */
  #library;
  /** @type {ClipEncoder} */
  #encoder;
  /** @type {ClipProject[]} */
  #list = [];
  /** @type {Map<string, {key: string, layout: any}>} */
  #layouts = new Map();
  /** @type {Map<string, {stamp: string, index: Mp4Index}>} */
  #indexes = new Map();
  /** @type {Map<string, 'direct'|'encode'>} */
  #modes = new Map();
  /** @type {Set<string>} 已经提醒过“只能重编码”的源文件 */
  #warned = new Set();
  /** @type {NodeJS.Timeout|null} */
  #timer = null;

  /**
   * @param {{ dataDir: string, library: import('./library.mjs').Library, encoder: ClipEncoder }} opts
   */
  constructor(opts) {
    this.#file = path.join(opts.dataDir, 'clips.json');
    this.#library = opts.library;
    this.#encoder = opts.encoder;
  }

  async load() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.#file, 'utf8'));
      const list = Array.isArray(raw?.clips) ? raw.clips : [];
      this.#list = /** @type {ClipProject[]} */ (list)
        .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.segments))
        .map((c) => {
          /** @type {ClipSegment[]} */
          const segments = [];
          for (const seg of c.segments) {
            const fixed = repairStoredSegment(seg);
            if (fixed) segments.push(fixed);
          }
          if (segments.length < c.segments.length) {
            console.warn(`[clips] ${c.id} 丢弃了 ${c.segments.length - segments.length} 个损坏片段`);
          }
          return { ...c, segments };
        });
    } catch {
      /* 首次运行 / 文件损坏都不影响使用 */
    }
  }

  /** @returns {ClipProject[]} */
  list() {
    return this.#list;
  }

  /** @param {string} id */
  get(id) {
    return this.#list.find((c) => c.id === id) ?? null;
  }

  /**
   * @param {{ title?: string, segments?: ClipSegment[] }} [input]
   */
  async create(input = {}) {
    const now = Date.now();
    const segments = Array.isArray(input.segments) ? input.segments : [];
    const firstItem = segments.length ? this.#library.get(segments[0]?.itemId) : null;
    const defaultTitle = cleanTitle(sourceBaseName(firstItem)) || '未命名剪辑';
    /** @type {ClipProject} */
    const clip = {
      id: `${CLIP_PREFIX}${sha1(`${now}-${Math.random()}`).slice(0, 10)}`,
      title: cleanTitle(input.title) || defaultTitle,
      segments: [],
      createdAt: now,
      updatedAt: now,
    };
    if (segments.length) {
      clip.segments = await this.#normalize(segments);
    }
    this.#list.unshift(clip);
    this.#scheduleSave();
    return clip;
  }

  /**
   * @param {string} id
   * @param {{ title?: string, segments?: ClipSegment[] }} patch
   */
  async update(id, patch) {
    const clip = this.get(id);
    if (!clip) throw new Error('剪辑不存在');
    if (typeof patch.title === 'string') clip.title = cleanTitle(patch.title) || clip.title;
    if (Array.isArray(patch.segments)) clip.segments = await this.#normalize(patch.segments);
    clip.updatedAt = Date.now();
    this.#invalidate(id);
    this.#scheduleSave();
    return clip;
  }

  /** @param {string} id */
  async remove(id) {
    const idx = this.#list.findIndex((c) => c.id === id);
    if (idx < 0) return false;
    this.#list.splice(idx, 1);
    this.#invalidate(id);
    this.#scheduleSave();
    return true;
  }

  /**
   * 追加一段并立刻校验（拼不起来的片段当场拒绝，别等播放时才炸）
   * @param {string} id
   * @param {ClipSegment} segment
   */
  async addSegment(id, segment) {
    const clip = this.get(id);
    if (!clip) throw new Error('剪辑不存在');
    if (clip.segments.length >= MAX_SEGMENTS) throw new Error('一个剪辑最多 200 段');
    const wasEmpty = clip.segments.length === 0;
    clip.segments = await this.#normalize([...clip.segments, segment]);
    if (wasEmpty && clip.title === '未命名剪辑') {
      const sourceTitle = cleanTitle(sourceBaseName(this.#library.get(segment.itemId)));
      if (sourceTitle) clip.title = sourceTitle;
    }
    clip.updatedAt = Date.now();
    this.#invalidate(id);
    this.#scheduleSave();
    return clip;
  }

  /**
   * 源视频改名后，把引用它的片段换成新 ID
   * @param {string} oldId
   * @param {string} newId
   */
  async remapItem(oldId, newId) {
    let touched = 0;
    for (const clip of this.#list) {
      let hit = false;
      for (const seg of clip.segments) {
        if (seg.itemId !== oldId) continue;
        seg.itemId = newId;
        hit = true;
      }
      if (!hit) continue;
      clip.updatedAt = Date.now();
      this.#invalidate(clip.id);
      touched += 1;
    }
    if (touched) this.#scheduleSave();
    return touched;
  }

  /**
   * 源视频被删掉后，把相关片段从剪辑里摘掉
   * @param {string} itemId
   */
  async dropItem(itemId) {
    let touched = 0;
    for (const clip of this.#list) {
      const next = clip.segments.filter((s) => s.itemId !== itemId);
      if (next.length === clip.segments.length) continue;
      clip.segments = next;
      clip.updatedAt = Date.now();
      this.#invalidate(clip.id);
      touched += 1;
    }
    if (touched) this.#scheduleSave();
    return touched;
  }

  /**
   * 片段详情：给剪辑面板用（带源视频标题、吸附后的真实起止、准备状态）
   * @param {string} id
   */
  async detail(id) {
    const clip = this.get(id);
    if (!clip) return null;

    /** @type {any} */
    let layout = null;
    /** @type {string|null} */
    let error = null;
    /** @type {{message:string, done:number, total:number}|null} */
    let pending = null;

    if (clip.segments.length) {
      try {
        layout = await this.layout(id);
      } catch (err) {
        if (err instanceof PendingError) pending = { message: err.message, done: err.done, total: err.total };
        else error = err instanceof Error ? err.message : String(err);
      }
    }

    const segments = clip.segments.map((seg, i) => {
      const item = this.#library.get(seg.itemId);
      const effective = layout?.segments?.[i];
      return {
        itemId: seg.itemId,
        start: seg.start,
        end: seg.end,
        title: item?.title ?? '（原视频已移除）',
        rel: item?.rel ?? '',
        duration: Number((seg.end - seg.start).toFixed(3)),
        actualStart: effective?.start ?? seg.start,
        actualEnd: effective?.end ?? seg.end,
        actualDuration: effective?.duration ?? Number((seg.end - seg.start).toFixed(3)),
      };
    });

    return {
      clip: { id: clip.id, title: clip.title, updatedAt: clip.updatedAt },
      segments,
      duration: layout?.duration ?? segments.reduce((s, x) => s + x.actualDuration, 0),
      size: layout?.size ?? 0,
      width: layout?.video?.width ?? 0,
      height: layout?.video?.height ?? 0,
      mode: this.#modes.get(id) ?? null,
      pending,
      error: clip.segments.length ? error : '剪辑里还没有片段',
    };
  }

  /**
   * 虚拟影片描述（带缓存）
   * @param {string} id
   */
  async layout(id) {
    const clip = this.get(id);
    if (!clip) throw new Error('剪辑不存在');
    if (!clip.segments.length) throw new Error('剪辑里还没有片段');

    const key = `${this.#stamp(clip)}|${clip.segments.map((s) => `${s.itemId}:${s.start}:${s.end}`).join(',')}`;
    const cached = this.#layouts.get(id);
    if (cached && cached.key === key) {
      this.#layouts.delete(id);
      this.#layouts.set(id, cached);
      return cached.layout;
    }

    const probes = await this.#inspect(clip);
    const direct = this.#directSources(probes);
    const mode = direct ? 'direct' : 'encode';
    const sources = direct ?? (await this.#encodedSources(probes));

    const layout = buildVirtualMovie(sources);
    this.#layouts.set(id, { key, layout });
    this.#modes.set(id, mode);
    while (this.#layouts.size > MAX_LAYOUT_CACHE) {
      const oldest = this.#layouts.keys().next().value;
      if (oldest === undefined) break;
      this.#layouts.delete(oldest);
    }
    return layout;
  }

  /**
   * 把时间轴上的位置映射回"第几段、源视频第几秒"
   * @param {string} id
   * @param {number} seconds
   */
  async at(id, seconds) {
    const clip = this.get(id);
    if (!clip) return null;
    const layout = await this.layout(id).catch(() => null);
    const bounds = layout?.segments ?? clip.segments.map((s) => ({ start: s.start, end: s.end, duration: s.end - s.start }));
    let acc = 0;
    for (let i = 0; i < bounds.length; i++) {
      const b = bounds[i];
      if (seconds < acc + b.duration || i === bounds.length - 1) {
        const local = b.start + Math.max(0, seconds - acc);
        return { index: i, itemId: clip.segments[i].itemId, time: local };
      }
      acc += b.duration;
    }
    return null;
  }

  /**
   * 转成"像普通视频一样"的条目，直接塞进媒体库列表
   * @param {string} id
   * @returns {MediaItem|null}
   */
  virtualItem(id) {
    const clip = this.get(id);
    if (!clip) return null;
    const layout = this.#layouts.get(id)?.layout;
    const duration = layout?.duration ?? clip.segments.reduce((s, x) => s + Math.max(0, x.end - x.start), 0);
    return /** @type {MediaItem} */ (/** @type {unknown} */ ({
      id: clip.id,
      title: clip.title,
      year: null,
      season: null,
      episode: null,
      rel: `剪辑/${clip.title}`,
      root: '剪辑',
      folder: '剪辑',
      absPath: '',
      name: `${clip.title}.mp4`,
      ext: '.mp4',
      size: layout?.size ?? 0,
      mtime: clip.updatedAt,
      duration,
      width: layout?.video?.width ?? 0,
      height: layout?.video?.height ?? 0,
      fps: 0,
      vcodec: 'h264',
      acodec: layout?.audio ? 'aac' : '',
      playback: 'ok',
      source: 'clip',
      artwork: null,
      subs: this.#clipSubs(clip),
    }));
  }

  /**
   * 剪辑的字幕：按语言合并各源片的字幕。片段时间轴互不重叠，所以同一语言不会撞车。
   * @param {ClipProject} clip
   * @returns {Array<{absPath: string, label: string, lang: string, ext: string, key: string, source: 'clip', map: Array<{segmentIndex: number, itemId: string, subIndex: number}>}>}
   */
  #clipSubs(clip) {
    /** @type {Map<string, {lang: string, label: string, map: Array<{segmentIndex: number, itemId: string, subIndex: number}>}>} */
    const groups = new Map();
    const sourceIds = new Set(clip.segments.map((s) => s.itemId));

    clip.segments.forEach((seg, segmentIndex) => {
      const item = this.#library.get(seg.itemId);
      if (!item) return;
      item.subs.forEach((sub, subIndex) => {
        const lang = sub.lang || 'und';
        let group = groups.get(lang);
        if (!group) {
          group = { lang, label: sub.label, map: [] };
          groups.set(lang, group);
        }
        group.map.push({ segmentIndex, itemId: seg.itemId, subIndex });
      });
    });

    return [...groups.values()].map((g) => {
      const merged = sourceIds.size > 1;
      const label = !merged
        ? g.label
        : g.lang === 'zh'
          ? '中文（合并）'
          : g.lang === 'en'
            ? 'English（合并）'
            : `${g.label}（合并）`;
      return {
        absPath: '',
        label,
        lang: g.lang,
        ext: '.vtt',
        key: `clip:${g.lang}`,
        source: /** @type {'clip'} */ ('clip'),
        map: g.map,
      };
    });
  }

  /** @returns {MediaItem[]} */
  virtualItems() {
    // 还没加任何片段的草稿不进媒体库：列表里点开只会是一个播不了的 0 秒条目
    return this.#list
      .filter((c) => c.segments.length > 0)
      .map((c) => this.virtualItem(c.id))
      .filter((x) => x !== null);
  }

  /* ────────────────────────────── 内部 ────────────────────────────── */

  /**
   * @param {ClipSegment[]} input
   * @returns {Promise<ClipSegment[]>}
   */
  async #normalize(input) {
    if (!Array.isArray(input) || !input.length) return [];
    if (input.length > MAX_SEGMENTS) throw new Error('一个剪辑最多 200 段');

    const segments = input.map((seg, i) => {
      const at = `第 ${i + 1} 段`;
      const itemId = typeof seg?.itemId === 'string' ? seg.itemId : '';
      const start = Number(seg?.start);
      const end = Number(seg?.end);
      if (!itemId) throw new Error(`${at}缺少源视频`);
      if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error(`${at}的时间点无效`);
      if (end - start < 0.2) throw new Error(`${at}太短了（至少 0.2 秒）`);
      const item = this.#library.get(itemId);
      if (!item) throw new Error(`${at}的原视频已经不在媒体库里`);
      return { itemId, start: Math.max(0, start), end: Math.max(0, end) };
    });

    // 参数不一致时必须有编码器兜底，否则等到播放才报错就太晚了
    const probes = await this.#inspect({ id: '', title: '', segments, createdAt: 0, updatedAt: 0 });
    if (!this.#directSources(probes) && !this.#encoder.available) {
      throw new Error('这些片段的编码参数不一致，需要重编码拼接；但当前没有可用的 ffmpeg 编码器');
    }
    return segments;
  }

  /**
   * 读出每段的索引；读不出来的留 null（走重编码）
   * @param {ClipProject} clip
   * @returns {Promise<Probe[]>}
   */
  async #inspect(clip) {
    /** @type {Probe[]} */
    const out = [];
    for (let i = 0; i < clip.segments.length; i++) {
      const seg = clip.segments[i];
      const item = this.#library.get(seg.itemId);
      if (!item) throw new Error(`第 ${i + 1} 段的原视频已经不在媒体库里`);
      let index = null;
      if (ALLOWED_EXT.has((item.ext || '').toLowerCase())) {
        index = await this.#index(item).catch((err) => {
          // 静默降级成重编码会让“剪辑为什么又慢又占盘”无从查起，每个文件只提醒一次
          if (!this.#warned.has(item.absPath)) {
            this.#warned.add(item.absPath);
            console.warn(`[clips] ${item.rel} 读不出索引，改用重编码：${err instanceof Error ? err.message : err}`);
          }
          return null;
        });
      }
      out.push({ item, seg, index });
    }
    return out;
  }

  /**
   * 所有片段参数一致时，直接引用原文件字节
   * @param {Probe[]} probes
   */
  #directSources(probes) {
    if (!probes.length) return null;
    /** @type {string|null} */
    let videoKey = null;
    /** @type {string|null} */
    let audioKey = null;
    /** @type {Array<{path:string, video:any, audio:any, start:number, end:number}>} */
    const sources = [];

    for (const p of probes) {
      const idx = p.index;
      if (!idx || !idx.video) return null;
      if (!idx.video.codec.startsWith('avc1')) return null;
      if (idx.audio && !['aac', 'mp3'].includes(idx.audio.codec)) return null;
      if (videoKey === null) videoKey = idx.video.configKey;
      else if (idx.video.configKey !== videoKey) return null;
      if (idx.audio) {
        if (audioKey === null) audioKey = idx.audio.configKey;
        else if (idx.audio.configKey !== audioKey) return null;
      }
      sources.push({ path: p.item.absPath, video: idx.video, audio: idx.audio, start: p.seg.start, end: p.seg.end });
    }
    return sources;
  }

  /**
   * 兜底：把每段重编码成同一套参数，再引用缓存文件
   * @param {Probe[]} probes
   */
  async #encodedSources(probes) {
    if (!this.#encoder.available) {
      throw new Error('这些片段的参数不一致，需要重编码；但当前没有可用的 ffmpeg 编码器');
    }
    const sizes = probes.map((p) => {
      const v = p.index?.video;
      return { width: v?.width || p.item.width || 0, height: v?.height || p.item.height || 0 };
    });
    const target = pickTarget(sizes);

    /** @type {import('./clipencode.mjs').JobState[]} */
    const states = [];
    /** @type {string[]} */
    const pendingNote = [];

    for (let i = 0; i < probes.length; i++) {
      const p = probes[i];
      const key = this.#encoder.keyOf(
        { itemId: p.seg.itemId, mtime: p.item.mtime, start: p.seg.start, end: p.seg.end },
        target,
      );
      const out = this.#encoder.fileOf(key);
      const exists = await fsp.stat(out).catch(() => null);
      if (exists && exists.size > 1024) {
        states.push({ state: 'done', out, progress: 1, error: null });
        continue;
      }
      pendingNote.push(String(i + 1));
      states.push(this.#encoder.request({ key, src: p.item.absPath, start: p.seg.start, end: p.seg.end, target, out }));
    }

    const failed = states.find((s) => s.state === 'error');
    if (failed) throw new Error(`第 ${states.indexOf(failed) + 1} 段重编码失败：${failed.error ?? '未知错误'}`);

    const done = states.filter((s) => s.state === 'done').length;
    if (done < states.length) {
      const progress = states.reduce((a, s) => a + (s.state === 'done' ? 1 : s.progress), 0) / states.length;
      throw new PendingError(
        `正在统一参数：${done}/${states.length} 段 · ${Math.round(progress * 100)}%`,
        done,
        states.length,
      );
    }

    /** @type {Array<{path:string, video:any, audio:any, start:number, end:number}>} */
    const sources = [];
    for (let i = 0; i < states.length; i++) {
      const index = await readMp4Index(states[i].out).catch((err) => {
        throw new Error(`第 ${i + 1} 段编码结果读不出来：${err instanceof Error ? err.message : err}`);
      });
      if (!index.video) throw new Error(`第 ${i + 1} 段的编码结果没有视频轨道`);
      sources.push({
        path: states[i].out,
        video: index.video,
        audio: index.audio,
        start: 0,
        end: index.video.duration / index.video.timescale,
      });
    }
    return sources;
  }

  /**
   * @param {MediaItem} item
   * @returns {Promise<Mp4Index>}
   */
  async #index(item) {
    const stamp = `${item.size}:${item.mtime}`;
    const hit = this.#indexes.get(item.absPath);
    if (hit && hit.stamp === stamp) {
      this.#indexes.delete(item.absPath);
      this.#indexes.set(item.absPath, hit);
      return hit.index;
    }
    const index = await readMp4Index(item.absPath).catch((err) => {
      throw new Error(`《${item.title}》读不出 MP4 索引：${err instanceof Error ? err.message : err}`);
    });
    this.#indexes.set(item.absPath, { stamp, index });
    while (this.#indexes.size > MAX_INDEX_CACHE) {
      const oldest = this.#indexes.keys().next().value;
      if (oldest === undefined) break;
      this.#indexes.delete(oldest);
    }
    return index;
  }

  /** @param {string} id */
  #invalidate(id) {
    this.#layouts.delete(id);
    this.#modes.delete(id);
  }

  /**
   * 源文件指纹：文件一改，缓存就失效
   * @param {ClipProject} clip
   */
  #stamp(clip) {
    return clip.segments
      .map((s) => {
        const item = this.#library.get(s.itemId);
        return item ? `${s.itemId}:${item.mtime}` : `${s.itemId}:missing`;
      })
      .join('|');
  }

  #scheduleSave() {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#save();
    }, 300);
    this.#timer.unref?.();
  }

  async #save() {
    try {
      await fsp.mkdir(path.dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ _v: 1, clips: this.#list }, null, 1), 'utf8');
      await fsp.rename(tmp, this.#file);
    } catch (err) {
      console.warn('[clips] 保存失败:', err instanceof Error ? err.message : err);
    }
  }

  async flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    await this.#save();
  }
}

/**
 * 磁盘上的片段可能被旧版本或手改弄坏：结构不通的直接丢，能救的夹到合法范围
 * @param {unknown} value
 * @returns {ClipSegment|null}
 */
function repairStoredSegment(value) {
  if (!value || typeof value !== 'object') return null;
  const seg = /** @type {{itemId?: unknown, start?: unknown, end?: unknown}} */ (value);
  if (typeof seg.itemId !== 'string' || !seg.itemId) return null;
  if (typeof seg.start !== 'number' || typeof seg.end !== 'number') return null;
  if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end)) return null;
  const start = Math.max(0, seg.start);
  const end = Math.max(0, seg.end);
  return end > start ? { itemId: seg.itemId, start, end } : null;
}

/**
 * @param {unknown} value
 */
function cleanTitle(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60);
}

/** 原视频文件名（不含扩展名），作为剪辑默认名称 */
function sourceBaseName(item) {
  if (!item) return '';
  const raw = typeof item.name === 'string' && item.name ? item.name : item.title;
  return typeof raw === 'string' ? raw.replace(/\.[^.]+$/, '') : '';
}
