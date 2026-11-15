// 观看进度：单文件 JSON 存储，写入合并 + 原子替换
import path from 'node:path';
import fsp from 'node:fs/promises';

/**
 * @typedef {object} ProgressEntry
 * @property {number} position 秒
 * @property {number} duration 秒
 * @property {boolean} finished
 * @property {number} updatedAt 毫秒时间戳
 */

export class ProgressStore {
  /** @type {string} */
  #file;
  /** @type {Map<string, ProgressEntry>} */
  #map = new Map();
  /** @type {NodeJS.Timeout|null} */
  #timer = null;
  /** @type {boolean} */
  #dirty = false;

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.#file = path.join(dataDir, 'progress.json');
  }

  async load() {
    try {
      const raw = await fsp.readFile(this.#file, 'utf8');
      /** @type {Record<string, ProgressEntry>} */
      const data = JSON.parse(raw);
      for (const [id, entry] of Object.entries(data)) {
        if (entry && typeof entry.position === 'number') this.#map.set(id, entry);
      }
    } catch {
      /* 首次运行 / 文件损坏都不影响使用 */
    }
  }

  /** @returns {Record<string, ProgressEntry>} */
  all() {
    /** @type {Record<string, ProgressEntry>} */
    const out = {};
    for (const [id, entry] of this.#map) out[id] = entry;
    return out;
  }

  /** @param {string} id */
  get(id) {
    return this.#map.get(id) ?? null;
  }

  /**
   * @param {string} id
   * @param {number} position
   * @param {number} duration
   * @returns {ProgressEntry|null}
   */
  set(id, position, duration) {
    if (!id || !Number.isFinite(position) || position < 0) return null;
    const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const finished = dur > 0 && position / dur >= 0.96;

    if (position < 1 && !finished) {
      // 刚开始播放（<1s）不记录，避免"继续观看"里堆满 0 秒条目。
      // 注意不要顺手删除已有记录：客户端离开页面时会 beacon 一次，误删会吞掉已存的进度。
      return null;
    }

    const entry = /** @type {ProgressEntry} */ ({
      position: Math.round(position),
      duration: Math.round(dur),
      finished,
      updatedAt: Date.now(),
    });
    this.#map.set(id, entry);
    this.#schedule();
    return entry;
  }

  /** @param {string} id */
  remove(id) {
    if (this.#map.delete(id)) this.#schedule();
  }

  #schedule() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, 800);
    this.#timer.unref?.();
  }

  /** 立即落盘 */
  async flush() {
    if (!this.#dirty) return;
    this.#dirty = false;
    const tmp = `${this.#file}.tmp`;
    const payload = JSON.stringify(this.all(), null, 1);
    try {
      await fsp.mkdir(path.dirname(this.#file), { recursive: true });
      await fsp.writeFile(tmp, payload, 'utf8');
      await fsp.rename(tmp, this.#file);
    } catch (err) {
      this.#dirty = true;
      console.error('[progress] 保存失败:', err instanceof Error ? err.message : err);
    }
  }
}
