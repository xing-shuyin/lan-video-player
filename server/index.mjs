#!/usr/bin/env node
// 局域网视频播放器 —— HTTP 服务入口
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createWriteStream, rmSync } from 'node:fs';
import { once } from 'node:events';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { loadConfig, PROJECT_ROOT } from './config.mjs';
import { Library, idForPath, VIDEO_EXTS } from './library.mjs';
import { Identity } from './identity.mjs';
import { Relocator } from './relocate.mjs';
import { ProgressStore, normalizeProfileId } from './progress.mjs';
import { Profiles } from './profiles.mjs';
import { Thumbnails } from './thumbs.mjs';
import { serveFile, sendStatus } from './stream.mjs';
import { toVttText, shiftVtt, sliceVtt, sortVtt, extractEmbeddedVtt, languageLabel } from './subtitles.mjs';
import { json, readJson, readBody, mimeFor, uniquePath } from './util.mjs';
import { hasBinary } from './ffmpeg.mjs';
import { Transcoder, normalizeParams } from './transcode.mjs';
import { Renditions, keyFor } from './rendition.mjs';
import { Clips, PendingError } from './clips.mjs';
import { ClipEncoder } from './clipencode.mjs';
import { serveVirtual } from './virtualfile.mjs';
import { Vault } from './vault.mjs';
import { Links } from './links.mjs';
import { listDrives, readDir } from './fsbrowse.mjs';
import { Bookmarks, BookmarkError } from './bookmarks.mjs';
import { Tags, TagsError } from './tags.mjs';
import { LocalSubs } from './localsubs.mjs';
import { Auth } from './auth.mjs';
import { qrSvg } from './qr.mjs';
import { writeJsonAtomic } from './datastore.mjs';
import { loadTls, describeCert } from './tls.mjs';
import { needsAuth } from './gate.mjs';

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
/** 删除的文件先进这里，方便手动找回（原位添加的文件不会被移到这里） */
const TRASH_DIR = path.join(PROJECT_ROOT, '.trash');

const config = await loadConfig();

// ── 单实例锁 ──────────────────────────────────────────────────
// listenWithFallback 在端口被占时会悄悄顺延到 8081/8082 继续跑，多开几份也不报错；
// 但每份实例都各自扫描媒体库、自动收纳同一个 Downloads 目录、整体覆写同一份
// vault/manifest.json——后写的那份会把前一份的条目覆盖掉（文件搬进保险箱却查不到就是这么来的）。
// 所以在做任何有副作用的事之前，先抢到 .data/server.lock。
const instanceLock = await acquireInstanceLock(config.dataDir);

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

const links = new Links({
  dataDir: config.dataDir,
  roots: config.roots,
  protectedDirs: [config.vaultDir, config.dataDir, config.cacheDir, TRASH_DIR],
});
await links.load();

const vault = new Vault({
  dir: config.vaultDir,
  projectRoot: PROJECT_ROOT,
  skipProvider: (absPath) => links.has(absPath),
  storeProvider: () => links.storeToVault,
  linkFiles: (paths) => links.add(paths),
  onCollected: () => scheduleRescan(),
});
await vault.init();
console.log(`[vault] 保险箱目录 ${config.vaultDir}（已加隐藏属性）`);

const auth = new Auth(config.dataDir);
await auth.load();

/**
 * 开放模式（没设访问密码）所有人都算管理员：保险箱、导入、删除都不需要额外解锁。
 * 设了访问密码后，才用 cookie / 令牌判定；密码丢失时管理令牌仍可登录。
 * @param {http.IncomingMessage} req
 * @param {URL} [url]
 */
function isAdmin(req, url) {
  return !auth.hasPin() || auth.verify(req, url);
}

// 保险箱里的视频也是媒体库的一部分：导入完就能在首页看到、直接播
const localsubs = new LocalSubs({ dataDir: config.dataDir, cacheDir: config.cacheDir });
await localsubs.load();
// 身份登记表：文件被搬到别处（包括在资源管理器里搬）后，靠指纹把旧 id 认回来
const identity = new Identity({ dataDir: config.dataDir });
await identity.load();
/** @type {Relocator|null} */
let relocator = null;
const library = new Library({
  ...config,
  vaultProvider: () => vault.mediaItems(),
  linksProvider: () => links.list(),
  localSubsProvider: (itemId) => localsubs.listFor(itemId),
  embeddedSubs: haveFfmpeg,
  identity,
  onRelink: async (pairs) => {
    // 扫描里认回旧 id 的条目，关联数据全部迁到新 id 名下（与「移动」走同一条链）
    for (const pair of pairs) {
      const item = library.get(pair.newId);
      if (!item) continue;
      await relocator?.remapIdentity({ ...item, id: pair.oldId, absPath: pair.oldPath }, pair.newId, pair.newPath);
    }
  },
});
const progress = new ProgressStore(config.dataDir);
const profiles = new Profiles(config.dataDir);
const thumbs = new Thumbnails(config.cacheDir, {
  width: config.thumbWidth,
  concurrency: config.thumbConcurrency,
});
thumbs.enabled = haveFfmpeg;

// 转码结果缓存：转过一次的片，下次直接播这个 MP4
const renditions = new Renditions({ cacheDir: config.cacheDir, maxBytes: config.renditionGB * 1024 ** 3 });
const cachedCount = await renditions.init();
if (cachedCount) {
  const { bytes } = renditions.stats();
  console.log(`[rendition] 已缓存 ${cachedCount} 个转码成果（${(bytes / 1024 ** 3).toFixed(1)} GB / 上限 ${config.renditionGB ? `${config.renditionGB} GB` : '不限'}）`);
}

const transcoder = new Transcoder(config.cacheDir, { renditions });
if (haveFfmpeg) {
  await transcoder.init();
  console.log(`[transcode] ${transcoder.note}`);
} else {
  transcoder.note = '缺少 ffmpeg，转码兜底不可用';
}

// 剪辑：纯指针优先，"参数不一致"的片段才重编码
const encoder = new ClipEncoder({ cacheDir: config.cacheDir, transcoder });
const clips = new Clips({ dataDir: config.dataDir, library, encoder });

// 时间点标签：全局标签字典 + 每条视频上的时间点标记
const tags = new Tags({ dataDir: config.dataDir });

// 搬家 / 改名 / 换片都走这里：文件真的动了，所有按 id 存的数据一起迁
relocator = new Relocator({
  roots: config.roots,
  protectedDirs: [config.vaultDir, config.dataDir, config.cacheDir, TRASH_DIR],
  library,
  links,
  progress,
  thumbs,
  clips,
  tags,
  localsubs,
  renditions,
});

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
await profiles.load();
await clips.load();
await tags.load();
console.log(`[tags] 标签 ${tags.listTags().length} 个`);
void library.startScan().then(() => {
  library.watchRoots();
  // 首次跑起来却一个视频都没有：直接把该放到哪儿告诉用户
  if (library.items.length === 0 && config.usingDefaultMedia) {
    console.log(`\n提示：${config.roots[0]?.path} 里还没有视频。\n      把视频拷进这个文件夹，然后点网页右上角的「重扫」即可。\n`);
  }
});

