// 在线片源的 HTTP 层：搜索 / 索引任务 / 直链解析 / HLS 中转
//
// 单独成文件是因为这块和本地媒体库没有耦合：它只依赖 server/njav.mjs 与一个索引实例。
// 路由在 index.mjs 里挂，逻辑在这里，便于以后换源。
import { execFile } from 'node:child_process';

import { json } from './util.mjs';
import { sendStatus } from './stream.mjs';
import { crawlSource, resolveStream, sourceLabel } from './njav.mjs';

/** 中转只放行 surrit，避免变成开放代理 */
const ALLOWED_SOURCE = /^https:\/\/surrit\.com\//;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://njavtv.com/';

/** @typedef {import('./njav.mjs').NjavIndex} NjavIndex */
/** @typedef {import('./njav.mjs').ResolvedStream} ResolvedStream */

/**
 * @param {string} url
 * @param {number} [timeoutSec]
 * @returns {Promise<Buffer>}
 */
function curlBuffer(url, timeoutSec = 60) {
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      [
        '-L', '-sS', '--compressed',
        '--max-time', String(timeoutSec),
        '-A', UA,
        '-H', `Referer: ${REFERER}`,
        '-H', 'Origin: https://njavtv.com',
        url,
      ],
      { maxBuffer: 48 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout) => {
        if (err) {
          reject(new Error(`上游取流失败: ${err.message}`));
          return;
        }
        resolve(/** @type {Buffer} */ (stdout));
      },
    );
  });
}

/**
 * 把 m3u8 里的分片地址改写成走本服务的 /njav/hls
 * @param {string} text
 * @param {string} baseUrl
 * @returns {string}
 */
function rewritePlaylist(text, baseUrl) {
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return line;
      let abs;
      try {
        abs = new URL(t, baseUrl).toString();
      } catch {
        return line;
      }
      if (!ALLOWED_SOURCE.test(abs)) return line;
      return `/njav/hls?u=${encodeURIComponent(abs)}`;
    })
    .join('\n');
}

/**
 * @param {NjavIndex} index
 * @returns {{ status: Function, search: Function, stream: Function, indexStart: Function, job: Function, hls: Function }}
 */
