// ffmpeg / ffprobe 进程封装：全部使用 execFile + argv 数组，不经 shell，天然免疫路径引号与注入问题
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 32 * 1024 * 1024;

/** 能直接转成 WebVTT 的文本字幕编码（位图字幕如 PGS/DVD 需要 OCR，直接跳过） */
export const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'eia_608']);

/**
 * @typedef {object} StreamInfo
 * @property {number} index 在源文件里的 stream index（-map 0:<index>）
 * @property {number} ordinal 同类型中的序号（-map 0:s:<ordinal>）
 * @property {string} codec
 * @property {number} channels
 * @property {string} lang 原始语言标签（chi / eng / und…）
 * @property {string} title 内嵌轨道标题
 *
 * @typedef {{ duration: number, width: number, height: number, vcodec: string, acodec: string, fps: number, audioStreams: StreamInfo[], subStreams: StreamInfo[] }} ProbeResult
 */

/**
 * 运行 ffmpeg，失败时抛出带 stderr 摘要的错误
 * @param {string[]} args
 * @param {{ timeout?: number }} [opts]
 * @returns {Promise<Buffer>} stdout
 */
export async function ffmpeg(args, opts = {}) {
  const { stdout } = await execFileAsync('ffmpeg', args, {
    timeout: opts.timeout ?? 60_000,
    maxBuffer: MAX_BUFFER,
    encoding: 'buffer',
    windowsHide: true,
  });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

/**
 * ffprobe 读取媒体元数据
 * @param {string} file
 * @returns {Promise<ProbeResult>}
 */
export async function probe(file) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries',
      'format=duration:stream=index,codec_type,codec_name,channels,width,height,avg_frame_rate:stream_tags=language,title',
      '-of', 'json',
      file,
    ],
    { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
  );

  /** @type {{ format?: { duration?: string }, streams?: Array<{ index?: number, codec_type?: string, codec_name?: string, channels?: number, width?: number, height?: number, avg_frame_rate?: string, tags?: { language?: string, title?: string } }> }} */
  const data = JSON.parse(stdout);
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  let audioOrdinal = 0;
  let subOrdinal = 0;
  /** @type {StreamInfo[]} */
  const audioStreams = [];
  /** @type {StreamInfo[]} */
  const subStreams = [];
  for (const s of streams) {
    if (s.codec_type === 'audio') {
      audioStreams.push(toStreamInfo(s, audioOrdinal++));
    } else if (s.codec_type === 'subtitle') {
      // 位图字幕也记下来，前端才知道“有字幕但抽不出来”，而不是装作没有
      subStreams.push(toStreamInfo(s, subOrdinal++));
    }
  }

  return {
    duration: Number.parseFloat(data.format?.duration ?? '0') || 0,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    vcodec: video?.codec_name ?? '',
    acodec: audio?.codec_name ?? '',
    fps: parseFps(video?.avg_frame_rate),
    audioStreams,
    subStreams,
  };
}

/**
 * @param {{ index?: number, codec_name?: string, channels?: number, tags?: { language?: string, title?: string } }} stream
 * @param {number} ordinal
 * @returns {StreamInfo}
 */
function toStreamInfo(stream, ordinal) {
  return {
    index: Number.isInteger(stream.index) ? /** @type {number} */ (stream.index) : ordinal,
    ordinal,
    codec: stream.codec_name ?? '',
    channels: Number(stream.channels) || 0,
    lang: (stream.tags?.language ?? '').toLowerCase(),
    title: stream.tags?.title ?? '',
  };
}

/**
 * "24000/1001" → 23.976
 * @param {string|undefined} value
 */
function parseFps(value) {
  if (!value) return 0;
  const [num, den] = value.split('/');
  const n = Number(num);
  const d = den === undefined ? 1 : Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 0;
  const fps = n / d;
  return fps > 0 && fps < 300 ? Math.round(fps * 1000) / 1000 : 0;
}

/**
 * 检查外部依赖是否可用
 * @param {string} name
 */
export async function hasBinary(name) {
  try {
    await execFileAsync(name, ['-version'], { timeout: 10_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
