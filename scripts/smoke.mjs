#!/usr/bin/env node
// HTTP 契约冒烟测试：真起一个服务、真发请求。
// 单元测试（npm test）只覆盖纯函数；这里覆盖 Range、鉴权、分享、上传、剪辑这些只有跑起来才能验的行为。
//
// 用法：npm run smoke            （临时目录 + 随机端口，跑完自动清理）
//       npm run smoke -- --keep  （保留临时目录，便于排查）
import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEEP = process.argv.includes('--keep');

/** @type {Array<{name: string, ok: boolean, detail?: string}>} */
const results = [];
let failures = 0;

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} [detail]
 */
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  const mark = ok ? '\u001b[32m✔\u001b[0m' : '\u001b[31m✘\u001b[0m';
  console.log(`${mark} ${name}${detail && !ok ? `  → ${detail}` : ''}`);
}

/** @param {string} command @param {string[]} args */
function run(command, args) {
  return new Promise((resolve) => {
    const proc = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr?.on('data', (d) => {
      stderr += String(d);
    });
    proc.on('error', () => resolve({ ok: false, stderr }));
    proc.on('close', (code) => resolve({ ok: code === 0, stderr }));
  });
}

async function haveFfmpeg() {
  const { ok } = await run('ffmpeg', ['-version']);
  return ok;
}

/**
 * 起测试服务
 * @param {string} tmp
 * @param {number} port
 */
async function startServer(tmp, port) {
  const configPath = path.join(tmp, 'config.json');
  await fsp.writeFile(
    configPath,
    JSON.stringify(
      {
        port,
        host: '127.0.0.1',
        roots: [{ name: 'smoke', path: path.join(tmp, 'media') }],
        dataDir: path.join(tmp, '.data'),
        cacheDir: path.join(tmp, '.cache'),
        vaultDir: path.join(tmp, '.vault'),
        watchFs: true,
        rescanMinutes: 0,
      },
      null,
      2,
    ),
  );

  const proc = spawn(process.execPath, ['server/index.mjs', '--config', configPath], {
    cwd: ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  /** @type {string[]} */
  const log = [];
  proc.stdout?.on('data', (d) => log.push(String(d)));
  proc.stderr?.on('data', (d) => log.push(String(d)));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return { proc, base, log };
    } catch {
      /* 还没起来 */
    }
  }
  throw new Error(`服务启动超时：\n${log.join('')}`);
}

/**
 * @param {string} base
 * @param {string} file
 * @param {Record<string, string>} [headers]
 */
async function json(base, file, headers = {}) {
  const res = await fetch(base + file, { headers });
  return { status: res.status, data: await res.json().catch(() => null), res };
}

/**
 * 设置 / 清除访问密码（设了就是全站锁，留空恢复开放）
 * @param {string} base
 * @param {string} pin
 * @param {string} [cookie]
 */
