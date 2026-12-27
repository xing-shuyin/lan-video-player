// 转码结果缓存：转一次，以后直接播
//
// 产物是一个普通 MP4（moov 在文件头），播放它不需要 ffmpeg、不需要 hls.js，
// 和原片一样走 <video src>：拖动、倍速、字幕、进度记忆全都免费。
//
// 两条来源：
//   promote()  实时 HLS 会话把整片转完后重封装落地（-c copy，几乎零 CPU）
//   encode()   主动把整片转成 H.264 MP4（显卡编码），进度可查
//
// 键里带源文件的 size + mtime：源文件被替换后旧缓存自动不再命中，不会播到过期内容。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

import { buildFileArgs, normalizeParams, QUALITIES } from './transcode.mjs';

/** 缓存键：源文件身份 + 编码参数的 sha1 前 16 位，也是目录名 */
const KEY_RE = /^[0-9a-f]{16}$/;
/** 目录里唯一的正片文件名 */
export const RENDITION_FILE = 'video.mp4';
const META_FILE = 'meta.json';
/** 刚播过的条目 10 分钟内不回收，避免把正在播的文件删掉 */
const EVICT_GRACE = 10 * 60_000;
/** 半成品超过这个时间就清掉（进程被杀留下的） */
const TMP_TTL = 60 * 60_000;

/** @typedef {'remux'|'audio'|'video'} TranscodeMode */

/**
 * @typedef {object} RenditionMeta
 * @property {string} key
 * @property {string} itemId
 * @property {string} title
 * @property {TranscodeMode} mode
 * @property {string} quality
 * @property {number} audio
 * @property {boolean} vault 源片在保险箱里（访问缓存也要过鉴权）
 * @property {number} bytes
 * @property {number} duration
 * @property {number} width
 * @property {number} height
 * @property {string} encoder
 * @property {'promote'|'encode'} origin
 * @property {{ size: number, mtime: number }} source
 * @property {number} createdAt
 * @property {number} usedAt
 */

/**
 * @typedef {object} EncodeJob
 * @property {string} key
 * @property {string} itemId
 * @property {string} title
 * @property {number} duration
 * @property {number} startedAt
 * @property {number} progress 0~1
 * @property {boolean} done
 * @property {string|null} error
 * @property {import('node:child_process').ChildProcess|null} proc
 */

/**
 * @param {{ id: string, size?: number, mtime?: number }} item
 * @param {{ mode: string, quality: string, audio: number }} params
 */
export function keyFor(item, params) {
  const stamp = [item.id, item.size ?? 0, item.mtime ?? 0, params.mode, params.quality, params.audio].join('|');
  return createHash('sha1').update(stamp).digest('hex').slice(0, 16);
}

export class Renditions {
  /** @type {string} */
  #dir;
  /** @type {number} 0 = 不限 */
  #maxBytes;
  /** @type {Map<string, RenditionMeta>} */
  #meta = new Map();
  /** @type {Set<string>} 正在落地 / 正在重封装的键，避免同一部片同时写两份 */
  #busy = new Set();
  /** @type {Map<string, number>} 上次把 usedAt 写进 meta.json 的时间 */
  #touchedAt = new Map();
  /** @type {EncodeJob|null} */
  #job = null;

  /**
   * @param {{ cacheDir: string, maxBytes?: number }} opts
   */
  constructor({ cacheDir, maxBytes = 0 }) {
    this.#dir = path.join(cacheDir, 'renditions');
    this.#maxBytes = Math.max(0, maxBytes);
  }

