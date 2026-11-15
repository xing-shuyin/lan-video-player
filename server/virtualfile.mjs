// 虚拟文件的 HTTP 层：把"虚拟偏移"翻译成若干原文件的 Range 读，串成一条流
//
// 播放器发什么 Range 都能答，因为它看到的就是一个普通的、字节连续的文件。
import { createReadStream } from 'node:fs';
import { parseRange } from './stream.mjs';

/**
 * @typedef {import('node:http').IncomingMessage} Request
 * @typedef {import('node:http').ServerResponse} Response
 *
 * @typedef {object} VirtualLayout
 * @property {Buffer} head
 * @property {number} size
 * @property {number} duration
 * @property {Array<{vStart:number, len:number, path:string, srcStart:number}>} mappings
 */

/**
 * @param {Request} req
 * @param {Response} res
 * @param {VirtualLayout} layout
 * @param {string} contentType
 * @param {string} [disposition]
 */
export async function serveVirtual(req, res, layout, contentType, disposition) {
  const size = layout.size;
  const etag = `"virt-${size.toString(16)}-${Math.round(layout.duration * 1000).toString(16)}"`;
  /** @type {Record<string, string>} */
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'ETag': etag,
    'Cache-Control': 'no-store',
  };
  if (disposition) {
    headers['Content-Disposition'] = `attachment; filename="${asciiName(disposition)}"; filename*=UTF-8''${encodeURIComponent(disposition)}`;
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
  const parsed = rangeHeader ? parseRange(rangeHeader, size) : null;

  if (parsed === 'unsatisfiable') {
    res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' });
    return res.end();
  }

  if (!parsed) {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) });
    if (req.method === 'HEAD') return res.end();
    await pipeVirtual(res, layout, 0, size - 1);
    return;
  }

  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${parsed.start}-${parsed.end}/${size}`,
    'Content-Length': String(parsed.end - parsed.start + 1),
  });
  if (req.method === 'HEAD') return res.end();
  await pipeVirtual(res, layout, parsed.start, parsed.end);
}

/**
 * @param {Response} res
 * @param {VirtualLayout} layout
 * @param {number} start
 * @param {number} end 含端点
 */
async function pipeVirtual(res, layout, start, end) {
  const head = layout.head;
  if (start < head.length) {
    const slice = head.subarray(start, Math.min(end + 1, head.length));
    if (!res.write(slice)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
    if (res.destroyed) return;
  }

  const from = Math.max(start, head.length);
  if (from > end) return res.end();

  const mappings = layout.mappings;
  for (let i = firstCovering(mappings, from); i < mappings.length; i++) {
    const m = mappings[i];
    if (m.vStart > end) break;
    const s = Math.max(from, m.vStart);
    const e = Math.min(end, m.vStart + m.len - 1);
    if (e < s) continue;
    const ok = await pipeRange(res, m.path, m.srcStart + (s - m.vStart), e - s + 1);
    if (!ok) return;
  }
  if (!res.writableEnded) res.end();
}

/**
 * 二分找到第一个覆盖 offset 的映射
 * @param {VirtualLayout['mappings']} mappings
 * @param {number} offset
 */
function firstCovering(mappings, offset) {
  let lo = 0;
  let hi = mappings.length - 1;
  let best = mappings.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (mappings[mid].vStart + mappings[mid].len > offset) {
      best = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

/**
 * @param {Response} res
 * @param {string} file
 * @param {number} start
 * @param {number} len
 * @returns {Promise<boolean>} false = 客户端已经断开
 */
function pipeRange(res, file, start, len) {
  return new Promise((resolve) => {
    const stream = createReadStream(file, { start, end: start + len - 1 });
    let done = false;
    const onClose = () => finish(false);
    /** @param {boolean} ok */
    const finish = (ok) => {
      if (done) return;
      done = true;
      res.off('close', onClose);
      stream.destroy();
      resolve(ok);
    };
    stream.on('error', () => {
      // 源文件被删/被移动：直接断流，别让客户端一直等
      finish(false);
      if (!res.writableEnded) res.destroy();
    });
    stream.on('end', () => finish(true));
    res.once('close', onClose);
    stream.pipe(res, { end: false });
  });
}

/**
 * @param {Response} res
 * @param {string} event
 */
function once(res, event) {
  return new Promise((resolve) => res.once(event, resolve));
}

/**
 * @param {string} name
 */
function asciiName(name) {
  return name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
}
