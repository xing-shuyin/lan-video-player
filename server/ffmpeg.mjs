// ffmpeg / ffprobe 进程封装：全部使用 execFile + argv 数组，不经 shell，天然免疫路径引号与注入问题
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 32 * 1024 * 1024;

/** @typedef {{ duration: number, width: number, height: number, vcodec: string, acodec: string, fps: number }} ProbeResult */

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
      '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate',
      '-of', 'json',
      file,
    ],
    { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
  );

  /** @type {{ format?: { duration?: string }, streams?: Array<{ codec_type?: string, codec_name?: string, width?: number, height?: number, avg_frame_rate?: string }> }} */
  const data = JSON.parse(stdout);
  const streams = data.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  return {
    duration: Number.parseFloat(data.format?.duration ?? '0') || 0,
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    vcodec: video?.codec_name ?? '',
    acodec: audio?.codec_name ?? '',
    fps: parseFps(video?.avg_frame_rate),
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
