// 虚拟影片：把若干原文件的样本重新排成一条 MP4 时间轴，但不复制任何媒体字节
//
// 产出的是一个"文件描述"：
//   head       ftyp + moov + mdat 头（全部现算，几百 KB）
//   mappings   mdat 里每一段字节对应哪个原文件的哪一段 → 由 Range 层直接透传
//
// 于是播放器看到的就是一个普通 MP4；拖动、倍速、原生解码全都免费。
import { keyframeAtOrBefore, sampleAtOrBefore } from './mp4parse.mjs';

/** mdat 分块上限：太小请求碎，太大影响音视频交错 */
const MAX_CHUNK_BYTES = 1024 * 1024;
const CHUNK_MS = 1000;
const MOVIE_TIMESCALE = 1000;

/**
 * @typedef {import('./mp4parse.mjs').Mp4Track} Mp4Track
 *
 * @typedef {object} ClipSource
 * @property {string} path
 * @property {Mp4Track} video
 * @property {Mp4Track|null} audio
 * @property {number} start 秒
 * @property {number} end 秒
 *
 * @typedef {object} Mapping
 * @property {number} vStart 虚拟文件内偏移
 * @property {number} len
 * @property {string} path 源文件
 * @property {number} srcStart 源文件内偏移
 *
 * @typedef {object} Chunk
 * @property {string} path
 * @property {number} srcStart
 * @property {number} len
 * @property {number} ms
 * @property {number} count
 *
 * @typedef {object} TrackTable
 * @property {'video'|'audio'} kind
 * @property {Buffer} stsd
 * @property {number} timescale
 * @property {number} width
 * @property {number} height
 * @property {number} count
 * @property {Uint32Array} sizes
 * @property {Float64Array} dts
 * @property {Float64Array} cts
 * @property {Uint8Array} sync
 * @property {Float64Array} chunkOffsets
 * @property {number[]} chunkCounts
 * @property {Chunk[]} chunks
 * @property {number} duration
 * @property {number} tail 最后一个样本的时长（tick）
 * @property {number} mediaTime 需要 elst 裁掉的前导 tick
 *
 * @typedef {object} Piece
 * @property {Mp4Track} track
 * @property {string} path
 * @property {number} i0
 * @property {number} i1
 * @property {number} ratio
 * @property {number} cumMs 该片段在总时间轴上的起点
 * @property {Float64Array} dtsRel
 * @property {Float64Array} ptsRel
 * @property {number} minPts 该片段最早的呈现时间（tick）
 */

/**
 * 把剪辑片段描述成一条虚拟影片
 * @param {ClipSource[]} clips
 */
