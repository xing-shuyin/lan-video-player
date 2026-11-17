// 转码结果缓存：键必须跟着源文件和编码参数走，索引只认「meta + 正片都在」的条目，
// 超出上限时按最久没用回收 —— 这几条错了，用户就会看到过期/损坏的缓存，或者磁盘慢慢被吃满。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { keyFor } from '../server/rendition.mjs';
import { normalizeParams } from '../server/transcode.mjs';

/** @returns {Promise<string>} */
async function tmpCache() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'lanplay-rendition-'));
}

const H264_ITEM = { id: 'abc123', size: 1000, mtime: 555, vcodec: 'h264', acodec: 'aac', height: 1080 };
const HEVC_ITEM = { id: 'def456', size: 2000, mtime: 777, vcodec: 'hevc', acodec: 'ac3', height: 1080 };

/**
 * 造一个看起来像已经缓存好的条目
 * @param {string} cacheDir
 * @param {string} key
 * @param {{ itemId?: string, bytes?: number, usedAt?: number, quality?: string }} [extra]
 */
async function writeRendition(cacheDir, key, extra = {}) {
  const dir = path.join(cacheDir, 'renditions', key);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'video.mp4'), Buffer.alloc(extra.bytes ?? 128));
  await fsp.writeFile(
    path.join(dir, 'meta.json'),
    JSON.stringify({
      key,
      itemId: extra.itemId ?? H264_ITEM.id,
      title: '示例',
      mode: 'remux',
      quality: extra.quality ?? 'auto',
      audio: 0,
      vault: false,
      bytes: extra.bytes ?? 128,
      duration: 60,
      width: 1920,
      height: 1080,
      encoder: 'libx264',
      origin: 'promote',
      source: { size: H264_ITEM.size, mtime: H264_ITEM.mtime },
      createdAt: 1,
      usedAt: extra.usedAt ?? 1,
    }),
  );
}

test('缓存键跟着 源文件 size/mtime + 编码参数 走', () => {
  const params = normalizeParams(H264_ITEM, { quality: 'auto' });
  const base = keyFor(H264_ITEM, params);

  assert.match(base, /^[0-9a-f]{16}$/, '键就是目录名，只能是小写十六进制');
  assert.equal(keyFor({ ...H264_ITEM }, normalizeParams(H264_ITEM, { quality: 'auto' })), base, '同样输入必须得到同样的键');

  // 文件被替换（size 或 mtime 变）→ 旧缓存必须失效
  assert.notEqual(keyFor({ ...H264_ITEM, size: 1001 }, params), base);
  assert.notEqual(keyFor({ ...H264_ITEM, mtime: 556 }, params), base);

  // 画质 / 音轨 / 模式任何一个不同都不能复用
  assert.notEqual(keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: '720' })), base);
  assert.notEqual(keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: 'auto', audio: 1 })), base);
  assert.notEqual(keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: 'auto', mode: 'video' })), base);
});

test('缓存参数与实时转码的取舍一致', () => {
  assert.equal(normalizeParams(H264_ITEM, {}).mode, 'remux', 'H.264 + AAC 只重封装');
  assert.equal(normalizeParams({ ...H264_ITEM, acodec: 'dts' }, {}).mode, 'audio', '音频不行只重编音频');
  assert.equal(normalizeParams(HEVC_ITEM, {}).mode, 'video', 'HEVC 必须重编视频');
  assert.equal(normalizeParams(H264_ITEM, { quality: '480' }).mode, 'video', '选了分辨率就必须重编码');
  assert.equal(normalizeParams(H264_ITEM, { quality: '不存在' }).quality, 'auto', '非法画质回落到原画');
  assert.equal(normalizeParams(H264_ITEM, { audio: -1 }).audio, 0, '负数音轨回落到默认');
});

