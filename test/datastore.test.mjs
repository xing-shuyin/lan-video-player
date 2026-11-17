// 版本化存储：迁移、原子写、损坏/降级备份。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readVersioned, writeJsonAtomic } from '../server/datastore.mjs';

/** @returns {Promise<string>} */
async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'wp-store-'));
}

test('文件不存在时返回空数据且不写盘', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'progress.json');
  const res = await readVersioned(file, { version: 2, empty: () => ({ _v: 2, profiles: {} }) });
  assert.equal(res.existed, false);
  assert.equal(res.changed, false);
  assert.deepEqual(res.data, { _v: 2, profiles: {} });
  await assert.rejects(fsp.access(file));
});

test('v1 扁平进度迁移到 v2 分档，且可以重复读取', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'progress.json');
  await fsp.writeFile(file, JSON.stringify({ abc: { position: 30, duration: 100, finished: false, updatedAt: 1 } }));

  const migrated = await readVersioned(file, {
    version: 2,
    empty: () => ({ _v: 2, profiles: {} }),
    migrate: (data) => ({ profiles: { default: data } }),
  });
  assert.equal(migrated.changed, true);
  assert.equal(migrated.data._v, 2);
  assert.equal(migrated.data.profiles.default.abc.position, 30);

  await writeJsonAtomic(file, migrated.data);
  const again = await readVersioned(file, {
    version: 2,
    empty: () => ({ _v: 2, profiles: {} }),
    migrate: () => assert.fail('已经是 v2 不应再迁移'),
  });
  assert.equal(again.changed, false);
  assert.equal(again.data.profiles.default.abc.position, 30);
});

test('损坏的 JSON 会先备份再以空数据启动', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'clips.json');
  await fsp.writeFile(file, '{ 这不是 json');
  const res = await readVersioned(file, { version: 1, empty: () => ({ _v: 1, clips: [] }) });
  assert.equal(res.corrupted, true);
  assert.deepEqual(res.data, { _v: 1, clips: [] });
  const files = await fsp.readdir(dir);
  assert.ok(files.some((f) => f.startsWith('clips.json.bak-corrupt-')), files.join(','));
});

test('遇到更高版本时备份而不是写回旧结构', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'meta.json');
  await fsp.writeFile(file, JSON.stringify({ _v: 9, future: true }));
  const res = await readVersioned(file, { version: 1, empty: () => ({ _v: 1 }) });
  assert.equal(res.corrupted, true);
  const files = await fsp.readdir(dir);
  assert.ok(files.some((f) => f.startsWith('meta.json.bak-future-v9-')), files.join(','));
});

test('写入是原子的：并发写不会留下半截文件', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'bookmarks.json');
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => writeJsonAtomic(file, { _v: 1, round: i, items: Array.from({ length: 50 }, (_, k) => k) })),
  );
  const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
  assert.equal(parsed._v, 1);
  assert.equal(parsed.items.length, 50);
  const leftovers = (await fsp.readdir(dir)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});
