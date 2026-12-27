// MP4 索引：只解析 moov 里的 sample table，为"零拷贝剪辑"提供样本级时间轴与字节偏移
//
// 这里不写任何媒体数据，只读出三样东西：
//   1) 每个样本在文件里的绝对偏移和长度  → 剪辑时直接用 Range 取原文件字节
//   2) 每个样本的 DTS/PTS               → 重排成一条连续时间轴
//   3) 关键帧位置                        → 剪点必须落在关键帧上，否则解码器起不来
//
// 只认 H.264 + AAC 的 MP4/MOV；其它格式由调用方回退到转码路径。
import fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';

/** @param {Buffer} buf */
function hash(buf) {
  return createHash('sha1').update(buf).digest('hex').slice(0, 12);
}

/** moov 超过这个大小就认为不正常（正常 2 小时电影 5~15MB） */
const MAX_MOOV = 64 * 1024 * 1024;

/**
 * @typedef {object} Mp4Track
 * @property {'video'|'audio'} kind
 * @property {number} id
 * @property {number} timescale 每秒的 tick 数
 * @property {string} codec 例如 avc1.64001f / mp4a.40.2
 * @property {Buffer} stsd 完整的 stsd box（含 box header），写虚拟文件时原样抄
 * @property {string} configKey 解码器配置指纹，剪辑只允许 configKey 相同的片段
 * @property {number} width
 * @property {number} height
 * @property {number} channels
 * @property {number} sampleRate
 * @property {number} count 样本数
 * @property {Uint32Array} sizes
 * @property {Float64Array} offsets 文件绝对偏移
 * @property {Float64Array} dts 解码时间戳（tick）
 * @property {Float64Array} cts pts - dts（tick，可为负）
 * @property {Uint8Array} sync 1 = 关键帧
 * @property {number} duration tick
 */

/**
 * @typedef {object} Mp4Index
 * @property {string} path
 * @property {number} size
 * @property {Mp4Track|null} video
 * @property {Mp4Track|null} audio
 */

/**
 * @typedef {object} Box
 * @property {string} type
 * @property {number} start
 * @property {number} body
 * @property {number} end
 */

/**
 * 读出一个 MP4 的索引。失败时抛错，错误信息直接可以展示给用户。
 * @param {string} absPath
 * @returns {Promise<Mp4Index>}
 */
export async function readMp4Index(absPath) {
  let fh;
  try {
    fh = await fsp.open(absPath, 'r');
  } catch {
    throw new Error('文件打不开');
  }
  try {
    const stat = await fh.stat();
    const moov = await readTopLevelBox(fh, 'moov', stat.size);
    if (!moov) throw new Error('不是有效的 MP4（找不到 moov）');

    const root = /** @type {Box} */ ({ type: 'moov', start: 0, body: 8, end: moov.length });
    /** @type {Mp4Track[]} */
    const tracks = [];
    for (const trak of children(moov, root, 'trak')) {
      const track = parseTrak(moov, trak);
      if (track) tracks.push(track);
    }

    const video = tracks.find((t) => t.kind === 'video') ?? null;
    const audio = tracks.find((t) => t.kind === 'audio') ?? null;
    if (!video) throw new Error('这个文件里没有视频轨道');

    return { path: absPath, size: stat.size, video, audio };
  } finally {
    await fh.close();
  }
}

/**
 * 在文件顶层按 box 逐个跳，读出指定类型的 box 内容
 * @param {import('node:fs/promises').FileHandle} fh
 * @param {string} want
 * @param {number} size
 * @returns {Promise<Buffer|null>}
 */
async function readTopLevelBox(fh, want, size) {
  const head = Buffer.alloc(16);
  let pos = 0;
  while (pos + 8 <= size) {
    await readExact(fh, head, 8, pos);
    let boxSize = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let header = 8;
    if (boxSize === 1) {
      // readExact 从缓冲区的偏移 0 开始写：复用 head 会把 64 位长度落在 0..8，
      // 再按 8..16 读回来只有 0，>4GiB 的 mdat 就会被当成空 box，永远找不到 moov。
      const wide = Buffer.alloc(8);
      await readExact(fh, wide, 8, pos + 8);
      boxSize = Number(wide.readBigUInt64BE(0));
      header = 16;
    } else if (boxSize === 0) {
      boxSize = size - pos;
    }
    if (!Number.isSafeInteger(boxSize) || boxSize < header || pos + boxSize > size) return null;
    if (type === want) {
      if (boxSize > MAX_MOOV) throw new Error('moov 异常大，拒绝解析');
      const buf = Buffer.alloc(boxSize);
      await readExact(fh, buf, boxSize, pos);
      return buf;
    }
    pos += boxSize;
  }
  return null;
}

