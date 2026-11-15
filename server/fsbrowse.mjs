// 本地目录浏览：给保险箱做"导入视频"的选目录界面
// 只列目录和视频文件，不是通用文件管理器；系统/程序目录直接隐藏
import path from 'node:path';
import fsp from 'node:fs/promises';
import { VIDEO_EXTS } from './library.mjs';
import { isBlockedPath } from './vault.mjs';

/** 列目录时跳过的名字（小写） */
const SKIP_NAMES = new Set([
  'node_modules', '$recycle.bin', 'system volume information', 'recovery', 'perflogs',
  'program files', 'program files (x86)', 'programdata', 'appdata', 'windows',
  'lost+found', '.git', 'thumbs.db', 'desktop.ini',
]);

const MAX_DIRS = 600;
const MAX_FILES = 2000;

/**
 * @typedef {object} DirEntry
 * @property {string} name
 * @property {string} path
 */

/**
 * @typedef {object} FileEntry
 * @property {string} name
 * @property {string} path
 * @property {number} size
 * @property {number} mtime
 * @property {string} ext
 */

/**
 * 枚举可用盘符（Windows）。其他平台返回根目录。
 * @returns {Promise<Array<{name: string, path: string, label: string}>>}
 */
export async function listDrives() {
  if (process.platform !== 'win32') {
    return [{ name: '/', path: '/', label: '根目录' }];
  }
  /** @type {Array<{name: string, path: string, label: string}>} */
  const drives = [];
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB';
  const checks = await Promise.all(
    [...letters].map(async (letter) => {
      const root = `${letter}:\\`;
      try {
        const stat = await fsp.stat(root);
        return stat.isDirectory() ? root : null;
      } catch {
        return null;
      }
    }),
  );
  for (const root of checks) {
    if (!root) continue;
    const label = root.startsWith('C') ? '系统盘' : '数据盘';
    drives.push({ name: root.slice(0, 2), path: root, label });
  }
  return drives.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 读取一个目录
 * @param {string} target
 * @param {{ includeHidden?: boolean }} [opts]
 */
export async function readDir(target, opts = {}) {
  const abs = path.resolve(target);
  if (isBlockedPath(abs)) throw new Error('这个目录不对外开放浏览');

  /** @type {import('node:fs').Dirent[]} */
  const entries = await fsp.readdir(abs, { withFileTypes: true });

  /** @type {DirEntry[]} */
  const dirs = [];
  /** @type {FileEntry[]} */
  const files = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') && !opts.includeHidden) continue;
    if (SKIP_NAMES.has(entry.name.toLowerCase())) continue;
    const full = path.join(abs, entry.name);

    if (entry.isDirectory()) {
      if (isBlockedPath(full)) continue;
      dirs.push({ name: entry.name, path: full });
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) continue;
    try {
      const stat = await fsp.stat(full);
      files.push({ name: entry.name, path: full, size: stat.size, mtime: Math.floor(stat.mtimeMs), ext });
    } catch {
      /* 读不到就跳过 */
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  const parent = path.dirname(abs);
  return {
    path: abs,
    parent: parent === abs ? null : parent,
    dirs: dirs.slice(0, MAX_DIRS),
    files: files.slice(0, MAX_FILES),
    truncated: dirs.length > MAX_DIRS || files.length > MAX_FILES,
    videoBytes: files.reduce((sum, f) => sum + f.size, 0),
  };
}
