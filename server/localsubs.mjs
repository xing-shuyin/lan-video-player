// 用户手动挂上的字幕（网页上传 / 拖入），按 itemId 持久化在 .data 里。
// 与目录里的外挂字幕分开存：媒体文件改名不影响它，缓存目录清空也不会丢。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';
import { toVttText, inferLanguage } from './subtitles.mjs';

/** 允许手动上传的格式；.sub 没有统一时间轴，不接 */
const ACCEPT_EXT = new Set(['.srt', '.ass', '.ssa', '.vtt']);
const MAX_BYTES = 8 * 1024 * 1024;

/**
 * @typedef {object} LocalSubEntry
 * @property {string} id
 * @property {string} name 原始文件名（含扩展名）
 * @property {string} label
 * @property {string} lang
 * @property {string} file 相对 .data/subs/<itemId>/ 的文件名
 * @property {number} createdAt
 */

export class LocalSubs {
  /** @type {string} */
  #file;
  /** @type {string} */
  #dir;
  /** @type {string} */
  #tmp;
  /** @type {string} */
  #cacheDir;
  /** @type {Map<string, LocalSubEntry[]>} */
  #items = new Map();

  /**
   * @param {{ dataDir: string, cacheDir: string }} config
   */
  constructor(config) {
    this.#file = path.join(config.dataDir, 'subtitles.json');
    this.#dir = path.join(config.dataDir, 'subs');
    this.#tmp = path.join(config.dataDir, 'tmp');
    this.#cacheDir = config.cacheDir;
  }

  async load() {
    this.#items.clear();
    const { data } = await readVersioned(this.#file, {
      version: 1,
      empty: () => ({ _v: 1, items: {} }),
      validate: (d) => Boolean(d.items && typeof d.items === 'object'),
    });
    for (const [itemId, list] of Object.entries(data.items ?? {})) {
      if (!Array.isArray(list)) continue;
      const clean = list.filter((e) => e && typeof e.id === 'string' && typeof e.file === 'string');
      if (clean.length) this.#items.set(itemId, clean);
    }
  }

  /**
   * 给媒体库用的合并视图
   * @param {string} itemId
   * @returns {Array<{absPath: string, label: string, lang: string, ext: string, key: string, source: 'local'}>}
   */
  listFor(itemId) {
    const entries = this.#items.get(itemId) ?? [];
    return entries
      .map((e) => ({
        absPath: path.join(this.#dir, itemId, e.file),
        label: e.label,
        lang: e.lang,
        ext: path.extname(e.file).toLowerCase(),
        key: `local:${e.id}`,
        source: /** @type {'local'} */ ('local'),
      }))
      .filter((sub) => existsSync(sub.absPath));
  }

  /** @param {string} itemId @param {string} id */
  pathFor(itemId, id) {
    const entry = (this.#items.get(itemId) ?? []).find((e) => e.id === id);
    if (!entry) return null;
    return path.join(this.#dir, itemId, entry.file);
  }

  /**
   * 保存一份上传的字幕：先转成 VTT，再单独落盘。
   * @param {string} itemId
   * @param {string} originalName
   * @param {Buffer} buf
   * @returns {Promise<LocalSubEntry>}
   */
  async add(itemId, originalName, buf) {
    const name = path.basename(String(originalName || '字幕')).replace(/[\\/:*?"<>|]/g, ' ').trim();
    const ext = path.extname(name).toLowerCase();
    if (!ACCEPT_EXT.has(ext)) throw new Error('只支持 srt / ass / ssa / vtt 字幕');
    if (!buf?.byteLength) throw new Error('字幕文件是空的');
    if (buf.byteLength > MAX_BYTES) throw new Error('字幕文件超过 8MB');

    const id = randomBytes(6).toString('hex');
    const tmp = path.join(this.#tmp, `${id}${ext}`);
    await fsp.mkdir(this.#tmp, { recursive: true });
    await fsp.writeFile(tmp, buf);

    /** @type {string} */
    let vtt;
    try {
      vtt = await toVttText(tmp, this.#cacheDir);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    if (!vtt.trim()) throw new Error('这个字幕文件里没有可用的时间轴');

    const dir = path.join(this.#dir, itemId);
    await fsp.mkdir(dir, { recursive: true });
    const file = `${id}.vtt`;
    await fsp.writeFile(path.join(dir, file), vtt, 'utf8');

    const base = name.replace(/\.[^.]+$/, '');
    const { label, lang } = inferLanguage(base, '');
    const entry = /** @type {LocalSubEntry} */ ({
      id,
      name,
      label: label === '字幕' ? base : label,
      lang,
      file,
      createdAt: Date.now(),
    });

    const list = this.#items.get(itemId) ?? [];
    list.push(entry);
    this.#items.set(itemId, list);
    await this.#save();
    return entry;
  }

  /**
   * @param {string} itemId
   * @param {string} id
   */
  async remove(itemId, id) {
    const list = this.#items.get(itemId) ?? [];
    const entry = list.find((e) => e.id === id);
    if (!entry) return false;
    this.#items.set(itemId, list.filter((e) => e.id !== id));
    await fsp.rm(path.join(this.#dir, itemId, entry.file), { force: true }).catch(() => {});
    await this.#save();
    return true;
  }

  /**
   * 媒体改名后跟着换目录，避免字幕“消失”
   * @param {string} oldId
   * @param {string} newId
   */
  async rename(oldId, newId) {
    if (oldId === newId) return;
    const list = this.#items.get(oldId);
    if (!list?.length) return;
    this.#items.delete(oldId);
    this.#items.set(newId, list);
    try {
      await fsp.rename(path.join(this.#dir, oldId), path.join(this.#dir, newId));
    } catch {
      // 目录不存在（只上传过但没落盘）时忽略
    }
    await this.#save();
  }

  /** @param {string} itemId */
  async forget(itemId) {
    if (!this.#items.delete(itemId)) return;
    await fsp.rm(path.join(this.#dir, itemId), { recursive: true, force: true }).catch(() => {});
    await this.#save();
  }

  async #save() {
    /** @type {Record<string, LocalSubEntry[]>} */
    const items = {};
    for (const [id, list] of this.#items) items[id] = list;
    await writeJsonAtomic(this.#file, { _v: 1, items });
  }
}
