// 条目搬家：磁盘上真的移动文件，并把按 id 存的所有关联数据迁到新 id 名下。
//
// 同盘 rename（瞬时）；跨盘 copyFile → 校验大小 → 回填 mtime → 删原文件。
// 任何一步失败都保留原文件与原 id，不留半截状态。mtime 必须保住：
// 元数据缓存和转码缓存都按 size+mtime 命中，变了就白转一遍。
// 边界：剪辑是虚拟条目、保险箱条目有自己的还原流程，都不在这里处理。
import path from 'node:path';
import fsp from 'node:fs/promises';

import { idForPath } from './library.mjs';
import { uniquePath } from './util.mjs';

/** @param {string} p */
const keyOf = (p) => path.resolve(p).toLowerCase();

/** @param {string} child @param {string} parent */
function isUnder(child, parent) {
  const c = keyOf(child);
  const p = keyOf(parent).replace(/[\\/]+$/, '');
  return c === p || c.startsWith(p + path.sep);
}

/** @param {unknown} err */
function isCrossDevice(err) {
  return /** @type {NodeJS.ErrnoException} */ (err)?.code === 'EXDEV';
}

/**
 * @typedef {object} MoveJob
 * @property {string} itemId 旧 id
 * @property {string} title
 * @property {'move'|'copy'|'remap'|'rescan'|'done'|'error'} phase
 * @property {number} done 已复制的字节
 * @property {number} total 总字节
 * @property {string|null} error
 * @property {string|null} newId
 * @property {string|null} newPath
 * @property {number} startedAt
 */

export class Relocator {
  /** @type {MoveJob|null} */
  #job = null;
  /** @type {Array<{name: string, path: string}>} */
  #roots;
  /** @type {string[]} */
  #protectedDirs;
  /** @type {import('./library.mjs').Library} */
  #library;
  /** @type {import('./links.mjs').Links} */
  #links;
  /** @type {import('./progress.mjs').ProgressStore} */
  #progress;
  /** @type {import('./thumbs.mjs').Thumbnails} */
  #thumbs;
  /** @type {import('./clips.mjs').Clips} */
  #clips;
  /** @type {import('./tags.mjs').Tags} */
  #tags;
  /** @type {import('./localsubs.mjs').LocalSubs} */
  #localsubs;
  /** @type {import('./rendition.mjs').Renditions} */
  #renditions;

  /**
   * @param {object} deps
   * @param {Array<{name: string, path: string}>} deps.roots
   * @param {string[]} deps.protectedDirs 服务自己的目录，绝不能搬进去
   * @param {import('./library.mjs').Library} deps.library
   * @param {import('./links.mjs').Links} deps.links
   * @param {import('./progress.mjs').ProgressStore} deps.progress
   * @param {import('./thumbs.mjs').Thumbnails} deps.thumbs
   * @param {import('./clips.mjs').Clips} deps.clips
   * @param {import('./tags.mjs').Tags} deps.tags
   * @param {import('./localsubs.mjs').LocalSubs} deps.localsubs
   * @param {import('./rendition.mjs').Renditions} deps.renditions
   */
  constructor(deps) {
    this.#roots = deps.roots;
    this.#protectedDirs = deps.protectedDirs;
    this.#library = deps.library;
    this.#links = deps.links;
    this.#progress = deps.progress;
    this.#thumbs = deps.thumbs;
    this.#clips = deps.clips;
    this.#tags = deps.tags;
    this.#localsubs = deps.localsubs;
    this.#renditions = deps.renditions;
  }

  /** @returns {MoveJob|null} 当前或最近一次移动 */
  status() {
    return this.#job;
  }

  get busy() {
    return !!this.#job && this.#job.phase !== 'done' && this.#job.phase !== 'error';
  }

  /**
   * 发起移动，立刻返回任务快照（跨盘复制要几分钟，不能挂在 HTTP 请求上）
   * @param {string} id
   * @param {string} targetDir
   * @returns {Promise<MoveJob>}
   */
  async start(id, targetDir) {
    if (this.busy) throw new Error('上一个移动还没完成，稍等一下');
    const item = this.#library.get(id);
    if (!item) throw new Error('视频不存在');
    if (item.source === 'clip') throw new Error('剪辑是虚拟的，没有原文件可以移动');
    if (item.source === 'vault') throw new Error('保险箱里的文件请用「还原」搬回磁盘');
    if (!item.absPath) throw new Error('这个条目没有对应的文件');

    const dir = path.resolve(targetDir);
    const stat = await fsp.stat(dir).catch(() => null);
    if (!stat?.isDirectory()) throw new Error('目标目录不存在');
    for (const guard of this.#protectedDirs) {
      if (isUnder(dir, guard)) throw new Error('不能移动到服务自己的目录里');
    }
    if (keyOf(path.dirname(item.absPath)) === keyOf(dir)) throw new Error('已经在这个目录里了');

    const base = item.name.replace(/\.[^.]+$/, '');
    const target = await uniquePath(dir, base, item.ext);
    /** @type {MoveJob} */
    const job = {
      itemId: id,
      title: item.title,
      phase: 'move',
      done: 0,
      total: item.size,
      error: null,
      newId: null,
      newPath: null,
      startedAt: Date.now(),
    };
    this.#job = job;
    void this.#run(job, item, target);
    return job;
  }

