// 字节区间流式传输：Range/206、HEAD、ETag 协商、客户端中断即销毁读流
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';

/** @typedef {import('node:http').ServerResponse} ServerResponse */
/** @typedef {import('node:http').IncomingMessage} IncomingMessage */

/**
 * @typedef {object} ServeOptions
 * @property {string} [cacheControl]
 * @property {string} [disposition] 设置后以附件方式下载
 * @property {boolean} [conditional] 是否允许 ETag 协商返回 304（媒体一律关闭）
 */

/**
 * 以 200/206 响应发送文件，自动处理 Range
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @param {string} absPath
 * @param {string} contentType
 * @param {ServeOptions} [opts]
 */
export async function serveFile(req, res, absPath, contentType, opts = {}) {
  /** @type {import('node:fs').Stats} */
  let stat;
  try {
    stat = await fsp.stat(absPath);
  } catch {
    return sendStatus(res, 404, '文件不存在');
  }
  if (!stat.isFile()) return sendStatus(res, 404, '不是文件');

  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const cacheControl = opts.cacheControl ?? 'no-store';

  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'ETag': etag,
    'Last-Modified': lastModified,
    'Cache-Control': cacheControl,
  };
  if (opts.disposition) {
    headers['Content-Disposition'] = `attachment; filename="${asciiName(opts.disposition)}"; filename*=UTF-8''${encodeURIComponent(opts.disposition)}`;
  }

  if (process.env.LOG_MEDIA === '1') {
    console.log(`[media] ${req.method} ${req.url} range=${req.headers.range ?? '-'} inm=${req.headers['if-none-match'] ?? '-'} if-range=${req.headers['if-range'] ?? '-'} size=${stat.size}`);
  }

  // 协商缓存：只在"没有 Range"时才允许 304。
  // 带 Range 的请求若收到 304，浏览器媒体栈会把资源当成空文件直接报 Format error。
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
  const inm = req.headers['if-none-match'];
  if (opts.conditional !== false && !rangeHeader && inm && inm.split(',').some((v) => v.trim() === etag)) {
    res.writeHead(304, { ETag: etag, 'Last-Modified': lastModified, 'Cache-Control': cacheControl });
    return res.end();
  }

  let parsed = rangeHeader ? parseRange(rangeHeader, stat.size) : null;

  // If-Range 不匹配（文件已变）时，按整文件返回，让客户端重新下载
  const ifRange = req.headers['if-range'];
  if (parsed && parsed !== 'unsatisfiable' && typeof ifRange === 'string' && ifRange.trim() && ifRange.trim() !== etag) {
    parsed = null;
  }

  if (parsed === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Accept-Ranges': 'bytes' });
    return res.end();
  }

  if (!parsed) {
    // 无 Range（或无法识别的多段请求）：整文件 200
    res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
    if (req.method === 'HEAD') return res.end();
    return pipe(res, absPath, 0, Math.max(0, stat.size - 1));
  }

  const { start, end } = parsed;
  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${stat.size}`,
    'Content-Length': String(end - start + 1),
  });
  if (req.method === 'HEAD') return res.end();
  return pipe(res, absPath, start, end);
}

/**
 * @param {ServerResponse} res
 * @param {string} absPath
 * @param {number} start
 * @param {number} end 含端点
 * @returns {Promise<void>}
 */
function pipe(res, absPath, start, end) {
  return new Promise((resolve) => {
    const stream = createReadStream(absPath, { start, end });
    let done = false;

    /** @param {boolean} gracefully */
    const finish = (gracefully) => {
      if (done) return;
      done = true;
      stream.destroy();
      if (!gracefully) res.destroy();
      resolve();
    };

    stream.on('error', () => finish(false));
    res.on('close', () => finish(true));
    res.on('error', () => finish(true));
    // 播放器拖动进度条会频繁中断请求，必须立刻释放 fd
    stream.pipe(res);
  });
}

/**
 * 解析单段 Range
 * @param {string} header
 * @param {number} size
 * @returns {{start:number,end:number}|'unsatisfiable'|null} null 表示按整文件响应
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return null;

  if (rawStart === '') {
    // 后缀区间：最后 N 字节
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return 'unsatisfiable';

  let end = rawEnd === '' ? size - 1 : Number(rawEnd);
  if (!Number.isFinite(end)) end = size - 1;
  end = Math.min(end, size - 1);
  if (end < start) return 'unsatisfiable';

  return { start, end };
}

/**
 * @param {ServerResponse} res
 * @param {number} status
 * @param {string} message
 */
export function sendStatus(res, status, message) {
  const body = Buffer.from(message, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Content-Disposition 里 filename= 的 ASCII 兜底
 * @param {string} name
 */
function asciiName(name) {
  return name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
}
