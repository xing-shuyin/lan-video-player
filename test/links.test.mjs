// 原位添加：只登记路径，不移动文件；删除只移出清单。校验失败要给出明确原因。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Links } from '../server/links.mjs';

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-links-'));
  const dataDir = path.join(dir, 'data');
  const root = path.join(dir, 'media');
  const protectedDir = path.join(dir, 'protected');
  const outside = path.join(dir, 'outside');
  await Promise.all([dataDir, root, protectedDir, outside].map((p) => fsp.mkdir(p, { recursive: true })));
  await fsp.writeFile(path.join(outside, 'a.mp4'), 'x');
  await fsp.writeFile(path.join(root, 'in-root.mp4'), 'x');
  await fsp.writeFile(path.join(protectedDir, 'secret.mp4'), 'x');
  await fsp.writeFile(path.join(outside, 'note.txt'), 'x');
  await fsp.writeFile(path.join(outside, 'empty.mp4'), '');
  return {
    dir,
    dataDir,
    root,
    protectedDir,
    outside,
    links: new Links({ dataDir, roots: [{ name: 'media', path: root }], protectedDirs: [protectedDir] }),
  };
}

test('登记库外视频：文件留在原位，重复登记幂等', async () => {
  const { outside, links } = await setup();
  await links.load();
  const file = path.join(outside, 'a.mp4');
  const first = await links.add([file]);
  assert.deepEqual(first.ok, [file]);
  assert.equal(first.failed.length, 0);
  assert.equal(links.has(file), true);
  const again = await links.add([file]);
  assert.equal(again.failed.length, 0);
  assert.equal(links.list().length, 1);
  assert.equal(await fsp.readFile(file, 'utf8'), 'x', '不应移动或改写原文件');
});

test('拒绝非视频、不存在、空文件、媒体库内和服务自己的目录', async () => {
  const { outside, root, protectedDir, links } = await setup();
  await links.load();
  const result = await links.add([
    path.join(outside, 'note.txt'),
    path.join(outside, 'missing.mp4'),
    path.join(outside, 'empty.mp4'),
    path.join(root, 'in-root.mp4'),
    path.join(protectedDir, 'secret.mp4'),
  ]);
  assert.equal(result.ok.length, 0);
  assert.equal(result.failed.length, 5);
  const errors = result.failed.map((f) => f.error).join(' | ');
  assert.match(errors, /不是视频文件/);
  assert.match(errors, /文件不存在/);
  assert.match(errors, /空文件/);
  assert.match(errors, /已经在媒体库里/);
  assert.match(errors, /服务自己的目录/);
});

test('登记表持久化，删除只移出清单', async () => {
  const { dataDir, root, outside, links } = await setup();
  await links.load();
  const file = path.join(outside, 'a.mp4');
  await links.add([file]);
  const again = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await again.load();
  assert.equal(again.has(file), true);

  assert.equal(await again.remove(file), true);
  assert.equal(again.has(file), false);
  assert.equal(await fsp.readFile(file, 'utf8'), 'x', '删除登记不能删原文件');
  const third = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await third.load();
  assert.equal(third.list().length, 0);
});

test('「存入保险箱」选择持久化，默认关闭', async () => {
  const { dataDir, root, outside, links } = await setup();
  await links.load();
  assert.equal(links.storeToVault, false);
  await links.setStoreToVault(true);
  assert.equal(links.storeToVault, true);
  const reloaded = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await reloaded.load();
  assert.equal(reloaded.storeToVault, true);
  const file = path.join(outside, 'a.mp4');
  await reloaded.add([file]);
  const third = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await third.load();
  assert.equal(third.storeToVault, true);
  assert.equal(third.has(file), true);
});

test('从库里删除的原位条目不会被自动收纳重新捡回来', async () => {
  const { dataDir, root, outside, links } = await setup();
  await links.load();
  const file = path.join(outside, 'a.mp4');
  await links.add([file]);
  await links.suppress(file);
  assert.equal(links.has(file), true, '删除后仍标记为已知，自动收纳要跳过');
  assert.equal(links.list().length, 0);

  const reloaded = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await reloaded.load();
  assert.equal(reloaded.has(file), true);
  assert.equal(reloaded.list().length, 0);

  await reloaded.add([file]);
  assert.equal(reloaded.list().length, 1, '手动重新加入可以解除跳过');
  const third = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await third.load();
  assert.equal(third.list().length, 1);
});

test('磁盘改名后登记表跟着换路径', async () => {
  const { dataDir, root, outside, links } = await setup();
  await links.load();
  const oldPath = path.join(outside, 'a.mp4');
  const newPath = path.join(outside, 'b.mp4');
  await links.add([oldPath]);
  await fsp.rename(oldPath, newPath);
  assert.equal(await links.replacePath(oldPath, newPath), true);
  assert.equal(links.has(oldPath), false);
  assert.equal(links.has(newPath), true);

  const reloaded = new Links({ dataDir, roots: [{ name: 'media', path: root }] });
  await reloaded.load();
  assert.deepEqual(reloaded.list().map((l) => l.absPath), [newPath]);
});