export function createNjavApi(index) {
  /** 直链解析缓存：同一个番号 10 分钟内不重复抓详情页 */
  /** @type {Map<string, { at: number, value: ResolvedStream }>} */
  const streamCache = new Map();
  const STREAM_TTL = 10 * 60_000;

  /** 同一时刻只允许一个抓取任务，进度用轮询查 */
  /** @type {null | { running: boolean, source: string, label: string, page: number, total: number, added: number, count: number, error: string, startedAt: string, finishedAt: string }} */
  let job = null;

  /** @param {import('node:http').ServerResponse} res */
  function status(res) {
    return json(res, 200, { ok: true, ...index.stats(), sources: index.sourceList(), file: index.file });
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  async function search(res, url) {
    const q = (url.searchParams.get('q') ?? '').trim();
    const sourceParam = (url.searchParams.get('source') ?? '').trim();
    const modeArg = url.searchParams.get('mode') ?? 'auto';
    const limit = clamp(Number.parseInt(url.searchParams.get('limit') ?? '40', 10) || 40, 1, 200);
    const pages = clamp(Number.parseInt(url.searchParams.get('pages') ?? '2', 10) || 2, 1, 6);
    const chineseOnly = url.searchParams.get('chinese') === '1';

    // 直接指定一个列表页（分类 / 频道）：只走实时，不碰索引
    if (sourceParam) {
      if (!/^https?:\/\//.test(sourceParam)) return sendStatus(res, 400, 'source 必须是 http(s) 地址');
      return crawlInto(res, sourceParam, { label: q, pages, limit, chineseOnly });
    }

    const mode = modeArg === 'auto' ? (index.size > 0 ? 'index' : 'live') : modeArg;

    if (mode === 'index') {
      const items = index.search(q, { limit, chineseOnly });
      return json(res, 200, { ok: true, mode, query: q, total: index.size, count: items.length, items });
    }

    if (mode !== 'live') return sendStatus(res, 400, 'mode 只能是 index / live / auto');
    if (!q) return json(res, 200, { ok: true, mode, query: q, count: 0, items: [] });

    return crawlInto(res, `https://njavtv.com/cn/search/${encodeURIComponent(q)}`, { label: q, pages, limit, chineseOnly });
  }

  /**
   * 现抓一个列表页并返回（实时模式 / 快捷分类都走这里）
   * @param {import('node:http').ServerResponse} res
   * @param {string} source
   * @param {{ label: string, pages: number, limit: number, chineseOnly: boolean }} opts
   */
  async function crawlInto(res, source, opts) {
    try {
      const result = await crawlSource(source, { maxPages: opts.pages, concurrency: 2, delayMs: 250 });
      const items = opts.chineseOnly ? result.items.filter((it) => it.chineseSubtitle) : result.items;
      return json(res, 200, {
        ok: true,
        mode: 'live',
        query: opts.label,
        source,
        count: items.length,
        lastPage: result.lastPage,
        items: items.slice(0, opts.limit),
      });
    } catch (err) {
      return json(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 番号 / 详情页 → 直链（带 10 分钟缓存）
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  async function stream(res, url) {
    const code = (url.searchParams.get('code') ?? '').trim();
    if (!code) return sendStatus(res, 400, '缺少 code');

    const cached = streamCache.get(code);
    if (cached && Date.now() - cached.at < STREAM_TTL) {
      return json(res, 200, { ok: true, cached: true, ...cached.value });
    }

    try {
      const value = await resolveStream(code);
      streamCache.set(code, { at: Date.now(), value });
      // 每次写入顺手清掉过期项，避免无界增长
      if (streamCache.size > 400) {
        const now = Date.now();
        for (const [k, v] of streamCache) if (now - v.at > STREAM_TTL) streamCache.delete(k);
      }
      return json(res, 200, { ok: true, cached: false, ...value });
    } catch (err) {
      return json(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function indexStart(req, res) {
    if (job?.running) return json(res, 409, { ok: false, error: '已有抓取任务在跑', job });

    /** @type {any} */
    let body;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return sendStatus(res, 400, '请求体必须是 JSON');
    }

    const source = typeof body?.source === 'string' ? body.source.trim() : '';
    if (!/^https?:\/\//.test(source)) return sendStatus(res, 400, '需要一个 http(s) 来源地址');

    const all = body?.all === true;
    const pages = clamp(Number.parseInt(String(body?.pages ?? 0), 10) || 0, 0, all ? 0 : 400);
    const resume = body?.resume === true;
    const prev = index.data.sources[source];
    const startPage = resume && prev ? prev.crawledPage + 1 : 1;

    job = {
      running: true,
      source,
      label: sourceLabel(source),
      page: startPage - 1,
      total: prev?.lastPage ?? 0,
      added: 0,
      count: index.size,
      error: '',
      startedAt: new Date().toISOString(),
      finishedAt: '',
    };

    const running = /** @type {NonNullable<typeof job>} */ (job);
    void (async () => {
      try {
        const result = await crawlSource(source, {
          startPage,
          // pages=0 且不是 all：按「抓到最后一页」处理（前端默认走 all 更直观）
          maxPages: all || pages === 0 ? undefined : pages,
          concurrency: 3,
          delayMs: 250,
          onPage: ({ page, total }) => {
            running.page = page;
            if (total) running.total = total;
          },
        });
        running.added = index.upsert(result.items, source);
        const contributed = Object.values(index.data.items).filter((it) => it.sources.includes(source)).length;
        index.recordSource(source, {
          lastPage: result.lastPage,
          crawledPage: startPage + result.pages - 1,
          count: contributed,
        });
        await index.save();
        running.count = index.size;
      } catch (err) {
        running.error = err instanceof Error ? err.message : String(err);
      } finally {
        running.running = false;
        running.finishedAt = new Date().toISOString();
      }
    })();

    return json(res, 202, { ok: true, job });
  }

  /** @param {import('node:http').ServerResponse} res */
  function jobStatus(res) {
    return json(res, 200, { ok: true, job });
  }

  /**
   * HLS 中转：surrit 只认站点的 Referer，浏览器改不了，所以由服务端代取。
   * m3u8 里的分片地址会被改写成继续走这里，客户端全程只跟我们说话。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  async function hls(req, res, url) {
    const target = url.searchParams.get('u') ?? '';
    if (!ALLOWED_SOURCE.test(target)) return sendStatus(res, 403, '只允许 surrit.com');

    let buf;
    try {
      buf = await curlBuffer(target);
    } catch (err) {
      return sendStatus(res, 502, err instanceof Error ? err.message : '上游取流失败');
    }

    // m3u8 是文本、要改写；分片（.jpeg 后缀但内容是 mpeg-ts）直接透传
    const head = buf.subarray(0, Math.min(64, buf.length)).toString('utf8');
    if (head.startsWith('#EXTM3U')) {
      const text = rewritePlaylist(buf.toString('utf8'), target);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
      });
      return res.end(req.method === 'HEAD' ? undefined : text);
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Content-Length': buf.length,
      // UUID 内的分片内容不会变，可长期缓存；但响应是鉴权的，只能私有缓存
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    return res.end(req.method === 'HEAD' ? undefined : buf);
  }

  return { status, search, stream, indexStart, job: jobStatus, hls };
}

/**
 * @param {number} n
 * @param {number} min
 * @param {number} max
 */
function clamp(n, min, max) {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}
