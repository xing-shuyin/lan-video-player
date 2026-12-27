// 剪辑项目落盘后的自愈：坏片段不能让整条剪辑永远打不开。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Clips } from '../server/clips.mjs';

/** @param {unknown[]} segments */
async function loadWith(segments) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-clips-'));
  const data = { _v: 1, clips: [{ id: 'clip_1', title: 't', segments, createdAt: 0, updatedAt: 0 }] };
  await fsp.writeFile(path.join(dir, 'clips.json'), JSON.stringify(data));
  const clips = new Clips({
    dataDir: dir,
    library: /** @type {any} */ ({ get: () => null }),
    encoder: /** @type {any} */ ({ available: false }),
  });
  await clips.load();
  const clip = clips.get('clip_1');
  assert.ok(clip);
  return clip.segments;
}

test('结构损坏的片段被丢弃，能救的夹到合法范围', async () => {
  const segments = await loadWith([
    { itemId: 'a', start: 1, end: 2 },
    { itemId: '', start: 0, end: 10 },
    { itemId: 'a', start: Number.NaN, end: 10 },
    { itemId: 'a', start: '1', end: 10 },
    { itemId: 'a', start: 10, end: 10 },
    { itemId: 'a', start: -5, end: 5 },
  ]);
  assert.deepEqual(segments, [
    { itemId: 'a', start: 1, end: 2 },
    { itemId: 'a', start: 0, end: 5 },
  ]);
});

test('0 段的草稿不进媒体库列表', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-clips-'));
  const data = {
    _v: 1,
    clips: [
      { id: 'clip_empty', title: '空的', segments: [], createdAt: 0, updatedAt: 0 },
      { id: 'clip_full', title: '有片段', segments: [{ itemId: 'a', start: 1, end: 2 }], createdAt: 0, updatedAt: 0 },
    ],
  };
  await fsp.writeFile(path.join(dir, 'clips.json'), JSON.stringify(data));
  const clips = new Clips({
    dataDir: dir,
    library: /** @type {any} */ ({ get: () => null }),
    encoder: /** @type {any} */ ({ available: false }),
  });
  await clips.load();
  assert.deepEqual(clips.virtualItems().map((item) => item.id), ['clip_full']);
});