export function buildVirtualMovie(clips) {
  if (!clips.length) throw new Error('剪辑里还没有片段');

  const videoTs = Math.max(...clips.map((c) => c.video.timescale));
  const audioTs = Math.max(1, ...clips.map((c) => c.audio?.timescale ?? 0));
  const hasAudio = clips.some((c) => c.audio && c.audio.count > 0);

  /** @type {Piece[]} */
  const videoPieces = [];
  /** @type {Piece[]} */
  const audioPieces = [];
  /** @type {Array<{start:number, end:number, duration:number}>} */
  const segments = [];

  let cumMs = 0;
  for (const clip of clips) {
    const v = clip.video;
    const i0 = keyframeAtOrBefore(v, clip.start);
    if (i0 < 0) throw new Error('找不到可用的关键帧');
    const i1 = lastPresentedAt(v, clip.end, i0);
    if (i1 < i0) throw new Error('片段太短，取不到任何一帧');

    const vPiece = makePiece(v, clip.path, i0, i1, videoTs, cumMs);
    const actualStart = vPiece.minPts / v.timescale;
    const actualEnd = Math.min(clip.end, lastPts(v, i0, i1));
    videoPieces.push(vPiece);

    if (clip.audio && clip.audio.count > 0) {
      const a = clip.audio;
      const a0 = Math.max(0, sampleAtOrBefore(a, actualStart));
      const a1 = lastPresentedAt(a, actualEnd, a0);
      if (a1 >= a0) audioPieces.push(makePiece(a, clip.path, a0, a1, audioTs, cumMs));
    }

    // 片段时长以画面为准：音频长短不齐不能改变时间轴
    let spanTicks = 0;
    for (let k = 0; k < vPiece.ptsRel.length; k++) {
      const end = vPiece.ptsRel[k] + sampleDuration(v, i0 + k) * vPiece.ratio;
      if (end > spanTicks) spanTicks = end;
    }
    const spanMs = Math.max(1, Math.round((spanTicks / videoTs) * 1000));
    segments.push({ start: round3(actualStart), end: round3(actualEnd), duration: round3(spanMs / 1000) });
    cumMs += spanMs;
  }

  const durationMs = Math.max(1, cumMs);
  const video = buildTrack(videoPieces, 'video', videoTs, durationMs);
  const audio = hasAudio ? buildTrack(audioPieces, 'audio', audioTs, durationMs) : null;
  const tables = audio && audio.count > 0 ? [video, audio] : [video];

  const payloadBytes = tables.reduce((sum, t) => sum + t.chunks.reduce((a, c) => a + c.len, 0), 0);
  const headerSize = payloadBytes + 8 > 0xffffffff ? 16 : 8;

  // moov 长度和 mdat 起点互相依赖：先用占位偏移量一遍尺寸，再重写真正的偏移
  const draft = Buffer.concat([ftyp(), makeMoov(tables, durationMs)]);
  const payloadStart = draft.length + headerSize;

  const { mappings, chunkOffsets } = layoutMdat(tables, payloadStart);
  for (const table of tables) table.chunkOffsets = chunkOffsets.get(table) ?? new Float64Array(0);

  const moov = makeMoov(tables, durationMs);
  const head = Buffer.concat([ftyp(), moov, mdatHeader(headerSize, payloadBytes)]);

  return {
    head,
    size: head.length + payloadBytes,
    duration: durationMs / 1000,
    mappings: mergeMappings(mappings),
    video,
    audio: audio && audio.count > 0 ? audio : null,
    segments,
  };
}

/** @param {number} n */
function round3(n) {
  return Math.round(n * 1000) / 1000;
}

/**
 * @param {Mp4Track} track
 * @param {string} path
 * @param {number} i0
 * @param {number} i1
 * @param {number} targetTs
 * @param {number} cumMs
 * @returns {Piece}
 */
function makePiece(track, path, i0, i1, targetTs, cumMs) {
  const n = i1 - i0 + 1;
  const ratio = targetTs / track.timescale;
  const dtsRel = new Float64Array(n);
  const ptsRel = new Float64Array(n);
  const dts0 = track.dts[i0];
  let minPts = Infinity;
  for (let k = 0; k < n; k++) {
    const i = i0 + k;
    const pts = track.dts[i] + track.cts[i];
    if (pts < minPts) minPts = pts;
  }
  for (let k = 0; k < n; k++) {
    const i = i0 + k;
    dtsRel[k] = Math.round((track.dts[i] - dts0) * ratio);
    ptsRel[k] = Math.round((track.dts[i] + track.cts[i] - minPts) * ratio);
  }
  return { track, path, i0, i1, ratio, cumMs, dtsRel, ptsRel, minPts };
}

/**
 * 一段样本里最晚的呈现时间（秒）
 * @param {Mp4Track} track
 * @param {number} i0
 * @param {number} i1
 */
function lastPts(track, i0, i1) {
  let max = 0;
  for (let i = i0; i <= i1; i++) {
    const pts = track.dts[i] + track.cts[i];
    if (pts > max) max = pts;
  }
  return max / track.timescale;
}

/**
 * 某个样本的时长（tick）
 * @param {Mp4Track} track
 * @param {number} i
 */
function sampleDuration(track, i) {
  if (i + 1 < track.count) return track.dts[i + 1] - track.dts[i];
  return Math.max(1, track.duration - track.dts[i]);
}

/**
 * 从 startIndex 起，展示时间不晚于 seconds 的最后一个样本
 * @param {Mp4Track} track
 * @param {number} seconds
 * @param {number} startIndex
 */
function lastPresentedAt(track, seconds, startIndex) {
  const ticks = seconds * track.timescale;
  let best = -1;
  for (let i = startIndex; i < track.count; i++) {
    if (track.dts[i] > ticks) break;
    const pts = track.dts[i] + track.cts[i];
    if (pts <= ticks + 0.5) best = i;
  }
  return best;
}

