/**
 * 原位添加：把媒体库外面的视频登记进库，文件留在原处，不移动、不隐藏。
 * 只存路径清单；文件是否存在由 Library 扫描时 stat 决定（拔盘/删掉就自动不显示）。
 * 从媒体库删除 = 只移出清单，绝不碰原文件。
 * 同时保存「新视频是否存入保险箱」的选择：手动导入和自动收纳共用这一个开关。
 */
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';
import { VIDEO_EXTS } from './library.mjs';

/**
 * @typedef {object} LinkEntry
 * @property {string} absPath
 * @property {string} name
 * @property {string} ext
 */

/** @param {string} p */
function keyOf(p) {
  return path.resolve(p).toLowerCase();
}

/** @param {string} child @param {string} parent */
function isUnder(child, parent) {
  const c = keyOf(child);
  const p = keyOf(parent).replace(/[\\/]+$/, '');
  return c === p || c.startsWith(p + path.sep);
}

export class Links {
  /**
   * @param {{ dataDir: string, roots?: Array<{path: string}>, protectedDirs?: string[] }} config
   */
  constructor(config) {
    this.#file = path.join(config.dataDir, 'links.json');
    this.#roots = config.roots ?? [];
    this.#protectedDirs = config.protectedDirs ?? [];
  }

  /** @type {string} */
  #file;
  /** @type {Map<string, string>} key → 原始绝对路径 */
  #paths = new Map();
  /** @type {Array<{path: string}>} */
  #roots;
  /** @type {string[]} */
  #protectedDirs;
  /** @type {boolean} 勾选「存入保险箱」：true=移动并隐藏，false=原位加入 */
  #storeToVault = false;
  /** @type {Map<string, string>} 从库里删掉的原位条目：自动收纳不要再捡回来 */
  #ignored = new Map();

  async load() {
    const { data, changed } = await readVersioned(this.#file, {
      version: 1,
      empty: () => /** @type {{ _v: number, paths: string[], storeToVault?: boolean, ignored?: string[] }} */ ({ _v: 1, paths: [] }),
      validate: (d) => Array.isArray(d.paths),
    });
    this.#storeToVault = data.storeToVault === true;
    this.#paths = new Map();
    for (const raw of /** @type {string[]} */ (data.paths)) {
      if (typeof raw !== 'string' || !raw) continue;
      this.#paths.set(keyOf(raw), path.resolve(raw));
    }
    this.#ignored = new Map();
    for (const raw of /** @type {string[]} */ (data.ignored ?? [])) {
      if (typeof raw !== 'string' || !raw) continue;
      this.#ignored.set(keyOf(raw), path.resolve(raw));
    }
    if (changed) await this.#save();
  }

  get storeToVault() {
    return this.#storeToVault;
  }

  /** @param {boolean} value */
  async setStoreToVault(value) {
    this.#storeToVault = Boolean(value);
    await this.#save();
  }

  /** 已被删除但还留在监视目录里的路径也算“已知”，自动收纳要跳过
   * @param {string} absPath
   */
  has(absPath) {
    const key = keyOf(absPath);
    return this.#paths.has(key) || this.#ignored.has(key);
  }

  /** @returns {LinkEntry[]} */
  list() {
    return [...this.#paths.values()].map((absPath) => ({
      absPath,
      name: path.basename(absPath),
      ext: path.extname(absPath).toLowerCase(),
    }));
  }

  /**
   * 登记一批文件。已在库里的重复登记按成功处理（幂等）。
   * @param {string[]} paths
   * @returns {Promise<{ok: string[], failed: Array<{path: string, error: string}>}>}
   */
  async add(paths) {
    /** @type {string[]} */
    const ok = [];
    /** @type {Array<{path: string, error: string}>} */
    const failed = [];

    for (const raw of paths) {
      try {
        const abs = await this.#check(raw);
        const key = keyOf(abs);
        if (!this.#paths.has(key)) this.#paths.set(key, abs);
        this.#ignored.delete(key); // 用户手动重新加入：解除“删过就别再捡”的标记
        ok.push(abs);
      } catch (err) {
        failed.push({ path: raw, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (ok.length) await this.#save();
    return { ok, failed };
  }

  /**
   * @param {string} absPath
   * @returns {Promise<boolean>}
   */
  async remove(absPath) {
    const changed = this.#paths.delete(keyOf(absPath));
    if (changed) await this.#save();
    return changed;
  }

  /** 删除登记但允许自动收纳再次加入（例如文件被搬进保险箱后清理旧登记）
   * @param {string[]} paths
   */
  async removeMany(paths) {
    let changed = false;
    for (const p of paths) {
      const key = keyOf(p);
      changed = this.#paths.delete(key) || changed;
      changed = this.#ignored.delete(key) || changed;
    }
    if (changed) await this.#save();
  }

  /** 从媒体库删除原位条目：只移出列表，并记住别再自动捡回来；原文件不动
   * @param {string} absPath
   */
  async suppress(absPath) {
    const key = keyOf(absPath);
    this.#paths.delete(key);
    this.#ignored.set(key, path.resolve(absPath));
    await this.#save();
  }

  /**
   * 文件在磁盘上改名后，登记表跟着换路径。
   * @param {string} oldPath
   * @param {string} newPath
   */
  async replacePath(oldPath, newPath) {
    const key = keyOf(oldPath);
    if (!this.#paths.has(key)) return false;
    this.#paths.delete(key);
    this.#paths.set(keyOf(newPath), path.resolve(newPath));
    await this.#save();
    return true;
  }

  /**
   * 只接受真实存在的视频文件；服务自己的目录和已在媒体库里的路径都拒绝，避免重复与泄漏。
   * @param {string} raw
   */
  async #check(raw) {
    const abs = path.resolve(raw);
    if (!VIDEO_EXTS.has(path.extname(abs).toLowerCase())) throw new Error('不是视频文件');
    for (const dir of this.#protectedDirs) {
      if (isUnder(abs, dir)) throw new Error('不能添加服务自己的目录');
    }
    for (const root of this.#roots) {
      if (isUnder(abs, root.path)) throw new Error('已经在媒体库里');
    }
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      throw new Error('文件不存在');
    }
    if (!stat.isFile()) throw new Error('不是普通文件');
    if (stat.size === 0) throw new Error('空文件，已跳过');
    return abs;
  }

  async #save() {
    await writeJsonAtomic(this.#file, {
      _v: 1,
      paths: [...this.#paths.values()],
      ignored: [...this.#ignored.values()],
      storeToVault: this.#storeToVault,
    });
  }
}
