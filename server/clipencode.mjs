// 剪辑的兜底路线：片段参数不一致（分辨率/编码/容器）时，把它们统一重编码成同一套参数
//
// 这条路线会花 CPU，而且只在"纯指针拼不起来"时才走：
//   - 输出落在 .cache/clips/ 里，可随时删，源文件依旧不动
//   - 编码后的每一段都以 IDR 开头，所以剪点是帧精确的（比指针路线还准）
import path from 'node:path';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { sha1 } from './util.mjs';

/** 统一画布的上限：再大就没必要了，重编码成本会翻倍 */
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;
/** 单段编码超时（毫秒） */
const JOB_TIMEOUT = 30 * 60_000;

/**
 * @typedef {object} EncodeTarget
 * @property {number} width 画布宽（偶数）
 * @property {number} height
 * @property {number} crf
 *
 * @typedef {object} EncodeJob
 * @property {string} key 内容指纹，同参数同片源不会重复编码
 * @property {string} src
 * @property {number} start
 * @property {number} end
 * @property {EncodeTarget} target
 * @property {string} out
 *
 * @typedef {object} JobState
 * @property {'queued'|'running'|'done'|'error'} state
 * @property {string} out
 * @property {number} progress 0~1
 * @property {string|null} error
 */

export class ClipEncoder {
  /** @type {string} */
  #dir;
  /** @type {import('./transcode.mjs').Transcoder} */
  #transcoder;
  /** @type {Map<string, JobState>} */
  #jobs = new Map();
  /** @type {EncodeJob[]} */
  #queue = [];
  /** @type {import('node:child_process').ChildProcess|null} */
  #current = null;
  /** @type {boolean} */
  #running = false;

  /**
   * @param {{ cacheDir: string, transcoder: import('./transcode.mjs').Transcoder }} opts
   */
  constructor(opts) {
    this.#dir = path.join(opts.cacheDir, 'clips');
    this.#transcoder = opts.transcoder;
  }

  get available() {
    return this.#transcoder.available;
  }

  /** 源片段的指纹：片源、时间点、目标参数任一变化就重编 */
  /**
   * @param {{ itemId: string, mtime: number, start: number, end: number }} seg
   * @param {EncodeTarget} target
   */
  keyOf(seg, target) {
    return sha1(`${seg.itemId}|${seg.mtime}|${seg.start.toFixed(2)}|${seg.end.toFixed(2)}|${target.width}x${target.height}|${target.crf}`).slice(0, 20);
  }

  /** @param {string} key */
  fileOf(key) {
    return path.join(this.#dir, `${key}.mp4`);
  }

  /**
   * 请求编码（幂等）：已经在排队/编码/完成都不会重复排
   * @param {EncodeJob} job
   * @returns {JobState}
   */
  request(job) {
    const hit = this.#jobs.get(job.key);
    if (hit) return hit;
    const state = /** @type {JobState} */ ({ state: 'queued', out: job.out, progress: 0, error: null });
    this.#jobs.set(job.key, state);
    this.#queue.push(job);
    void this.#pump();
    return state;
  }

  /** @param {string} key */
  status(key) {
    return this.#jobs.get(key) ?? null;
  }

  /** 删除某个剪辑用过的缓存（编码文件是纯派生物） */
  /**
   * @param {string[]} keys
   */
  async forget(keys) {
    for (const key of keys) {
      this.#jobs.delete(key);
      await fsp.rm(this.fileOf(key), { force: true }).catch(() => {});
    }
  }

  shutdown() {
    if (this.#current) {
      try {
        this.#current.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      this.#current = null;
    }
    this.#queue.length = 0;
  }

  async #pump() {
    if (this.#running) return;
    this.#running = true;
    try {
      while (this.#queue.length) {
        const job = /** @type {EncodeJob} */ (this.#queue.shift());
        const state = this.#jobs.get(job.key);
        if (!state || state.state === 'done') continue;
        state.state = 'running';
        try {
          await fsp.mkdir(this.#dir, { recursive: true });
          await this.#run(job, state);
          state.state = 'done';
          state.progress = 1;
        } catch (err) {
          state.state = 'error';
          state.error = err instanceof Error ? err.message : String(err);
          await fsp.rm(`${job.out}.part`, { force: true }).catch(() => {});
          console.warn('[clip] 重编码失败:', job.src, state.error);
        }
      }
    } finally {
      this.#running = false;
    }
  }

  /**
   * @param {EncodeJob} job
   * @param {JobState} state
   */
  #run(job, state) {
    const enc = this.#transcoder.encodeArgs({ crf: job.target.crf, fps: 25 });
    if (!enc) return Promise.reject(new Error('没有可用的 H.264 编码器'));

    const duration = Math.max(0.2, job.end - job.start);
    const w = job.target.width;
    const h = job.target.height;
    const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

    const args = [
      '-hide_banner', '-nostdin', '-v', 'error', '-y',
      '-progress', 'pipe:1', '-nostats',
      '-ss', job.start.toFixed(3),
      '-i', job.src,
      '-t', duration.toFixed(3),
      '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', vf,
      ...enc.args,
      '-g', String(Math.max(1, Math.round(4 * 25))), '-keyint_min', String(Math.max(1, Math.round(4 * 25))),
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000',
      '-movflags', '+faststart',
      '-f', 'mp4',
      `${job.out}.part`,
    ];

    return new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.#current = proc;
      let stderr = '';
      let killed = false;
      const timer = setTimeout(() => {
        killed = true;
        proc.kill('SIGKILL');
      }, JOB_TIMEOUT);

      proc.stdout?.on('data', (chunk) => {
        // -progress pipe:1 会输出 out_time_us=…，用它报进度
        const text = String(chunk);
        const m = /out_time_us=(\d+)/g;
        let last = /** @type {RegExpExecArray|null} */ (null);
        let hit;
        while ((hit = m.exec(text))) last = hit;
        if (last) {
          const seconds = Number(last[1]) / 1e6;
          state.progress = Math.max(0, Math.min(0.99, seconds / duration));
        }
      });
      proc.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
        if (stderr.length > 4000) stderr = stderr.slice(-2000);
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        this.#current = null;
        reject(err);
      });
      proc.on('close', (code) => {
        clearTimeout(timer);
        this.#current = null;
        if (killed) return reject(new Error('编码超时'));
        if (code !== 0) return reject(new Error(firstLine(stderr) || `ffmpeg 退出码 ${code}`));
        resolve(undefined);
      });
    }).then(async () => {
      const stat = await fsp.stat(`${job.out}.part`).catch(() => null);
      if (!stat || stat.size < 1024) throw new Error('编码结果为空');
      await fsp.rename(`${job.out}.part`, job.out);
    });
  }
}

/** @param {string} text */
function firstLine(text) {
  const line = text.trim().split('\n').find((l) => l.trim()) ?? '';
  return line.replace(/^\S+:\s*/, '').slice(0, 160);
}

/**
 * 选一个统一画布：取所有片段尺寸的上界，再按 1080p 封顶
 * @param {Array<{width:number, height:number}>} sizes
 * @returns {EncodeTarget}
 */
export function pickTarget(sizes) {
  let w = 0;
  let h = 0;
  for (const s of sizes) {
    if (s.width > w) w = s.width;
    if (s.height > h) h = s.height;
  }
  if (!w || !h) {
    w = 1280;
    h = 720;
  }
  const shrink = Math.min(1, MAX_WIDTH / w, MAX_HEIGHT / h);
  const even = (/** @type {number} */ n) => Math.max(2, Math.round((n * shrink) / 2) * 2);
  return { width: even(w), height: even(h), crf: 21 };
}
