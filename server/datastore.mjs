// 版本化 JSON 存储：原子写入、损坏备份、顺序迁移
//
// 所有 .data/*.json 都走这里，避免每个 store 各写一套「读文件 → 判版本 → 写临时文件 → rename」。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

/** 同一文件的写入排队：Windows 上并发 rename 到同一目标会 EPERM */
/** @type {Map<string, Promise<unknown>>} */
const writeQueues = new Map();

/**
 * @param {string} file
 * @param {unknown} data
 */
async function doWrite(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 1), 'utf8');
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 原子写：同目录临时文件 + rename；同一文件的并发调用自动串行化。
 * @param {string} file
 * @param {unknown} data
 */
export function writeJsonAtomic(file, data) {
  const prev = writeQueues.get(file) ?? Promise.resolve();
  const run = prev.then(() => doWrite(file, data));
  const guard = run.catch(() => {});
  writeQueues.set(file, guard);
  void guard.then(() => {
    if (writeQueues.get(file) === guard) writeQueues.delete(file);
  });
  return run;
}

/**
 * 把可疑文件复制一份再继续，绝不覆盖用户数据。
 * @param {string} file
 * @param {string} reason
 * @returns {Promise<string|null>}
 */
export async function backupFile(file, reason) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${file}.bak-${reason}-${stamp}`;
  try {
    await fsp.copyFile(file, target);
    console.warn(`[data] 已备份 ${path.basename(file)} → ${path.basename(target)}`);
    return target;
  } catch {
    return null;
  }
}

/**
 * 读取带 `_v` 版本号的 JSON，并按需迁移到目标版本。
 *
 * @template T
 * @param {string} file
 * @param {object} opts
 * @param {number} opts.version 目标版本
 * @param {() => T} opts.empty 文件不存在时的空数据
 * @param {(data: any, from: number) => T} [opts.migrate] 从旧版本升级；返回目标结构（不必写 _v）
 * @param {(data: any) => boolean} [opts.validate] 结构自检，失败按损坏处理
 * @returns {Promise<{ data: T, changed: boolean, existed: boolean, corrupted: boolean }>}
 */
export async function readVersioned(file, { version, empty, migrate, validate }) {
  /** @type {string} */
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return { data: empty(), changed: false, existed: false, corrupted: false };
    }
    throw err;
  }

  /** @type {any} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    await backupFile(file, 'corrupt');
    return { data: empty(), changed: true, existed: true, corrupted: true };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (validate && !validate(parsed))) {
    await backupFile(file, 'invalid');
    return { data: empty(), changed: true, existed: true, corrupted: true };
  }

  const from = Number.isInteger(parsed._v) ? parsed._v : 1;
  if (from === version) return { data: /** @type {T} */ (parsed), changed: false, existed: true, corrupted: false };

  if (from > version) {
    // 旧程序读到新数据：不要猜测，备份后以空库启动，避免写回时把新字段抹掉。
    console.error(`[data] ${path.basename(file)} 版本 ${from} 高于支持的 ${version}，已备份并忽略`);
    await backupFile(file, `future-v${from}`);
    return { data: empty(), changed: true, existed: true, corrupted: true };
  }

  const migrated = migrate ? migrate(parsed, from) : parsed;
  return {
    data: /** @type {T} */ ({ ...migrated, _v: version }),
    changed: true,
    existed: true,
    corrupted: false,
  };
}