/**
 * @param {import('node:fs/promises').FileHandle} fh
 * @param {Buffer} buf
 * @param {number} len
 * @param {number} pos
 * @returns {Promise<void>}
 */
async function readExact(fh, buf, len, pos) {
  let done = 0;
  while (done < len) {
    const { bytesRead } = await fh.read(buf, done, len - done, pos + done);
    if (!bytesRead) throw new Error('文件被截断');
    done += bytesRead;
  }
}

/**
 * 遍历某个 box 的直接子 box
 * @param {Buffer} buf
 * @param {Box} parent
 * @param {string} [type]
 * @returns {Box[]}
 */
function children(buf, parent, type) {
  /** @type {Box[]} */
  const out = [];
  let pos = parent.body;
  while (pos + 8 <= parent.end) {
    let size = buf.readUInt32BE(pos);
    const t = buf.toString('latin1', pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > parent.end) break;
      size = Number(buf.readBigUInt64BE(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = parent.end - pos;
    }
    if (size < header || pos + size > parent.end) break;
    if (!type || t === type) out.push({ type: t, start: pos, body: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}

/**
 * @param {Buffer} buf
 * @param {Box} parent
 * @param {string} type
 * @returns {Box|null}
 */
function child(buf, parent, type) {
  return children(buf, parent, type)[0] ?? null;
}

/* ────────────────────────────── 轨道 ────────────────────────────── */

/**
 * @param {Buffer} buf
 * @param {Box} trak
 * @returns {Mp4Track|null}
 */
function parseTrak(buf, trak) {
  const mdia = child(buf, trak, 'mdia');
  if (!mdia) return null;
  const mdhd = child(buf, mdia, 'mdhd');
  const hdlr = child(buf, mdia, 'hdlr');
  const minf = child(buf, mdia, 'minf');
  const stbl = minf ? child(buf, minf, 'stbl') : null;
  if (!mdhd || !hdlr || !stbl) return null;

  const handler = buf.toString('latin1', hdlr.body + 8, hdlr.body + 12);
  if (handler !== 'vide' && handler !== 'soun') return null;

  const mdhdVersion = buf[mdhd.body];
  const timescale = mdhdVersion === 1 ? buf.readUInt32BE(mdhd.body + 20) : buf.readUInt32BE(mdhd.body + 12);
  if (!timescale) return null;

  const tkhd = child(buf, trak, 'tkhd');
  const trackId = tkhd ? readTrackId(buf, tkhd) : 0;

  const stsd = child(buf, stbl, 'stsd');
  if (!stsd) return null;
  const entry = firstSampleEntry(buf, stsd);
  if (!entry) return null;

  const samples = readSampleTable(buf, stbl);
  if (!samples.count) return null;

  const kind = handler === 'vide' ? 'video' : 'audio';
  const info = describeEntry(buf, entry, kind);
  const stsdBytes = Buffer.from(buf.subarray(stsd.start, stsd.end));
  const configKey = `${kind}|${info.codec}|${info.width}x${info.height}|${info.channels}|${info.sampleRate}|${info.configHash}`;

  return {
    kind,
    id: trackId,
    timescale,
    codec: info.codec,
    stsd: stsdBytes,
    configKey,
    width: info.width,
    height: info.height,
    channels: info.channels,
    sampleRate: info.sampleRate,
    count: samples.count,
    sizes: samples.sizes,
    offsets: samples.offsets,
    dts: samples.dts,
    cts: samples.cts,
    sync: samples.sync,
    duration: samples.duration,
  };
}

/**
 * @param {Buffer} buf
 * @param {Box} tkhd
 */
function readTrackId(buf, tkhd) {
  return buf[tkhd.body] === 1 ? buf.readUInt32BE(tkhd.body + 20) : buf.readUInt32BE(tkhd.body + 12);
}

/**
 * stsd 里第一个 sample entry 的 box 范围
 * @param {Buffer} buf
 * @param {Box} stsd
 * @returns {Box|null}
 */
function firstSampleEntry(buf, stsd) {
  const count = buf.readUInt32BE(stsd.body + 4);
  if (!count) return null;
  const pos = stsd.body + 8;
  const size = buf.readUInt32BE(pos);
  if (size < 8 || pos + size > stsd.end) return null;
  return { type: buf.toString('latin1', pos + 4, pos + 8), start: pos, body: pos + 8, end: pos + size };
}

/**
 * @typedef {object} EntryInfo
 * @property {string} codec
 * @property {number} width
 * @property {number} height
 * @property {number} channels
 * @property {number} sampleRate
 * @property {string} configHash
 */

/**
 * @param {Buffer} buf
 * @param {Box} entry
 * @param {'video'|'audio'} kind
 * @returns {EntryInfo}
 */
function describeEntry(buf, entry, kind) {
  if (kind === 'video') {
    const width = buf.readUInt16BE(entry.start + 32);
    const height = buf.readUInt16BE(entry.start + 34);
    const avcC = child(buf, { ...entry, body: entry.start + 86 }, 'avcC');
    if (entry.type === 'avc1' || entry.type === 'avc3') {
      if (!avcC) return { codec: 'avc1', width, height, channels: 0, sampleRate: 0, configHash: 'none' };
      const profile = buf[avcC.body + 1];
      const compat = buf[avcC.body + 2];
      const level = buf[avcC.body + 3];
      const hex = (/** @type {number} */ n) => n.toString(16).toUpperCase().padStart(2, '0');
      return {
        codec: `avc1.${hex(profile)}${hex(compat)}${hex(level)}`,
        width,
        height,
        channels: 0,
        sampleRate: 0,
        configHash: hash(buf.subarray(avcC.body, avcC.end)),
      };
    }
    const other = entry.type === 'hvc1' || entry.type === 'hev1' ? 'hevc' : entry.type;
    return { codec: other, width, height, channels: 0, sampleRate: 0, configHash: other };
  }

  const channels = buf.readUInt16BE(entry.start + 16);
  const sampleRate = buf.readUInt32BE(entry.start + 24) >>> 16;
  const esds = child(buf, { ...entry, body: entry.start + 36 }, 'esds');
  if (entry.type === 'mp4a') {
    const info = esds ? readEsds(buf, esds) : { oti: 0, asc: null };
    const oti = info.oti;
    const codec = oti === 0x6b ? 'mp3' : oti === 0x40 || oti === 0x67 ? 'aac' : `mp4a.${oti.toString(16)}`;
    return {
      codec,
      width: 0,
      height: 0,
      channels,
      sampleRate,
      // 只比 AudioSpecificConfig：不同编码器写出来的 esds 外壳不一样，但能解就能拼
      configHash: info.asc ? hash(info.asc) : codec,
    };
  }
  const map = /** @type {Record<string, string>} */ ({ 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', fLaC: 'flac', alac: 'alac' });
  const codec = map[entry.type] ?? entry.type;
  return { codec, width: 0, height: 0, channels, sampleRate, configHash: codec };
}

/**
 * 递归解析 esds 里的描述符，取 objectTypeIndication 与 AudioSpecificConfig
 * @param {Buffer} buf
 * @param {Box} esds
 * @returns {{ oti: number, asc: Buffer|null }}
 */
function readEsds(buf, esds) {
  /** @type {{ oti: number, asc: Buffer|null }} */
  const out = { oti: 0, asc: null };
  walkDescriptors(buf, esds.body + 4, esds.end, out);
  return out;
}

/**
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} end
 * @param {{ oti: number, asc: Buffer|null }} out
 */
function walkDescriptors(buf, start, end, out) {
  let pos = start;
  while (pos < end) {
    const tag = buf[pos++];
    let len = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const b = buf[pos++];
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    const bodyStart = pos;
    const bodyEnd = Math.min(end, pos + len);
    if (bodyEnd <= bodyStart) break;

    if (tag === 0x03) {
      // ES_Descriptor：ES_ID(2) + flags(1) + 可选字段
      const flags = buf[bodyStart + 2];
      let p = bodyStart + 3;
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + (buf[p] ?? 0);
      if (flags & 0x20) p += 2;
      walkDescriptors(buf, p, bodyEnd, out);
    } else if (tag === 0x04) {
      out.oti = buf[bodyStart];
      walkDescriptors(buf, bodyStart + 13, bodyEnd, out);
    } else if (tag === 0x05) {
      out.asc = Buffer.from(buf.subarray(bodyStart, bodyEnd));
    }
    pos = bodyEnd;
  }
}

/* ────────────────────────────── sample table ────────────────────────────── */

/**
 * @typedef {object} SampleTable
 * @property {number} count
 * @property {Uint32Array} sizes
 * @property {Float64Array} offsets
 * @property {Float64Array} dts
 * @property {Float64Array} cts
 * @property {Uint8Array} sync
 * @property {number} duration
 */

/**
 * @param {Buffer} buf
 * @param {Box} stbl
 * @returns {SampleTable}
 */
function readSampleTable(buf, stbl) {
  const stsz = child(buf, stbl, 'stsz');
  const stz2 = child(buf, stbl, 'stz2');
  const stts = child(buf, stbl, 'stts');
  const stsc = child(buf, stbl, 'stsc');
  const stco = child(buf, stbl, 'stco');
  const co64 = child(buf, stbl, 'co64');

  if (!stts || !stsc || (!stco && !co64) || (!stsz && !stz2)) {
    return emptyTable();
  }

  const { count, sizes } = readSizes(buf, stsz, stz2);
  if (!count) return emptyTable();

  const offsets = readOffsets(buf, stsc, /** @type {Box} */ (stco ?? co64), sizes, count);
  const { dts, duration } = readTimings(buf, stts, count);
  const cts = readCts(buf, child(buf, stbl, 'ctts'), count);
  const sync = readSync(buf, child(buf, stbl, 'stss'), count);

  return { count, sizes, offsets, dts, cts, sync, duration };
}

/** @returns {SampleTable} */
function emptyTable() {
  return {
    count: 0,
    sizes: new Uint32Array(0),
    offsets: new Float64Array(0),
    dts: new Float64Array(0),
    cts: new Float64Array(0),
    sync: new Uint8Array(0),
    duration: 0,
  };
}

/**
 * @param {Buffer} buf
 * @param {Box|null} stsz
 * @param {Box|null} stz2
 */
function readSizes(buf, stsz, stz2) {
  if (stsz) {
    const uniform = buf.readUInt32BE(stsz.body + 4);
    const count = buf.readUInt32BE(stsz.body + 8);
    const sizes = new Uint32Array(count);
    if (uniform) {
      sizes.fill(uniform);
    } else {
      for (let i = 0; i < count; i++) sizes[i] = buf.readUInt32BE(stsz.body + 12 + i * 4);
    }
    return { count, sizes };
  }
  // stz2：紧凑位宽
  if (!stz2) return { count: 0, sizes: new Uint32Array(0) };
  const fieldSize = buf[stz2.body + 7];
  const count = buf.readUInt32BE(stz2.body + 8);
  const sizes = new Uint32Array(count);
  const base = stz2.body + 12;
  for (let i = 0; i < count; i++) {
    if (fieldSize === 16) sizes[i] = buf.readUInt16BE(base + i * 2);
    else if (fieldSize === 8) sizes[i] = buf[base + i];
    else {
      const byte = buf[base + (i >> 1)];
      sizes[i] = i & 1 ? byte & 0x0f : byte >> 4;
    }
  }
  return { count, sizes };
}

/**
 * 每个样本在文件里的绝对偏移：stsc 把 chunk 映射到样本，stco 给 chunk 的起点
 * @param {Buffer} buf
 * @param {Box} stsc
 * @param {Box} co
 * @param {Uint32Array} sizes
 * @param {number} count
 */
function readOffsets(buf, stsc, co, sizes, count) {
  const entries = buf.readUInt32BE(stsc.body + 4);
  /** @type {Array<{first:number, per:number}>} */
  const runs = [];
  for (let i = 0; i < entries; i++) {
    const p = stsc.body + 8 + i * 12;
    runs.push({ first: buf.readUInt32BE(p), per: buf.readUInt32BE(p + 4) });
  }

  const is64 = co.type === 'co64';
  const chunkCount = buf.readUInt32BE(co.body + 4);
  const offsets = new Float64Array(count);

  let runIdx = 0;
  let sample = 0;
  for (let chunk = 1; chunk <= chunkCount && sample < count; chunk++) {
    while (runIdx + 1 < runs.length && runs[runIdx + 1].first <= chunk) runIdx++;
    const per = runs[runIdx]?.per ?? 0;
    let pos = is64 ? Number(buf.readBigUInt64BE(co.body + 8 + (chunk - 1) * 8)) : buf.readUInt32BE(co.body + 8 + (chunk - 1) * 4);
    for (let k = 0; k < per && sample < count; k++) {
      offsets[sample] = pos;
      pos += sizes[sample];
      sample++;
    }
  }
  // chunk 表不全时补偏移，避免后面出现 NaN
  if (sample < count) {
    let pos = sample > 0 ? offsets[sample - 1] + sizes[sample - 1] : 0;
    for (; sample < count; sample++) {
      offsets[sample] = pos;
      pos += sizes[sample];
    }
  }
  return offsets;
}

/**
 * @param {Buffer} buf
 * @param {Box} stts
 * @param {number} count
 */
function readTimings(buf, stts, count) {
  const entries = buf.readUInt32BE(stts.body + 4);
  const dts = new Float64Array(count);
  let sample = 0;
  let t = 0;
  for (let i = 0; i < entries && sample < count; i++) {
    const p = stts.body + 8 + i * 8;
    const n = buf.readUInt32BE(p);
    const delta = buf.readUInt32BE(p + 4);
    for (let k = 0; k < n && sample < count; k++) {
      dts[sample] = t;
      t += delta;
      sample++;
    }
  }
  return { dts, duration: t };
}

/**
 * @param {Buffer} buf
 * @param {Box|null} ctts
 * @param {number} count
 */
function readCts(buf, ctts, count) {
  const cts = new Float64Array(count);
  if (!ctts) return cts;
  const signed = buf[ctts.body] === 1;
  const entries = buf.readUInt32BE(ctts.body + 4);
  let sample = 0;
  for (let i = 0; i < entries && sample < count; i++) {
    const p = ctts.body + 8 + i * 8;
    const n = buf.readUInt32BE(p);
    const off = signed ? buf.readInt32BE(p + 4) : buf.readUInt32BE(p + 4);
    for (let k = 0; k < n && sample < count; k++) {
      cts[sample] = off;
      sample++;
    }
  }
  return cts;
}

/**
 * @param {Buffer} buf
 * @param {Box|null} stss
 * @param {number} count
 */
function readSync(buf, stss, count) {
  const sync = new Uint8Array(count);
  if (!stss) {
    sync.fill(1); // 没有 stss = 全是同步样本
    return sync;
  }
  const entries = buf.readUInt32BE(stss.body + 4);
  for (let i = 0; i < entries; i++) {
    const n = buf.readUInt32BE(stss.body + 8 + i * 4);
    if (n >= 1 && n <= count) sync[n - 1] = 1;
  }
  return sync;
}

/* ────────────────────────────── 剪辑辅助 ────────────────────────────── */

/**
 * 把秒换算成样本下标，并回退到"不晚于该时刻的关键帧"
 * @param {Mp4Track} track
 * @param {number} seconds
 * @returns {number} 样本下标；找不到返回 -1
 */
export function keyframeAtOrBefore(track, seconds) {
  const idx = sampleAtOrBefore(track, seconds);
  for (let i = idx; i >= 0; i--) if (track.sync[i]) return i;
  for (let i = 0; i < track.count; i++) if (track.sync[i]) return i;
  return -1;
}

/**
 * 某个时刻之前最后的样本下标（含该样本）
 * @param {Mp4Track} track
 * @param {number} seconds
 */
export function sampleAtOrBefore(track, seconds) {
  const ticks = seconds * track.timescale;
  let lo = 0;
  let hi = track.count - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (track.dts[mid] <= ticks) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * 展示时间（秒）：pts = dts + cts
 * @param {Mp4Track} track
 * @param {number} i
 */
export function ptsAt(track, i) {
  return (track.dts[i] + track.cts[i]) / track.timescale;
}