// ── 路由 ──────────────────────────────────────────────────────
/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
function onRequest(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  handle(req, res).catch((err) => {
    console.error('[http] 请求处理异常', req.method, req.url, err);
    if (!res.headersSent) sendStatus(res, 500, '服务器内部错误');
    else res.destroy();
  });
}

const server = http.createServer(onRequest);

// 浏览器会复用空闲连接；服务端先关闭会造成偶发 "Failed to fetch"，
// 因此把 keep-alive 抬到 65s（高于浏览器侧的 60s 空闲阈值）。
for (const listener of [server]) {
  listener.keepAliveTimeout = 65_000;
  listener.headersTimeout = 66_000;
}

/** @type {https.Server|null} */
let httpsServer = null;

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

  // 管理链接：?token=xxx → 写入 cookie 后重定向，地址栏里不留密钥
  if (method === 'GET' && url.searchParams.get('token')) {
    const token = url.searchParams.get('token') ?? '';
    if (auth.verifyValue(token)) {
      const next = new URL(url);
      next.searchParams.delete('token');
      res.writeHead(302, {
        Location: `${next.pathname}${next.search}`,
        'Set-Cookie': auth.cookieHeader(),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
  }

  // 设了访问密码就全站锁；没设时只挡管理操作（见 gate.mjs）
  const locked = auth.hasPin();
  if (needsAuth(method, pathname, locked) && !isAdmin(req, url)) {
    return json(res, 401, { ok: false, error: locked ? '需要访问密码' : '需要管理权限', auth: true });
  }

  if (pathname === '/api/auth/status' && method === 'GET') {
    return json(res, 200, { ok: true, admin: isAdmin(req, url), pin: auth.hasPin() });
  }
  if (pathname === '/api/auth/login' && method === 'POST') return apiLogin(req, res);
  if (pathname === '/api/auth/logout' && method === 'POST') {
    res.writeHead(200, { 'Set-Cookie': auth.clearCookieHeader(), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (pathname === '/api/auth/pin' && method === 'POST') return apiSetPin(req, res);
  if (pathname === '/api/auth/token' && method === 'POST') return apiSetToken(req, res);
  if (pathname === '/api/upload' && method === 'PUT') return apiUpload(req, res, url);
  if (pathname === '/api/qr.svg' && method === 'GET') return apiQr(res, url);
  if (pathname === '/api/share' && method === 'POST') return apiShare(req, res);
  if (pathname === '/api/export' && method === 'GET') return apiExport(req, res);
  if (pathname === '/api/import' && method === 'POST') return apiImport(req, res);
  if (pathname.startsWith('/s/') && method === 'GET') return serveShare(res, pathname.slice(3));

  if (pathname === '/api/library') return apiLibrary(req, res, url);
  if (pathname === '/api/queue' && method === 'GET') return apiQueue(req, res, url);
  if (pathname === '/api/profiles') {
    if (method === 'GET') return json(res, 200, { ok: true, items: profiles.list() });
    if (method === 'POST') return apiProfileAction(req, res);
  }
  if (pathname === '/api/clips' && method === 'GET') return json(res, 200, { ok: true, clips: clips.list().map(clipSummary) });
  if (pathname === '/api/clips' && method === 'POST') return apiClipCreate(req, res);
  if (pathname.startsWith('/api/clip/')) return apiClipRoute(req, res, pathname.slice('/api/clip/'.length), method);
  if (pathname === '/api/rescan' && method === 'POST') return apiRescan(res);
  if (pathname === '/api/progress' && method === 'POST') return apiSaveProgress(req, res);
  if (pathname.startsWith('/api/progress/') && method === 'DELETE') {
    progress.removeFor(profileOf(url), safeDecode(pathname.slice('/api/progress/'.length)));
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
  if (pathname === '/api/tags') {
    if (method === 'GET') return json(res, 200, { ok: true, ...tags.snapshot() });
    if (method === 'POST') return apiTagCreate(req, res);
  }
  if (pathname.startsWith('/api/tags/')) {
    const rest = pathname.slice('/api/tags/'.length);
    const slash = rest.indexOf('/');
    const id = safeDecode(slash > 0 ? rest.slice(0, slash) : rest);
    if (slash > 0) return sendStatus(res, 404, '未找到');
    if (method === 'PATCH') return apiTagUpdate(req, res, id);
    if (method === 'DELETE') return apiTagDelete(res, id);
    return sendStatus(res, 405, '方法不允许');
  }
  if (pathname === '/api/marks') {
    if (method === 'POST') return apiMarkAdd(req, res);
  }
  if (pathname.startsWith('/api/marks/')) {
    const rest = pathname.slice('/api/marks/'.length);
    const slash = rest.indexOf('/');
    const id = safeDecode(slash > 0 ? rest.slice(0, slash) : rest);
    if (slash > 0) return sendStatus(res, 404, '未找到');
    if (method === 'PATCH') return apiMarkUpdate(req, res, id);
    if (method === 'DELETE') return apiMarkDelete(res, id);
    return sendStatus(res, 405, '方法不允许');
  }
  if (pathname === '/api/favicon') return apiFavicon(req, res, url);

  if (pathname === '/api/item/move' && method === 'GET') return apiMoveStatus(res);
  if (pathname.startsWith('/api/item/')) {
    const rest = pathname.slice('/api/item/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const id = rest.slice(0, slash);
      const action = rest.slice(slash + 1);
      if (action === 'rename' && method === 'POST') return apiItemRename(req, res, id);
      if (action === 'move' && method === 'POST') return apiItemMove(req, res, id);
      if (action === 'marks' && method === 'GET') return apiItemMarks(res, id);
      return sendStatus(res, 404, '未找到');
    }
    if (method === 'DELETE') return apiItemDelete(res, rest);
    return apiItem(req, res, url, rest);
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
  // 转码结果缓存：整片转一次、存成 MP4、之后直接播（见 rendition.mjs）
  if (pathname === '/api/rendition' && method === 'POST') return apiRenditionQueue(req, res);
  if (pathname === '/api/rendition' && method === 'GET') return apiRenditionStatus(res, url);
  if (pathname === '/api/rendition/job' && method === 'DELETE') {
    const ok = renditions.cancel();
    return json(res, 200, { ok, job: renditions.job });
  }
  if (pathname === '/api/rendition/replace' && method === 'POST') return apiRenditionReplace(req, res);
  if (pathname.startsWith('/api/rendition/') && method === 'DELETE') {
    const key = pathname.slice('/api/rendition/'.length);
    return json(res, 200, { ok: await renditions.remove(key) });
  }
  if (pathname.startsWith('/rendition/')) return serveRendition(req, res, url, pathname.slice('/rendition/'.length));
  if (pathname.startsWith('/hls/')) return serveHls(req, res, pathname.slice(5));
  if (pathname.startsWith('/api/vault/media/')) {
    return serveVaultFile(req, res, pathname.slice('/api/vault/media/'.length), false);
  }
  if (pathname.startsWith('/api/vault/file/')) {
    return serveVaultFile(req, res, pathname.slice('/api/vault/file/'.length), true);
  }
  if (pathname === '/api/vault' && method === 'GET') {
    return json(res, 200, { ok: true, ...vault.stats(), items: vault.list(), storeToVault: links.storeToVault });
  }
  if (pathname === '/api/vault/mode' && method === 'POST') return apiVaultMode(req, res);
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
 * @param {URL} url
 */
function apiLibrary(req, res, url) {
  const profile = profileOf(url);
  const admin = isAdmin(req, url);
  const clipItems = clips.virtualItems();
  const items = [...library.items, ...clipItems]
    .filter((item) => admin || item.source !== 'vault')
    .map((item) => publicItem(item, false, profile));
  sendJson(req, res, 200, {
    scanning: library.status.scanning,
    progress: { done: library.status.done, total: library.status.total },
    updatedAt: library.status.updatedAt,
    error: library.status.error,
    roots: [
      ...config.roots.map((r) => ({ name: r.name, path: r.path })),
      ...(vault.list().length ? [{ name: '保险箱', path: config.vaultDir }] : []),
      ...(links.list().length ? [{ name: '原位添加', path: 'link://' }] : []),
      ...(clipItems.length ? [{ name: '剪辑', path: 'clip://' }] : []),
    ],
    transcode: transcoder.capabilities(),
    locked: !admin && library.items.some((item) => item.source === 'vault'),
    count: items.length,
    items,
  });
}

/** @param {http.ServerResponse} res */
function apiRescan(res) {
  void library.startScan();
  json(res, 202, { ok: true, scanning: true });
}

/** @type {Map<string, {count: number, reset: number}>} */
const loginHits = new Map();

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiLogin(req, res) {
  const body = await readJson(req, 4 * 1024);
  const now = Date.now();
  const ip = req.socket.remoteAddress ?? 'unknown';
  let hit = loginHits.get(ip);
  if (!hit || hit.reset < now) {
    hit = { count: 0, reset: now + 60_000 };
    loginHits.set(ip, hit);
  }
  if (hit.count >= 6) return json(res, 429, { ok: false, error: '尝试次数太多，请等一分钟再试' });
  hit.count++;

  if (!auth.login(String(body?.pin ?? ''))) {
    return json(res, 401, { ok: false, error: 'PIN 或管理令牌不正确' });
  }
  loginHits.delete(ip);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': auth.cookieHeader(),
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ ok: true }));
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiSetPin(req, res) {
  const body = await readJson(req, 4 * 1024);
  const hadPin = auth.hasPin();
  try {
    await auth.setPin(String(body?.pin ?? ''));
    /** @type {Record<string, string>} */
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    // 首次设置密码是免登录的，设完直接把这台设备登进去，否则刷新一下就又被锁在外面
    if (!hadPin && auth.hasPin()) headers['Set-Cookie'] = auth.cookieHeader();
    res.writeHead(200, headers);
    return res.end(JSON.stringify({ ok: true, pin: auth.hasPin() }));
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * 修改管理令牌：换掉 secret，旧令牌/分享链接/Cookie 同时失效，当前设备用新令牌重发 Cookie。
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiSetToken(req, res) {
  const body = await readJson(req, 4 * 1024);
  try {
    await auth.setToken(String(body?.token ?? ''));
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': auth.cookieHeader(),
      'Cache-Control': 'no-store',
    });
    return res.end(JSON.stringify({ ok: true }));
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiSaveProgress(req, res) {
  const body = await readJson(req, 8 * 1024);
  const id = typeof body?.id === 'string' ? body.id : '';
  if (!id || !resolveItem(id)) return json(res, 404, { ok: false, error: '未知视频' });
  const profile = normalizeProfileId(body?.profile);
  const entry = progress.setFor(profile, id, Number(body.position), Number(body.duration));
  return json(res, 200, { ok: true, entry });
}

/**
 * GET / POST /api/profiles
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiProfileAction(req, res) {
  const body = await readJson(req, 8 * 1024);
  const action = String(body?.action ?? '');
  try {
    if (action === 'create') {
      const item = await profiles.create(String(body?.name ?? ''));
      return json(res, 200, { ok: true, item });
    }
    if (action === 'rename') {
      await profiles.rename(String(body?.id ?? ''), String(body?.name ?? ''));
      return json(res, 200, { ok: true });
    }
    if (action === 'delete') {
      const id = String(body?.id ?? '');
      await profiles.remove(id);
      progress.removeProfile(id);
      return json(res, 200, { ok: true });
    }
    return json(res, 400, { ok: false, error: '未知操作' });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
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
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {() => Promise<object>} run
 */
async function tagAction(res, status, run) {
  try {
    return json(res, status, { ok: true, ...(await run()) });
  } catch (err) {
    if (err instanceof TagsError) return json(res, 400, { ok: false, error: err.message });
    if (err instanceof SyntaxError) return json(res, 400, { ok: false, error: '请求内容不是合法 JSON' });
    console.error('[tags] 操作失败', err);
    return json(res, 500, { ok: false, error: '标签操作失败' });
  }
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
function apiTagCreate(req, res) {
  return tagAction(res, 201, async () => {
    const body = await readJson(req, 8 * 1024);
    const result = tags.addTag(body);
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} id */
function apiTagUpdate(req, res, id) {
  return tagAction(res, 200, async () => {
    const body = await readJson(req, 8 * 1024);
    const result = tags.updateTag(id, body);
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.ServerResponse} res @param {string} id */
function apiTagDelete(res, id) {
  return tagAction(res, 200, async () => {
    const result = tags.removeTag(id);
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
function apiMarkAdd(req, res) {
  return tagAction(res, 201, async () => {
    const body = await readJson(req, 8 * 1024);
    const itemId = typeof body?.itemId === 'string' ? body.itemId.trim() : '';
    const item = itemId ? resolveItem(itemId) : null;
    if (!item) throw new TagsError('视频不存在');
    const result = tags.addMark({ ...body, itemId, duration: item.duration });
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {string} id */
function apiMarkUpdate(req, res, id) {
  return tagAction(res, 200, async () => {
    const body = await readJson(req, 8 * 1024);
    const result = tags.updateMark(id, body);
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.ServerResponse} res @param {string} id */
function apiMarkDelete(res, id) {
  return tagAction(res, 200, async () => {
    const result = tags.removeMark(id);
    return { ...result, ...tags.snapshot() };
  });
}

/** @param {http.ServerResponse} res @param {string} id */
function apiItemMarks(res, id) {
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  return json(res, 200, { ok: true, marks: tags.marksFor(id), tags: tags.listTags() });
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
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string} id
 */
function apiItem(req, res, url, id) {
  const profile = profileOf(url);
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (item.source === 'vault' && !isAdmin(req, url)) return json(res, 404, { ok: false, error: '视频不存在' });
  const { prev, next } = item.source === 'clip' ? { prev: null, next: null } : library.neighbours(id);
  json(res, 200, {
    item: publicItem(item, false, profile),
    prev: prev ? publicItem(prev, true, profile) : null,
    next: next ? publicItem(next, true) : null,
    transcode: transcoder.capabilities(),
    // 已经缓存好的「转一次」成果（画质菜单靠它显示已缓存 / 替换原片）
    renditions: renditions.listFor(item.id),
  });
}


// ── 重命名 / 删除 ─────────────────────────────────────────────

/** 启动时清理：回收站超期条目 + 中断上传留下的 .part */
async function cleanupStorage() {
  const days = Number(config.trashDays) || 0;
  if (days > 0) {
    try {
      const entries = await fsp.readdir(TRASH_DIR, { withFileTypes: true });
      const cutoff = Date.now() - days * 86_400_000;
      let removed = 0;
      for (const entry of entries) {
        const target = path.join(TRASH_DIR, entry.name);
        const stat = await fsp.stat(target).catch(() => null);
        if (!stat || stat.mtimeMs >= cutoff) continue;
        await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
        removed++;
      }
      if (removed) console.log(`[trash] 已清理 ${removed} 个超过 ${days} 天的回收站条目`);
    } catch {
      /* 回收站不存在 */
    }
  }

  const stale = Date.now() - 86_400_000;
  for (const dir of [...config.roots.map((r) => r.path), path.join(config.dataDir, 'tmp')]) {
    try {
      for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^\.incoming-.+\.part$/.test(entry.name)) continue;
        const target = path.join(dir, entry.name);
        const stat = await fsp.stat(target).catch(() => null);
        if (stat && stat.mtimeMs < stale) await fsp.rm(target, { force: true }).catch(() => {});
      }
    } catch {
      /* 目录不存在 */
    }
  }
}

/**
 * 播放队列：媒体库的规范顺序（播放模式靠它决定"下一个是谁"）
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
function apiQueue(req, res, url) {
  const profile = profileOf(url);
  const admin = isAdmin(req, url);
  const items = [...library.items, ...clips.virtualItems()]
    .filter((item) => admin || item.source !== 'vault')
    .map((item) => publicItem(item, true, profile));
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
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
    .trim();
}

/**
 * 视频改名后，把同名的外挂字幕跟着改，否则字幕就配不上了
 * @param {import('./library.mjs').MediaItem} item
 * @param {string} newBase
 */
async function renameSidecars(item, newBase) {
  const oldBase = item.name.replace(/\.[^.]+$/, '');
  for (const sub of item.subs) {
    // 内嵌字幕和用户上传的字幕不跟着视频文件名走
    if (sub.source !== 'sidecar' || !sub.absPath) continue;
    const name = path.basename(sub.absPath);
    if (!name.toLowerCase().startsWith(oldBase.toLowerCase())) continue;
    const rest = name.slice(oldBase.length);
    if (rest && !/^[.\s_-]/.test(rest)) continue;
    await fsp.rename(sub.absPath, path.join(path.dirname(sub.absPath), `${newBase}${rest}`)).catch(() => {});
  }
}

/**
 * 删除前把文件送进 .trash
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
    await relocator?.remapIdentity(item, newId, target);
    await library.startScan();
    return json(res, 200, { ok: true, id: newId, title: base });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * POST /api/item/<id>/move { dir }
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} id
 */
async function apiItemMove(req, res, id) {
  const body = await readJson(req, 8 * 1024);
  const dir = typeof body?.dir === 'string' ? body.dir.trim() : '';
  if (!dir) return json(res, 400, { ok: false, error: '没选目标目录' });
  if (!relocator) return json(res, 503, { ok: false, error: '服务还没就绪，稍后再试' });
  try {
    const job = await relocator.start(id, dir);
    return json(res, 200, { ok: true, job });
  } catch (err) {
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * GET /api/item/move → 当前/最近一次移动的进度（跨盘复制时前端轮询它）
 * @param {http.ServerResponse} res
 */
function apiMoveStatus(res) {
  return json(res, 200, { ok: true, job: relocator?.status() ?? null });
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
      progress.removeItem(id);
      tags.dropItem(id);
      return json(res, 200, { ok, clips: 0, trashed: false });
    }

    if (item.source === 'vault') {
      await moveToTrash(vault.storedPath(item), item.name);
      await fsp.rm(path.dirname(vault.storedPath(item)), { recursive: true, force: true }).catch(() => {});
      await vault.forget([id]);
    } else if (item.source === 'link') {
      // 原位添加的删除 = 只移出媒体库，原文件留在原地不动
      await links.suppress(item.absPath);
    } else {
      await moveToTrash(item.absPath, item.name);
    }

    progress.removeItem(id);
    await thumbs.forget(id);
    await thumbs.forgetSidecar(item.absPath).catch(() => {});
    await localsubs.forget(id);
    const touched = await clips.dropItem(id);
    tags.dropItem(id);
    await library.startScan();
    return json(res, 200, { ok: true, clips: touched, trashed: item.source !== 'link', unlinked: item.source === 'link' });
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

/** @param {URL} url */
function profileOf(url) {
  return normalizeProfileId(url.searchParams.get('profile'));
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
    return json(res, 200, { ok: true, ...(await clips.detail(clip.id)) });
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
 * PUT /api/upload?root=<媒体库名|vault>&name=<文件名>
 * 裸 body 流式落盘：标准库没有 multipart 解析器，单文件一个请求反而更可控。
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
async function apiUpload(req, res, url) {
  const rootName = safeDecode(url.searchParams.get('root') ?? '');
  const rawName = safeDecode(url.searchParams.get('name') ?? '');
  const name = path.basename(rawName).replace(/[\\/:*?"<>|]/g, ' ').trim();
  const ext = path.extname(name).toLowerCase();
  if (!name) return json(res, 400, { ok: false, error: '缺少文件名' });
  if (!VIDEO_EXTS.has(ext)) return json(res, 400, { ok: false, error: `不支持的文件类型：${ext || '无扩展名'}` });

  const length = Number(req.headers['content-length'] ?? '');
  if (!Number.isFinite(length) || length <= 0) {
    return json(res, 411, { ok: false, error: '需要 Content-Length（请勿使用分块上传）' });
  }
  const maxMB = Number(/** @type {any} */ (config).maxUploadMB) || 8192;
  const maxBytes = maxMB * 1024 * 1024;
  if (length > maxBytes) return json(res, 413, { ok: false, error: `文件超过 ${maxMB}MB 上限` });

  const vaultTarget = rootName === 'vault';
  const root = config.roots.find((r) => r.name === rootName);
  if (!vaultTarget && !root) return json(res, 400, { ok: false, error: '未知媒体库' });

  const dir = root ? root.path : path.join(config.dataDir, 'tmp');
  await fsp.mkdir(dir, { recursive: true });
  const part = path.join(dir, `.incoming-${randomBytes(4).toString('hex')}.part`);

  /** @type {import('node:fs').WriteStream|null} */
  let ws = null;
  let written = 0;
  try {
    ws = createWriteStream(part, { flags: 'wx' });
    for await (const chunk of req) {
      const buf = /** @type {Buffer} */ (chunk);
      written += buf.byteLength;
      if (written > maxBytes) throw new Error(`文件超过 ${maxMB}MB 上限`);
      if (!ws.write(buf)) await once(ws, 'drain');
    }
    await new Promise((resolve, reject) => {
      ws?.end(() => resolve(undefined));
      ws?.on('error', reject);
    });
    ws = null;
    if (written !== length) throw new Error('上传不完整，请重试');

    if (vaultTarget) {
      const item = await vault.adopt(part, name);
      scheduleRescan();
      return json(res, 200, { ok: true, name: item.name, root: 'vault' });
    }

    const base = name.slice(0, -ext.length);
    const target = await uniquePath(dir, base, ext);
    await fsp.rename(part, target);
    scheduleRescan();
    return json(res, 200, { ok: true, name: path.basename(target), root: rootName });
  } catch (err) {
    ws?.destroy();
    await fsp.rm(part, { force: true }).catch(() => {});
    return json(res, 400, { ok: false, error: errorText(err) });
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
function apiQr(res, url) {
  const target = String(url.searchParams.get('u') ?? '');
  if (!target || target.length > 512 || !/^https?:\/\//i.test(target)) {
    return sendStatus(res, 400, '二维码内容无效');
  }
  try {
    const svg = qrSvg(target);
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(svg)),
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(svg);
  } catch {
    sendStatus(res, 400, '二维码生成失败');
  }
}

/** @param {string} payload */
function shareSig(payload) {
  return createHmac('sha256', auth.token).update(payload).digest('hex').slice(0, 16);
}

/**
 * @param {string} id
 * @param {number} days
 * @param {boolean} download
 */
function createShareToken(id, days, download) {
  const payload = Buffer.from(
    JSON.stringify({ i: id, e: Date.now() + Math.max(1, Math.min(365, days)) * 86_400_000, d: download ? 1 : 0 }),
    'utf8',
  ).toString('base64url');
  return `${payload}.${shareSig(payload)}`;
}

/**
 * @param {string} token
 * @returns {{ i: string, e: number, d: number }|null}
 */
function verifyShare(token) {
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = shareSig(payload);
  if (given.length !== expected.length) return null;
  try {
    if (!timingSafeEqual(Buffer.from(given), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof data?.i !== 'string' || typeof data?.e !== 'number') return null;
    if (data.e < Date.now()) return null;
    return { i: data.i, e: data.e, d: Number(data.d) ? 1 : 0 };
  } catch {
    return null;
  }
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiShare(req, res) {
  const body = await readJson(req, 4 * 1024);
  const id = String(body?.id ?? '');
  const item = resolveItem(id);
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (item.source === 'vault') return json(res, 400, { ok: false, error: '保险箱内容不能生成分享链接' });
  const days = Number(body?.days) || 7;
  const download = Boolean(body?.download);
  const token = createShareToken(id, days, download);
  return json(res, 200, {
    ok: true,
    token,
    path: `/s/${token}`,
    expiresAt: Date.now() + Math.max(1, Math.min(365, days)) * 86_400_000,
  });
}

/**
 * @param {http.ServerResponse} res
 * @param {string} token
 */
function serveShare(res, token) {
  const payload = verifyShare(token);
  if (!payload) return sendStatus(res, 403, '分享链接已失效');
  const item = resolveItem(payload.i);
  if (!item) return sendStatus(res, 404, '视频不存在');
  res.writeHead(302, {
    Location: `/watch/${encodeURIComponent(item.id)}?share=${encodeURIComponent(token)}`,
    'Cache-Control': 'no-store',
  });
  res.end();
}

/** 导出可迁移的数据（不包含密钥与媒体文件） */
const EXPORT_FILES = /** @type {const} */ ({
  bookmarks: 'bookmarks.json',
  clips: 'clips.json',
  progress: 'progress.json',
  profiles: 'profiles.json',
  subtitles: 'subtitles.json',
  tags: 'tags.json',
});

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiExport(req, res) {
  // 进度与剪辑是去抖写入的：导出前先把内存里的改动落盘，否则会导出一份旧数据
  await Promise.all([progress.flush(), clips.flush(), tags.flush()]);
  /** @type {Record<string, unknown>} */
  const bundle = { _v: 1, app: 'web-player', exportedAt: new Date().toISOString() };
  for (const [key, file] of Object.entries(EXPORT_FILES)) {
    try {
      bundle[key] = JSON.parse(await fsp.readFile(path.join(config.dataDir, file), 'utf8'));
    } catch {
      bundle[key] = null;
    }
  }
  const body = Buffer.from(JSON.stringify(bundle, null, 1), 'utf8');
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Content-Disposition': `attachment; filename="web-player-backup-${stamp}.json"`,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 导入备份：先全部落盘，再重新加载各 store，失败的文件保持原样。
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiImport(req, res) {
  /** @type {any} */
  let bundle;
  try {
    bundle = await readJson(req, 32 * 1024 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, error: `备份文件读取失败：${errorText(err)}` });
  }
  if (!bundle || bundle._v !== 1 || (bundle.app !== 'web-player' && bundle.app !== 'lan-video-player')) {
    return json(res, 400, { ok: false, error: '不是本服务导出的备份文件' });
  }

  /** @type {string[]} */
  const written = [];
  try {
    for (const [key, file] of Object.entries(EXPORT_FILES)) {
      const value = bundle[key];
      if (!value || typeof value !== 'object') continue;
      await writeJsonAtomic(path.join(config.dataDir, file), value);
      written.push(key);
    }
  } catch (err) {
    return json(res, 500, { ok: false, error: `写入失败：${errorText(err)}` });
  }

  await Promise.all([progress.reload(), profiles.reload(), localsubs.load(), bookmarks.load(), clips.load(), tags.load()]);
  await library.startScan();
  return json(res, 200, { ok: true, imported: written });
}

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
 * 剪辑字幕：把每个片段的源字幕裁出来，按累计时长平移到剪辑时间轴，再按语言合并。
 * 结果按 clip.updatedAt + layout 时长缓存，改剪辑后自动失效。
 * @param {import('./library.mjs').MediaItem} item
 * @param {import('./library.mjs').SubFile} sub
 * @returns {Promise<string>}
 */
async function clipSubtitleVtt(item, sub) {
  const clip = clips.get(item.id);
  if (!clip || !sub.map?.length) throw new Error('这条剪辑没有可用字幕');
  const layout = await clips.layout(item.id);

  const cacheDir = path.join(config.cacheDir, 'clips', 'subs');
  const key = `${item.id}-${String(sub.key).replace(/[^\w-]/g, '_')}-${clip.updatedAt}-${Math.round(layout.duration * 1000)}-v2`;
  const cacheFile = path.join(cacheDir, `${key}.vtt`);
  try {
    return await fsp.readFile(cacheFile, 'utf8');
  } catch {
    /* 未命中缓存 */
  }

  /** @type {string[]} */
  const chunks = [];
  let cum = 0;
  for (let k = 0; k < clip.segments.length; k++) {
    const seg = clip.segments[k];
    const actual = layout.segments?.[k];
    const start = actual?.start ?? seg.start;
    const end = actual?.end ?? seg.end;
    const duration = actual?.duration ?? Math.max(0, end - start);

    for (const m of sub.map.filter((x) => x.segmentIndex === k)) {
      const source = library.get(m.itemId);
      const sourceSub = source?.subs[m.subIndex];
      if (!source || !sourceSub) continue;
      const raw = await subtitleVtt(source, sourceSub);
      const sliced = sliceVtt(raw, start, end).replace(/^\uFEFF?WEBVTT[^\n]*\n+/, '');
      if (!sliced.trim()) continue;
      chunks.push(shiftVtt(sliced, cum));
    }
    cum += duration;
  }

  const vtt = sortVtt(`WEBVTT\n\n${chunks.join('\n').trim()}\n`);
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(cacheFile, vtt, 'utf8');
  return vtt;
}

/**
 * 统一取字幕文本：剪辑 → 拼接后的时间轴，内嵌 → 从容器里抽，其余 → 文件转 VTT
 * @param {import('./library.mjs').MediaItem} item
 * @param {import('./library.mjs').SubFile} sub
 * @returns {Promise<string>}
 */
async function subtitleVtt(item, sub) {
  if (item.source === 'clip') return clipSubtitleVtt(item, sub);
  if (sub.source === 'embedded') return extractEmbeddedVtt(sub.absPath, sub.streamIndex ?? 0, config.cacheDir);
  return toVttText(sub.absPath, config.cacheDir);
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
  const item = id ? resolveItem(id) : null;
  if (!item) return sendStatus(res, 404, '视频不存在');
  if (item.source === 'vault' && !isAdmin(req, url)) return sendStatus(res, 403, '保险箱内容需要管理权限');
  const index = Number.parseInt(rawIndex ?? '', 10);
  const sub = Number.isInteger(index) ? item.subs[index] : undefined;
  if (!sub) return sendStatus(res, 404, '字幕不存在');
  if (item.source !== 'clip' && !haveFfmpeg && (sub.ext === '.ass' || sub.ext === '.ssa')) {
    return sendStatus(res, 503, 'ASS 字幕需要 ffmpeg 转换');
  }
  if (sub.source === 'embedded' && !haveFfmpeg) return sendStatus(res, 503, '内嵌字幕需要 ffmpeg 抽取');

  const offsetRaw = Number(url.searchParams.get('offset') ?? '0');
  // 允许很大的负偏移：转码从第 N 秒开始时，字幕整体要往前推 N 秒
  const offset = Number.isFinite(offsetRaw) ? Math.max(-86_400, Math.min(86_400, offsetRaw)) : 0;

  try {
    const base = await subtitleVtt(item, sub);
    const body = Buffer.from(shiftVtt(base, offset), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
  } catch (err) {
    if (err instanceof PendingError) {
      res.writeHead(503, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Retry-After': '2',
        'Cache-Control': 'no-store',
      });
      return res.end('剪辑还在准备');
    }
    console.error('[subs] 转换失败', item.id, err);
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
  // 保险箱的转码会话也不能对访客开放，否则等于绕过媒体鉴权
  if (item.source === 'vault' && !isAdmin(req)) return json(res, 404, { ok: false, error: '视频不存在' });
  if (!transcoder.available) return json(res, 503, { ok: false, error: transcoder.note });

  try {
    const session = await transcoder.start(item, {
      start: Number(body?.start) || 0,
      quality: typeof body?.quality === 'string' ? body.quality : 'auto',
      mode: typeof body?.mode === 'string' ? body.mode : undefined,
      audio: Number.isInteger(body?.audio) ? body.audio : undefined,
    });
    console.log(
      session.cached
        ? `[transcode] ${item.title} 命中转码缓存（${session.quality} / ${session.mode}）`
        : `[transcode] ${session.sid} ${item.title} 起点=${session.start}s 方式=${session.mode} 音轨=${session.audio} 编码器=${session.encoder}`,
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

// ── 转码结果缓存 ──────────────────────────────────

/**
 * POST /api/rendition { id, quality?, mode?, audio? }
 * 后台把整片转成一个 MP4 存起来；进度用 GET 查
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiRenditionQueue(req, res) {
  const body = await readJson(req, 8 * 1024);
  const item = library.get(typeof body?.id === 'string' ? body.id : '');
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (item.source === 'vault' && !isAdmin(req)) return json(res, 404, { ok: false, error: '视频不存在' });
  if (!transcoder.available) return json(res, 503, { ok: false, error: transcoder.note });

  try {
    const job = transcoder.encodeRendition(item, {
      quality: typeof body?.quality === 'string' ? body.quality : 'auto',
      mode: typeof body?.mode === 'string' ? body.mode : undefined,
      audio: Number.isInteger(body?.audio) ? body.audio : 0,
    });
    console.log(`[rendition] 开始缓存 ${item.title}（${job.key}${job.skipped ? ' 已存在' : ''}）`);
    return json(res, 202, { ...job, ok: true });
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * GET /api/rendition[?id=xxx]：当前任务 + 某部片已缓存的版本
 * @param {http.ServerResponse} res
 * @param {URL} url
 */
function apiRenditionStatus(res, url) {
  const id = url.searchParams.get('id') ?? '';
  json(res, 200, {
    ok: true,
    job: renditions.job,
    items: id ? renditions.listFor(id) : [],
    stats: renditions.stats(),
  });
}

/**
 * 提供缓存好的 MP4（Range / 拖动都走通用文件服务）
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {URL} url
 * @param {string} rest 形如 "<key>/video.mp4"
 */
async function serveRendition(req, res, url, rest) {
  const slash = rest.indexOf('/');
  const key = slash > 0 ? rest.slice(0, slash) : '';
  const name = slash > 0 ? rest.slice(slash + 1) : '';
  const meta = renditions.get(key);
  if (!meta) return sendStatus(res, 404, '缓存不存在');
  // 保险箱的成片也是私密内容，和 /media 一样要管理权限
  if (meta.vault && !isAdmin(req, url)) return sendStatus(res, 403, '保险箱内容需要管理权限');
  const file = renditions.fileFor(key, name);
  if (!file) return sendStatus(res, 403, '非法文件名');

  renditions.touch(key);
  await serveFile(req, res, file, 'video/mp4', {
    // 键里带着源文件的 size + mtime，文件一变网址就变，所以可以长期缓存
    cacheControl: 'public, max-age=31536000, immutable',
    conditional: false,
  });
}

/**
 * POST /api/rendition/replace { id }
 * 用「原画 + 默认音轨」的缓存直接换掉原片：原文件进 .trash，可撤回。
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiRenditionReplace(req, res) {
  const body = await readJson(req, 8 * 1024);
  const item = library.get(typeof body?.id === 'string' ? body.id : '');
  if (!item) return json(res, 404, { ok: false, error: '视频不存在' });
  if (item.source === 'vault') return json(res, 400, { ok: false, error: '保险箱里的文件不建议替换，可以先还原到媒体库再处理' });

  // 只允许用「原画 + 默认音轨」替换：换分辨率、换音轨这种参数不能变成永久改动
  const params = normalizeParams(item, { quality: 'auto', audio: 0 });
  const key = keyFor(item, params);
  const meta = renditions.get(key);
  if (!meta) {
    return json(res, 409, { ok: false, error: '还没有这部片的原画缓存，先在画质菜单里缓存整片' });
  }

  const dir = path.dirname(item.absPath);
  const base = item.name.replace(/\.[^.]+$/, '');
  const staging = path.join(dir, `.rendition-${Date.now()}.mp4`);

  try {
    // 先把缓存搬到媒体目录（.cache 可能不在同一个盘上），确认落地了再动原片
    const stored = renditions.fileFor(key, 'video.mp4');
    if (!stored) throw new Error('缓存文件不见了');
    await fsp.copyFile(stored, staging);
    await moveToTrash(item.absPath, item.name);

    const target = await uniquePath(dir, base, '.mp4');
    await fsp.rename(staging, target);
    await renditions.remove(key);

    const newId = idForPath(target);
    await relocator?.remapIdentity(item, newId, target);
    await library.startScan();
    return json(res, 200, { ok: true, id: newId, name: path.basename(target), trashed: true });
  } catch (err) {
    await fsp.rm(staging, { force: true }).catch(() => {});
    return json(res, 500, { ok: false, error: errorText(err) });
  }
}

// ── 文件保险箱 ────────────────────────────────────────────────

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultMode(req, res) {
  const body = await readJson(req, 4 * 1024);
  const store = body?.store === true;
  await links.setStoreToVault(store);
  return json(res, 200, { ok: true, storeToVault: links.storeToVault });
}

/**
 * POST /api/vault/import { paths, store }
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 */
async function apiVaultImport(req, res) {
  const body = await readJson(req, 256 * 1024);
  const paths = Array.isArray(body?.paths) ? body.paths.filter((/** @type {unknown} */ p) => typeof p === 'string' && p) : [];
  if (!paths.length) return json(res, 400, { ok: false, error: '没有要导入的文件' });
  if (paths.length > 500) return json(res, 400, { ok: false, error: '一次最多导入 500 个文件' });

  // 不存入保险箱：只登记路径，文件留在原位（删库不删文件）
  if (body?.store === false || (body?.store === undefined && !links.storeToVault)) {
    const linked = await links.add(paths);
    if (linked.ok.length) scheduleRescan();
    console.log(`[links] 原位添加 ${linked.ok.length} 个，失败 ${linked.failed.length} 个`);
    return json(res, 200, { ok: true, linked: linked.ok, failed: linked.failed });
  }

  const result = await vault.importPaths(paths);
  if (result.ok.length) {
    // 文件已经搬进保险箱，原来的原位登记要一起清掉，不然会留下失效条目
    await links.removeMany(result.ok.map((item) => item.originalPath));
    scheduleRescan();
  }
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
  if (item.source === 'vault' && !isAdmin(req, url)) return sendStatus(res, 403, '保险箱内容需要管理权限');

  const shareRaw = url.searchParams.get('share');
  if (shareRaw) {
    const payload = verifyShare(shareRaw);
    if (!payload || payload.i !== item.id) return sendStatus(res, 403, '分享链接已失效');
    if (url.searchParams.get('dl') === '1' && !payload.d) return sendStatus(res, 403, '这个分享链接不允许下载');
  }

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
  if (item.source === 'vault' && !isAdmin(req)) return sendStatus(res, 403, '保险箱内容需要管理权限');

  // 本地海报（poster.jpg / Movie-poster.jpg）优先：没有 ffmpeg 也能有像样的封面
  if (item.artwork) {
    const exists = await fsp
      .stat(item.artwork)
      .then((s) => s.isFile() && s.size > 0)
      .catch(() => false);
    if (exists) {
      const ext = path.extname(item.artwork).toLowerCase();
      const type = ext === '.tbn' ? 'image/jpeg' : mimeFor(ext);
      await serveFile(req, res, item.artwork, type.startsWith('image/') ? type : 'image/jpeg', {
        cacheControl: 'public, max-age=604800',
      });
      return;
    }
  }

  // 边车封面（视频旁 .webplayer/xxx.jpg）：跟着文件夹搬家，不需要 ffmpeg 也能直接 serving
  if (item.source !== 'clip') {
    const existing = await thumbs.existingPoster(item).catch(() => null);
    if (existing) {
      await serveFile(req, res, existing, 'image/jpeg', { cacheControl: 'public, max-age=604800, immutable' });
      return;
    }
  }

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
  if (item.source === 'vault' && !isAdmin(req, url)) return sendStatus(res, 403, '保险箱内容需要管理权限');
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
  else if (rel === 'series' || rel.startsWith('series/')) rel = 'series.html';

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
function publicItem(item, slim = false, profile = 'default') {
  const p = progress.getFor(profile, item.id);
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
    subs: item.subs.map((s, i) => ({ i, key: s.key, label: s.label, lang: s.lang, kind: s.source })),
    // 内嵌音轨：只有多于一条时才需要前端展示切换器
    audios: (item.audioStreams ?? []).map((stream) => ({
      i: stream.ordinal,
      codec: stream.codec,
      channels: stream.channels,
      label: audioLabel(stream),
      lang: stream.lang,
    })),
  };
}

/**
 * 音轨显示名：容器里的 title 优先，否则用语言 + 声道数
 * @param {import('./ffmpeg.mjs').StreamInfo} stream
 */
function audioLabel(stream) {
  const lang = languageLabel(stream.lang, '', '音轨');
  const base = stream.title?.trim() || lang.label;
  const channel = stream.channels === 1 ? '单声道' : stream.channels === 6 ? '5.1' : stream.channels === 8 ? '7.1' : stream.channels === 2 ? '立体声' : '';
  const codec = stream.codec ? stream.codec.toUpperCase() : '';
  return [base, channel, codec].filter(Boolean).join(' · ');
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

/** @type {{ port: number, info: import('./tls.mjs').CertInfo, missing: string[] }|null} */
let tls = null;
if (config.https) {
  try {
    const loaded = await loadTls(config.https, ['127.0.0.1', ...lanAddresses().map((a) => a.address)]);
    httpsServer = https.createServer(loaded.options, onRequest);
    httpsServer.keepAliveTimeout = 65_000;
    httpsServer.headersTimeout = 66_000;
    const httpsPort = await listenWith(httpsServer, config.https.port, config.host);
    tls = { port: httpsPort, info: loaded.info, missing: loaded.missing };
  } catch (err) {
    console.error(`\n✗ HTTPS 启动失败：${err instanceof Error ? err.message : err}`);
    console.error('  生成一张本地证书：npm run cert\n  或去掉 --https 用普通 HTTP 启动\n');
    process.exit(1);
  }
}

printBanner(port, tls);
void cleanupStorage();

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
  return listenWith(server, start, host);
}

/**
 * 在指定 server 上监听，端口被占用时往后顺延
 * @param {http.Server} target
 * @param {number} start
 * @param {string} host
 */
async function listenWith(target, start, host) {
  for (let offset = 0; offset < 20; offset++) {
    const candidate = start + offset;
    const ok = await new Promise((resolve, reject) => {
      /** @param {NodeJS.ErrnoException} err */
      const onError = (err) => {
        target.off('listening', onListening);
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') resolve(false);
        else reject(err);
      };
      const onListening = () => {
        target.off('error', onError);
        resolve(true);
      };
      target.once('error', onError);
      target.once('listening', onListening);
      target.listen(candidate, host);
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
 * @param {{ port: number, info: import('./tls.mjs').CertInfo, missing: string[] }|null} [tls]
 */
function printBanner(port, tls = null) {
  const lan = lanAddresses();
  // 优先展示真实局域网地址（192.168 / 10 / 172.16–31），避免 VPN 虚拟网卡排在前面
  const preferred =
    lan.find((a) => /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) ?? lan[0];
  const scheme = tls ? 'https' : 'http';
  const mainPort = tls ? tls.port : port;
  const lines = [
    '',
    `  ▶ 局域网视频播放器已启动${tls ? '（HTTPS）' : ''}`,
    '',
    `    本机      ${scheme}://127.0.0.1:${mainPort}`,
    ...lan.map((a) => `    局域网    ${scheme}://${a.address}:${mainPort}   (${a.name})`),
  ];
  if (config.lanDomain) {
    lines.push(`    域名      ${scheme}://${config.lanDomain}:${mainPort}   （本机 hosts 已配，其他设备需配路由器 DNS）`);
  }
  if (tls) {
    lines.push(
      '',
      `    证书      ${describeCert(tls.info)}`,
      `    本地 CA   ${path.join('.certs', 'ca.pem')}  （装到手机/平板上一次就不再报警告）`,
    );
    if (tls.missing.length) {
      lines.push(`    ⚠ 证书没覆盖：${tls.missing.join(', ')} —— 用这些地址打开会报错，重新生成时加 --host`);
    }
    lines.push(`    HTTP      http://127.0.0.1:${port}（保留着，旧设备不用换地址）`);
  }
  lines.push(
    '',
    `    媒体库    ${config.roots[0] ? config.roots[0].path : '（无）'}${config.roots[0] && config.roots[0].name !== path.basename(config.roots[0].path) ? `   (${config.roots[0].name})` : ''}`,
    ...config.roots.slice(1).map((r) => `              ${r.path}   (${r.name})`),
    `    缓存目录  ${path.relative(PROJECT_ROOT, config.cacheDir) || '.'}`,
    `    保险箱    ${path.relative(PROJECT_ROOT, config.vaultDir) || '.'}`,
    `    配置文件  ${config.configPath ? path.relative(PROJECT_ROOT, config.configPath) : '（未使用，默认 media/）'}`,
    ...(auth.hasPin()
      ? ['    管理入口  已启用 PIN（在网页顶栏点锁图标解锁）']
      : [
          `    管理链接  ${preferred ? `${scheme}://${preferred.address}:${mainPort}` : `${scheme}://127.0.0.1:${mainPort}`}/?token=${auth.token}`,
          '              打开一次即可，之后浏览器会记住（30 天）',
        ]),
    '',
    '    手机 / 电视 / 平板连同一个 Wi-Fi，用浏览器打开上面的局域网地址即可。',
    '    按 Ctrl+C 退出。',
    '',
  );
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

// ── 单实例 ────────────────────────────────────────────────────

/**
 * 抢 dataDir/server.lock：已有活着的实例就提示并退出，上次没退干净留下的锁直接接管
 * @param {string} dataDir
 * @returns {Promise<string>} 锁文件路径
 */
async function acquireInstanceLock(dataDir) {
  await fsp.mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'server.lock');
  const payload = JSON.stringify({ pid: process.pid, port: config.port, startedAt: new Date().toISOString() }, null, 1);

  for (let attempt = 0; ; attempt++) {
    try {
      // wx：只有文件不存在才写得进去，两个实例同时启动也只有一个能拿到
      await fsp.writeFile(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return lockPath;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST' || attempt > 0) throw err;
      const holder = await readInstanceLock(lockPath);
      if (holder && isProcessAlive(holder.pid)) {
        const since = holder.startedAt || '未知时间';
        console.error(`\n✗ 已经有一个实例在跑（PID ${holder.pid}，端口 ${holder.port || '?'}，启动于 ${since}）`);
        console.error('  同时跑两份会互相覆盖保险箱清单、重复搬运同一个目录，所以这次不启动。');
        console.error(`  确认要重启：先结束它（Windows: Stop-Process -Id ${holder.pid}），或删掉 ${lockPath} 再启动。\n`);
        process.exit(1);
      }
      // 进程已经不在了（上次被强杀 / 崩溃）：接管这把锁
      await fsp.rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

/**
 * @param {string} lockPath
 * @returns {Promise<{pid: number, port: number, startedAt: string}|null>}
 */
async function readInstanceLock(lockPath) {
  try {
    const data = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
    return {
      pid: Number.isInteger(data?.pid) ? data.pid : 0,
      port: Number.isInteger(data?.port) ? data.port : 0,
      startedAt: typeof data?.startedAt === 'string' ? data.startedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在但属于别的用户/会话，同样算活着
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

// ── 退出前落盘 ────────────────────────────────────────────────
let shuttingDown = false;
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM'])) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n正在保存播放进度…');
    server.close();
    httpsServer?.close();
    transcoder.shutdown();
    renditions.cancel();
    encoder.shutdown();
    vault.shutdown();
    library.shutdown();
    void clips.flush();
    void tags.flush();
    progress.flush().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}

// 正常/信号退出都会走到这里（process.exit 也会触发 'exit'），别把锁留给下一次启动
process.on('exit', () => {
  if (!instanceLock) return;
  try {
    rmSync(instanceLock, { force: true });
  } catch {
    /* 目录可能已经不存在了 */
  }
});
