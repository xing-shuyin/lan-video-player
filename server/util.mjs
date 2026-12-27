// 通用工具：JSON 响应、请求体读取、并发池、MIME 表
import { createHash } from 'node:crypto';
import path from 'node:path';
import fsp from 'node:fs/promises';

/** @typedef {import('node:http').ServerResponse} ServerResponse */
/** @typedef {import('node:http').IncomingMessage} IncomingMessage */

/**
 * @param {string} value
 * @returns {string}
 */
export function sha1(value) {
  return createHash('sha1').update(value).digest('hex');
}

/**
 * 发送 JSON 响应
 * @param {ServerResponse} res
 * @param {number} status
 * @param {unknown} data
 * @param {Record<string, string>} [headers]
 */
export function json(res, status, data, headers = {}) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * 读取请求体（带大小上限，防止内存被撑爆）
 * @param {IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Buffer>}
 */
export async function readBody(req, limit = 64 * 1024) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = /** @type {Buffer} */ (chunk);
    size += buf.byteLength;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * 读取并解析 JSON 请求体
 * @param {IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<any>}
 */
export async function readJson(req, limit = 64 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.byteLength) return {};
  return JSON.parse(buf.toString('utf8'));
}

/**
 * 计数信号量式的并发池。run() 内同时执行的任务数不会超过 limit。
 * 槽位在 #release 时直接移交给等待者，因此计数恒等于「已占用槽位」。
 */
export class Pool {
  /** @type {number} */
  #limit;
  /** @type {number} */
  #active = 0;
  /** @type {Array<() => void>} */
  #waiters = [];

  /** @param {number} limit */
  constructor(limit) {
    this.#limit = Math.max(1, Math.floor(limit) || 1);
  }

  /** @returns {Promise<void>} */
  async #acquire() {
    if (this.#active < this.#limit) {
      this.#active++;
      return;
    }
    await new Promise((resolve) => this.#waiters.push(() => resolve(undefined)));
    // 槽位由 #release 移交，此处不再自增
  }

  #release() {
    const next = this.#waiters.shift();
    if (next) next();
    else this.#active--;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async run(fn) {
    await this.#acquire();
    try {
      return await fn();
    } finally {
      this.#release();
    }
  }
}

/** @param {number} n @param {number} min @param {number} max */
export function clamp(n, min, max) {
  return n < min ? min : n > max ? max : n;
}

/** @param {string} file */
export async function fileExists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 同一目录里挑一个不冲突的文件名（改名、上传、移动共用）
 * @param {string} dir
 * @param {string} base
 * @param {string} ext
 * @param {string} [keep] 这个路径本身不算冲突（原地改名）
 */
export async function uniquePath(dir, base, ext, keep = '') {
  let target = path.join(dir, `${base}${ext}`);
  for (let n = 2; n <= 99; n++) {
    if (target.toLowerCase() === keep.toLowerCase()) return target;
    if (!(await fileExists(target))) return target;
    target = path.join(dir, `${base} (${n})${ext}`);
  }
  throw new Error('同名文件太多了，换个名字');
}

/** 视频/字幕/静态资源 MIME 映射 */
export const MIME = /** @type {Record<string, string>} */ ({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.vtt': 'text/vtt; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
});

/**
 * @param {string} ext 小写扩展名（含点）
 * @returns {string}
 */
export function mimeFor(ext) {
  return MIME[ext] ?? 'application/octet-stream';
}