/**
 * 把片段拼成一条轨道：时间轴连续、关键帧保留、最后切成可映射的块
 * @param {Piece[]} pieces
 * @param {'video'|'audio'} kind
 * @param {number} timescale
 * @param {number} durationMs
 * @returns {TrackTable}
 */
function buildTrack(pieces, kind, timescale, durationMs) {
  // 重排延迟：B 帧会让 PTS 早于后面的 DTS，统一加一个常量避免 ctts 出现负数
  let delay = 0;
  for (const p of pieces) {
    for (let k = 0; k < p.ptsRel.length; k++) {
      const d = p.ptsRel[k] - p.dtsRel[k];
      if (d > delay) delay = d;
    }
  }

  /** @type {number[]} */
  const sizes = [];
  /** @type {number[]} */
  const dts = [];
  /** @type {number[]} */
  const cts = [];
  /** @type {number[]} */
  const sync = [];
  /** @type {Chunk[]} */
  const chunks = [];

  for (const p of pieces) {
    const base = Math.round((p.cumMs / 1000) * timescale) + delay;
    const track = p.track;
    const n = p.i1 - p.i0 + 1;
    /** @type {Chunk|null} */
    let chunk = null;
    let chunkBytes = 0;
    let chunkMs = 0;

    for (let k = 0; k < n; k++) {
      const i = p.i0 + k;
      const size = track.sizes[i];
      const vDts = base - delay + p.dtsRel[k];
      const vPts = base + p.ptsRel[k];
      const ms = (vDts / timescale) * 1000;
      const contiguous = chunk !== null && track.offsets[i] === track.offsets[i - 1] + track.sizes[i - 1];

      if (!chunk || !contiguous || chunkBytes + size > MAX_CHUNK_BYTES || ms - chunkMs >= CHUNK_MS) {
        chunk = { path: p.path, srcStart: track.offsets[i], len: 0, ms, count: 0 };
        chunks.push(chunk);
        chunkBytes = 0;
        chunkMs = ms;
      }
      chunk.len += size;
      chunk.count += 1;
      chunkBytes += size;

      sizes.push(size);
      dts.push(vDts);
      cts.push(Math.max(0, vPts - vDts));
      sync.push(kind === 'video' ? track.sync[i] : 1);
    }
  }

  const count = sizes.length;
  const first = pieces[0];
  if (!first || !count) {
    return {
      kind,
      stsd: first?.track.stsd ?? Buffer.alloc(0),
      timescale,
      width: first?.track.width ?? 0,
      height: first?.track.height ?? 0,
      count: 0,
      sizes: new Uint32Array(0),
      dts: new Float64Array(0),
      cts: new Float64Array(0),
      sync: new Uint8Array(0),
      chunkOffsets: new Float64Array(0),
      chunkCounts: [],
      chunks: [],
      duration: 0,
      tail: 0,
      mediaTime: 0,
    };
  }

  const lastPiece = pieces[pieces.length - 1];
  const tail = Math.max(1, Math.round(sampleDuration(lastPiece.track, lastPiece.i1) * lastPiece.ratio));
  const duration = Math.max(Math.round((durationMs / 1000) * timescale), dts[count - 1] + tail);

  return {
    kind,
    stsd: first.track.stsd,
    timescale,
    width: first.track.width,
    height: first.track.height,
    count,
    sizes: Uint32Array.from(sizes),
    dts: Float64Array.from(dts),
    cts: Float64Array.from(cts),
    sync: Uint8Array.from(sync),
    // 先占好长度：moov 尺寸必须和最终版一致，否则 mdat 起点会算错
    chunkOffsets: new Float64Array(chunks.length),
    chunkCounts: chunks.map((c) => c.count),
    chunks,
    duration,
    tail,
    mediaTime: delay,
  };
}

/**
 * 按时间顺序把两条轨道的块交错排进 mdat，并算出每块在虚拟文件里的偏移
 * @param {TrackTable[]} tables
 * @param {number} payloadStart
 */
