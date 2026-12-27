// 虚拟影片的 sample table：样本上万时表项必须写进 Buffer，不能展开成函数参数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildVirtualMovie } from '../server/mp4virtual.mjs';

const COUNT = 45000;
const TIMESCALE = 30000;
const FPS = 30;
const SECONDS = COUNT / FPS;

/** 30fps 带抖动 + 循环 ctts，逼近真实 B 帧片的表结构 @param {number} count */
function makeTrack(count) {
  const sizes = new Uint32Array(count);
  const offsets = new Float64Array(count);
  const dts = new Float64Array(count);
  const cts = new Float64Array(count);
  const sync = new Uint8Array(count);
  let pos = 0;
  let tick = 0;
  for (let i = 0; i < count; i++) {
    sizes[i] = 3000 + (i % 7);
    offsets[i] = pos;
    pos += sizes[i];
    dts[i] = tick;
    tick += Math.round(TIMESCALE / FPS) + (i % 5 === 0 ? 1 : 0);
    cts[i] = (i % 3) * 1000;
    sync[i] = i % FPS === 0 ? 1 : 0;
  }
  return {
    kind: 'video',
    id: 1,
    timescale: TIMESCALE,
    codec: 'avc1.4d4028',
    stsd: Buffer.alloc(8),
    configKey: 'k',
    width: 1920,
    height: 1080,
    channels: 0,
    sampleRate: 0,
    count,
    sizes,
    offsets,
    dts,
    cts,
    sync,
    duration: tick,
  };
}

/** @param {Buffer} head @param {string} type @param {number} skip 类型之后的字节数 */
function entryCount(head, type, skip) {
  const at = head.indexOf(Buffer.from(type, 'latin1'));
  assert.ok(at > 0, `moov 里找不到 ${type}`);
  return head.readUInt32BE(at + 4 + skip);
}

test('45000 个样本能生成完整的 moov', () => {
  const track = makeTrack(COUNT);
  const layout = buildVirtualMovie([{ path: 'src.mp4', video: track, audio: null, start: 0, end: SECONDS }]);

  assert.ok(layout.size > 0);
  assert.ok(Math.abs(layout.duration - SECONDS) < 2, `时长 ${layout.duration}`);
  assert.ok(layout.mappings.length > 0);

  // stts / ctts / stss：type 后是 version+flags(4)，再往后是 entry_count
  // 末尾几个样本会因对齐片尾被裁掉，所以用区间而不是精确值
  const cttsRuns = entryCount(layout.head, 'ctts', 4);
  assert.ok(cttsRuns > COUNT - FPS * 2 && cttsRuns <= COUNT, `ctts runs ${cttsRuns}`);
  const stssEntries = entryCount(layout.head, 'stss', 4);
  assert.ok(stssEntries > 1400 && stssEntries <= Math.ceil(COUNT / FPS), `stss ${stssEntries}`);
  const sttsRuns = entryCount(layout.head, 'stts', 4);
  assert.ok(sttsRuns > 1 && sttsRuns <= COUNT, `stts runs ${sttsRuns}`);
  // stsz：version+flags(4) + sample_size(4) 之后是 sample_count，必须和 ctts 的样本数一致
  assert.equal(entryCount(layout.head, 'stsz', 8), cttsRuns);
});
