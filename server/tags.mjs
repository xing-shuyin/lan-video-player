// 时间点标签：一套标签字典 + 每条视频上的若干"时间点标记"。
//
// 设计取舍：
// - 标签（tag）是全局字典，名字唯一（忽略大小写），改名只改字典，标记不用动。
// - 标记（mark）指向某条视频的某个时间点，引用 tagId；删标签会连带删掉它的标记。
// - 删除 / 改名 / 移动视频时，标记跟着 itemId 走（remapItem / dropItem）。
// - 写入去抖 300ms + 原子写，进程退出时 flush() 落盘。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

import { writeJsonAtomic } from './datastore.mjs';

const MAX_TAGS = 200;
const MAX_MARKS = 5000;
const MAX_MARKS_PER_ITEM = 200;
const MAX_NAME = 24;
const MAX_NOTE = 200;

/** 标签可选配色：不给就按名字散列挑一个，前端直接用 */
const COLORS = ['#4f8cff', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#ec4899', '#64748b'];

/** 用户输入错误（400），和真正的服务器异常区分开 */
export class TagsError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'TagsError';
  }
}

/** @param {string} s */
const normalizeName = (s) => s.trim().replace(/\s+/g, ' ');

/** @param {string} s */
const nameKey = (s) => normalizeName(s).toLowerCase();

/** @param {string} name */
function pickColor(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return COLORS[h % COLORS.length];
}

/** @param {string} prefix @param {number} bytes */
const newId = (prefix, bytes) => `${prefix}_${randomBytes(bytes).toString('hex')}`;

/**
 * @typedef {object} Tag
 * @property {string} id
 * @property {string} name
 * @property {string} color
 * @property {string} createdAt
 *
 * @typedef {object} Mark
 * @property {string} id
 * @property {string} itemId
 * @property {string} tagId
 * @property {number} time 秒
 * @property {string} note
 * @property {string} createdAt
 */

export class Tags {
  /** @type {string} */
  #file;
  /** @type {Tag[]} */
  #tags = [];
  /** @type {Mark[]} */
  #marks = [];
  /** @type {NodeJS.Timeout|null} */
  #timer = null;
  #dirty = false;

  /** @param {{ dataDir: string }} opts */
  constructor({ dataDir }) {
    this.#file = path.join(dataDir, 'tags.json');
  }

  async load() {
    try {
      const raw = JSON.parse(await fsp.readFile(this.#file, 'utf8'));
      /** @type {unknown[]} */
      const rawTags = Array.isArray(raw?.tags) ? raw.tags : [];
      /** @type {unknown[]} */
      const rawMarks = Array.isArray(raw?.marks) ? raw.marks : [];
      this.#tags = rawTags.filter(isTag).map((t) => ({
        id: t.id,
        name: normalizeName(t.name),
        color: typeof t.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(t.color) ? t.color.toLowerCase() : pickColor(t.name),
        createdAt: typeof t.createdAt === 'string' ? t.createdAt : '',
      }));
      const known = new Set(this.#tags.map((t) => t.id));
      this.#marks = rawMarks
        .filter(isMark)
        .filter((m) => known.has(m.tagId))
        .map((m) => ({
          id: m.id,
          itemId: m.itemId,
          tagId: m.tagId,
          time: m.time,
          note: typeof m.note === 'string' ? m.note : '',
          createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
        }));
    } catch {
      this.#tags = [];
      this.#marks = [];
    }
    this.#dirty = false;
  }