async function setAccessPin(base, pin, cookie = '') {
  return fetch(`${base}/api/auth/pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ pin }),
  });
}

async function main() {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'lanplay-smoke-'));
  const media = path.join(tmp, 'media');
  await fsp.mkdir(media, { recursive: true });

  const ffmpegOk = await haveFfmpeg();
  if (ffmpegOk) {
    // 两个短片 + 一个外挂字幕，足够覆盖直连、封面、字幕、剪辑
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(media, 'Smoke.A.2020.mp4')]);
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(media, 'Smoke.B.2020.mp4')]);
    await fsp.writeFile(path.join(media, 'Smoke.A.2020.chs.srt'), '1\n00:00:01,000 --> 00:00:03,000\n冒烟字幕\n');
    // 本地海报 + NFO：验证「不联网也能有像样的封面与片名」
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180', '-frames:v', '1', path.join(media, 'Smoke.A.2020-poster.jpg')]);
    await fsp.writeFile(
      path.join(media, 'Smoke.A.2020.nfo'),
      '<?xml version="1.0" encoding="utf-8"?>\n<movie><title>NFO 里的片名</title><year>2021</year></movie>\n',
    );
  } else {
    console.log('（没有 ffmpeg：跳过媒体相关断言）');
  }

  const port = 18000 + Math.floor(Math.random() * 800);
  const { proc, base, log } = await startServer(tmp, port);
  /** @type {string} 自动收纳测试目录（必须在项目 .tmp 下，监视目录会拒绝系统/AppData 路径） */
  let autoWatchDir = '';

  try {
    // ── 基础 ────────────────────────────────────────────────
    const health = await json(base, '/api/health');
    check('GET /api/health 返回 ok', health.status === 200 && health.data?.ok === true);

    const lib = await json(base, '/api/library');
    check('GET /api/library 返回列表', lib.status === 200 && Array.isArray(lib.data?.items));

    // 首次扫描是异步的：等它真的扫完再断言，否则拿到的是空库
    let items = lib.data?.items ?? [];
    for (let i = 0; i < 40 && (lib.data?.scanning || items.length === 0); i++) {
      await new Promise((r) => setTimeout(r, 250));
      const again = await json(base, '/api/library');
      items = again.data?.items ?? items;
      if (!again.data?.scanning) break;
    }
    if (ffmpegOk) check('媒体库扫到了 2 个视频', items.length === 2, `实际 ${items.length}`);

    const a = items.find((i) => i.name === 'Smoke.A.2020.mp4');
    if (!a) throw new Error('找不到测试视频 Smoke A');
    check('条目带 native 兼容性判定', typeof a.native?.container === 'boolean');
    check('外挂字幕被自动配对', (a.subs ?? []).some((s) => s.kind === 'sidecar'), JSON.stringify(a.subs));

    if (ffmpegOk) {
      check('NFO 的片名/年份覆盖文件名推断', a.title === 'NFO 里的片名' && a.year === 2021, `${a.title} / ${a.year}`);
      const poster = await fsp.readFile(path.join(media, 'Smoke.A.2020-poster.jpg'));
      const thumbRes = await fetch(`${base}/thumb/${a.id}`);
      const thumbBody = Buffer.from(await thumbRes.arrayBuffer());
      check('本地海报原样当封面', thumbRes.ok && thumbBody.equals(poster), `${thumbBody.length} vs ${poster.length}`);
    }

    const detail = await json(base, `/api/item/${a.id}`);
    check('GET /api/item/:id 返回条目', detail.status === 200 && detail.data?.item?.id === a.id);

    // ── Range 语义（拖动进度条的基础） ───────────────────────
    const ranged = await fetch(`${base}/media/${a.id}`, { headers: { Range: 'bytes=0-99' } });
    check('Range 请求返回 206', ranged.status === 206, `实际 ${ranged.status}`);
    check('Range 返回 100 字节', ranged.headers.get('content-length') === '100', String(ranged.headers.get('content-length')));
    check('Range 返回 Content-Range', /^bytes 0-99\//.test(ranged.headers.get('content-range') ?? ''), ranged.headers.get('content-range') ?? '');
    await ranged.arrayBuffer();

    const etag = ranged.headers.get('etag') ?? '';
    const conditional = await fetch(`${base}/media/${a.id}`, {
      headers: { Range: 'bytes=0-9', 'If-None-Match': etag },
    });
    check('带 Range 的重复请求不被 304（否则 Chrome 报 Format error）', conditional.status === 206, `实际 ${conditional.status}`);
    await conditional.arrayBuffer();

    const full = await fetch(`${base}/media/${a.id}`);
    check('不带 Range 的请求返回 200', full.status === 200, `实际 ${full.status}`);
    await full.arrayBuffer();

    // ── 观看档案与进度 ───────────────────────────────────────
    const profiles = await json(base, '/api/profiles');
    check('GET /api/profiles 有默认档案', profiles.data?.items?.[0]?.id === 'default');

    const saved = await fetch(`${base}/api/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: a.id, position: 3, duration: 6, profile: 'default' }),
    });
    check('POST /api/progress 写入成功', saved.ok, `实际 ${saved.status}`);

    const libDefault = await json(base, '/api/library?profile=default');
    const withProgress = (libDefault.data?.items ?? []).find((i) => i.id === a.id);
    check('默认档案能看到进度', withProgress?.progress?.position === 3, JSON.stringify(withProgress?.progress));

    const libOther = await json(base, '/api/library?profile=nobody');
    const other = (libOther.data?.items ?? []).find((i) => i.id === a.id);
    check('其他档案的进度互不污染', !other?.progress, JSON.stringify(other?.progress));

    // 进度是去抖写入（800ms）：等它落盘再验持久化
    await new Promise((r) => setTimeout(r, 1200));
    const onDisk = JSON.parse(await fsp.readFile(path.join(tmp, '.data', 'progress.json'), 'utf8').catch(() => 'null'));
    check(
      '进度写入 progress.json',
      onDisk?.profiles?.default?.[a.id]?.position === 3,
      JSON.stringify(onDisk?.profiles?.default?.[a.id] ?? onDisk),
    );

    // ── 访问密码（默认无密码 = 开放模式）────────────────────
    const authFile = JSON.parse(await fsp.readFile(path.join(tmp, '.data', 'auth.json'), 'utf8'));
    const token = authFile.secret;
    check('启动时生成管理令牌', typeof token === 'string' && token.length >= 32);

    const openRescan = await fetch(`${base}/api/rescan`, { method: 'POST' });
    check('没设密码时可以直接重扫', openRescan.status === 202, `实际 ${openRescan.status}`);

    const openVault = await fetch(`${base}/api/vault`);
    check('没设密码时可以直接读保险箱', openVault.status === 200, `实际 ${openVault.status}`);

    const setPinRes = await setAccessPin(base, '2468');
    check(
      '网页可以设置访问密码并自动登录',
      setPinRes.ok && (setPinRes.headers.get('set-cookie') ?? '').includes('lanplay_admin='),
      `实际 ${setPinRes.status}`,
    );

    const lockedWrite = await fetch(`${base}/api/rescan`, { method: 'POST' });
    check('设了密码后匿名不能重扫', lockedWrite.status === 401, `实际 ${lockedWrite.status}`);

    const lockedVault = await fetch(`${base}/api/vault`);
    check('设了密码后匿名读不到保险箱', lockedVault.status === 401, `实际 ${lockedVault.status}`);

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: token }),
    });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    check('用令牌登录拿到 cookie', login.ok && cookie.startsWith('lanplay_admin='), cookie);

    const adminRescan = await fetch(`${base}/api/rescan`, { method: 'POST', headers: { cookie } });
    check('管理员可以重扫', adminRescan.status === 202, `实际 ${adminRescan.status}`);

    const exchange = await fetch(`${base}/?token=${token}`, { redirect: 'manual' });
    check('?token= 换取 cookie 并重定向', exchange.status === 302 && (exchange.headers.get('set-cookie') ?? '').includes('lanplay_admin='));

    // 后面用例继续在开放模式下跑（分享、媒体 Range 等不需要 cookie）
    const clearPin = await setAccessPin(base, '', cookie);
    check('清除访问密码后恢复开放', clearPin.ok, `实际 ${clearPin.status}`);
    const reopenedVault = await fetch(`${base}/api/vault`);
    check('清除密码后又能直接读保险箱', reopenedVault.ok, `实际 ${reopenedVault.status}`);

    // ── 转码结果缓存 ────────────────────────────────
    if (ffmpegOk) {
      await setAccessPin(base, '2468', cookie);
      const guestCache = await fetch(`${base}/api/rendition`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: a.id }),
      });
      check('设了密码后匿名不能排缓存任务（要花 CPU）', guestCache.status === 401, `实际 ${guestCache.status}`);
      await setAccessPin(base, '', cookie);

      const session1 = await fetch(`${base}/api/transcode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: a.id, start: 0 }),
      }).then((r) => r.json());
      check('实时转码会话能启动', typeof session1.sid === 'string' && session1.sid.length > 0, JSON.stringify(session1));

      // 6 秒的片子很快就转完：转完那一刻应该被重封装置成缓存
      let cached = [];
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const status = await json(base, `/api/rendition?id=${a.id}`);
        cached = status.data?.items ?? [];
        if (cached.length) break;
      }
      check('转完整片后自动存成缓存', cached.length > 0, JSON.stringify(cached));
      if (!cached.length) throw new Error('没有生成转码缓存，后续断言无法继续');

      const again = await fetch(`${base}/api/transcode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: a.id, start: 3 }),
      }).then((r) => r.json());
      check('第二次播放直接命中缓存（不再起 ffmpeg）', again.cached === true && typeof again.file === 'string', JSON.stringify(again));

      const cachedFile = await fetch(`${base}${again.file}`, { headers: { Range: 'bytes=0-99' } });
      const cachedHead = Buffer.from(await cachedFile.arrayBuffer());
      check(
        '缓存文件支持 Range（能拖动、原生解码）',
        cachedFile.status === 206 && cachedFile.headers.get('content-type') === 'video/mp4',
        `实际 ${cachedFile.status}`,
      );
      check('缓存文件开头是 ftyp（普通 MP4）', cachedHead.toString('latin1', 4, 8) === 'ftyp', cachedHead.toString('latin1', 0, 12));

      const replaced = await fetch(`${base}/api/rendition/replace`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ id: a.id }),
      }).then((r) => r.json());
      check('用缓存替换原片', replaced.ok === true, JSON.stringify(replaced));

      const trashDir = path.join(ROOT, '.trash');
      const trash = await fsp.readdir(trashDir).catch(() => []);
      const trashed = trash.filter((name) => name.endsWith('Smoke.A.2020.mp4'));
      check('原文件进了回收站（可反悔）', trashed.length > 0, JSON.stringify(trash.slice(-3)));
      // 服务的回收站固定在项目目录，测试完把它扫干净，别给真实库留垃圾
      for (const name of trashed) await fsp.rm(path.join(trashDir, name), { force: true }).catch(() => {});

      const afterReplace = await json(base, `/api/item/${replaced.id}`);
      check('替换后条目还在（新 id 指向 mp4）', afterReplace.status === 200 && afterReplace.data?.item?.name === 'Smoke.A.2020.mp4', JSON.stringify(afterReplace.data?.item?.name));
    }

    // 去抖写入的进度必须能被导出接口看到（导出前主动 flush）
    await fetch(`${base}/api/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: a.id, position: 4, duration: 6 }),
    });
    const fresh = await json(base, '/api/export', { cookie });
    check(
      '刚写完进度立刻导出也能拿到最新值',
      fresh.data?.progress?.profiles?.default?.[a.id]?.position === 4,
      JSON.stringify(fresh.data?.progress?.profiles?.default?.[a.id] ?? fresh.data?.progress),
    );

    // ── 分享链接 ─────────────────────────────────────────────
    const shareRes = await fetch(`${base}/api/share`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ id: a.id, days: 1, download: false }),
    });
    const share = await shareRes.json();
    check('生成分享链接', shareRes.ok && typeof share.token === 'string', JSON.stringify(share));

    const jump = await fetch(`${base}${share.path}`, { redirect: 'manual' });
    check('分享链接 302 到播放页', jump.status === 302, `实际 ${jump.status}`);

    const sharePlay = await fetch(`${base}/media/${a.id}?share=${encodeURIComponent(share.token)}`, { headers: { Range: 'bytes=0-9' } });
    check('分享链接可以播放', sharePlay.status === 206, `实际 ${sharePlay.status}`);
    await sharePlay.arrayBuffer();

    const shareDl = await fetch(`${base}/media/${a.id}?share=${encodeURIComponent(share.token)}&dl=1`);
    check('禁下载的分享链接拒绝 dl=1', shareDl.status === 403, `实际 ${shareDl.status}`);
    await shareDl.arrayBuffer();

    const badShare = await fetch(`${base}/s/deadbeef`, { redirect: 'manual' });
    check('无效分享链接 403', badShare.status === 403, `实际 ${badShare.status}`);

    // ── 二维码 ───────────────────────────────────────────────
    const qr = await fetch(`${base}/api/qr.svg?u=${encodeURIComponent(base + '/')}`);
    const qrBody = await qr.text();
    check('二维码接口返回 SVG', qr.ok && qrBody.startsWith('<svg'), qrBody.slice(0, 40));

    // ── 剪辑 ─────────────────────────────────────────────────
    await setAccessPin(base, '2468', cookie);
    const guestClip = await fetch(`${base}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '匿名剪辑', segments: [{ itemId: a.id, start: 1, end: 2 }] }),
    });
    check('设了密码后匿名不能创建剪辑（剪辑是共享状态）', guestClip.status === 401, `实际 ${guestClip.status}`);
    await setAccessPin(base, '', cookie);

    const clipRes = await fetch(`${base}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ title: '冒烟剪辑', segments: [{ itemId: a.id, start: 1, end: 4 }] }),
    });
    const clip = await clipRes.json();
    check('管理员可以创建剪辑', clipRes.ok && typeof clip.clip?.id === 'string', JSON.stringify(clip));
    if (!clip.clip?.id) throw new Error('剪辑创建失败，后续断言无法继续');

    const probe = await json(base, `/media/${clip.clip.id}?probe=1`);
    check('剪辑可以生成虚拟 MP4', probe.data?.ok === true, JSON.stringify(probe.data));

    const clipSubs = await json(base, `/api/item/${clip.clip.id}`);
    check('剪辑继承了源片字幕', (clipSubs.data?.item?.subs ?? []).length > 0, JSON.stringify(clipSubs.data?.item?.subs));
    const clipSubIndex = (clipSubs.data?.item?.subs ?? []).findIndex((s) => s.kind === 'clip');
    if (clipSubIndex >= 0) {
      const vtt = await fetch(`${base}/api/subs/${clip.clip.id}/${clipSubIndex}`).then((r) => r.text());
      check('剪辑字幕按片段时间轴裁切', vtt.startsWith('WEBVTT') && vtt.includes('冒烟字幕'), JSON.stringify(vtt.slice(0, 80)));
    }

    // ── 移动：剪辑/进度/字幕跟着走 ────────────────
    const movedDir = path.join(tmp, 'moved');
    await fsp.mkdir(movedDir, { recursive: true });
    const moveRes = await fetch(`${base}/api/item/${a.id}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie },
      body: JSON.stringify({ dir: movedDir }),
    });
    const moveBody = await moveRes.json().catch(() => null);
    check('移动请求返回任务', moveRes.ok && typeof moveBody?.job?.itemId === 'string', JSON.stringify(moveBody));

    let moveJob = moveBody?.job ?? null;
    for (let i = 0; i < 100 && moveJob && moveJob.phase !== 'done' && moveJob.phase !== 'error'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const st = await json(base, '/api/item/move');
      moveJob = st.data?.job ?? moveJob;
    }
    check('移动完成', moveJob?.phase === 'done', JSON.stringify(moveJob));

    const movedFile = path.join(movedDir, 'Smoke.A.2020.mp4');
    check('文件真的拷到了新目录', await fsp.stat(movedFile).then(() => true).catch(() => false));
    check('原位置不再有文件', !(await fsp.stat(path.join(media, 'Smoke.A.2020.mp4')).then(() => true).catch(() => false)));
    check('外挂字幕跟着搬', await fsp.stat(path.join(movedDir, 'Smoke.A.2020.chs.srt')).then(() => true).catch(() => false));

    let movedItem = null;
    for (let i = 0; i < 40; i++) {
      const lib = await json(base, '/api/library');
      movedItem = (lib.data?.items ?? []).find((x) => x.name === 'Smoke.A.2020.mp4');
      if (movedItem) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    check('搬到媒体目录外仍留在库里（自动登记为原位添加）', movedItem?.source === 'link', JSON.stringify(movedItem?.source));

    const clipAfterMove = await json(base, `/api/clip/${clip.clip.id}`);
    const segTitle = clipAfterMove.data?.segments?.[0]?.title ?? '';
    check('移动后剪辑仍指向源片', Boolean(segTitle) && !segTitle.includes('已移除'), `segment=${JSON.stringify(clipAfterMove.data?.segments?.[0] ?? null)}`);
    const clipProbeAfter = await json(base, `/media/${clip.clip.id}?probe=1`);
    check('移动后剪辑仍能拼出虚拟 MP4', clipProbeAfter.data?.ok === true, JSON.stringify(clipProbeAfter.data));

    // ── 在资源管理器里搬（外部移动）：靠指纹认回旧 id ──
    const subDir = path.join(media, 'sub');
    await fsp.mkdir(subDir, { recursive: true });
    const libNow = await json(base, '/api/library');
    const b = (libNow.data?.items ?? []).find((x) => x.name === 'Smoke.B.2020.mp4');
    if (b) {
      const bClip = await fetch(`${base}/api/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ title: 'B 剪辑', segments: [{ itemId: b.id, start: 1, end: 2 }] }),
      }).then((r) => r.json());

      await fsp.rename(path.join(media, 'Smoke.B.2020.mp4'), path.join(subDir, 'Smoke.B.2020.mp4'));
      await fetch(`${base}/api/rescan`, { method: 'POST' });

      let movedB = null;
      for (let i = 0; i < 60; i++) {
        const lib = await json(base, '/api/library');
        movedB = (lib.data?.items ?? []).find((x) => x.name === 'Smoke.B.2020.mp4' && x.rel.includes('sub'));
        if (movedB) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      check('外部移动后条目换了新 id（子目录里的副本）', Boolean(movedB) && movedB.id !== b.id, `${b.id} → ${movedB?.id}`);

      const bSeg = (await json(base, `/api/clip/${bClip.clip?.id}`)).data?.segments?.[0]?.title ?? '';
      check('外部移动后剪辑被自动认回', Boolean(bSeg) && !bSeg.includes('已移除'), `segment=${bSeg}`);

      // 搬回去，后面的断言还要用 media/Smoke.B.2020.mp4
      await fsp.rename(path.join(subDir, 'Smoke.B.2020.mp4'), path.join(media, 'Smoke.B.2020.mp4'));
      await fetch(`${base}/api/rescan`, { method: 'POST' });
      for (let i = 0; i < 60; i++) {
        const lib = await json(base, '/api/library');
        if ((lib.data?.items ?? []).some((x) => x.rel === 'Smoke.B.2020.mp4' && !lib.data?.scanning)) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    // ── 「原位添加」的条目被外部搬走：旧路径还留在登记表里，
    //    不能被当成「它还在」，否则剪缉永远认不回来（回归用例）
    const outsideDir = path.join(tmp, 'outside');
    await fsp.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'L.Extern.2022.mp4');
    await fsp.copyFile(path.join(media, 'Smoke.B.2020.mp4'), outsideFile);
    await fetch(`${base}/api/vault/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [outsideFile], store: false }),
    });

    let linkItem = null;
    for (let i = 0; i < 40; i++) {
      const lib = await json(base, '/api/library');
      linkItem = (lib.data?.items ?? []).find((x) => x.name === 'L.Extern.2022.mp4');
      if (linkItem) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    check('原位条目已进库（准备被外部搬走）', linkItem?.source === 'link', JSON.stringify(linkItem?.source));

    if (linkItem) {
      const lClip = await fetch(`${base}/api/clips`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie },
        body: JSON.stringify({ title: 'L 剪缉', segments: [{ itemId: linkItem.id, start: 1, end: 2 }] }),
      }).then((r) => r.json());

      const linkSub = path.join(media, 'link-moved');
      await fsp.mkdir(linkSub, { recursive: true });
      await fsp.rename(outsideFile, path.join(linkSub, 'L.Extern.2022.mp4'));
      await fetch(`${base}/api/rescan`, { method: 'POST' });

      let landed = null;
      for (let i = 0; i < 60; i++) {
        const lib = await json(base, '/api/library');
        landed = (lib.data?.items ?? []).find((x) => x.name === 'L.Extern.2022.mp4' && x.source === 'library');
        if (landed && !lib.data?.scanning) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      check('搬进媒体目录后变回普通条目', landed?.source === 'library', JSON.stringify(landed?.source));

      const lSeg = (await json(base, `/api/clip/${lClip.clip?.id}`)).data?.segments?.[0]?.title ?? '';
      check('原位条目被外部搬走后剪缉仍能认回', Boolean(lSeg) && !lSeg.includes('已移除'), `segment=${lSeg}`);

      const linksNow = await json(base, '/api/library');
      const stillLinked = (linksNow.data?.items ?? []).some((x) => x.name === 'L.Extern.2022.mp4' && x.source === 'link');
      check('旧的原位登记不再重复出现', !stillLinked);
    }

    // ── 上传 ─────────────────────────────────────────────────
    const payload = await fsp.readFile(path.join(media, 'Smoke.B.2020.mp4'));
    const upload = await fetch(`${base}/api/upload?root=smoke&name=${encodeURIComponent('上传 测试.mp4')}`, {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    const uploadBody = await upload.json().catch(() => null);
    check('上传视频到媒体库', upload.ok && uploadBody?.ok === true, JSON.stringify(uploadBody));
    const uploaded = await fsp.stat(path.join(media, '上传 测试.mp4')).catch(() => null);
    check('上传文件真的落盘', Boolean(uploaded) && uploaded.size === payload.byteLength);

    const badType = await fetch(`${base}/api/upload?root=smoke&name=evil.exe`, {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/octet-stream' },
      body: 'MZ',
    });
    check('上传拒绝非视频扩展名', badType.status === 400, `实际 ${badType.status}`);

    const traversal = await fetch(`${base}/api/upload?root=smoke&name=${encodeURIComponent('../../escape.mp4')}`, {
      method: 'PUT',
      headers: { cookie, 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    const escaped = await fsp.stat(path.join(tmp, 'escape.mp4')).catch(() => null);
    check('上传不能穿越目录', !escaped && traversal.ok, `逃逸文件存在？${Boolean(escaped)}`);

    // ── 原位添加：文件不动，删库也不删文件 ───────────────────
    const linkedDir = path.join(tmp, 'linked');
    await fsp.mkdir(linkedDir, { recursive: true });
    const linkedFile = path.join(linkedDir, '原位 视频.mp4');
    await fsp.copyFile(movedFile, linkedFile);
    await fsp.copyFile(path.join(movedDir, 'Smoke.A.2020.chs.srt'), path.join(linkedDir, '原位 视频.chs.srt'));
    const linkRes = await fetch(`${base}/api/vault/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: [linkedFile], store: false }),
    });
    const linkBody = await linkRes.json().catch(() => null);
    const linkFileStill = await fsp.stat(linkedFile).then(() => true).catch(() => false);
    check('原位添加不移动原文件', linkRes.ok && linkBody?.linked?.length === 1 && linkFileStill, JSON.stringify(linkBody));

    let linkedItem = null;
    for (let i = 0; i < 40; i++) {
      const lib = await json(base, '/api/library');
      linkedItem = (lib.data?.items ?? []).find((x) => x.name === '原位 视频.mp4');
      if (linkedItem) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    check('原位条目出现在媒体库', linkedItem?.source === 'link' && linkedItem?.root === '原位添加', JSON.stringify(linkedItem));
    check('原位条目能配对同目录外挂字幕', (linkedItem?.subs ?? []).some((s) => s.kind === 'sidecar'), JSON.stringify(linkedItem?.subs));

    if (linkedItem) {
      const unlinked = await fetch(`${base}/api/item/${linkedItem.id}`, { method: 'DELETE' });
      check('从媒体库移出原位条目', unlinked.ok, `实际 ${unlinked.status}`);
      check('移出后原文件还在', await fsp.stat(linkedFile).then(() => true).catch(() => false));
      let gone = false;
      for (let i = 0; i < 40; i++) {
        const lib = await json(base, '/api/library');
        if (!(lib.data?.items ?? []).some((x) => x.name === '原位 视频.mp4')) {
          gone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      check('移出后媒体库不再显示', gone);
    }


    // ── 自动收纳跟随「存入保险箱」开关 ───────────────────────
    autoWatchDir = path.join(ROOT, '.tmp', `smoke-auto-${process.pid}`);
    await fsp.mkdir(autoWatchDir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    const autoLinkFile = path.join(autoWatchDir, '自动加入.2024.mp4');
    await fsp.copyFile(path.join(media, 'Smoke.B.2020.mp4'), autoLinkFile);
    await fsp.utimes(autoLinkFile, old, old);

    const modeRes = await fetch(`${base}/api/vault/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store: false }),
    });
    const vaultMode = await json(base, '/api/vault');
    check('保存「不存入保险箱」并持久化', modeRes.ok && vaultMode.data?.storeToVault === false, JSON.stringify(vaultMode.data?.storeToVault));

    const watchRes = await fetch(`${base}/api/vault/watch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: autoWatchDir, recursive: false }),
    });
    check('加入监视目录', watchRes.ok, `实际 ${watchRes.status}`);

    let autoItem = null;
    const collectLink = await fetch(`${base}/api/vault/collect`, { method: 'POST' });
    for (let i = 0; i < 40; i++) {
      const lib = await json(base, '/api/library');
      autoItem = (lib.data?.items ?? []).find((x) => x.name === '自动加入.2024.mp4');
      if (autoItem) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    check('自动收纳按开关原位加入媒体库', collectLink.ok && autoItem?.source === 'link', JSON.stringify(autoItem));
    check('自动收纳没有搬走原文件', await fsp.stat(autoLinkFile).then(() => true).catch(() => false));

    // 切回「存入保险箱」：同一监视目录的新文件会被移动
    await fetch(`${base}/api/vault/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store: true }),
    });
    const autoVaultFile = path.join(autoWatchDir, '自动收纳.2024.mp4');
    await fsp.copyFile(path.join(media, 'Smoke.B.2020.mp4'), autoVaultFile);
    await fsp.utimes(autoVaultFile, old, old);
    const collectVault = await fetch(`${base}/api/vault/collect`, { method: 'POST' });
    check('切回存入保险箱后自动收纳会移动原文件', collectVault.ok && !(await fsp.stat(autoVaultFile).then(() => true).catch(() => false)));

    await fetch(`${base}/api/vault/watch?path=${encodeURIComponent(autoWatchDir)}`, { method: 'DELETE' });
    if (autoItem) await fetch(`${base}/api/item/${autoItem.id}`, { method: 'DELETE' });
    await fetch(`${base}/api/vault/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store: false }),
    });

    // ── 目录即时发现 ─────────────────────────────────────────
    if (ffmpegOk) {
      await fsp.copyFile(path.join(media, 'Smoke.B.2020.mp4'), path.join(media, 'Watch.Test.2020.mp4'));
      let seen = false;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 300));
        const now = await json(base, '/api/library');
        if ((now.data?.items ?? []).some((x) => x.title === 'Watch Test')) {
          seen = true;
          break;
        }
      }
      check('拷进目录的文件 6 秒内自动出现', seen);
    }

    // ── 备份 ─────────────────────────────────────────────────
    const exported = await fetch(`${base}/api/export`, { headers: { cookie } });
    const bundle = await exported.json().catch(() => null);
    check(
      '导出备份包含进度与档案',
      Boolean(exported.ok && bundle?.progress && bundle?.profiles),
      `progress=${bundle?.progress ? 'ok' : 'null'} profiles=${bundle?.profiles ? 'ok' : 'null'}`,
    );

    const imported = await fetch(`${base}/api/import`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    });
    check('导入备份成功', imported.ok, `实际 ${imported.status}`);

    // ── 页面可访问 ───────────────────────────────────────────
    for (const page of ['/', '/vault', '/bookmarks', '/series/abc123']) {
      const res = await fetch(base + page);
      check(`页面 ${page} 可访问`, res.ok && (res.headers.get('content-type') ?? '').includes('text/html'), `实际 ${res.status}`);
      await res.arrayBuffer();
    }
  } finally {
    if (autoWatchDir) await fsp.rm(autoWatchDir, { recursive: true, force: true }).catch(() => {});
    proc.kill();
    await new Promise((r) => setTimeout(r, 300));
    if (KEEP) {
      console.log(`\n临时目录保留在：${tmp}`);
    } else {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
    if (failures) {
      console.log('\n服务端日志（末尾 40 行）：');
      console.log(log.join('').split('\n').slice(-40).join('\n'));
    }
  }

  console.log(`\n${results.length - failures}/${results.length} 项通过`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('冒烟测试异常：', err);
  process.exit(1);
});