test('启动时只保留 meta 与正片都在的条目', async () => {
  const cacheDir = await tmpCache();
  const { Renditions } = await import('../server/rendition.mjs');
  const params = normalizeParams(H264_ITEM, {});
  const goodKey = keyFor(H264_ITEM, params);

  await writeRendition(cacheDir, goodKey);
  // 残留的临时目录、没有 meta 的目录、meta 说得好但正片没了的目录
  await fsp.mkdir(path.join(cacheDir, 'renditions', '.tmp-x'), { recursive: true });
  await fsp.mkdir(path.join(cacheDir, 'renditions', 'ffffffffffffffff'), { recursive: true });
  await fsp.mkdir(path.join(cacheDir, 'renditions', 'eeeeeeeeeeeeeeee'), { recursive: true });
  await fsp.writeFile(
    path.join(cacheDir, 'renditions', 'eeeeeeeeeeeeeeee', 'meta.json'),
    JSON.stringify({ key: 'eeeeeeeeeeeeeeee', itemId: 'x', bytes: 1, usedAt: 1 }),
  );

  const store = new Renditions({ cacheDir });
  assert.equal(await store.init(), 1);
  assert.ok(store.get(goodKey), '好条目必须留下');
  assert.equal(store.get('eeeeeeeeeeeeeeee'), null, '正片丢了的条目要清掉');
  assert.equal(await fsp.access(path.join(cacheDir, 'renditions', '.tmp-x')).then(() => true, () => false), false);
  assert.equal(store.fileFor(goodKey, 'video.mp4'), path.join(cacheDir, 'renditions', goodKey, 'video.mp4'));
});

test('缓存文件只认 video.mp4，挡住路径穿越', async () => {
  const cacheDir = await tmpCache();
  const { Renditions } = await import('../server/rendition.mjs');
  const key = keyFor(H264_ITEM, normalizeParams(H264_ITEM, {}));
  await writeRendition(cacheDir, key);

  const store = new Renditions({ cacheDir });
  await store.init();

  assert.equal(store.fileFor(key, '../meta.json'), null);
  assert.equal(store.fileFor(key, 'index.m3u8'), null);
  assert.equal(store.fileFor('../../etc/passwd', 'video.mp4'), null);
  assert.equal(store.fileFor('0123456789abcdef', 'video.mp4'), null, '没登记过的键不给文件');
  assert.equal(store.urlFor(key), `/rendition/${key}/video.mp4`);
});

test('超过上限时回收最久没播的那份，刚播过的先留着', async () => {
  const cacheDir = await tmpCache();
  const { Renditions } = await import('../server/rendition.mjs');

  const old = keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: '720' }));
  const fresh = keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: '480' }));
  const now = Date.now();
  await writeRendition(cacheDir, old, { bytes: 800, usedAt: now - 86_400_000 });
  await writeRendition(cacheDir, fresh, { bytes: 800, usedAt: now });

  // 上限 1KB，两份共 1.6KB：只能牺牲最久没用的那份
  const store = new Renditions({ cacheDir, maxBytes: 1024 });
  await store.init();
  assert.ok(store.get(fresh), '刚播过的不能被回收');
  assert.equal(store.get(old), null, '最久没用的应被回收');
  assert.equal(store.stats().bytes, 800);
});

test('列表只返回某部片自己的版本', async () => {
  const cacheDir = await tmpCache();
  const { Renditions } = await import('../server/rendition.mjs');
  const mine = keyFor(H264_ITEM, normalizeParams(H264_ITEM, { quality: '720' }));
  const other = keyFor(HEVC_ITEM, normalizeParams(HEVC_ITEM, {}));
  await writeRendition(cacheDir, mine, { itemId: H264_ITEM.id, quality: '720' });
  await writeRendition(cacheDir, other, { itemId: HEVC_ITEM.id });

  const store = new Renditions({ cacheDir });
  await store.init();
  const list = store.listFor(H264_ITEM.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].quality, '720');
  assert.equal(list[0].bytes, 128);
});