function layoutMdat(tables, payloadStart) {
  /** @type {Array<{table: TrackTable, chunkIndex: number, ms: number, path: string, srcStart: number, len: number}>} */
  const all = [];
  for (const table of tables) {
    table.chunks.forEach((c, idx) => {
      if (c.len > 0) all.push({ table, chunkIndex: idx, ms: c.ms, path: c.path, srcStart: c.srcStart, len: c.len });
    });
  }
  all.sort((a, b) => a.ms - b.ms || a.chunkIndex - b.chunkIndex);

  /** @type {Map<TrackTable, Float64Array>} */
  const chunkOffsets = new Map();
  for (const table of tables) chunkOffsets.set(table, new Float64Array(table.chunks.length));

  /** @type {Mapping[]} */
  const mappings = [];
  let pos = payloadStart;
  for (const item of all) {
    const offs = /** @type {Float64Array} */ (chunkOffsets.get(item.table));
    offs[item.chunkIndex] = pos;
    mappings.push({ vStart: pos, len: item.len, path: item.path, srcStart: item.srcStart });
    pos += item.len;
  }

  return { mappings, chunkOffsets };
}

/**
 * 合并同一源文件里首尾相接的映射，减少 Range 请求的跳转次数
 * @param {Mapping[]} mappings
 * @returns {Mapping[]}
 */
function mergeMappings(mappings) {
  /** @type {Mapping[]} */
  const out = [];
  for (const m of mappings) {
    const prev = out[out.length - 1];
    if (prev && prev.path === m.path && prev.vStart + prev.len === m.vStart && prev.srcStart + prev.len === m.srcStart) {
      prev.len += m.len;
      continue;
    }
    out.push({ ...m });
  }
  return out;
}

/* ────────────────────────────── MP4 盒子 ────────────────────────────── */

/** @param {number} n */
function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff);
  return b;
}

/** @param {number} n */
function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

/** @param {number} n */
function u64(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(n))));
  return b;
}

/**
 * 大表一次写成 Buffer：stts/ctts/stsc 动辄上万行，展开成函数参数会直接爆栈。
 * @param {number[]} values
 */
function u32s(values) {
  const b = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i++) b.writeUInt32BE(values[i] >>> 0, i * 4);
  return b;
}

/** @param {string} type @param {Buffer[]} parts */
function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]);
}

/** @param {string} type @param {number} version @param {number} flags @param {Buffer[]} parts */
function fullBox(type, version, flags, ...parts) {
  return box(type, u32((version << 24) | flags), ...parts);
}

function ftyp() {
  return box('ftyp', Buffer.from('isom', 'latin1'), u32(0x200), Buffer.from('isomiso2avc1mp41', 'latin1'));
}

/**
 * @param {number} headerSize 8 或 16
 * @param {number} payloadBytes
 */
function mdatHeader(headerSize, payloadBytes) {
  const total = headerSize + payloadBytes;
  if (headerSize === 16) {
    return Buffer.concat([u32(1), Buffer.from('mdat', 'latin1'), u64(total)]);
  }
  return Buffer.concat([u32(total), Buffer.from('mdat', 'latin1')]);
}

const MATRIX = Buffer.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00,
]);

/**
 * @param {TrackTable[]} tables
 * @param {number} durationMs
 */
function makeMoov(tables, durationMs) {
  const traks = tables.filter((t) => t.count > 0).map((t, idx) => makeTrak(t, idx + 1, durationMs));
  const mvhd = fullBox(
    'mvhd', 0, 0,
    u32(0), u32(0), u32(MOVIE_TIMESCALE), u32(durationMs),
    u32(0x00010000), u16(0x0100), u16(0),
    u32(0), u32(0),
    MATRIX,
    Buffer.alloc(24),
    u32(traks.length + 1),
  );
  return box('moov', mvhd, ...traks);
}

/**
 * @param {TrackTable} t
 * @param {number} trackId
 * @param {number} durationMs
 */