  /** 全量快照（含每个标签的标记数），库页搜索用 */
  snapshot() {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const tag of this.#tags) counts[tag.id] = 0;
    for (const mark of this.#marks) counts[mark.tagId] = (counts[mark.tagId] ?? 0) + 1;
    return {
      tags: this.#tags.map((t) => ({ ...t })),
      marks: this.#marks.map((m) => ({ ...m })),
      counts,
    };
  }

  /** @returns {Tag[]} */
  listTags() {
    return this.#tags.map((t) => ({ ...t }));
  }

  /** @param {string} id */
  getTag(id) {
    const tag = this.#tags.find((t) => t.id === id);
    return tag ? { ...tag } : null;
  }

  /** @param {string} itemId @returns {Mark[]} */
  marksFor(itemId) {
    return this.#marks
      .filter((m) => m.itemId === itemId)
      .sort((a, b) => a.time - b.time || a.createdAt.localeCompare(b.createdAt))
      .map((m) => ({ ...m }));
  }

  /**
   * @param {unknown} input
   * @returns {{ tag: Tag, tags: Tag[] }}
   */
  addTag(input) {
    const body = /** @type {any} */ (input ?? {});
    const name = this.#cleanName(body?.name);
    if (this.#tags.length >= MAX_TAGS) throw new TagsError(`标签最多 ${MAX_TAGS} 个`);
    if (this.#tags.some((t) => nameKey(t.name) === nameKey(name))) throw new TagsError(`标签「${name}」已存在`);
    /** @type {Tag} */
    const tag = {
      id: newId('tg', 4),
      name,
      color: this.#cleanColor(body?.color) ?? pickColor(name),
      createdAt: new Date().toISOString(),
    };
    this.#tags.push(tag);
    this.#scheduleSave();
    return { tag: { ...tag }, tags: this.listTags() };
  }

  /**
   * @param {string} id
   * @param {unknown} patch
   * @returns {{ tag: Tag, tags: Tag[] }}
   */
  updateTag(id, patch) {
    const tag = this.#tags.find((t) => t.id === id);
    if (!tag) throw new TagsError('标签不存在');
    const body = /** @type {any} */ (patch ?? {});
    if (body?.name !== undefined) {
      const name = this.#cleanName(body.name);
      if (this.#tags.some((t) => t.id !== id && nameKey(t.name) === nameKey(name))) {
        throw new TagsError(`标签「${name}」已存在`);
      }
      tag.name = name;
    }
    if (body?.color !== undefined) {
      const color = this.#cleanColor(body.color);
      if (!color) throw new TagsError('颜色格式不对');
      tag.color = color;
    }
    this.#scheduleSave();
    return { tag: { ...tag }, tags: this.listTags() };
  }

  /**
   * @param {string} id
   * @returns {{ tag: Tag, removedMarks: number, tags: Tag[] }}
   */
  removeTag(id) {
    const index = this.#tags.findIndex((t) => t.id === id);
    if (index < 0) throw new TagsError('标签不存在');
    const [tag] = this.#tags.splice(index, 1);
    const before = this.#marks.length;
    this.#marks = this.#marks.filter((m) => m.tagId !== id);
    this.#scheduleSave();
    return { tag: { ...tag }, removedMarks: before - this.#marks.length, tags: this.listTags() };
  }

  /**
   * 打一个标记：tagId 指向已有标签；没给 tagId 但有 name 时按名字找 / 建标签。
   * @param {unknown} input
   * @returns {{ mark: Mark, tag: Tag }}
   */
  addMark(input) {
    const body = /** @type {any} */ (input ?? {});
    const itemId = typeof body?.itemId === 'string' ? body.itemId.trim() : '';
    if (!itemId) throw new TagsError('缺少视频');
    const time = this.#cleanTime(body?.time, body?.duration);
    if (this.#marks.filter((m) => m.itemId === itemId).length >= MAX_MARKS_PER_ITEM) {
      throw new TagsError(`单条视频最多 ${MAX_MARKS_PER_ITEM} 个标记`);
    }
    if (this.#marks.length >= MAX_MARKS) throw new TagsError(`标记总数最多 ${MAX_MARKS} 个`);

    const tag = this.#resolveTagForWrite(body);
    /** @type {Mark} */
    const mark = {
      id: newId('mk', 5),
      itemId,
      tagId: tag.id,
      time,
      note: this.#cleanNote(body?.note),
      createdAt: new Date().toISOString(),
    };
    this.#marks.push(mark);
    this.#scheduleSave();
    return { mark: { ...mark }, tag: { ...tag } };
  }

  /**
   * @param {string} id
   * @param {unknown} patch
   * @returns {{ mark: Mark }}
   */
  updateMark(id, patch) {
    const mark = this.#marks.find((m) => m.id === id);
    if (!mark) throw new TagsError('标记不存在');
    const body = /** @type {any} */ (patch ?? {});
    if (body?.time !== undefined) mark.time = this.#cleanTime(body.time, body.duration);
    if (body?.note !== undefined) mark.note = this.#cleanNote(body.note);
    if (body?.tagId !== undefined) {
      const tagId = typeof body.tagId === 'string' ? body.tagId : '';
      if (!this.#tags.some((t) => t.id === tagId)) throw new TagsError('标签不存在');
      mark.tagId = tagId;
    } else if (body?.name !== undefined) {
      mark.tagId = this.#resolveTagForWrite(body).id;
    }
    this.#scheduleSave();
    return { mark: { ...mark } };
  }

  /** @param {string} id @returns {{ mark: Mark }} */
  removeMark(id) {
    const index = this.#marks.findIndex((m) => m.id === id);
    if (index < 0) throw new TagsError('标记不存在');
    const [mark] = this.#marks.splice(index, 1);
    this.#scheduleSave();
    return { mark: { ...mark } };
  }

  /** 条目改名 / 移动后，标记跟着换 id；返回受影响的标记数 @param {string} oldId @param {string} newId */
  remapItem(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return 0;
    let touched = 0;
    for (const mark of this.#marks) {
      if (mark.itemId === oldId) {
        mark.itemId = newId;
        touched += 1;
      }
    }
    if (touched) this.#scheduleSave();
    return touched;
  }

  /** 条目删除后清掉它的标记；返回清掉的标记数 @param {string} itemId */
  dropItem(itemId) {
    if (!itemId) return 0;
    const before = this.#marks.length;
    this.#marks = this.#marks.filter((m) => m.itemId !== itemId);
    const removed = before - this.#marks.length;
    if (removed) this.#scheduleSave();
    return removed;
  }

  /** 立即落盘（导出 / 退出时调用） */
  async flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      await writeJsonAtomic(this.#file, { _v: 1, tags: this.#tags, marks: this.#marks });
    } catch (err) {
      this.#dirty = true;
      console.error('[tags] 保存失败', err instanceof Error ? err.message : err);
    }
  }

  #scheduleSave() {
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.flush();
    }, 300);
    this.#timer.unref?.();
  }

  /** @param {unknown} raw @returns {string} */
  #cleanName(raw) {
    const name = typeof raw === 'string' ? normalizeName(raw) : '';
    if (!name) throw new TagsError('标签名不能为空');
    if ([...name].length > MAX_NAME) throw new TagsError(`标签名最多 ${MAX_NAME} 个字`);
    return name;
  }

  /** @param {unknown} raw @returns {string|null} */
  #cleanColor(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const color = typeof raw === 'string' ? raw.trim() : '';
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new TagsError('颜色格式不对');
    return color.toLowerCase();
  }

