// 文件保险箱：把视频从原位置"搬进"隐藏目录，原处不再出现，只能从这个 web 服务里看
//
// 设计要点：
//   • 用"移动"而不是"复制"——原位置真的会空掉，这才是真正的隐藏
//   • 跨盘移动时先复制、校验大小与首尾哈希、确认无误后才删源文件
//   • 目录名带点前缀 + Windows 隐藏属性，资源管理器默认看不见
//   • 只接受视频文件；系统目录 / 程序目录 / 服务自身目录一律拒绝
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { VIDEO_EXTS } from './library.mjs';

const execFileAsync = promisify(execFile);

/** 项目内不允许被搬进保险箱的子目录 */
const PROJECT_PROTECTED = new Set(['.vault', '.data', '.cache', 'server', 'public', 'scripts', 'node_modules', '.git']);

/** 禁止进入/导入的系统与程序目录（小写比较） */
const BLOCKED_SEGMENTS = [
  '\\windows\\',
  '\\program files\\',
  '\\program files (x86)\\',
  '\\programdata\\',
  '\\appdata\\',
  '\\$recycle.bin\\',
  '\\system volume information\\',
  '\\recovery\\',
  '\\perflogs\\',
  '\\node_modules\\',
];

/** 正在下载/传输中的临时后缀，自动收纳时跳过 */
const INCOMPLETE_EXT = new Set(['.part', '.tmp', '.crdownload', '.!qb', '.downloading', '.partial', '.aria2', '.dl']);

/**
 * @typedef {object} VaultItem
 * @property {string} id
 * @property {string} name
 * @property {string} ext
 * @property {number} size
 * @property {number} mtime
 * @property {number} importedAt
 * @property {string} originalPath
 */

/**
 * @typedef {object} WatchDir
 * @property {string} path
 * @property {boolean} recursive
 * @property {boolean} enabled
 */

/**
 * @param {string} target
 * @returns {string} 小写化的路径，带首尾分隔符，便于做子串判断
 */
