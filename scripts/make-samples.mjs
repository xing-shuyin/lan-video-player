// 生成测试用的样例视频与字幕（需要 ffmpeg 在 PATH 中）
// 用法：npm run samples
//
// 除了能直接播的 H.264，还会生成几个"浏览器解不了"的格式，
// 用来体验转码兜底：HEVC / AVI(MPEG4) / AC3 音频。
import path from 'node:path';
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'media');

/**
 * @typedef {object} Sample
 * @property {string} dir
 * @property {string} name
 * @property {number} seconds
 * @property {number} hue
 * @property {'h264'|'hevc'|'mpeg4'} [video]
 * @property {'aac'|'ac3'|'none'} [audio]
 * @property {number} [height]
 */

/** @type {Sample[]} */
const SAMPLES = [
  { dir: '', name: '流浪地球2.2023.HD1080P.国语中字.mp4', seconds: 20, hue: 12 },
  { dir: '', name: 'The.Matrix.1999.1080p.BluRay.x264-GROUP.mp4', seconds: 16, hue: 210 },
  { dir: '', name: '[电影天堂-www.dytt8.com]星际穿越.2014.BD1280高清中英双字.mp4', seconds: 14, hue: 280 },
  { dir: '', name: 'Interstellar (2014) [1080p] [BluRay] [YTS.MX].mp4', seconds: 12, hue: 320 },
  { dir: '', name: 'Mr.Robot.S01E02.1080p.WEB-DL.mkv', seconds: 18, hue: 150 },
  { dir: 'Demo Show/Season 1', name: 'S01E01 - Pilot.mkv', seconds: 15, hue: 40 },
  { dir: 'Demo Show/Season 1', name: 'S01E02 - Hello World.mkv', seconds: 15, hue: 80 },
  // ── 需要转码才能播的样本 ──
  { dir: '', name: '沙丘2.2024.HEVC.HEVC+AAC.mp4', seconds: 12, hue: 200, video: 'hevc' },
  { dir: '', name: '老片测试.2001.AVI.MPEG4.avi', seconds: 12, hue: 100, video: 'mpeg4' },
  { dir: '', name: '音频兼容性.2022.H264.AC3.mp4', seconds: 12, hue: 260, audio: 'ac3' },
  { dir: '', name: '长片测试.2023.1080p.时长2分钟.mp4', seconds: 120, hue: 30, height: 1080 },
];

const SRT = `1
00:00:00,400 --> 00:00:04,200
这是一行中文字幕，用来验证 SRT 转 WebVTT。

2
00:00:04,300 --> 00:00:09,000
Second cue with <i>italic</i> markup.

3
00:00:09,200 --> 00:00:20,000
第三行：拖到 10 秒就能看到我。
`;

const LONG_SRT = `1
00:00:02,000 --> 00:00:06,000
开头这一句用来验证字幕

2
00:01:00,000 --> 00:01:04,000
一分钟的字幕

3
00:01:50,000 --> 00:01:56,000
靠近结尾的字幕（跳转后应该看到我）
`;

const ASS = `[Script Info]
ScriptType: v4.00+
PlayWidth: 640
PlayResX: 640
PlayResY: 360

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,微软雅黑,26,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,1,2,20,20,24,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:06.00,Default,,0,0,0,,{\\an8}ASS 字幕第一行：{\\b1}加粗效果
Dialogue: 0,0:00:06.20,0:00:12.00,Default,,0,0,0,,ASS 字幕第二行\\N带换行
`;

/**
 * @param {Sample} sample
 * @returns {Promise<void>}
 */
async function makeSample(sample) {
  const dir = path.join(OUT, sample.dir);
  await fsp.mkdir(dir, { recursive: true });
  const out = path.join(dir, sample.name);
  const height = sample.height ?? 360;
  const width = Math.round((height * 16) / 9 / 2) * 2;

  /** @type {string[]} */
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=24:duration=${sample.seconds}`,
  ];
  if ((sample.audio ?? 'aac') !== 'none') {
    args.push('-f', 'lavfi', '-i', `sine=frequency=${220 + sample.hue}:duration=${sample.seconds}`);
  }
  args.push('-vf', `hue=h=${sample.hue},format=yuv420p`);

  switch (sample.video ?? 'h264') {
    case 'hevc':
      args.push('-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '32', '-x265-params', 'log-level=none');
      break;
    case 'mpeg4':
      args.push('-c:v', 'mpeg4', '-vtag', 'DIVX', '-q:v', '6');
      break;
    default:
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30');
  }

  switch (sample.audio ?? 'aac') {
    case 'none':
      break;
    case 'ac3':
      args.push('-c:a', 'ac3', '-b:a', '192k');
      break;
    default:
      args.push('-c:a', 'aac', '-b:a', '64k');
  }

  if ((sample.audio ?? 'aac') !== 'none') args.push('-shortest');
  if (sample.name.endsWith('.mkv')) args.push('-f', 'matroska');
  if (sample.name.endsWith('.avi')) args.push('-f', 'avi');
  args.push(out);

  await exec('ffmpeg', args, { timeout: 600_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
}

async function main() {
  await fsp.mkdir(OUT, { recursive: true });
  console.log(`输出目录：${OUT}`);

  for (const sample of SAMPLES) {
    const label = `${sample.dir ? `${sample.dir}/` : ''}${sample.name}`;
    process.stdout.write(`  • ${label} … `);
    const started = Date.now();
    await makeSample(sample);
    console.log(`ok (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }

  // 字幕：与视频同名 + 语言后缀
  await fsp.writeFile(path.join(OUT, '流浪地球2.2023.HD1080P.国语中字.chs.srt'), SRT, 'utf8');
  await fsp.writeFile(path.join(OUT, 'The.Matrix.1999.1080p.BluRay.x264-GROUP.chs&eng.srt'), SRT, 'utf8');
  await fsp.writeFile(path.join(OUT, '星际穿越.2014.BD1280高清中英双字.ass'), ASS, 'utf8');
  await fsp.writeFile(path.join(OUT, '长片测试.2023.1080p.时长2分钟.chs.srt'), LONG_SRT, 'utf8');
  console.log('  • 字幕文件 4 个');

  console.log('\n完成。启动：npm start -- --root sample-media');
  console.log('其中 沙丘2(HEVC) / 老片测试(AVI) / 音频兼容性(AC3) 需要转码才能播，用来验证兜底能力。');
}

main().catch((err) => {
  console.error('\n生成失败：', err instanceof Error ? err.message : err);
  process.exit(1);
});
