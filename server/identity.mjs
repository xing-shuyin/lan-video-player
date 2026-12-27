// 身份登记表：记住「哪个 id 曾经长什么样」，供文件被搬到别处后认回。
//
// 不变式：id 始终是 idForPath(路径) 的纯函数，这里只决定「认回旧 id 后要不要 remap」。
// 指纹用 size + 时长 + 分辨率（探测已有，不额外读盘）；同指纹多个候选＝有歧义，一律不认。
// 边界：只管路径派生的条目，保险箱条目自带 id，不进来。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';

/** 消失了这么久还没被认回，就当它真的没了 */
const MISS_DAYS = 90;

/**
 * 视频指纹：三个数都拿到才算有效
 * @param {{ size?: number, duration?: number, width?: number, height?: number }} meta
 */
export function fingerprint(meta) {
  const size = Number(meta.size ?? 0);
  const duration = Number(meta.duration ?? 0);
  if (!(size > 0) || !(duration > 0)) return '';
  return `${size}:${Math.round(duration * 1000)}:${Number(meta.width ?? 0)}x${Number(meta.height ?? 0)}`;
}

/** @param {string} p */
const keyOf = (p) => path.resolve(p).toLowerCase();

/**
 * @typedef {object} IdentityRecord
 * @property {string} absPath
 * @property {string} fp
 * @property {number} seenAt
 * @property {number} missedAt 0 = 这次扫描还在
 */

export class Identity {
  /** @type {string} */
  #file;
  /** @type {Map<string, IdentityRecord>} id → 记录 */
  #items = new Map();
  /** @type {Map<string, string[]>} fp → 这次「消失」的 id 列表 */
  #vanished = new Map();
  /** @type {Set<string>} */
  #scanned = new Set();
  /** @type {boolean} */
  #dirty = false;

  /** @param {{ dataDir: string }} opts */
  constructor({ dataDir }) {
    this.#file = path.join(dataDir, 'identity.json');
  }

  async load() {
    const { data } = await readVersioned(this.#file, {
      version: 1,
      empty: () => ({ _v: 1, items: {} }),
      validate: (d) => !!d.items && typeof d.items === 'object',
    });
    this.#items = new Map();
    for (const [id, rec] of Object.entries(/** @type {Record<string, any>} */ (data.items))) {
      if (typeof rec?.absPath !== 'string' || !rec.absPath) continue;
      this.#items.set(id, {
        absPath: rec.absPath,
        fp: typeof rec.fp === 'string' ? rec.fp : '',
        seenAt: Number(rec.seenAt ?? 0),
        missedAt: Number(rec.missedAt ?? 0),
      });
    }
  }

  /**
   * 扫描开始：算出这次没出现的记录，作为「可以被新路径认领」的候选。
   * 旧路径还在磁盘上的（换过 roots、临时没扫到）不算消失，否则会误把同指纹的另一份当成移动。
   * @param {Iterable<string>} presentPaths 本次找到的所有路径（大小写不敏感）
   */
  async beginScan(presentPaths) {
    const present = new Set([...presentPaths].map(keyOf));
    this.#vanished = new Map();
    this.#scanned = new Set();
    for (const [id, rec] of [...this.#items]) {
      if (present.has(keyOf(rec.absPath))) continue;
      if (!rec.fp) {
        this.#items.delete(id);
        this.#dirty = true;
        continue;
      }
      const stat = await fsp.stat(rec.absPath).catch(() => null);
      if (stat) continue;
      const list = this.#vanished.get(rec.fp) ?? [];
      list.push(id);
      this.#vanished.set(rec.fp, list);
    }
  }

  /**
   * 给一个新路径找它「原来的 id」。只有唯一候选才认，有歧义就当没发生过。
   * 同步执行：池里的并发任务不能在 await 之间共享同一个候选。
   * @param {{ absPath: string, fp: string }} sighting
   * @returns {{ id: string, absPath: string }|null} 旧 id 与它原来的路径
   */
  claim({ absPath, fp }) {
    if (!fp) return null;
    const ids = this.#vanished.get(fp);
    if (!ids || ids.length !== 1) return null;
    const id = ids[0];
    const rec = this.#items.get(id);
    if (!rec || keyOf(rec.absPath) === keyOf(absPath)) return null;

    this.#items.delete(id);
    this.#vanished.delete(fp);
    this.#dirty = true;
    return { id, absPath: rec.absPath };
  }

  /**
   * 这次扫描里仍然没被认回的候选（按文件名消歧时用）
   * @returns {Array<{id: string, absPath: string, fp: string}>}
   */
  pendingVanished() {
    /** @type {Array<{id: string, absPath: string, fp: string}>} */
    const out = [];
    for (const ids of this.#vanished.values()) {
      for (const id of ids) {
        const rec = this.#items.get(id);
        if (rec) out.push({ id, absPath: rec.absPath, fp: rec.fp });
      }
    }
    return out;
  }

  /** 丢掉一条记录（已经被别的条目接管，或者不再有意义）
   * @param {string} id
   */
  forget(id) {
    if (this.#items.delete(id)) this.#dirty = true;
  }

  /**
   * 记录这次看见的条目（每个条目每次扫描都要报，用于剪枝）
   * @param {string} id
   * @param {{ absPath: string, fp: string }} sighting
   */
  sight(id, { absPath, fp }) {
    const old = this.#items.get(id);
    this.#scanned.add(id);
    if (old && old.absPath === absPath && old.fp === fp && !old.missedAt) return;
    this.#items.set(id, { absPath, fp, seenAt: Date.now(), missedAt: 0 });
    this.#dirty = true;
  }

  /** 扫描结束：给没出现的记录打时间戳，过期就丢掉 */
  async endScan() {
    const cutoff = Date.now() - MISS_DAYS * 86_400_000;
    for (const [id, rec] of [...this.#items]) {
      if (this.#scanned.has(id)) continue;
      const missedAt = rec.missedAt || Date.now();
      if (missedAt < cutoff) {
        this.#items.delete(id);
        this.#dirty = true;
      } else if (!rec.missedAt) {
        rec.missedAt = missedAt;
        this.#dirty = true;
      }
    }
    if (!this.#dirty) return;
    this.#dirty = false;
    await writeJsonAtomic(this.#file, {
      _v: 1,
      items: Object.fromEntries(this.#items),
    }).catch((err) => console.warn('[identity] 保存失败', err));
  }

  /** @returns {number} */
  get size() {
    return this.#items.size;
  }
}
