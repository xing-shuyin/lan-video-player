#!/usr/bin/env node
// 局域网视频播放器 —— HTTP 服务入口
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

import { loadConfig, PROJECT_ROOT } from './config.mjs';
import { Library, idForPath } from './library.mjs';
import { ProgressStore } from './progress.mjs';
import { Thumbnails } from './thumbs.mjs';
import { serveFile, sendStatus } from './stream.mjs';
import { toVttText, shiftVtt } from './subtitles.mjs';
import { json, readJson, readBody, mimeFor } from './util.mjs';
import { hasBinary } from './ffmpeg.mjs';
import { Transcoder } from './transcode.mjs';
import { Clips, PendingError } from './clips.mjs';
import { ClipEncoder } from './clipencode.mjs';
import { serveVirtual } from './virtualfile.mjs';
import { Vault } from './vault.mjs';
import { listDrives, readDir } from './fsbrowse.mjs';
import { Bookmarks, BookmarkError } from './bookmarks.mjs';
import { LocalSubs } from './localsubs.mjs';

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

const config = await loadConfig();

// ── 外部依赖检查 ───────────────────────────────────────────────
const haveFfmpeg = await hasBinary('ffmpeg');
const haveFfprobe = await hasBinary('ffprobe');
if (!haveFfmpeg) console.warn('⚠ 未找到 ffmpeg：缩略图与 ASS 字幕转换不可用（把 ffmpeg 加入 PATH 即可）');
if (!haveFfprobe) console.warn('⚠ 未找到 ffprobe：视频时长/分辨率将显示为未知');

// 理论上不会再走到这里（config 会自动回退到 media/），但磁盘没有写权限时仍可能为空
if (!config.roots.length) {
  console.error(`
✗ 没有可用的媒体库目录，且无法创建默认的 media/ 目录。

  请手动指定一个：
      node server/index.mjs --root "D:\\Movies"
`);
  process.exit(1);
}

const vault = new Vault({ dir: config.vaultDir, projectRoot: PROJECT_ROOT });
await vault.init();
console.log(`[vault] 保险箱目录 ${config.vaultDir}（已加隐藏属性）`);

// 保险箱里的视频也是媒体库的一部分：导入完就能在首页看到、直接播
const localsubs = new LocalSubs({ dataDir: config.dataDir, cacheDir: config.cacheDir });
await localsubs.load();
const library = new Library({
  ...config,
  vaultProvider: () => vault.mediaItems(),
  localSubsProvider: (itemId) => localsubs.listFor(itemId),
});
const progress = new ProgressStore(config.dataDir);
const thumbs = new Thumbnails(config.cacheDir, {
  width: config.thumbWidth,
  concurrency: config.thumbConcurrency,
});
thumbs.enabled = haveFfmpeg;

const transcoder = new Transcoder(config.cacheDir);
if (haveFfmpeg) {
  await transcoder.init();
  console.log(`[transcode] ${transcoder.note}`);
} else {
  transcoder.note = '缺少 ffmpeg，转码兜底不可用';
}

// 剪辑：纯指针优先，"参数不一致"的片段才重编码
const encoder = new ClipEncoder({ cacheDir: config.cacheDir, transcoder });
const clips = new Clips({ dataDir: config.dataDir, library, encoder });

/** 保险箱变动后重建索引（去抖，批量导入时只扫一次） */
let rescanTimer = /** @type {NodeJS.Timeout|null} */ (null);
function scheduleRescan() {
  if (rescanTimer) return;
  rescanTimer = setTimeout(() => {
    rescanTimer = null;
    void library.startScan();
  }, 250);
  rescanTimer.unref?.();
}


const bookmarks = new Bookmarks({ dataDir: config.dataDir, cacheDir: config.cacheDir });
await bookmarks.load();
console.log(`[bookmarks] 收藏 ${bookmarks.list().length} 条`);

await progress.load();
await clips.load();
void library.startScan().then(() => {
  // 首次跑起来却一个视频都没有：直接把该放到哪儿告诉用户
  if (library.items.length === 0 && config.usingDefaultMedia) {
    console.log(`\n提示：${config.roots[0]?.path} 里还没有视频。\n      把视频拷进这个文件夹，然后点网页右上角的「重扫」即可。\n`);
  }
});

// ── 路由 ──────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  handle(req, res).catch((err) => {
    console.error('[http] 请求处理异常', req.method, req.url, err);
    if (!res.headersSent) sendStatus(res, 500, '服务器内部错误');
    else res.destroy();
  });
});

