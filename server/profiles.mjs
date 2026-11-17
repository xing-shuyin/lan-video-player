// 观看档案：局域网里一台电视 / 一部手机各自记住"我在看什么"
// 不做账号体系：档案只是进度分桶，选择记在设备本地（localStorage）。
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';

/**
 * @typedef {object} Profile
 * @property {string} id
 * @property {string} name
 * @property {string} color
 * @property {number} createdAt
 */

const COLORS = ['#6ea8ff', '#ffb454', '#7ee787', '#ff7b9c', '#c792ea', '#5fd4d6'];
const DEFAULT_ID = 'default';

export class Profiles {
  /** @type {string} */
  #file;
  /** @type {Profile[]} */
  #items = [];
  /** @type {Promise<void>|null} */
  #writing = null;

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.#file = path.join(dataDir, 'profiles.json');
  }

  async load() {
    this.#items = [];
    const { data } = /** @type {{ data: { _v: number, items: Profile[] } }} */ (await readVersioned(this.#file, {
      version: 1,
      empty: () => ({ _v: 1, items: [] }),
      validate: (d) => Array.isArray(d.items),
    }));
    this.#items = (data.items ?? []).filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string');
    if (!this.#items.some((p) => p.id === DEFAULT_ID)) {
      this.#items.unshift({ id: DEFAULT_ID, name: '默认', color: COLORS[0] ?? '#6ea8ff', createdAt: Date.now() });
      await this.#save();
    }
  }

  /** 导入备份后重新读取 */
  async reload() {
    await this.load();
  }

  /** @returns {Profile[]} */
  list() {
    return this.#items.map((p) => ({ ...p }));
  }

  /** @param {string} id */
  get(id) {
    return this.#items.find((p) => p.id === id) ?? null;
  }

  /**
   * @param {string} name
   * @returns {Promise<Profile>}
   */
  async create(name) {
    const clean = String(name ?? '').trim().slice(0, 20);
    if (!clean) throw new Error('档案名称不能为空');
    if (this.#items.some((p) => p.name === clean)) throw new Error('已经有同名档案了');
    if (this.#items.length >= 12) throw new Error('档案太多了，先删掉几个');
    const profile = /** @type {Profile} */ ({
      id: randomBytes(5).toString('hex'),
      name: clean,
      color: COLORS[this.#items.length % COLORS.length] ?? '#6ea8ff',
      createdAt: Date.now(),
    });
    this.#items.push(profile);
    await this.#save();
    return profile;
  }

  /**
   * @param {string} id
   * @param {string} name
   */
  async rename(id, name) {
    const profile = this.#items.find((p) => p.id === id);
    if (!profile) throw new Error('档案不存在');
    const clean = String(name ?? '').trim().slice(0, 20);
    if (!clean) throw new Error('档案名称不能为空');
    if (this.#items.some((p) => p.id !== id && p.name === clean)) throw new Error('已经有同名档案了');
    profile.name = clean;
    await this.#save();
  }

  /** @param {string} id */
  async remove(id) {
    if (id === DEFAULT_ID) throw new Error('默认档案不能删除');
    const before = this.#items.length;
    this.#items = this.#items.filter((p) => p.id !== id);
    if (this.#items.length === before) throw new Error('档案不存在');
    await this.#save();
  }

  async #save() {
    // 串行化：改名、新建、删除可能同时触发
    const run = (this.#writing ?? Promise.resolve())
      .catch(() => {})
      .then(() => writeJsonAtomic(this.#file, { _v: 1, items: this.#items }));
    this.#writing = run;
    await run;
  }
}
