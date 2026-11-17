// 观看进度：按「观看档案」分桶的单文件 JSON 存储，写入合并 + 原子替换
import path from 'node:path';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';

/** @typedef {object} ProgressEntry
 * @property {number} position 秒
 * @property {number} duration 秒
 * @property {boolean} finished
 * @property {number} updatedAt 毫秒时间戳
 */

export const DEFAULT_PROFILE = 'default';

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeProfileId(value) {
  const id = String(value ?? '').trim();
  return /^[a-zA-Z0-9_-]{1,32}$/.test(id) ? id : DEFAULT_PROFILE;
}

export class ProgressStore {
  /** @type {string} */
  #file;
  /** @type {Map<string, Map<string, ProgressEntry>>} */
  #profiles = new Map();
  /** @type {NodeJS.Timeout|null} */
  #timer = null;
  /** @type {boolean} */
  #dirty = false;

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.#file = path.join(dataDir, 'progress.json');
  }

  async load() {
    this.#profiles.clear();
    const { data, changed } = await readVersioned(this.#file, {
      version: 2,
      empty: () => ({ _v: 2, profiles: {} }),
      validate: (d) => Boolean(d.profiles && typeof d.profiles === 'object'),
      // v1 是 { id: entry } 的扁平表，整体迁到 default 档案
      migrate: (flat) => {
        /** @type {Record<string, ProgressEntry>} */
        const entries = {};
        for (const [id, entry] of Object.entries(flat)) {
          if (id === '_v') continue;
          if (entry && typeof (/** @type {any} */ (entry).position) === 'number') {
            entries[id] = /** @type {ProgressEntry} */ (entry);
          }
        }
        return /** @type {any} */ ({ profiles: { [DEFAULT_PROFILE]: entries } });
      },
    });

    for (const [profile, entries] of Object.entries(data.profiles ?? {})) {
      if (!entries || typeof entries !== 'object') continue;
      const map = new Map();
      for (const [id, entry] of Object.entries(entries)) {
        if (entry && typeof (/** @type {any} */ (entry).position) === 'number') {
          map.set(id, /** @type {ProgressEntry} */ (entry));
        }
      }
      this.#profiles.set(normalizeProfileId(profile), map);
    }
    if (!this.#profiles.has(DEFAULT_PROFILE)) this.#profiles.set(DEFAULT_PROFILE, new Map());
    if (changed) {
      this.#dirty = true;
      await this.flush();
    }
  }

  /** 导入备份后重新读取 */
  async reload() {
    await this.load();
  }

  /** @param {string} profile */
  #bucket(profile) {
    const id = normalizeProfileId(profile);
    let map = this.#profiles.get(id);
    if (!map) {
      map = new Map();
      this.#profiles.set(id, map);
    }
    return map;
  }

  /**
   * @param {string} profile
   * @returns {Record<string, ProgressEntry>}
   */
  allFor(profile = DEFAULT_PROFILE) {
    /** @type {Record<string, ProgressEntry>} */
    const out = {};
    for (const [id, entry] of this.#bucket(profile)) out[id] = entry;
    return out;
  }

  /**
   * @param {string} profile
   * @param {string} id
   * @returns {ProgressEntry|null}
   */
  getFor(profile, id) {
    return this.#bucket(profile).get(id) ?? null;
  }

  /**
   * @param {string} profile
   * @param {string} id
   * @param {number} position
   * @param {number} duration
   * @returns {ProgressEntry|null}
   */
  setFor(profile, id, position, duration) {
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
    this.#bucket(profile).set(id, entry);
    this.#schedule();
    return entry;
  }

  /**
   * @param {string} profile
   * @param {string} id
   */
  removeFor(profile, id) {
    if (this.#bucket(profile).delete(id)) this.#schedule();
  }

  /** 删除视频时，把它从所有档案里移除 */
  /** @param {string} id */
  removeItem(id) {
    let touched = false;
    for (const map of this.#profiles.values()) {
      if (map.delete(id)) touched = true;
    }
    if (touched) this.#schedule();
  }

  /**
   * 改文件名后迁移所有档案里的进度
   * @param {string} oldId
   * @param {string} newId
   */
  renameItem(oldId, newId) {
    if (oldId === newId) return;
    let touched = false;
    for (const map of this.#profiles.values()) {
      const entry = map.get(oldId);
      if (!entry) continue;
      map.delete(oldId);
      map.set(newId, entry);
      touched = true;
    }
    if (touched) this.#schedule();
  }

  /** 删除档案时清空它的进度 */
  /** @param {string} profile */
  removeProfile(profile) {
    if (profile === DEFAULT_PROFILE) {
      this.#profiles.set(DEFAULT_PROFILE, new Map());
      this.#schedule();
      return;
    }
    if (this.#profiles.delete(profile)) this.#schedule();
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
    /** @type {Record<string, Record<string, ProgressEntry>>} */
    const profiles = {};
    for (const [profile, map] of this.#profiles) {
      /** @type {Record<string, ProgressEntry>} */
      const entries = {};
      for (const [id, entry] of map) entries[id] = entry;
      profiles[profile] = entries;
    }
    try {
      await writeJsonAtomic(this.#file, { _v: 2, profiles });
    } catch (err) {
      this.#dirty = true;
      console.error('[progress] 保存失败:', err instanceof Error ? err.message : err);
    }
  }
}