  /** 读目录索引（只认有 meta + 正片都在的条目，其余当垃圾清掉） */
  async init() {
    await fsp.mkdir(this.#dir, { recursive: true });
    /** @type {import('node:fs').Dirent[]} */
    let entries = [];
    try {
      entries = await fsp.readdir(this.#dir, { withFileTypes: true });
    } catch {
      /* 目录刚建好 */
    }

    for (const entry of entries) {
      const target = path.join(this.#dir, entry.name);
      if (!entry.isDirectory() || !KEY_RE.test(entry.name)) {
        await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      const meta = await readMeta(target);
      const stat = await fsp.stat(path.join(target, RENDITION_FILE)).catch(() => null);
      if (!meta || !stat?.isFile()) {
        await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      meta.bytes = stat.size;
      this.#meta.set(meta.key, meta);
    }

    await this.#cleanTemps();
    await this.evict();
    return this.#meta.size;
  }

  get dir() {
    return this.#dir;
  }

  /** @param {string} key */
  get(key) {
    return this.#meta.get(key) ?? null;
  }

  /**
   * 某个视频已经缓存好的版本（前端用来显示「已缓存」）
   * @param {string} itemId
   */
  listFor(itemId) {
    return [...this.#meta.values()]
      .filter((meta) => meta.itemId === itemId)
      .sort((a, b) => b.usedAt - a.usedAt)
      .map(publicMeta);
  }

  /**
   * 条目换了 id（改名 / 移动）后，把已有缓存迁到新键名下，不用重新转一遍。
   * 键里的 size/mtime 取缓存自己的记录：源文件如果被动过，本来就不该命中。
   * @param {string} oldId
   * @param {string} newId
   */
  async rekey(oldId, newId) {
    if (oldId === newId) return;
    for (const meta of [...this.#meta.values()]) {
      if (meta.itemId !== oldId) continue;
      const next = keyFor({ id: newId, size: meta.source.size, mtime: meta.source.mtime }, meta);
      if (next !== meta.key && this.#meta.has(next)) {
        await this.remove(meta.key);
        continue;
      }
      this.#meta.delete(meta.key);
      if (next !== meta.key) {
        await fsp.rename(path.join(this.#dir, meta.key), path.join(this.#dir, next)).catch(() => {});
        meta.key = next;
      }
      meta.itemId = newId;
      this.#meta.set(next, meta);
      await this.#writeMeta(meta).catch(() => {});
    }
  }

  /**
   * 找一部片的现成缓存（键完全一致才算命中）
   * @param {{ id: string, size?: number, mtime?: number }} item
   * @param {{ quality?: string, mode?: string, audio?: number }} params
   */
  find(item, params) {
    const key = keyFor(item, /** @type {any} */ (params));
    return this.#meta.get(key) ?? null;
  }

  /**
   * 命中后刷新最近使用时间（LRU 回收靠它）。
   * 播放时每个 Range 请求都会摸一下，所以只在内存里更新，一小时才落一次盘。
   * @param {string} key
   */
  touch(key) {
    const meta = this.#meta.get(key);
    if (!meta) return;
    meta.usedAt = Date.now();
    const last = this.#touchedAt.get(key) ?? 0;
    if (meta.usedAt - last < 3_600_000) return;
    void this.#writeMeta(meta);
  }

  /**
   * 缓存文件路径；名字只允许 video.mp4，顺带挡住路径穿越
   * @param {string} key
   * @param {string} name
   */
  fileFor(key, name) {
    if (!KEY_RE.test(key) || name !== RENDITION_FILE) return null;
    const meta = this.#meta.get(key);
    if (!meta) return null;
    return path.join(this.#dir, key, RENDITION_FILE);
  }

  /**
   * 播放地址只在这里拼：外面拿到的永远是可直接当 <video src> 用 的路径
   * @param {string} key
   */
  urlFor(key) {
    return `/rendition/${key}/${RENDITION_FILE}`;
  }

  /**
   * 实时会话转完整片了？把 HLS 分片重封装成一个 MP4 存起来。
   * 只做 -c copy，所以耗时取决于磁盘带宽（1GB 约 2 秒）。
   * @param {{ id: string, title: string, size?: number, mtime?: number, duration?: number, width?: number, height?: number, source?: string }} item
   * @param {{ dir: string, start: number, mode: TranscodeMode, quality: string, audio: number, encoded: number, done: boolean, error: string|null, encoder: string }} session
   */
  async promote(item, session) {
    // 只收「从 0 开始、真跑到结尾」的会话：中途定位的会话拼不出整片
    if (!session.done || session.error || session.start > 0.5) return null;
    const duration = item.duration || session.encoded;
    if (!(duration > 0) || session.encoded < duration - 5) return null;

    const params = { mode: session.mode, quality: session.quality, audio: session.audio };
    const key = keyFor(item, params);
    if (this.#meta.has(key) || this.#busy.has(key)) return null;

    // 没收尾的播放列表会被 ffmpeg 当成直播流，一直等新分片 —— 必须先看 ENDLIST
    const playlist = path.join(session.dir, 'index.m3u8');
    const text = await fsp.readFile(playlist, 'utf8').catch(() => '');
    if (!text.includes('#EXT-X-ENDLIST')) return null;

    this.#busy.add(key);
    const target = path.join(this.#dir, key);
    const tmp = path.join(target, `.tmp-promote-${Date.now()}.mp4`);
    try {
      await fsp.mkdir(target, { recursive: true });
      const ok = await runFfmpeg(['-hide_banner', '-nostdin', '-v', 'error', '-y', '-i', playlist, '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', tmp]);
      if (!ok) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        return null;
      }
      await fsp.rename(tmp, path.join(target, RENDITION_FILE));
      return await this.#commit({
        key,
        item,
        params,
        origin: 'promote',
        encoder: session.encoder,
        duration,
        width: item.width ?? 0,
        height: item.height ?? 0,
      });
    } finally {
      this.#busy.delete(key);
    }
  }

  /**
   * 主动把整片转成一个 MP4（后台跑，前端轮询 job）
   * @param {import('./library.mjs').MediaItem} item
   * @param {{ quality?: string, mode?: string, audio?: number }|undefined} params
   * @param {import('./transcode.mjs').EncoderSpec} encoder
   */
  encode(item, params, encoder) {
    if (this.#job && !this.#job.done) throw new Error('已经有一个缓存任务在跑了，等它结束再说');
    if (!encoder) throw new Error('没有可用的 H.264 编码器');

    const all = normalizeParams(item, params ?? {});
    const key = keyFor(item, all);
    if (this.#meta.has(key)) return { ok: true, key, skipped: true };
    if (this.#busy.has(key)) throw new Error('这部片正在缓存中');

    const target = path.join(this.#dir, key);
    const tmp = path.join(target, `.tmp-encode-${Date.now()}.mp4`);
    const args = buildFileArgs({
      input: item.absPath,
      output: tmp,
      mode: all.mode,
      q: QUALITIES[all.quality],
      encoder,
      sourceHeight: item.height,
      fps: item.fps ?? 0,
      audio: all.audio,
    });

    /** @type {EncodeJob} */
    const job = {
      key,
      itemId: item.id,
      title: item.title,
      duration: item.duration || 0,
      startedAt: Date.now(),
      progress: 0,
      done: false,
      error: null,
      proc: null,
    };
    this.#job = job;
    this.#busy.add(key);

    void (async () => {
      try {
        await fsp.mkdir(target, { recursive: true });
        const proc = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        job.proc = proc;
        let stderrTail = '';
        proc.stdout?.setEncoding('utf8');
        proc.stdout?.on('data', (chunk) => {
          for (const line of String(chunk).split('\n')) {
            const m = /^out_time_us=(\d+)/.exec(line.trim());
            if (m && job.duration > 0) job.progress = Math.min(1, Number(m[1]) / 1e6 / job.duration);
          }
        });
        proc.stderr?.setEncoding('utf8');
        proc.stderr?.on('data', (chunk) => {
          stderrTail = (stderrTail + String(chunk)).slice(-2000);
        });

        const code = await new Promise((resolve) => {
          proc.on('error', (err) => {
            stderrTail = err.message;
            resolve(-1);
          });
          proc.on('close', resolve);
        });

        if (code !== 0) {
          job.error = stderrTail.trim().split('\n').slice(-3).join(' | ') || `ffmpeg 退出码 ${code}`;
          await fsp.rm(tmp, { force: true }).catch(() => {});
          return;
        }

        await fsp.rename(tmp, path.join(target, RENDITION_FILE));
        await this.#commit({
          key,
          item,
          params: all,
          origin: 'encode',
          encoder: encoder.name,
          duration: item.duration || job.duration,
          width: item.width ?? 0,
          height: item.height ?? 0,
        });
        job.progress = 1;
      } catch (err) {
        job.error = err instanceof Error ? err.message : String(err);
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } finally {
        job.done = true;
        this.#busy.delete(key);
      }
    })();

    return { ok: true, key, queued: true };
  }

  /** 当前（或刚结束的）缓存任务 */
  get job() {
    return this.#job ? publicJob(this.#job) : null;
  }

  /** 中断当前任务 */
  cancel() {
    if (!this.#job || this.#job.done) return false;
    this.#job.proc?.kill('SIGKILL');
    return true;
  }

  /** @param {string} key */
  async remove(key) {
    const meta = this.#meta.get(key);
    if (!meta) return false;
    this.#meta.delete(key);
    await fsp.rm(path.join(this.#dir, key), { recursive: true, force: true }).catch(() => {});
    return true;
  }

  /**
   * 把缓存转正：原片进 .trash，缓存文件接管原路径。
   * 由调用方负责校验权限、迁移进度与探测元数据。
   * @param {string} key
   * @param {string} targetPath 新的文件绝对路径（同目录、同名、.mp4）
   */
  async takeFile(key, targetPath) {
    const meta = this.#meta.get(key);
    if (!meta) throw new Error('缓存不存在');
    const src = path.join(this.#dir, key, RENDITION_FILE);
    // .cache 和媒体目录可能不在一个盘上：rename 失败就退回复制
    try {
      await fsp.rename(src, targetPath);
    } catch {
      await fsp.copyFile(src, targetPath);
    }
    this.#meta.delete(key);
    await fsp.rm(path.join(this.#dir, key), { recursive: true, force: true }).catch(() => {});
    return meta;
  }

  /** 超出上限就按「最久没用」回收 */
  async evict() {
    if (!this.#maxBytes) return 0;
    const metas = [...this.#meta.values()].sort((a, b) => a.usedAt - b.usedAt);
    let total = metas.reduce((sum, meta) => sum + meta.bytes, 0);
    let removed = 0;
    const now = Date.now();
    for (const meta of metas) {
      if (total <= this.#maxBytes) break;
      if (now - meta.usedAt < EVICT_GRACE) continue;
      await this.remove(meta.key);
      total -= meta.bytes;
      removed++;
    }
    return removed;
  }

  /** 统计信息（启动日志 / 设置页） */
  stats() {
    let bytes = 0;
    for (const meta of this.#meta.values()) bytes += meta.bytes;
    return { count: this.#meta.size, bytes, maxBytes: this.#maxBytes };
  }

  /**
   * 落地成功后的登记：写 meta.json，然后按上限回收
   * @param {{ key: string, item: { id: string, title: string, size?: number, mtime?: number, source?: string }, params: {mode: TranscodeMode, quality: string, audio: number}, origin: 'promote'|'encode', encoder: string, duration: number, width: number, height: number }} opts
   */
  async #commit(opts) {
    const file = path.join(this.#dir, opts.key, RENDITION_FILE);
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) {
      await fsp.rm(path.join(this.#dir, opts.key), { recursive: true, force: true }).catch(() => {});
      return null;
    }

    /** @type {RenditionMeta} */
    const meta = {
      key: opts.key,
      itemId: opts.item.id,
      title: opts.item.title,
      mode: opts.params.mode,
      quality: opts.params.quality,
      audio: opts.params.audio,
      vault: opts.item.source === 'vault',
      bytes: stat.size,
      duration: opts.duration,
      width: opts.width,
      height: opts.height,
      encoder: opts.encoder,
      origin: opts.origin,
      source: { size: opts.item.size ?? 0, mtime: opts.item.mtime ?? 0 },
      createdAt: Date.now(),
      usedAt: Date.now(),
    };
    this.#meta.set(meta.key, meta);
    await this.#writeMeta(meta).catch(() => {});
    await this.evict();
    return meta;
  }

  /** @param {RenditionMeta} meta */
  async #writeMeta(meta) {
    this.#touchedAt.set(meta.key, Date.now());
    const file = path.join(this.#dir, meta.key, META_FILE);
    await fsp.writeFile(file, JSON.stringify(meta, null, 2), 'utf8');
  }

  /** 清掉被杀掉的进程留下的半成品 */
  async #cleanTemps() {
    const now = Date.now();
    for (const key of [...this.#meta.keys()]) {
      const dir = path.join(this.#dir, key);
      for (const name of await fsp.readdir(dir).catch(() => [])) {
        if (!name.startsWith('.tmp-')) continue;
        const file = path.join(dir, name);
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat || now - stat.mtimeMs > TMP_TTL) await fsp.rm(file, { force: true }).catch(() => {});
      }
    }
  }
}

/**
 * @param {RenditionMeta} meta
 * @returns {{ key: string, itemId: string, quality: string, mode: string, audio: number, bytes: number, duration: number, width: number, height: number, createdAt: number, usedAt: number }}
 */
function publicMeta(meta) {
  return {
    key: meta.key,
    itemId: meta.itemId,
    quality: meta.quality,
    mode: meta.mode,
    audio: meta.audio,
    bytes: meta.bytes,
    duration: meta.duration,
    width: meta.width,
    height: meta.height,
    createdAt: meta.createdAt,
    usedAt: meta.usedAt,
  };
}

/** @param {EncodeJob} job */
function publicJob(job) {
  return {
    key: job.key,
    itemId: job.itemId,
    title: job.title,
    duration: job.duration,
    progress: job.progress,
    done: job.done,
    error: job.error,
    startedAt: job.startedAt,
  };
}

/** @param {string} dir */
async function readMeta(dir) {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(dir, META_FILE), 'utf8'));
    if (!raw || raw.key !== path.basename(dir) || !KEY_RE.test(raw.key)) return null;
    return /** @type {RenditionMeta} */ (raw);
  } catch {
    return null;
  }
}

/**
 * 跑一次 ffmpeg，只关心成不成
 * @param {string[]} args
 */
function runFfmpeg(args) {
  return new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { windowsHide: true, stdio: 'ignore' });
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}