function makeTrak(t, trackId, durationMs) {
  const audio = t.kind === 'audio';
  const mediaDuration = Math.round((durationMs / 1000) * t.timescale);

  const tkhd = fullBox(
    'tkhd', 0, 3,
    u32(0), u32(0), u32(trackId), u32(0), u32(durationMs),
    u32(0), u32(0),
    u16(0), u16(0), u16(audio ? 0x0100 : 0), u16(0),
    MATRIX,
    u32(t.width * 65536), u32(t.height * 65536),
  );

  const mdhd = fullBox(
    'mdhd', 0, 0,
    u32(0), u32(0), u32(t.timescale), u32(mediaDuration),
    u16(0x55c4), u16(0),
  );

  const hdlr = fullBox(
    'hdlr', 0, 0,
    u32(0),
    Buffer.from(audio ? 'soun' : 'vide', 'latin1'),
    Buffer.alloc(12),
    Buffer.from(audio ? 'SoundHandler\0' : 'VideoHandler\0', 'latin1'),
  );

  const header = audio
    ? fullBox('smhd', 0, 0, u16(0), u16(0))
    : fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0));

  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));

  const stbl = box(
    'stbl',
    t.stsd,
    makeStts(t),
    ...(hasCtts(t) ? [makeCtts(t)] : []),
    ...(t.kind === 'video' && !isAllSync(t) ? [makeStss(t)] : []),
    makeStsc(t),
    makeStsz(t),
    makeStco(t),
  );

  const minf = box('minf', header, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);

  const elst = t.mediaTime > 0
    ? box('edts', fullBox('elst', 0, 0, u32(1), u32(durationMs), u32(t.mediaTime), u32(0x00010000)))
    : null;

  return box('trak', tkhd, ...(elst ? [elst] : []), mdia);
}

/** @param {TrackTable} t */
function hasCtts(t) {
  for (let i = 0; i < t.count; i++) if (t.cts[i] !== 0) return true;
  return false;
}

/** @param {TrackTable} t */
function isAllSync(t) {
  for (let i = 0; i < t.count; i++) if (!t.sync[i]) return false;
  return true;
}

/** @param {TrackTable} t */
function makeStts(t) {
  /** @type {Array<{count:number, delta:number}>} */
  const runs = [];
  for (let i = 0; i < t.count; i++) {
    const raw = i + 1 < t.count ? t.dts[i + 1] - t.dts[i] : t.tail;
    const delta = Math.max(0, Math.round(raw));
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) last.count++;
    else runs.push({ count: 1, delta });
  }
  return fullBox('stts', 0, 0, u32(runs.length), u32s(runs.flatMap((r) => [r.count, r.delta])));
}

/** @param {TrackTable} t */
function makeCtts(t) {
  /** @type {Array<{count:number, offset:number}>} */
  const runs = [];
  for (let i = 0; i < t.count; i++) {
    const offset = Math.max(0, Math.round(t.cts[i]));
    const last = runs[runs.length - 1];
    if (last && last.offset === offset) last.count++;
    else runs.push({ count: 1, offset });
  }
  return fullBox('ctts', 0, 0, u32(runs.length), u32s(runs.flatMap((r) => [r.count, r.offset])));
}

/** @param {TrackTable} t */
function makeStss(t) {
  /** @type {number[]} */
  const list = [];
  for (let i = 0; i < t.count; i++) if (t.sync[i]) list.push(i + 1);
  return fullBox('stss', 0, 0, u32(list.length), u32s(list));
}

/** @param {TrackTable} t */
function makeStsc(t) {
  /** @type {Array<{first:number, per:number}>} */
  const runs = [];
  t.chunkCounts.forEach((per, i) => {
    const last = runs[runs.length - 1];
    if (last && last.per === per) return;
    runs.push({ first: i + 1, per });
  });
  return fullBox('stsc', 0, 0, u32(runs.length), u32s(runs.flatMap((r) => [r.first, r.per, 1])));
}

/** @param {TrackTable} t */
function makeStsz(t) {
  const buf = Buffer.alloc(t.count * 4);
  for (let i = 0; i < t.count; i++) buf.writeUInt32BE(t.sizes[i], i * 4);
  return fullBox('stsz', 0, 0, u32(0), u32(t.count), buf);
}

/** @param {TrackTable} t */
function makeStco(t) {
  const big = t.chunkOffsets.some((n) => n > 0xffffffff);
  if (big) {
    const buf = Buffer.alloc(t.chunkOffsets.length * 8);
    for (let i = 0; i < t.chunkOffsets.length; i++) buf.writeBigUInt64BE(BigInt(Math.round(t.chunkOffsets[i])), i * 8);
    return fullBox('co64', 0, 0, u32(t.chunkOffsets.length), buf);
  }
  const buf = Buffer.alloc(t.chunkOffsets.length * 4);
  for (let i = 0; i < t.chunkOffsets.length; i++) buf.writeUInt32BE(Math.round(t.chunkOffsets[i]) >>> 0, i * 4);
  return fullBox('stco', 0, 0, u32(t.chunkOffsets.length), buf);
}
