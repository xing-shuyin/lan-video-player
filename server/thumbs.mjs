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
  /** 视频旁的边车目录名（以 . 开头，扫描时自动跳过，跟着视频文件夹一起搬家） */
  static SIDECAR_DIR = '.webplayer';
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
   * 边车封面：跟视频放同一目录的 .webplayer/ 下，文件名带上原视频全名以防同名不同扩展名撞车。
   * 纯相对位置，不依赖绝对路径，整文件夹拷到任何电脑/盘符下都能直接命中。
   * @param {string} absPath 视频绝对路径
   * @returns {string|null}
   */
  sidecarPath(absPath) {
    if (!absPath || typeof absPath !== 'string') return null;
    return path.join(path.dirname(absPath), Thumbnails.SIDECAR_DIR, `${path.basename(absPath)}.jpg`);
  }

  /**
   * 已存在的封面（边车优先，其次中央缓存），只读不生成：没有 ffmpeg 时也能直接 serving。
   * @param {{ id: string, absPath?: string }} item
   * @returns {Promise<string|null>}
   */
  async existingPoster(item) {
    const side = item.absPath ? this.sidecarPath(item.absPath) : null;
    if (side) {
      try {
        await fsp.access(side);
        return side;
      } catch { /* 边车缺失就看缓存 */ }
    }
    try {
      const cached = this.posterPath(item);
      await fsp.access(cached);
      return cached;
    } catch {
      return null;
    }
  }

  /**
   * 视频改名后，把封面和预览帧挪到新 ID 名下（避免白等一次 ffmpeg）
   * 中央缓存按 id 改名；边车按文件名定位，调用方另行处理 renameSidecar。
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
   * 视频改名时边车跟着走：同目录 .webplayer/ 下老文件名 → 新文件名
   * @param {string} oldAbs 改名前视频绝对路径
   * @param {string} newAbs 改名后视频绝对路径
   */
  async renameSidecar(oldAbs, newAbs) {
    const from = this.sidecarPath(oldAbs);
    const to = this.sidecarPath(newAbs);
    if (!from || !to || from === to) return;
    try {
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(from, to);
    } catch { /* 没有边车很正常 */ }
  }

  /**
   * 视频删除时清掉它旁边的边车，删完顺手收掉空的 .webplayer/（有别的边车就留着）
   * @param {string} absPath
   */
  async forgetSidecar(absPath) {
    const side = this.sidecarPath(absPath);
    if (!side) return;
    await fsp.rm(side, { force: true }).catch(() => {});
    try {
      const dir = path.dirname(side);
      if ((await fsp.readdir(dir)).length === 0) await fsp.rmdir(dir);
    } catch { /* 非空或删不掉都不管 */ }
  }

  /**
   * 海报帧：取片长 18% 处（避开片头黑场），失败退化为 1 秒处
   * 优先写边车（跟着视频走，搬家不丢），只读盘/写失败时回退到中央缓存。
   * @param {{ id: string, absPath: string, duration: number }} item
   * @returns {Promise<string>} 本地 jpg 路径
   */
  async poster(item) {
    const side = this.sidecarPath(item.absPath);
    const cached = this.posterPath(item);
    // 边车命中：直接用，不碰 ffmpeg
    if (side) {
      try {
        await fsp.access(side);
        return side;
      } catch { /* 继续 */ }
    }
    // 中央缓存命中：顺手补一份边车，下次搬家就有；补不上也照常用缓存
    try {
      await fsp.access(cached);
      if (side) {
        try {
          await fsp.mkdir(path.dirname(side), { recursive: true });
          await fsp.copyFile(cached, side);
          return side;
        } catch { /* 只读盘等情况：用缓存 */ }
      }
      return cached;
    } catch { /* 两边都没有，往下生成 */ }

    const t = pickPosterTime(item.duration);
    // 先试边车，失败（只读盘/无权限）再回退中央缓存
    if (side) {
      try {
        return await this.#ensure(side, () => this.#grab(item.absPath, t, this.#width, side));
      } catch { /* 回退缓存 */ }
    }
    return this.#ensure(cached, () => {
      const tt = pickPosterTime(item.duration);
      return this.#grab(item.absPath, tt, this.#width, cached);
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