// 浏览器会复用空闲连接；服务端先关闭会造成偶发 "Failed to fetch"，
// 因此把 keep-alive 抬到 65s（高于浏览器侧的 60s 空闲阈值）。
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const pathname = safeDecode(url.pathname);
  const method = req.method ?? 'GET';

  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return sendStatus(res, 405, '方法不允许');
  }

  if (pathname === '/api/library') return apiLibrary(req, res);
  if (pathname === '/api/queue' && method === 'GET') return apiQueue(res);
  if (pathname === '/api/clips' && method === 'GET') return json(res, 200, { ok: true, clips: clips.list().map(clipSummary) });
  if (pathname === '/api/clips' && method === 'POST') return apiClipCreate(req, res);
  if (pathname.startsWith('/api/clip/')) return apiClipRoute(req, res, pathname.slice('/api/clip/'.length), method);
  if (pathname === '/api/rescan' && method === 'POST') return apiRescan(res);
  if (pathname === '/api/progress' && method === 'POST') return apiSaveProgress(req, res);
  if (pathname.startsWith('/api/progress/') && method === 'DELETE') {
    progress.remove(pathname.slice('/api/progress/'.length));
    return json(res, 200, { ok: true });
  }
  if (pathname === '/api/bookmarks') {
    if (method === 'GET') return json(res, 200, { ok: true, ...bookmarks.snapshot() });
    if (method === 'POST') return apiBookmarkAdd(req, res);
  }
  if (pathname === '/api/bookmarks/reorder' && method === 'POST') return apiBookmarkReorder(req, res);
  if (pathname === '/api/bookmarks/import' && method === 'POST') return apiBookmarkImport(req, res);
  if (pathname === '/api/bookmarks/preview' && method === 'POST') return apiBookmarkPreview(req, res);
  if (pathname.startsWith('/api/bookmarks/')) {
    const rest = pathname.slice('/api/bookmarks/'.length);
    const slash = rest.indexOf('/');
    const id = safeDecode(slash > 0 ? rest.slice(0, slash) : rest);
    const action = slash > 0 ? rest.slice(slash + 1) : '';
    if (action === 'touch' && method === 'POST') return apiBookmarkTouch(res, id);
    if (action) return sendStatus(res, 404, '未找到');
    if (method === 'PATCH') return apiBookmarkUpdate(req, res, id);
    if (method === 'DELETE') return apiBookmarkDelete(res, id);
    if (method === 'GET') {
      const item = bookmarks.get(id);
      return item ? json(res, 200, { ok: true, item }) : json(res, 404, { ok: false, error: '收藏不存在' });
    }
  }
  if (pathname === '/api/favicon') return apiFavicon(req, res, url);
  if (pathname.startsWith('/api/item/')) {
    const rest = pathname.slice('/api/item/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const id = rest.slice(0, slash);
      const action = rest.slice(slash + 1);
      if (action === 'rename' && method === 'POST') return apiItemRename(req, res, id);
      return sendStatus(res, 404, '未找到');
    }
    if (method === 'DELETE') return apiItemDelete(res, rest);
    return apiItem(res, rest);
  }
  if (pathname.startsWith('/api/subs/') && method === 'PUT') {
    const rest = pathname.slice('/api/subs/'.length);
    const slash = rest.indexOf('/');
    const id = slash > 0 ? rest.slice(0, slash) : '';
    const action = slash > 0 ? rest.slice(slash + 1) : '';
    if (action === 'local') return apiLocalSubPut(req, res, url, id);
    return sendStatus(res, 404, '未找到');
  }
  if (pathname.startsWith('/api/subs/')) return apiSubs(req, res, url, pathname.split('/').slice(3));
  if (pathname === '/api/transcode' && method === 'POST') return apiTranscode(req, res);
  if (pathname.startsWith('/api/transcode/') && method === 'DELETE') {
    transcoder.stop(pathname.slice('/api/transcode/'.length));
    return json(res, 200, { ok: true });
  }
  if (pathname.startsWith('/hls/')) return serveHls(req, res, pathname.slice(5));
  if (pathname.startsWith('/api/vault/media/')) {
    return serveVaultFile(req, res, pathname.slice('/api/vault/media/'.length), false);
  }
  if (pathname.startsWith('/api/vault/file/')) {
    return serveVaultFile(req, res, pathname.slice('/api/vault/file/'.length), true);
  }
  if (pathname === '/api/vault' && method === 'GET') {
    return json(res, 200, { ok: true, ...vault.stats(), items: vault.list() });
  }
  if (pathname === '/api/vault/import' && method === 'POST') return apiVaultImport(req, res);
  if (pathname === '/api/vault/restore' && method === 'POST') return apiVaultRestore(req, res);
  if (pathname === '/api/vault/delete' && method === 'POST') return apiVaultDelete(req, res);
  if (pathname === '/api/vault/watch' && method === 'POST') return apiVaultWatch(req, res);
  if (pathname === '/api/vault/watch' && method === 'DELETE') return apiVaultUnwatch(req, res, url);
  if (pathname === '/api/vault/collect' && method === 'POST') return apiVaultCollect(res);
  if (pathname === '/api/fs/drives') return apiDrives(res);
  if (pathname === '/api/fs/list') return apiFsList(res, url);

  if (pathname === '/api/health') return json(res, 200, { ok: true, ...library.status });

  if (pathname.startsWith('/media/')) return serveMedia(req, res, url, pathname.slice(7));
  if (pathname.startsWith('/thumb/')) return serveThumb(req, res, pathname.slice(7));
  if (pathname.startsWith('/preview/')) return servePreview(req, res, url, pathname.slice(9));

  if (pathname === '/favicon.ico') return serveFile(req, res, path.join(PUBLIC_DIR, 'favicon.svg'), 'image/svg+xml', { cacheControl: 'public, max-age=86400' });

  return serveStatic(req, res, pathname);
}

