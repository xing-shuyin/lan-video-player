// 身份登记表：只有「旧路径真的消失 + 指纹唯一」才认回旧 id；有歧义就宁可不动。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Identity, fingerprint } from '../server/identity.mjs';

/** @param {Partial<{size:number,duration:number,width:number,height:number}>} over */
function meta(over = {}) {
  return { size: 1000, duration: 12.5, width: 1920, height: 1080, ...over };
}

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-identity-'));
  const dataDir = path.join(dir, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  const identity = new Identity({ dataDir });
  await identity.load();
  return { dir, dataDir, identity };
}

test('指纹需要 size 与时长，缺一个就不认', () => {
  assert.match(fingerprint(meta()), /^1000:12500:1920x1080$/);
  assert.equal(fingerprint(meta({ duration: 0 })), '');
  assert.equal(fingerprint(meta({ size: 0 })), '');
});

test('旧路径消失后，新路径靠指纹认回旧 id', async () => {
  const { dir, identity } = await setup();
  const oldPath = path.join(dir, 'old.mp4');
  await fsp.writeFile(oldPath, 'x');
  const fp = fingerprint(meta());

  identity.beginScan([oldPath]);
  identity.sight('id-a', { absPath: oldPath, fp });
  await identity.endScan();

  await fsp.rm(oldPath);
  await identity.beginScan([path.join(dir, 'new.mp4')]);
  const claimed = identity.claim({ absPath: path.join(dir, 'new.mp4'), fp });
  assert.deepEqual(claimed, { id: 'id-a', absPath: oldPath });
  // 同一份记录不能被第二个新路径再认一次
  assert.equal(identity.claim({ absPath: path.join(dir, 'other.mp4'), fp }), null);
});

test('旧路径还在磁盘上（另一份拷贝）时不算移动', async () => {
  const { dir, identity } = await setup();
  const oldPath = path.join(dir, 'old.mp4');
  await fsp.writeFile(oldPath, 'x');
  const fp = fingerprint(meta());
  identity.beginScan([oldPath]);
  identity.sight('id-a', { absPath: oldPath, fp });
  await identity.endScan();

  // 没报给 beginScan = 这轮没扫到，但文件还在磁盘上：不能当成被搬走了
  await identity.beginScan([]);
  assert.equal(identity.claim({ absPath: path.join(dir, 'copy.mp4'), fp }), null);
});

test('两个候选指纹相同＝有歧义，一律不认', async () => {
  const { dir, identity } = await setup();
  const fp = fingerprint(meta());
  const p1 = path.join(dir, 'a.mp4');
  const p2 = path.join(dir, 'b.mp4');
  await fsp.writeFile(p1, 'x');
  await fsp.writeFile(p2, 'x');
  identity.beginScan([p1, p2]);
  identity.sight('id-a', { absPath: p1, fp });
  identity.sight('id-b', { absPath: p2, fp });
  await identity.endScan();

  await fsp.rm(p1);
  await fsp.rm(p2);
  await identity.beginScan([]);
  assert.equal(identity.claim({ absPath: path.join(dir, 'c.mp4'), fp }), null);
});

test('记录会落盘，重启后仍能认回', async () => {
  const { dir, dataDir, identity } = await setup();
  const oldPath = path.join(dir, 'old.mp4');
  await fsp.writeFile(oldPath, 'x');
  const fp = fingerprint(meta());
  identity.beginScan([oldPath]);
  identity.sight('id-a', { absPath: oldPath, fp });
  await identity.endScan();
  await fsp.rm(oldPath);

  const reloaded = new Identity({ dataDir });
  await reloaded.load();
  assert.equal(reloaded.size, 1);
  await reloaded.beginScan([]);
  assert.deepEqual(reloaded.claim({ absPath: path.join(dir, 'new.mp4'), fp }), { id: 'id-a', absPath: oldPath });
});
