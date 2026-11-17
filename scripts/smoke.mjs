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

    // ── 鉴权 ─────────────────────────────────────────────────
    const authFile = JSON.parse(await fsp.readFile(path.join(tmp, '.data', 'auth.json'), 'utf8'));
    const token = authFile.secret;
    check('启动时生成管理令牌', typeof token === 'string' && token.length >= 32);

    const guestWrite = await fetch(`${base}/api/rescan`, { method: 'POST' });
    check('访客不能触发重扫', guestWrite.status === 401, `实际 ${guestWrite.status}`);

    const guestVault = await fetch(`${base}/api/vault`);
    check('访客读不到保险箱', guestVault.status === 401, `实际 ${guestVault.status}`);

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

    // ── 转码结果缓存 ────────────────────────────────
    if (ffmpegOk) {
      const guestCache = await fetch(`${base}/api/rendition`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: a.id }),
      });
      check('访客不能排缓存任务（要花 CPU）', guestCache.status === 401, `实际 ${guestCache.status}`);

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
    const guestClip = await fetch(`${base}/api/clips`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '访客剪辑', segments: [{ itemId: a.id, start: 1, end: 2 }] }),
    });
    check('访客不能创建剪辑（剪辑是共享状态）', guestClip.status === 401, `实际 ${guestClip.status}`);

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
    for (const page of ['/', '/vault', '/bookmarks', '/series/abc123', '/njav', '/njav-watch']) {
      const res = await fetch(base + page);
      check(`页面 ${page} 可访问`, res.ok && (res.headers.get('content-type') ?? '').includes('text/html'), `实际 ${res.status}`);
      await res.arrayBuffer();
    }
  } finally {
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