// ── API ───────────────────────────────────────────────────────

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function apiLibrary(req, res) {
  const items = [...library.items, ...clips.virtualItems()].map((item) => publicItem(item));
  sendJson(req, res, 200, {
    scanning: library.status.scanning,
    progress: { done: library.status.done, total: library.status.total },
    updatedAt: library.status.updatedAt,
    error: library.status.error,
    roots: [
      ...config.roots.map((r) => ({ name: r.name, path: r.path })),
      ...(vault.list().length ? [{ name: '保险箱', path: config.vaultDir }] : []),
      ...(clips.list().length ? [{ name: '剪辑', path: 'clip://' }] : []),
    ],
    transcode: transcoder.capabilities(),
    count: items.length,
    items,
  });
}

/** @param {http.ServerResponse} res */
function apiRescan(res) {
  void library.startScan();
  json(res, 202, { ok: true, scanning: true });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiSaveProgress(req, res) {
  const body = await readJson(req, 8 * 1024);
  const id = typeof body?.id === 'string' ? body.id : '';
  if (!id || !resolveItem(id)) return json(res, 404, { ok: false, error: '未知视频' });
  const entry = progress.set(id, Number(body.position), Number(body.duration));
  return json(res, 200, { ok: true, entry });
}

// ── 网站收藏 ──────────────────────────────────────────────────

/**
 * 统一把「用户输入错」翻译成 400，真正的异常仍然是 500
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {() => Promise<Record<string, unknown>>} run
 */
async function bookmarkAction(res, status, run) {
  try {
    return json(res, status, { ok: true, ...(await run()) });
  } catch (err) {
    if (err instanceof BookmarkError) return json(res, 400, { ok: false, error: err.message });
    // 请求体不是合法 JSON 属于客户端问题，别报成服务器故障
    if (err instanceof SyntaxError) return json(res, 400, { ok: false, error: '请求内容不是合法 JSON' });
    console.error('[bookmarks] 操作失败', err);
    return json(res, 500, { ok: false, error: '收藏操作失败' });
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function apiBookmarkAdd(req, res) {
  return bookmarkAction(res, 201, async () => {
    const body = await readJson(req, 16 * 1024);
    const result = await bookmarks.add(body);
    return { ...result, groups: bookmarks.groups() };
  });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} id
 */
function apiBookmarkUpdate(req, res, id) {
  return bookmarkAction(res, 200, async () => {
    const body = await readJson(req, 16 * 1024);
    const item = await bookmarks.update(id, body);
    return { item, groups: bookmarks.groups() };
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {string} id
 */
function apiBookmarkDelete(res, id) {
  return bookmarkAction(res, 200, async () => {
    const item = await bookmarks.remove(id);
    return { item, groups: bookmarks.groups() };
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {string} id
 */
function apiBookmarkTouch(res, id) {
  return bookmarkAction(res, 200, async () => ({ item: await bookmarks.touch(id) }));
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function apiBookmarkReorder(req, res) {
  return bookmarkAction(res, 200, async () => {
    const body = await readJson(req, 256 * 1024);
    const count = await bookmarks.reorder(Array.isArray(body?.ids) ? body.ids.map(String) : []);
    return { count, items: bookmarks.list() };
  });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function apiBookmarkImport(req, res) {
  return bookmarkAction(res, 200, async () => {
    const body = await readJson(req, 12 * 1024 * 1024);
    const result = await bookmarks.importHTML(typeof body?.html === 'string' ? body.html : '');
    return { ...result, items: bookmarks.list() };
  });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function apiBookmarkPreview(req, res) {
  return bookmarkAction(res, 200, async () => {
    const body = await readJson(req, 8 * 1024);
    return { preview: await bookmarks.preview(String(body?.url ?? '')) };
  });
}

/**
 * 图标走服务端抓取 + 本地缓存：浏览器只认 /api/favicon?url=…，不直接连第三方
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function apiFavicon(req, res, url) {
  const target = url.searchParams.get('url') ?? url.searchParams.get('host') ?? '';
  if (!target) return sendStatus(res, 400, '缺少 url');
  try {
    const icon = await bookmarks.iconFor(target);
    if (!icon) return sendStatus(res, 404, '没有图标');
    res.writeHead(200, {
      'Content-Type': icon.type,
      'Content-Length': String(icon.body.byteLength),
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    return req.method === 'HEAD' ? res.end() : res.end(icon.body);
  } catch (err) {
    if (err instanceof BookmarkError) return sendStatus(res, 400, err.message);
    console.error('[bookmarks] 图标抓取失败', err);
    return sendStatus(res, 502, '图标抓取失败');
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {string} id
 */
function apiItem(res, id) {
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  const { prev, next } = item.source === 'clip' ? { prev: null, next: null } : library.neighbours(id);
  json(res, 200, {
    item: publicItem(item),
    prev: prev ? publicItem(prev, true) : null,
    next: next ? publicItem(next, true) : null,
    transcode: transcoder.capabilities(),
  });
}


// ── 重命名 / 删除 ─────────────────────────────────────────────

/** 删除的文件先进这里，方便手动找回 */
const TRASH_DIR = path.join(PROJECT_ROOT, '.trash');

/**
 * 播放队列：媒体库的规范顺序（播放模式靠它决定"下一个是谁"）
 * @param {http.ServerResponse} res
 */
function apiQueue(res) {
  const items = [...library.items, ...clips.virtualItems()].map((item) => publicItem(item, true));
  return json(res, 200, { ok: true, items });
}

/**
 * @param {unknown} value
 */
function safeBaseName(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\.(mp4|mkv|webm|mov|m4v|avi|ts|m2ts|flv|wmv|mpg|mpeg|rmvb|3gp|vob)$/i, '')
    .replace(/[\/:*?"<>|]/g, ' ')
    .replace(/[ -]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .trim();
}

/** @param {string} file */
async function fileExists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 同一目录里挑一个不冲突的文件名
 * @param {string} dir
 * @param {string} base
 * @param {string} ext
 * @param {string} keep 这个路径本身不算冲突（原地改名）
 */
async function uniquePath(dir, base, ext, keep) {
  let target = path.join(dir, `${base}${ext}`);
  for (let n = 2; n <= 99; n++) {
    if (target.toLowerCase() === keep.toLowerCase()) return target;
    if (!(await fileExists(target))) return target;
    target = path.join(dir, `${base} (${n})${ext}`);
  }
  throw new Error('同名文件太多了，换个名字');
}

/**
 * 视频改名后，把同名的外挂字幕跟着改，否则字幕就配不上了
 * @param {import('./library.mjs').MediaItem} item
 * @param {string} newBase
 */
async function renameSidecars(item, newBase) {
  const oldBase = item.name.replace(/\.[^.]+$/, '');
  for (const sub of item.subs) {
    const name = path.basename(sub.absPath);
    if (!name.toLowerCase().startsWith(oldBase.toLowerCase())) continue;
    const rest = name.slice(oldBase.length);
    if (rest && !/^[.\s_-]/.test(rest)) continue;
    await fsp.rename(sub.absPath, path.join(path.dirname(sub.absPath), `${newBase}${rest}`)).catch(() => {});
  }
}

/**
 * 把条目相关的进度搬到新 ID 名下
 * @param {string} oldId
 * @param {string} newId
 */
function migrateProgress(oldId, newId) {
  const saved = progress.get(oldId);
  if (!saved) return;
  progress.remove(oldId);
  progress.set(newId, saved.position, saved.duration);
}

/**
 * @param {string} src
 * @param {string} name
 */
async function moveToTrash(src, name) {
  await fsp.mkdir(TRASH_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const dest = path.join(TRASH_DIR, `${stamp}-${name}`);
  try {
    await fsp.rename(src, dest);
  } catch {
    await fsp.copyFile(src, dest);
    await fsp.rm(src, { force: true });
  }
  return dest;
}

/**
 * POST /api/item/<id>/rename { title }
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} id
 */
async function apiItemRename(req, res, id) {
  const body = await readJson(req, 8 * 1024);
  const base = safeBaseName(body?.title);
  if (!base) return json(res, 400, { ok: false, error: '名字不能为空' });

  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });

  try {
    if (item.source === 'clip') {
      await clips.update(item.id, { title: base });
      return json(res, 200, { ok: true, id: item.id, title: base });
    }

    if (item.source === 'vault') {
      await vault.rename(id, base);
      await library.startScan();
      return json(res, 200, { ok: true, id, title: base });
    }

    const dir = path.dirname(item.absPath);
    const ext = path.extname(item.name);
    const target = await uniquePath(dir, base, ext, item.absPath);
    if (target.toLowerCase() !== item.absPath.toLowerCase()) {
      await fsp.rename(item.absPath, target);
      await renameSidecars(item, path.basename(target).replace(/\.[^.]+$/, ''));
    }

    const newId = idForPath(target);
    if (newId !== id) {
      migrateProgress(id, newId);
      await thumbs.rename(id, newId);
      await clips.remapItem(id, newId);
      await localsubs.rename(id, newId);
    }
    await library.startScan();
    return json(res, 200, { ok: true, id: newId, title: base });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * DELETE /api/item/<id>
 * @param {http.ServerResponse} res
 * @param {string} id
 */
async function apiItemDelete(res, id) {
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });

  try {
    if (item.source === 'clip') {
      const ok = await clips.remove(id);
      progress.remove(id);
      return json(res, 200, { ok, clips: 0, trashed: false });
    }

    if (item.source === 'vault') {
      await moveToTrash(vault.storedPath(item), item.name);
      await fsp.rm(path.dirname(vault.storedPath(item)), { recursive: true, force: true }).catch(() => {});
      await vault.forget([id]);
    } else {
      await moveToTrash(item.absPath, item.name);
    }

    progress.remove(id);
    await thumbs.forget(id);
    await localsubs.forget(id);
    const touched = await clips.dropItem(id);
    await library.startScan();
    return json(res, 200, { ok: true, clips: touched, trashed: true });
  } catch (err) {
    return json(res, 500, { ok: false, error: errorText(err) });
  }
}

// ── 剪辑 ──────────────────────────────────────────────────────

/**
 * 视频 / 剪辑统一取条目：剪辑是"虚拟视频"，对上层和普通文件没区别
 * @param {string} id
 * @returns {import('./library.mjs').MediaItem|null}
 */
function resolveItem(id) {
  return library.get(id) ?? clips.virtualItem(id);
}

/** @param {unknown} err */
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 剪辑时间轴 → 源视频的某一帧
 * @param {string} clipId
 * @param {number} seconds 整条剪辑上的位置
 */
async function clipFrame(clipId, seconds) {
  const at = await clips.at(clipId, seconds);
  if (!at) return null;
  const item = library.get(at.itemId);
  if (!item) return null;
  return { item, time: Math.max(0, at.time) };
}

/**
 * @param {import('./clips.mjs').ClipProject} clip
 */
function clipSummary(clip) {
  const item = clips.virtualItem(clip.id);
  return {
    id: clip.id,
    title: clip.title,
    count: clip.segments.length,
    duration: item?.duration ?? 0,
    updatedAt: clip.updatedAt,
  };
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiClipCreate(req, res) {
  const body = await readJson(req, 16 * 1024);
  try {
    const clip = await clips.create({ title: body?.title, segments: body?.segments });
    return json(res, 200, { ok: true, clip: clipSummary(clip) });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * /api/clip/<id>            GET 详情 / POST 改名或整组替换 / DELETE 删除
 * /api/clip/<id>/segments   POST 追加一段
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} rest
 * @param {string} method
 */
async function apiClipRoute(req, res, rest, method) {
  const [id, action] = rest.split('/');
  if (!id) return json(res, 400, { ok: false, error: '缺少剪辑 ID' });

  try {
    if (action === 'segments' && method === 'POST') {
      const body = await readJson(req, 16 * 1024);
      const clip = await clips.addSegment(id, {
        itemId: typeof body?.itemId === 'string' ? body.itemId : '',
        start: Number(body?.start),
        end: Number(body?.end),
      });
      return json(res, 200, { ok: true, ...(await clips.detail(clip.id)) });
    }

    if (method === 'GET') {
      const detail = await clips.detail(id);
      if (!detail) return json(res, 404, { ok: false, error: '剪辑不存在' });
      return json(res, 200, { ok: true, ...detail });
    }

    if (method === 'POST') {
      const body = await readJson(req, 64 * 1024);
      await clips.update(id, {
        title: typeof body?.title === 'string' ? body.title : undefined,
        segments: Array.isArray(body?.segments) ? body.segments : undefined,
      });
      const detail = await clips.detail(id);
      return json(res, 200, { ok: true, ...detail });
    }

    if (method === 'DELETE') {
      const removed = await clips.remove(id);
      return json(res, removed ? 200 : 404, { ok: removed });
    }
  } catch (err) {
    return json(res, 409, { ok: false, error: errorText(err) });
  }
  return json(res, 405, { ok: false, error: '方法不允许' });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string[]} parts [id, index]
 */
/**
 * PUT /api/subs/<id>/local?name=<文件名>
 * body 就是字幕原始字节（不走 multipart）
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string} id
 */
async function apiLocalSubPut(req, res, url, id) {
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (item.source === 'clip') return json(res, 400, { ok: false, error: '剪辑不能单独挂字幕' });

  const name = safeDecode(url.searchParams.get('name') ?? '');
  if (!name) return json(res, 400, { ok: false, error: '缺少字幕文件名' });

  try {
    const buf = await readBody(req, 8 * 1024 * 1024);
    const entry = await localsubs.add(id, name, buf);
    // 立即并入当前索引：不用等下一次全量扫描，前端拿到 i 就能马上挂上
    item.subs = [...item.subs.filter((s) => s.source !== 'local'), ...localsubs.listFor(id)];
    const index = item.subs.findIndex((s) => s.key === `local:${entry.id}`);
    return json(res, 200, {
      ok: true,
      i: index,
      sub: { i: index, key: `local:${entry.id}`, label: entry.label, lang: entry.lang },
      subs: item.subs.map((s, i) => ({ i, key: s.key, label: s.label, lang: s.lang })),
    });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * GET /api/subs/<id>/<index>?offset=<秒>
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string[]} parts [id, index]
 */
async function apiSubs(req, res, url, parts) {
  const [id, rawIndex] = parts;
  const item = id ? library.get(id) : null;
  if (!item) return sendStatus(res, 404, '视频不存在');
  const index = Number.parseInt(rawIndex ?? '', 10);
  const sub = Number.isInteger(index) ? item.subs[index] : undefined;
  if (!sub) return sendStatus(res, 404, '字幕不存在');
  if (!haveFfmpeg && (sub.ext === '.ass' || sub.ext === '.ssa')) {
    return sendStatus(res, 503, 'ASS 字幕需要 ffmpeg 转换');
  }

  const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
  // 允许很大的负偏移：转码从第 N 秒开始时，字幕整体要往前推 N 秒
  const offset = Number.isFinite(offsetRaw) ? Math.max(-86_400, Math.min(86_400, offsetRaw)) : 0;

  try {
    const base = await toVttText(sub.absPath, config.cacheDir);
    const body = Buffer.from(shiftVtt(base, offset), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
  } catch (err) {
    console.error('[subs] 转换失败', sub.absPath, err);
    sendStatus(res, 500, `字幕转换失败：${err instanceof Error ? err.message : err}`);
  }
}

// ── 转码 ──────────────────────────────────────────────────────

/**
 * 开启转码会话
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiTranscode(req, res) {
  const body = await readJson(req, 8 * 1024);
  const item = library.get(typeof body?.id === 'string' ? body.id : '');
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (!transcoder.available) return json(res, 503, { ok: false, error: transcoder.note });

  try {
    const session = await transcoder.start(item, {
      start: Number(body?.start) || 0,
      quality: typeof body?.quality === 'string' ? body.quality : 'auto',
      mode: typeof body?.mode === 'string' ? body.mode : undefined,
    });
    console.log(
      `[transcode] ${session.sid} ${item.title} 起点=${session.start}s 方式=${session.mode} 编码器=${session.encoder}`,
    );
    json(res, 200, { ok: true, ...session, duration: item.duration });
  } catch (err) {
    console.error('[transcode] 启动失败', err);
    json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * 提供 HLS 播放列表与分片
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} rest 形如 "<sid>/index.m3u8"
 */
async function serveHls(req, res, rest) {
  const slash = rest.indexOf('/');
  const sid = slash > 0 ? rest.slice(0, slash) : '';
  const name = slash > 0 ? rest.slice(slash + 1) : '';
  const session = transcoder.touch(sid);
  if (!session) return sendStatus(res, 404, '转码会话不存在或已结束');

  const file = transcoder.fileFor(sid, name);
  if (!file) return sendStatus(res, 403, '非法文件名');
  if (session.error) return sendStatus(res, 500, session.error);

  // 播放列表要等 ffmpeg 写出第一个分片才存在，短暂等一下，避免前端一开始就拿到 404
  if (name === 'index.m3u8' && !(await waitForFile(file, 10_000))) {
    return sendStatus(res, 504, session.error ?? '转码超时');
  }

  const isPlaylist = name === 'index.m3u8';
  await serveFile(req, res, file, isPlaylist ? 'application/vnd.apple.mpegurl' : 'video/mp4', {
    cacheControl: isPlaylist ? 'no-store' : 'public, max-age=3600, immutable',
    conditional: false,
  });
}

/**
 * 轮询等待文件出现
 * @param {string} file
 * @param {number} timeout
 */
async function waitForFile(file, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      await fsp.access(file);
      return true;
    } catch {
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 120));
    }
  }
}

// ── 文件保险箱 ────────────────────────────────────────────────

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultImport(req, res) {
  const body = await readJson(req, 256 * 1024);
  const paths = Array.isArray(body?.paths) ? body.paths.filter((/** @type {unknown} */ p) => typeof p === 'string' && p) : [];
  if (!paths.length) return json(res, 400, { ok: false, error: '没有要导入的文件' });
  if (paths.length > 500) return json(res, 400, { ok: false, error: '一次最多导入 500 个文件' });

  const result = await vault.importPaths(paths);
  if (result.ok.length) scheduleRescan();
  console.log(`[vault] 导入 ${result.ok.length} 个，失败 ${result.failed.length} 个`);
  return json(res, 200, { ok: true, imported: result.ok, failed: result.failed });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultRestore(req, res) {
  const body = await readJson(req, 64 * 1024);
  const ids = Array.isArray(body?.ids) ? body.ids.filter((/** @type {unknown} */ id) => typeof id === 'string') : [];
  if (!ids.length) return json(res, 400, { ok: false, error: '没有要还原的文件' });
  const to = typeof body?.to === 'string' && body.to ? body.to : undefined;
  const result = await vault.restore(ids, to);
  if (result.ok.length) scheduleRescan();
  return json(res, 200, { ok: true, restored: result.ok, failed: result.failed });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultDelete(req, res) {
  const body = await readJson(req, 64 * 1024);
  const ids = Array.isArray(body?.ids) ? body.ids.filter((/** @type {unknown} */ id) => typeof id === 'string') : [];
  if (!ids.length) return json(res, 400, { ok: false, error: '没有要删除的文件' });
  const removed = await vault.remove(ids);
  if (removed) scheduleRescan();
  console.log(`[vault] 永久删除 ${removed} 个文件`);
  return json(res, 200, { ok: true, removed });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultWatch(req, res) {
  const body = await readJson(req, 16 * 1024);
  const target = typeof body?.path === 'string' ? body.path : '';
  if (!target) return json(res, 400, { ok: false, error: '缺少目录路径' });
  try {
    const watch = await vault.addWatch(target, { recursive: Boolean(body?.recursive), enabled: body?.enabled !== false });
    return json(res, 200, { ok: true, watch });
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function apiVaultUnwatch(req, res, url) {
  const target = url.searchParams.get('path') ?? '';
  if (!target) return json(res, 400, { ok: false, error: '缺少目录路径' });
  const watch = await vault.removeWatch(target);
  return json(res, 200, { ok: true, watch });
}

/** @param {http.ServerResponse} res */
async function apiVaultCollect(res) {
  const report = await vault.collectWatched(true);
  if (report.some((r) => r.imported > 0)) scheduleRescan();
  return json(res, 200, { ok: true, report, ...vault.stats() });
}

/**
 * 流式播放 / 下载保险箱里的文件
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} id
 * @param {boolean} download
 */
async function serveVaultFile(req, res, id, download) {
  const item = vault.get(id);
  if (!item) return sendStatus(res, 404, '文件不存在');
  const contentType = item.ext === '.mkv' ? 'video/webm' : mimeFor(item.ext);
  await serveFile(req, res, vault.storedPath(item), contentType, {
    cacheControl: 'no-store',
    conditional: false,
    disposition: download ? item.name : undefined,
  });
}

/** @param {http.ServerResponse} res */
async function apiDrives(res) {
  try {
    return json(res, 200, { ok: true, drives: await listDrives() });
  } catch (err) {
    return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function apiFsList(res, url) {
  const target = url.searchParams.get('path') ?? '';
  if (!target) return json(res, 400, { ok: false, error: '缺少 path 参数' });
  try {
    return json(res, 200, { ok: true, ...(await readDir(target)) });
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

// ── 媒体 ──────────────────────────────────────────────────────

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string} id
 */
async function serveMedia(req, res, url, id) {
  const item = resolveItem(id);
  if (!item) return sendStatus(res, 404, '视频不存在');

  if (item.source === 'clip') {
    if (url.searchParams.get('probe') === '1') {
      try {
        const probeLayout = await clips.layout(item.id);
        return json(res, 200, { ok: true, duration: probeLayout.duration, size: probeLayout.size });
      } catch (err) {
        if (err instanceof PendingError) {
          return json(res, 200, { ok: false, pending: true, message: err.message, done: err.done, total: err.total });
        }
        return json(res, 200, { ok: false, error: errorText(err) });
      }
    }
    let layout;
    try {
      layout = await clips.layout(item.id);
    } catch (err) {
      if (err instanceof PendingError) {
        res.writeHead(503, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Retry-After': '2',
          'Cache-Control': 'no-store',
        });
        return res.end(err.message);
      }
      return sendStatus(res, 409, errorText(err));
    }
    const download = url.searchParams.get('dl') === '1';
    return serveVirtual(req, res, layout, 'video/mp4', download ? `${item.title}.mp4` : undefined);
  }

  // MKV 的 MIME 会被浏览器当成"不支持的容器"，用 WebM 声明可让 Chrome/Edge 直接解封装播放
  const contentType = item.ext === '.mkv' ? 'video/webm' : mimeFor(item.ext);
  const download = url.searchParams.get('dl') === '1';
  await serveFile(req, res, item.absPath, contentType, {
    cacheControl: 'no-store',
    // 媒体绝不做 304 协商：Chrome 媒体栈拿到 304 会当成空资源，直接报 Format error
    conditional: false,
    disposition: download ? item.name : undefined,
  });
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} id
 */
async function serveThumb(req, res, id) {
  const item = resolveItem(id);
  if (!item) return sendStatus(res, 404, '视频不存在');
  if (!thumbs.enabled) return sendStatus(res, 404, '缩略图不可用');
  try {
    // 剪辑的封面 = 第一段里的一帧
    const frame = item.source === 'clip' ? await clipFrame(item.id, 0.5) : null;
    if (item.source === 'clip' && !frame) return sendStatus(res, 404, '缩略图生成失败');
    const file = frame ? await thumbs.preview(frame.item, Math.floor(frame.time)) : await thumbs.poster(item);
    await serveFile(req, res, file, 'image/jpeg', { cacheControl: 'public, max-age=604800, immutable' });
  } catch (err) {
    console.warn('[thumb] 生成失败', item.rel, err instanceof Error ? err.message : err);
    sendStatus(res, 404, '缩略图生成失败');
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string} id
 */
async function servePreview(req, res, url, id) {
  const item = resolveItem(id);
  if (!item) return sendStatus(res, 404, '视频不存在');
  if (!thumbs.enabled) return sendStatus(res, 404, '预览不可用');
  const t = Number(url.searchParams.get('t') ?? '0');
  if (!Number.isFinite(t) || t < 0) return sendStatus(res, 400, '时间点无效');
  const widthRaw = Number(url.searchParams.get('w') ?? '320');
  const width = Number.isFinite(widthRaw) ? Math.max(320, Math.min(3840, Math.round(widthRaw))) : 320;
  const download = url.searchParams.get('dl') === '1';
  try {
    // 剪辑的预览帧：先把整条剪辑的时间轴换算回源视频的秒数
    const frame = item.source === 'clip' ? await clipFrame(item.id, t) : null;
    if (item.source === 'clip' && !frame) return sendStatus(res, 404, '预览生成失败');
    const file = frame
      ? await thumbs.preview(frame.item, Math.floor(frame.time), width)
      : await thumbs.preview(item, Math.min(t, Math.max(0, item.duration - 0.2)), width);
    const name = download ? `${safeBaseName(item.title)} ${Math.round(t)}s.jpg` : undefined;
    await serveFile(req, res, file, 'image/jpeg', {
      cacheControl: download ? 'no-store' : 'public, max-age=604800, immutable',
      disposition: name,
    });
  } catch {
    sendStatus(res, 404, '预览生成失败');
  }
}

// ── 静态资源 ──────────────────────────────────────────────────

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} pathname
 */
async function serveStatic(req, res, pathname) {
  let rel = pathname.replace(/^\/+/, '');
  if (rel === '' || rel === 'index.html') rel = 'index.html';
  else if (rel === 'watch' || rel.startsWith('watch/')) rel = 'watch.html'; // /watch/:id 走前端路由
  else if (rel === 'vault' || rel.startsWith('vault/')) rel = 'vault.html';
  else if (rel === 'bookmarks' || rel.startsWith('bookmarks/')) rel = 'bookmarks.html';

  const abs = path.resolve(PUBLIC_DIR, rel);
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) {
    return sendStatus(res, 403, '禁止访问');
  }
  const ext = path.extname(abs).toLowerCase();
  // 一律走协商缓存：本地服务 304 几乎零成本，又能保证改完样式刷新即生效
  const cacheControl = 'no-cache';
  try {
    await serveFile(req, res, abs, mimeFor(ext), { cacheControl });
  } catch {
    sendStatus(res, 404, '未找到');
  }
}

// ── 序列化 ────────────────────────────────────────────────────

/** 浏览器普遍能解的编码 / 容器（用于前端判断要不要转码） */
const NATIVE_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const NATIVE_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const NATIVE_CONTAINER = new Set(['.mp4', '.m4v', '.webm', '.mov', '.mkv', '.ts', '.m2ts']);

/**
 * @param {import('./library.mjs').MediaItem} item
 * @param {boolean} [slim] 用于上一集/下一集的精简结构
 */
function publicItem(item, slim = false) {
  const p = progress.get(item.id);
  /** @type {Record<string, unknown>} */
  const base = {
    id: item.id,
    title: item.title,
    year: item.year,
    season: item.season,
    episode: item.episode,
    folder: item.folder,
    duration: item.duration,
    progress: p ? { position: p.position, duration: p.duration, finished: p.finished, updatedAt: p.updatedAt } : null,
  };
  if (slim) return base;

  return {
    ...base,
    rel: item.rel,
    root: item.root,
    folder: item.folder,
    name: item.name,
    ext: item.ext,
    size: item.size,
    mtime: item.mtime,
    width: item.width,
    height: item.height,
    vcodec: item.vcodec,
    acodec: item.acodec,
    playback: item.playback,
    source: item.source,
    // 前端用它决定：直接播 / 只转音频 / 完整转码
    native: {
      container: NATIVE_CONTAINER.has(item.ext.toLowerCase()),
      video: NATIVE_VIDEO.has(item.vcodec.toLowerCase()),
      audio: !item.acodec || NATIVE_AUDIO.has(item.acodec.toLowerCase()),
    },
    subs: item.subs.map((s, i) => ({ i, key: s.key, label: s.label, lang: s.lang })),
  };
}

/**
 * JSON 响应；体积较大的响应自动 gzip
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} data
 */
function sendJson(req, res, status, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  if (acceptsGzip && body.byteLength > 2048) {
    const gz = gzipSync(body, { level: 4 });
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': String(gz.byteLength),
      'Vary': 'Accept-Encoding',
      'Cache-Control': 'no-store',
    });
    return res.end(gz);
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * @param {string} value
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// ── 启动 ──────────────────────────────────────────────────────

const port = await listenWithFallback(config.port, config.host);
printBanner(port);

if (config.rescanMinutes > 0) {
  const timer = setInterval(async () => {
    if (library.status.scanning) return;
    const before = library.items.length;
    await library.startScan();
    if (library.items.length !== before) {
      console.log(`[library] 自动重扫：${before} → ${library.items.length}`);
    }
  }, config.rescanMinutes * 60_000);
  timer.unref();
}

/**
 * @param {number} start
 * @param {string} host
 */
async function listenWithFallback(start, host) {
  for (let offset = 0; offset < 20; offset++) {
    const candidate = start + offset;
    const ok = await new Promise((resolve, reject) => {
      /** @param {NodeJS.ErrnoException} err */
      const onError = (err) => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') resolve(false);
        else reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, host);
    });
    if (ok) {
      if (offset > 0) console.log(`端口 ${start} 被占用，已改用 ${candidate}`);
      return candidate;
    }
  }
  throw new Error(`端口 ${start}~${start + 19} 全部被占用`);
}

/**
 * @param {number} port
 */
function printBanner(port) {
  const lan = lanAddresses();
  const lines = [
    '',
    '  ▶ 局域网视频播放器已启动',
    '',
    `    本机      http://127.0.0.1:${port}`,
    ...lan.map((a) => `    局域网    http://${a.address}:${port}   (${a.name})`),
    '',
    `    媒体库    ${config.roots[0] ? config.roots[0].path : '（无）'}${config.roots[0] && config.roots[0].name !== path.basename(config.roots[0].path) ? `   (${config.roots[0].name})` : ''}`,
    ...config.roots.slice(1).map((r) => `              ${r.path}   (${r.name})`),
    `    缓存目录  ${path.relative(PROJECT_ROOT, config.cacheDir) || '.'}`,
    `    保险箱    ${path.relative(PROJECT_ROOT, config.vaultDir) || '.'}`,
    `    配置文件  ${config.configPath ? path.relative(PROJECT_ROOT, config.configPath) : '（未使用，默认 media/）'}`,
    '',
    '    手机 / 电视 / 平板连同一个 Wi-Fi，用浏览器打开上面的局域网地址即可。',
    '    按 Ctrl+C 退出。',
    '',
  ];
  console.log(lines.join('\n'));
}

function lanAddresses() {
  /** @type {Array<{ name: string, address: string }>} */
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push({ name, address: addr.address });
    }
  }
  return out;
}

// ── 退出前落盘 ────────────────────────────────────────────────
let shuttingDown = false;
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n正在保存播放进度…');
    server.close();
    transcoder.shutdown();
    encoder.shutdown();
    vault.shutdown();
    void clips.flush();
    progress.flush().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