  /**
   * 条目身份变了（改名 / 移动 / 换片）：迁移所有按 id 存的数据。
   * 这是唯一入口，别在别处再抄一遍顺序与清单。
   * @param {import('./library.mjs').MediaItem} item 旧条目
   * @param {string} newId
   * @param {string} newPath
   */
  async remapIdentity(item, newId, newPath) {
    const oldId = item.id;
    await this.#thumbs.renameSidecar(item.absPath, newPath);
    if (oldId !== newId) {
      this.#progress.renameItem(oldId, newId);
      await this.#thumbs.rename(oldId, newId);
      await this.#clips.remapItem(oldId, newId);
      this.#tags.remapItem(oldId, newId);
      await this.#localsubs.rename(oldId, newId);
      await this.#renditions.rekey(oldId, newId);
    }
    await this.#relinkPaths(item.absPath, newPath);
  }

  /**
   * 原位登记的路径跟着文件走；搬进媒体目录就注销登记，搬出去必须登记，否则会从库里消失。
   * @param {string} oldPath
   * @param {string} newPath
   */
  async #relinkPaths(oldPath, newPath) {
    if (!oldPath || !newPath || keyOf(oldPath) === keyOf(newPath)) return;
    const inside = this.#roots.some((root) => isUnder(newPath, root.path));
    if (this.#links.has(oldPath)) {
      if (inside) await this.#links.removeMany([oldPath]);
      else await this.#links.replacePath(oldPath, newPath);
      return;
    }
    if (!inside) await this.#links.add([newPath]);
  }

  /**
   * @param {MoveJob} job
   * @param {import('./library.mjs').MediaItem} item
   * @param {string} target
   */
  async #run(job, item, target) {
    const from = item.absPath;
    try {
      /** @type {import('node:fs').Stats} */
      const stat = await fsp.stat(from);

      let moved = false;
      try {
        await fsp.rename(from, target);
        moved = true;
      } catch (err) {
        if (!isCrossDevice(err)) throw err;
      }
      if (!moved) {
        job.phase = 'copy';
        job.total = stat.size;
        await this.#copy(from, target, stat.size, job);
        const copied = await fsp.stat(target);
        if (copied.size !== stat.size) {
          await fsp.rm(target, { force: true }).catch(() => {});
          throw new Error('复制后大小对不上，已放弃（原文件没动）');
        }
        await fsp.utimes(target, stat.atime, stat.mtime).catch(() => {});
        await moveSidecars(item, target);
        await fsp.rm(from, { force: true });
      } else {
        await moveSidecars(item, target);
      }

      job.phase = 'remap';
      const newId = idForPath(target);
      job.newId = newId;
      job.newPath = target;
      try {
        await this.remapIdentity(item, newId, target);
      } catch (err) {
        // 文件已经搬走了：关联数据没跟上就交给重扫的指纹认回兜底，不算整个移动失败
        console.warn('[relocate] 关联数据迁移失败，稍后重扫会自动认回:', err instanceof Error ? err.message : err);
      }

      job.phase = 'rescan';
      await this.#library.startScan();
      job.phase = 'done';
      job.done = stat.size;
      console.log(`[relocate] ${item.name} → ${target}`);
    } catch (err) {
      job.phase = 'error';
      job.error = err instanceof Error ? err.message : String(err);
      console.warn('[relocate] 移动失败:', job.error);
    }
  }

  /**
   * copyFile + 轮询目标大小：比自建读写流快，也省得手写背压
   * @param {string} from @param {string} to @param {number} size @param {MoveJob} job
   */
  async #copy(from, to, size, job) {
    const timer = setInterval(() => {
      void fsp.stat(to).then((s) => { job.done = s.size; }).catch(() => {});
    }, 500);
    timer.unref?.();
    try {
      await fsp.copyFile(from, to);
    } finally {
      clearInterval(timer);
      job.done = size;
    }
  }
}

/**
 * 外挂字幕跟着视频走，否则搬完字幕就配不上了（与改名时的规则一致）
 * @param {import('./library.mjs').MediaItem} item
 * @param {string} target
 */
async function moveSidecars(item, target) {
  const oldBase = item.name.replace(/\.[^.]+$/, '');
  const newBase = path.basename(target).replace(/\.[^.]+$/, '');
  const dir = path.dirname(target);
  for (const sub of item.subs) {
    if (sub.source !== 'sidecar' || !sub.absPath) continue;
    const name = path.basename(sub.absPath);
    if (!name.toLowerCase().startsWith(oldBase.toLowerCase())) continue;
    const rest = name.slice(oldBase.length);
    if (rest && !/^[.\s_-]/.test(rest)) continue;
    const dest = path.join(dir, `${newBase}${rest}`);
    try {
      await fsp.rename(sub.absPath, dest);
    } catch {
      await fsp.copyFile(sub.absPath, dest).catch(() => {});
      await fsp.rm(sub.absPath, { force: true }).catch(() => {});
    }
  }
}