  /** @param {unknown} raw @param {unknown} duration */
  #cleanTime(raw, duration) {
    const time = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(time) || time < 0) throw new TagsError('时间点不对');
    const limit = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration : Infinity;
    if (time > limit + 0.5) throw new TagsError('时间点超出视频长度');
    return Math.round(Math.min(time, limit) * 100) / 100;
  }

  /** @param {unknown} raw @returns {string} */
  #cleanNote(raw) {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw new TagsError('备注格式不对');
    const note = raw.trim().replace(/\s+/g, ' ');
    if ([...note].length > MAX_NOTE) throw new TagsError(`备注最多 ${MAX_NOTE} 个字`);
    return note;
  }

  /**
   * 找到要写入的标签：给 tagId 就用它；给 name 就按名字找，找不到就新建。
   * @param {any} body
   * @returns {Tag}
   */
  #resolveTagForWrite(body) {
    if (typeof body?.tagId === 'string' && body.tagId) {
      const tag = this.#tags.find((t) => t.id === body.tagId);
      if (!tag) throw new TagsError('标签不存在');
      return tag;
    }
    const name = this.#cleanName(body?.name);
    const key = nameKey(name);
    const existing = this.#tags.find((t) => nameKey(t.name) === key);
    if (existing) return existing;
    if (this.#tags.length >= MAX_TAGS) throw new TagsError(`标签最多 ${MAX_TAGS} 个`);
    /** @type {Tag} */
    const tag = {
      id: newId('tg', 4),
      name,
      color: this.#cleanColor(body?.color) ?? pickColor(name),
      createdAt: new Date().toISOString(),
    };
    this.#tags.push(tag);
    return tag;
  }
}

/** @param {any} raw @returns {raw is Tag} */
function isTag(raw) {
  return (
    raw &&
    typeof raw === 'object' &&
    typeof raw.id === 'string' &&
    raw.id &&
    typeof raw.name === 'string' &&
    raw.name.trim() !== ''
  );
}

/** @param {any} raw @returns {raw is Mark} */
function isMark(raw) {
  return (
    raw &&
    typeof raw === 'object' &&
    typeof raw.id === 'string' &&
    typeof raw.itemId === 'string' &&
    typeof raw.tagId === 'string' &&
    typeof raw.time === 'number' &&
    Number.isFinite(raw.time) &&
    raw.time >= 0
  );
}
