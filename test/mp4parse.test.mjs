// 顶层 box 遍历：>4GiB 的 mdat 用 64 位长度，后面仍然必须能找到 moov。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readMp4Index } from '../server/mp4parse.mjs';

/** @param {string} type @param {Buffer} payload */
function box(type, payload) {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(buf.length, 0);
  buf.write(type, 4, 'latin1');
  payload.copy(buf, 8);
  return buf;
}

/** 64 位尺寸：size 字段写 1，真实长度放在后 8 字节 @param {string} type @param {Buffer} payload */
function wideBox(type, payload) {
  const buf = Buffer.alloc(16 + payload.length);
  buf.writeUInt32BE(1, 0);
  buf.write(type, 4, 'latin1');
  buf.writeBigUInt64BE(BigInt(buf.length), 8);
  payload.copy(buf, 16);
  return buf;
}

/** @param {Buffer} data */
async function writeTemp(data) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-mp4-'));
  const file = path.join(dir, 'sample.mp4');
  await fsp.writeFile(file, data);
  return file;
}

test('64 位 mdat 后面的 moov 能被找到', async () => {
  const file = await writeTemp(
    Buffer.concat([box('ftyp', Buffer.alloc(24)), wideBox('mdat', Buffer.alloc(4096)), box('moov', Buffer.alloc(0))]),
  );
  // 走到 moov 才会报“没有视频轨道”；修复前这里报的是“找不到 moov”
  await assert.rejects(readMp4Index(file), /没有视频轨道/);
});

test('32 位 mdat 仍然照常跳过', async () => {
  const file = await writeTemp(
    Buffer.concat([box('ftyp', Buffer.alloc(24)), box('mdat', Buffer.alloc(4096)), box('moov', Buffer.alloc(0))]),
  );
  await assert.rejects(readMp4Index(file), /没有视频轨道/);
});

test('box 尺寸越过文件末尾时停下而不是死循环', async () => {
  const bogus = Buffer.alloc(16);
  bogus.writeUInt32BE(1, 0);
  bogus.write('mdat', 4, 'latin1');
  bogus.writeBigUInt64BE(0xffffffffffn, 8);
  const file = await writeTemp(Buffer.concat([box('ftyp', Buffer.alloc(24)), bogus]));
  await assert.rejects(readMp4Index(file), /找不到 moov/);
});
