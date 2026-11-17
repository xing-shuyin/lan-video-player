// 缩略图：海报帧（一次性缓存）+ 进度条 hover 预览帧（按秒缓存）
import path from 'node:path';
import fsp from 'node:fs/promises';
import { ffmpeg } from './ffmpeg.mjs';
import { Pool, clamp } from './util.mjs';

/**
 * @typedef {object} ThumbSource
 * @property {string} id
 * @property {string} absPath
 * @property {number} duration
 */

export class Thumbnails {
  /** @type {string} */
  #cacheDir;
  /** @type {number} */
  #width;
  /** @type {Pool} */
  #pool;
  /** @type {Map<string, Promise<string>>} 同一目标的并发请求合并 */
  #inflight = new Map();
  /** @type {boolean} */
  enabled = true;

  /**
   * @param {string} cacheDir
   * @param {{ width?: number, concurrency?: number }} [opts]
   */
  constructor(cacheDir, opts = {}) {
    this.#cacheDir = cacheDir;
    this.#width = opts.width ?? 640;
    this.#pool = new Pool(opts.concurrency ?? 2);
  }

  /** @param {{ id: string }} item */
  posterPath(item) {
    return path.join(this.#cacheDir, 'thumbs', `${item.id}.jpg`);
  }

  /**
   * 条目改名后，把封面和预览帧挪到新 ID 名下（避免白等一次 ffmpeg）
   * @param {string} oldId
   * @param {string} newId
   */
  async rename(oldId, newId) {
    await fsp.rename(this.posterPath({ id: oldId }), this.posterPath({ id: newId })).catch(() => {});
    const dir = path.join(this.#cacheDir, 'previews');
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith(`${oldId}-`)) continue;
      await fsp.rename(path.join(dir, name), path.join(dir, `${newId}-${name.slice(oldId.length + 1)}`)).catch(() => {});
    }
  }

  /** @param {string} id */
  async forget(id) {
    await fsp.rm(this.posterPath({ id }), { force: true }).catch(() => {});
    const dir = path.join(this.#cacheDir, 'previews');
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(`${id}-`)) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  }

  /**
   * 海报帧：取片长 18% 处（避开片头黑场），失败退化为 1 秒处
   * @param {ThumbSource} item
   * @returns {Promise<string>} 本地 jpg 路径
   */
  async poster(item) {
    const out = this.posterPath(item);
    return this.#ensure(out, () => {
      const t = pickPosterTime(item.duration);
      return this.#grab(item.absPath, t, this.#width, out);
    });
  }

  /**
   * 指定时间点的预览帧，按整秒 + 宽度缓存
   * @param {ThumbSource} item
   * @param {number} second
   * @param {number} [width]
   * @returns {Promise<string>}
   */
  async preview(item, second, width = 320) {
    const t = Math.max(0, Math.round(second));
    const w = Math.max(320, Math.min(3840, Math.round(width) || 320));
    const out = path.join(this.#cacheDir, 'previews', `${item.id}-${t}-${w}.jpg`);
    return this.#ensure(out, () => this.#grab(item.absPath, t, w, out));
  }

  /**
   * @param {string} out
   * @param {() => Promise<void>} produce
   * @returns {Promise<string>}
   */
  async #ensure(out, produce) {
    try {
      await fsp.access(out);
      return out;
    } catch {
      /* 缓存缺失 */
    }

    let pending = this.#inflight.get(out);
    if (!pending) {
      pending = this.#pool
        .run(async () => {
          await fsp.mkdir(path.dirname(out), { recursive: true });
          await produce();
          return out;
        })
        .finally(() => this.#inflight.delete(out));
      this.#inflight.set(out, pending);
    }
    return pending;
  }

  /**
   * @param {string} input
   * @param {number} t
   * @param {number} width
   * @param {string} out
   */
  async #grab(input, t, width, out) {
    const tmp = `${out}.${process.pid}.tmp.jpg`;
    const args = [
      '-v', 'error',
      '-ss', String(Math.max(0, t).toFixed(3)),
      '-i', input,
      '-frames:v', '1',
      '-an', '-sn',
      '-vf', `scale=${width}:-2`,
      '-q:v', '5',
      '-y',
      tmp,
    ];
    try {
      await ffmpeg(args, { timeout: 45_000 });
      await fsp.rename(tmp, out);
    } catch (err) {
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }
}

/**
 * 海报时间点：短片段取 30%，长片取 18%，并夹在 [1s, duration-1s]
 * @param {number} duration
 */
function pickPosterTime(duration) {
  if (!Number.isFinite(duration) || duration <= 2) return 0.5;
  const ratio = duration < 60 ? 0.3 : 0.18;
  return clamp(duration * ratio, 1, Math.max(1, duration - 1));
}

/**
 * 浏览器对本机视频编码的兼容性粗判（仅用于 UI 提示，不影响播放尝试）
 * @param {string} ext 小写扩展名
 * @param {string} vcodec
 * @returns {'ok'|'maybe'|'no'}
 */
/**
 * 浏览器对本机视频编码的兼容性粗判（仅用于 UI 提示与"要不要直接上转码"，不影响尝试播放）
 * @param {string} ext 小写扩展名
 * @param {string} vcodec
 * @param {string} [acodec]
 * @returns {'ok'|'maybe'|'no'}
 */
export function playbackHint(ext, vcodec, acodec = '') {
  const codec = vcodec.toLowerCase();
  const audio = acodec.toLowerCase();

  // 浏览器普遍没有解码器的视频编码
  if (['mpeg4', 'msmpeg4v3', 'wmv1', 'wmv2', 'wmv3', 'vc1', 'rv40', 'rv30', 'theora', 'mpeg2video', 'h263', 'flv1'].includes(codec)) {
    return 'no';
  }
  // 声音解不了（AC3/DTS…）：画面能放，但需要单独转音频
  if (['ac3', 'eac3', 'dts', 'truehd', 'mlp', 'wmav1', 'wmav2', 'mp2', 'cook', 'ralf'].includes(audio)) {
    return 'maybe';
  }
  if (['hevc', 'h265'].includes(codec)) return 'maybe';
  if (codec === 'h264' || codec === 'vp9' || codec === 'vp8' || codec === 'av1') return 'ok';
  if (ext === '.mp4' || ext === '.m4v' || ext === '.webm') return 'ok';
  return 'maybe';
}