function norm(target) {
  const resolved = path.resolve(target).toLowerCase().replace(/\//g, '\\');
  return resolved.endsWith('\\') ? resolved : `${resolved}\\`;
}

/**
 * @param {string} target
 * @returns {boolean}
 */
export function isBlockedPath(target) {
  const lower = `\\${path.resolve(target).toLowerCase().replace(/\//g, '\\')}`;
  if (BLOCKED_SEGMENTS.some((seg) => lower.includes(seg))) return true;
  // 盘符根部（C:\）本身可以浏览，但不能在这个层级导入
  return false;
}

export class Vault {
  /** @type {string} */
  #dir;
  /** @type {string} */
  #filesDir;
  /** @type {string} */
  #manifestPath;
  /** @type {string} */
  #projectRoot;
  /** @type {(absPath: string) => boolean} */
  #skip;
  /** @type {() => boolean} */
  #storeToVault;
  /** @type {(paths: string[]) => Promise<{ok: string[], failed: Array<{path: string, error: string}>}>} */
  #linkFiles;
  /** @type {() => void} */
  #onCollected;
  /** @type {VaultItem[]} */
  #items = [];
  /** @type {WatchDir[]} */
  #watch = [];
  /** @type {Map<string, number>} 上次看到的文件大小，用来判断是否还在写入 */
  #seen = new Map();
  /** @type {NodeJS.Timeout|null} */
  #timer = null;
  /** @type {boolean} */
  #collecting = false;

  /** 自动收纳：两轮扫描间隔（毫秒） */
  intervalMs = 60_000;
  /** 文件至少静止多久才收纳（毫秒） */
  minAgeMs = 120_000;

  /**
   * @param {{ dir: string, projectRoot: string, skipProvider?: (absPath: string) => boolean, storeProvider?: () => boolean, linkFiles?: (paths: string[]) => Promise<{ok: string[], failed: Array<{path: string, error: string}>}>, onCollected?: () => void }} config
   */
  constructor(config) {
    this.#dir = config.dir;
    this.#filesDir = path.join(config.dir, 'files');
    this.#manifestPath = path.join(config.dir, 'manifest.json');
    this.#projectRoot = config.projectRoot;
    // 原位添加的文件不能被自动收纳搬走（用户明确要求留在原地）
    this.#skip = config.skipProvider ?? (() => false);
    // 「存入保险箱」开关：手动导入和自动收纳共用同一个持久化选择
    this.#storeToVault = config.storeProvider ?? (() => true);
    this.#linkFiles = config.linkFiles ?? (async () => ({ ok: [], failed: [] }));
    this.#onCollected = config.onCollected ?? (() => {});
  }

  get location() {
    return this.#dir;
  }

  async init() {
    await fsp.mkdir(this.#filesDir, { recursive: true });
    await this.#load();
    await this.#hide();
    this.#timer = setInterval(() => void this.collectWatched(false), this.intervalMs);
    this.#timer.unref?.();
  }

  /** Windows 下给保险箱目录加隐藏属性，资源管理器默认就看不见了 */
  async #hide() {
    if (process.platform !== 'win32') return;
    for (const target of [this.#dir, this.#filesDir]) {
      await execFileAsync('attrib', ['+h', target], { windowsHide: true }).catch(() => {});
    }
  }

  async #load() {
    try {
      const raw = await fsp.readFile(this.#manifestPath, 'utf8');
      const data = JSON.parse(raw);
      this.#items = Array.isArray(data.items) ? data.items.filter(isVaultItem) : [];
      this.#watch = Array.isArray(data.watch) ? data.watch.filter(isWatchDir) : [];
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code !== 'ENOENT') {
        // 清单损坏时留个备份，避免直接覆盖掉线索
        await fsp.copyFile(this.#manifestPath, `${this.#manifestPath}.broken-${Date.now()}`).catch(() => {});
        console.warn('[vault] 清单解析失败，已备份并重新开始');
      }
      this.#items = [];
      this.#watch = [];
    }
  }

  async #persist() {
    const payload = JSON.stringify({ version: 1, items: this.#items, watch: this.#watch }, null, 1);
    const tmp = `${this.#manifestPath}.tmp`;
    await fsp.writeFile(tmp, payload, 'utf8');
    await fsp.rename(tmp, this.#manifestPath);
  }

  // ── 查询 ──────────────────────────────────────────────────

  /** @returns {VaultItem[]} */
  list() {
    return [...this.#items].sort((a, b) => b.importedAt - a.importedAt);
  }

  /** @param {string} id */
  get(id) {
    return this.#items.find((item) => item.id === id) ?? null;
  }

  /** @param {VaultItem} item */
  /** @param {{ id: string, name: string }} item */
  storedPath(item) {
    return path.join(this.#filesDir, item.id, item.name);
  }

  mediaItems() {
    return this.#items.map((item) => ({
      id: item.id,
      absPath: this.storedPath(item),
      name: item.name,
      ext: item.ext,
      size: item.size,
      mtime: item.mtime,
    }));
  }

  stats() {
    const bytes = this.#items.reduce((sum, item) => sum + (item.size || 0), 0);
    return { count: this.#items.length, bytes, dir: this.#dir, watch: this.watchList(), intervalSec: Math.round(this.intervalMs / 1000) };
  }

  // ── 导入 / 还原 / 删除 ────────────────────────────────────

  /**
   * 把一批文件移动进保险箱
   * @param {string[]} paths
   * @returns {Promise<{ok: VaultItem[], failed: Array<{path: string, error: string}>}>}
   */
  async importPaths(paths) {
    /** @type {VaultItem[]} */
    const ok = [];
    /** @type {Array<{path: string, error: string}>} */
    const failed = [];

    for (const raw of paths) {
      try {
        const src = path.resolve(raw);
        const problem = this.#validateSource(src);
        if (problem) throw new Error(problem);

        const stat = await fsp.stat(src);
        if (!stat.isFile()) throw new Error('不是普通文件');
        if (stat.size === 0) throw new Error('空文件，已跳过');

        const id = randomBytes(6).toString('hex');
        const dir = path.join(this.#filesDir, id);
        await fsp.mkdir(dir, { recursive: true });

        const name = path.basename(src);
        await moveFile(src, path.join(dir, name));

        const item = /** @type {VaultItem} */ ({
          id,
          name,
          ext: path.extname(name).toLowerCase(),
          size: stat.size,
          mtime: Math.floor(stat.mtimeMs),
          importedAt: Date.now(),
          originalPath: src,
        });
        this.#items.push(item);
        ok.push(item);
        // 每成功一个就落盘，避免中途崩溃留下"文件搬走了但没登记"的黑洞
        await this.#persist();
      } catch (err) {
        failed.push({ path: raw, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (ok.length) await this.#hide();
    return { ok, failed };
  }

  /**
   * 网页上传：把已经落盘的临时文件收进保险箱（不再要求源路径在允许目录里）
   * @param {string} tmpPath
   * @param {string} originalName
   * @returns {Promise<VaultItem>}
   */
  async adopt(tmpPath, originalName) {
    const name = path.basename(String(originalName || tmpPath));
    const ext = path.extname(name).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) throw new Error(`只支持视频文件（${ext || '无扩展名'} 不支持）`);
    const stat = await fsp.stat(tmpPath);
    if (!stat.isFile() || stat.size === 0) throw new Error('空文件，已跳过');

    const id = randomBytes(6).toString('hex');
    const dir = path.join(this.#filesDir, id);
    await fsp.mkdir(dir, { recursive: true });
    await moveFile(tmpPath, path.join(dir, name));

    const item = /** @type {VaultItem} */ ({
      id,
      name,
      ext,
      size: stat.size,
      mtime: Math.floor(stat.mtimeMs),
      importedAt: Date.now(),
      originalPath: '（网页上传）',
    });
    this.#items.push(item);
    await this.#persist();
    await this.#hide();
    return item;
  }

  /**
   * @param {string} src
   * @returns {string|null} 有问题就返回原因
   */
  #validateSource(src) {
    const ext = path.extname(src).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) return `只支持视频文件（${ext || '无扩展名'} 不支持）`;
    const lower = norm(src);
    if (lower.startsWith(norm(this.#dir))) return '已经在保险箱里了';
    // 项目目录里只保护服务自己的部分，媒体库目录（如 sample-media）照样可以导入
    if (lower.startsWith(norm(this.#projectRoot))) {
      const rel = path.relative(this.#projectRoot, src).split(path.sep)[0]?.toLowerCase() ?? '';
      if (!rel || PROJECT_PROTECTED.has(rel)) return '不能导入服务自身的文件';
    }
    if (isBlockedPath(src)) return '系统目录 / 程序目录不允许导入';
    return null;
  }

  /**
   * 还原到原位置（原位置被占用时改用 xxx.restored.ext）
   * @param {string[]} ids
   * @param {string} [targetDir]
   */
  async restore(ids, targetDir) {
    /** @type {VaultItem[]} */
    const done = [];
    /** @type {Array<{id: string, error: string}>} */
    const failed = [];

    for (const id of ids) {
      const item = this.get(id);
      if (!item) {
        failed.push({ id, error: '条目不存在' });
        continue;
      }
      try {
        const from = this.storedPath(item);
        let dest = targetDir ? path.join(targetDir, item.name) : item.originalPath;
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        if (await exists(dest)) {
          const base = dest.slice(0, dest.length - item.ext.length);
          dest = `${base}.restored-${Date.now()}${item.ext}`;
        }
        await moveFile(from, dest);
        await fsp.rm(path.join(this.#filesDir, item.id), { recursive: true, force: true }).catch(() => {});
        this.#items = this.#items.filter((x) => x.id !== id);
        await this.#persist();
        done.push({ ...item, originalPath: dest });
      } catch (err) {
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { ok: done, failed };
  }

  /**
   * 改显示名（保险箱里的文件名就是显示名，目录按 id 分，改起来不影响任何缓存）
   * @param {string} id
   * @param {string} base 不含扩展名的新名字
   */
  async rename(id, base) {
    const item = this.get(id);
    if (!item) throw new Error('条目不存在');
    const name = `${base}${item.ext}`;
    if (name === item.name) return item;
    const from = this.storedPath(item);
    const to = path.join(this.#filesDir, item.id, name);
    if (await exists(to)) throw new Error('这个名字已经存在');
    await fsp.rename(from, to);
    item.name = name;
    await this.#persist();
    return item;
  }

  /**
   * 文件已经被外部移走时，把清单里的条目摘掉
   * @param {string[]} ids
   */
  async forget(ids) {
    const before = this.#items.length;
    this.#items = this.#items.filter((x) => !ids.includes(x.id));
    if (this.#items.length !== before) await this.#persist();
    return before - this.#items.length;
  }

  /**
   * 永久删除（文件真的没了，不做回收站）
   * @param {string[]} ids
   */
  async remove(ids) {
    let removed = 0;
    for (const id of ids) {
      const item = this.get(id);
      if (!item) continue;
      await fsp.rm(path.join(this.#filesDir, item.id), { recursive: true, force: true }).catch(() => {});
      this.#items = this.#items.filter((x) => x.id !== id);
      removed += 1;
    }
    if (removed) await this.#persist();
    return removed;
  }

  // ── 监视目录（自动收纳） ──────────────────────────────────

  watchList() {
    return this.#watch.map((w) => ({ ...w }));
  }

  /**
   * @param {string} target
   * @param {{ recursive?: boolean, enabled?: boolean }} [opts]
   */
  async addWatch(target, opts = {}) {
    const abs = path.resolve(target);
    const stat = await fsp.stat(abs);
    if (!stat.isDirectory()) throw new Error('不是目录');
    if (isBlockedPath(abs)) throw new Error('系统目录不允许监视');
    if (norm(abs).startsWith(norm(this.#dir))) throw new Error('不能监视保险箱自己');

    const existing = this.#watch.find((w) => path.resolve(w.path).toLowerCase() === abs.toLowerCase());
    if (existing) {
      existing.recursive = opts.recursive ?? existing.recursive;
      existing.enabled = opts.enabled ?? existing.enabled;
    } else {
      this.#watch.push({ path: abs, recursive: Boolean(opts.recursive), enabled: opts.enabled ?? true });
    }
    await this.#persist();
    return this.watchList();
  }

  /** @param {string} target */
  async removeWatch(target) {
    const abs = path.resolve(target).toLowerCase();
    this.#watch = this.#watch.filter((w) => path.resolve(w.path).toLowerCase() !== abs);
    await this.#persist();
    return this.watchList();
  }

  /**
   * 扫描监视目录，把静止的新视频收纳进来
   * @param {boolean} manual
   */
  async collectWatched(manual) {
    if (this.#collecting) return [];
    this.#collecting = true;
    /** @type {Array<{path: string, imported: number, failed: number, note?: string, mode?: 'vault'|'link'}>} */
    const report = [];
    let changed = false;

    try {
      for (const dir of this.#watch) {
        if (!dir.enabled) continue;
        /** @type {Array<{path: string, size: number, mtime: number}>} */
        let found = [];
        try {
          found = await findVideos(dir.path, dir.recursive ? 4 : 1);
        } catch {
          report.push({ path: dir.path, imported: 0, failed: 0, note: '目录不可访问（可能已拔掉）' });
          continue;
        }

        const ready = [];
        for (const file of found) {
          if (norm(file.path).startsWith(norm(this.#dir))) continue;
          if (this.#skip(file.path)) continue;

          if (manual) {
            // 手动点"立即收纳"：只要求文件不是刚刚创建（避免搬走正在拷入的半成品）
            if (Date.now() - file.mtime < 5_000) continue;
            ready.push(file.path);
            continue;
          }

          const prev = this.#seen.get(file.path);
          this.#seen.set(file.path, file.size);
          // 自动模式保守得多：第一轮只记基线；大小变了说明还在写；太新的文件也先放过
          if (prev === undefined || prev !== file.size) continue;
          if (Date.now() - file.mtime < this.minAgeMs) continue;
          ready.push(file.path);
        }

        if (!ready.length) continue;
        const toVault = this.#storeToVault();
        /** @type {{ok: unknown[], failed: Array<{path: string, error: string}>}} */
        let result;
        if (toVault) result = await this.importPaths(ready);
        else result = await this.#linkFiles(ready);
        for (const p of ready) this.#seen.delete(p);
        if (result.ok.length || result.failed.length) {
          changed = true;
          report.push({ path: dir.path, imported: result.ok.length, failed: result.failed.length, mode: toVault ? 'vault' : 'link' });
          console.log(`[vault] 自动收纳 ${dir.path} → ${toVault ? '存入保险箱' : '原位加入'} ${result.ok.length} 个`);
        }
      }
    } finally {
      this.#collecting = false;
    }

    if (changed) this.#onCollected();
    return report;
  }

  shutdown() {
    if (this.#timer) clearInterval(this.#timer);
  }
}

/**
 * @param {unknown} value
 * @returns {value is VaultItem}
 */
function isVaultItem(value) {
  if (!value || typeof value !== 'object') return false;
  const item = /** @type {any} */ (value);
  return typeof item.id === 'string' && typeof item.name === 'string' && typeof item.originalPath === 'string';
}

/**
 * @param {unknown} value
 * @returns {value is WatchDir}
 */
function isWatchDir(value) {
  if (!value || typeof value !== 'object') return false;
  const dir = /** @type {any} */ (value);
  return typeof dir.path === 'string';
}

/**
 * @param {string} target
 */
async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 移动文件：同盘 rename（原子），跨盘则复制 → 校验 → 删源
 * @param {string} src
 * @param {string} dest
 */
async function moveFile(src, dest) {
  try {
    await fsp.rename(src, dest);
    return;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    // EXDEV：跨盘；EPERM 在 Windows 上偶尔也代表跨卷移动
    if (code !== 'EXDEV' && code !== 'EPERM') throw err;
  }

  try {
    await fsp.copyFile(src, dest);
  } catch (err) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw err;
  }

  // 复制完成后必须校验，确认无误才敢删源文件
  const [a, b] = await Promise.all([fsp.stat(src), fsp.stat(dest)]);
  const same = a.size === b.size && (await fingerprint(src)) === (await fingerprint(dest));
  if (!same) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('复制校验失败，原文件已保留');
  }
  await fsp.unlink(src);
}

/**
 * 首尾各取 64KB 做指纹，成本极低又能抓到截断/错位
 * @param {string} file
 */
async function fingerprint(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const chunk = 64 * 1024;
    const head = Buffer.alloc(Math.min(chunk, size));
    await handle.read(head, 0, head.length, 0);
    const tailLen = Math.min(chunk, size);
    const tail = Buffer.alloc(tailLen);
    await handle.read(tail, 0, tailLen, Math.max(0, size - tailLen));
    return createHash('sha1').update(head).update(tail).update(String(size)).digest('hex');
  } finally {
    await handle.close();
  }
}

/** 自动收纳时直接跳过的目录名 */
const SKIP_DIR_NAMES = new Set([
  'node_modules', '$recycle.bin', 'system volume information', 'windows',
  'program files', 'program files (x86)', 'programdata', 'appdata',
  'recovery', 'perflogs', 'lost+found',
]);

/**
 * 递归找视频文件
 * @param {string} dir
 * @param {number} depth
 * @param {number} [level]
 * @returns {Promise<Array<{path: string, size: number, mtime: number}>>}
 */
async function findVideos(dir, depth, level = 0) {
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  /** @type {Array<{path: string, size: number, mtime: number}>} */
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      if (level + 1 >= depth) continue;
      out.push(...(await findVideos(full, depth, level + 1)));
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!VIDEO_EXTS.has(ext) || INCOMPLETE_EXT.has(ext)) continue;
    try {
      const stat = await fsp.stat(full);
      out.push({ path: full, size: stat.size, mtime: Math.floor(stat.mtimeMs) });
    } catch {
      /* 读不到就跳过 */
    }
  }
  return out;
}
