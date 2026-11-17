// 字幕：编码嗅探、SRT→WebVTT、ASS/SSA→WebVTT（交给 ffmpeg）、时间轴偏移
import path from 'node:path';
import fsp from 'node:fs/promises';
import { ffmpeg } from './ffmpeg.mjs';
import { sha1 } from './util.mjs';

/** 支持的外挂字幕扩展名 */
export const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sub']);

/**
 * 字幕文件常见编码：UTF-8（含 BOM）优先，其次 GB18030（覆盖 GBK/GB2312），最后 latin1 兜底
 * @param {Buffer} buf
 * @returns {string}
 */
export function decodeText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    /* 不是合法 UTF-8，继续 */
  }
  for (const enc of ['gb18030', 'big5']) {
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(buf);
      return text;
    } catch {
      /* 换下一个编码 */
    }
  }
  return buf.toString('latin1');
}

/**
 * SRT → WebVTT（纯文本转换，无需 ffmpeg）
 * @param {string} input
 * @returns {string}
 */
export function srtToVtt(input) {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  /** @type {string[]} */
  const out = ['WEBVTT', ''];

  for (const block of text.split(/\n{2,}/)) {
    const lines = block
      .split('\n')
      .map((l) => l.replace(/\s+$/, ''))
      .filter((l) => l.trim() !== '');
    if (!lines.length) continue;

    const timingIdx = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
    const timingLine = lines[timingIdx];
    if (!timingLine || !timingLine.includes('-->')) continue;

    const timing = normalizeTiming(timingLine);
    if (!timing) continue;

    const body = lines
      .slice(timingIdx + 1)
      .join('\n')
      .replace(/\{\\[^}]*\}/g, '') // 偶然混入的 ASS 覆盖标签
      .replace(/<\/?font[^>]*>/gi, '');
    if (!body.trim()) continue;

    out.push(timing, body, '');
  }

  return out.join('\n');
}

/**
 * @param {string} line
 * @returns {string|null}
 */
function normalizeTiming(line) {
  const m = /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/.exec(line);
  if (m) {
    return `${pad(m[1])}:${m[2]}:${m[3]}.${ms(m[4])} --> ${pad(m[5])}:${m[6]}:${m[7]}.${ms(m[8])}`;
  }
  const short = /(\d{1,2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2})[,.](\d{1,3})/.exec(line);
  if (short) {
    return `00:${pad(short[1])}:${short[2]}.${ms(short[3])} --> 00:${pad(short[4])}:${short[5]}.${ms(short[6])}`;
  }
  return null;
}

/** @param {string} v */
function pad(v) {
  return v.padStart(2, '0');
}

/** @param {string} v */
function ms(v) {
  return v.padEnd(3, '0');
}

/**
 * 平移整条时间轴（秒）。字幕提前/滞后修正。
 * @param {string} vtt
 * @param {number} offset 正数 = 字幕延后出现
 * @returns {string}
 */
export function shiftVtt(vtt, offset) {
  if (!offset) return vtt;
  // 逐条 cue 处理：转码会话从第 N 秒开始时会出现很大的负偏移，整条落在窗口之前的字幕直接丢掉
  const lines = vtt.split('\n');
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^(\d{1,3}(?::\d{2}){1,2}\.\d{3})[ \t]*-->[ \t]*(\d{1,3}(?::\d{2}){1,2}\.\d{3})(.*)$/.exec(line.trim());
    if (!m) {
      out.push(line);
      continue;
    }
    const a = parseTimestamp(m[1]) + offset;
    const b = parseTimestamp(m[2]) + offset;
    if (b <= 0.001) {
      // 整条 cue 已经播过了，连同它的文本行一起删除
      while (i + 1 < lines.length && lines[i + 1].trim() !== '') i++;
      out.push('');
      continue;
    }
    out.push(`${formatVttTime(Math.max(0, a))} --> ${formatVttTime(b)}${m[3]}`);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * 截取某个时间窗口内的字幕，并把时间轴平移到从 0 开始。
 * 剪辑字幕按段裁切时用：cue 跨过切点会被截断，整条落在窗口外的丢弃。
 * @param {string} vtt
 * @param {number} start 窗口起点（秒）
 * @param {number} end 窗口终点（秒）
 * @returns {string}
 */
export function sliceVtt(vtt, start, end) {
  const from = Math.max(0, Number(start) || 0);
  const to = Math.max(from, Number(end) || 0);
  const lines = vtt.replace(/\r\n?/g, '\n').split('\n');
  /** @type {string[]} */
  const out = ['WEBVTT', ''];

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    const m = /^(\d{1,3}(?::\d{2}){1,2}\.\d{3})[ \t]*-->[ \t]*(\d{1,3}(?::\d{2}){1,2}\.\d{3})(.*)$/.exec(line);
    if (!m) continue;

    const a = parseTimestamp(m[1] ?? '');
    const b = parseTimestamp(m[2] ?? '');
    if (b <= from) {
      // 整条在窗口前，跳过它的正文
      while (i + 1 < lines.length && (lines[i + 1] ?? '').trim() !== '') i++;
      continue;
    }

    /** @type {string[]} */
    const body = [];
    while (i + 1 < lines.length && (lines[i + 1] ?? '').trim() !== '') {
      body.push(lines[++i] ?? '');
    }

    if (a >= to) continue;
    const ca = Math.max(a, from) - from;
    const cb = Math.min(b, to) - from;
    if (cb - ca < 0.001) continue;

    out.push(`${formatVttTime(ca)} --> ${formatVttTime(cb)}${m[3] ?? ''}`);
    out.push(...body, '');
  }

  return out.join('\n');
}

/**
 * 按开始时间排序所有 cue（合并多条字幕轨后必须做，WebVTT 要求按时间递增）。
 * @param {string} vtt
 * @returns {string}
 */
export function sortVtt(vtt) {
  const lines = vtt.replace(/\r\n?/g, '\n').split('\n');
  /** @type {Array<{start: number, order: number, timing: string, body: string[]}>} */
  const cues = [];

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    const m = /^(\d{1,3}(?::\d{2}){1,2}\.\d{3})[ \t]*-->[ \t]*(\d{1,3}(?::\d{2}){1,2}\.\d{3})(.*)$/.exec(line);
    if (!m) continue;
    /** @type {string[]} */
    const body = [];
    while (i + 1 < lines.length && (lines[i + 1] ?? '').trim() !== '') {
      body.push(lines[++i] ?? '');
    }
    if (!body.length) continue;
    cues.push({
      start: parseTimestamp(m[1] ?? ''),
      order: cues.length,
      timing: `${m[1]} --> ${m[2]}${m[3] ?? ''}`,
      body,
    });
  }

  cues.sort((a, b) => a.start - b.start || a.order - b.order);
  const out = ['WEBVTT', ''];
  for (const cue of cues) out.push(cue.timing, ...cue.body, '');
  return out.join('\n');
}

/** @type {Record<string, {label: string, lang: string}>} */
const ISO_LANGS = {
  chi: { label: '中文', lang: 'zh' },
  zho: { label: '中文', lang: 'zh' },
  zh: { label: '中文', lang: 'zh' },
  cmn: { label: '中文', lang: 'zh' },
  yue: { label: '粤语', lang: 'zh' },
  eng: { label: 'English', lang: 'en' },
  en: { label: 'English', lang: 'en' },
  jpn: { label: '日本語', lang: 'ja' },
  ja: { label: '日本語', lang: 'ja' },
  kor: { label: '한국어', lang: 'ko' },
  ko: { label: '한국어', lang: 'ko' },
  fre: { label: 'Français', lang: 'fr' },
  fra: { label: 'Français', lang: 'fr' },
  fr: { label: 'Français', lang: 'fr' },
  ger: { label: 'Deutsch', lang: 'de' },
  deu: { label: 'Deutsch', lang: 'de' },
  de: { label: 'Deutsch', lang: 'de' },
  spa: { label: 'Español', lang: 'es' },
  es: { label: 'Español', lang: 'es' },
  rus: { label: 'Русский', lang: 'ru' },
  ru: { label: 'Русский', lang: 'ru' },
  por: { label: 'Português', lang: 'pt' },
  pt: { label: 'Português', lang: 'pt' },
  ita: { label: 'Italiano', lang: 'it' },
  it: { label: 'Italiano', lang: 'it' },
  ara: { label: 'العربية', lang: 'ar' },
  ar: { label: 'العربية', lang: 'ar' },
  hin: { label: 'हिन्दी', lang: 'hi' },
  hi: { label: 'हिन्दी', lang: 'hi' },
  tha: { label: 'ไทย', lang: 'th' },
  th: { label: 'ไทย', lang: 'th' },
  vie: { label: 'Tiếng Việt', lang: 'vi' },
  vi: { label: 'Tiếng Việt', lang: 'vi' },
};

/**
 * 内嵌轨道的人类可读名：优先用容器里的 title，其次按语言标签兜底
 * @param {string} tag ISO 639 语言码
 * @param {string} title 容器内的轨道标题
 * @param {string} fallback
 * @returns {{ label: string, lang: string }}
 */
export function languageLabel(tag, title, fallback = '字幕') {
  const key = String(tag ?? '').toLowerCase().split(/[-_]/)[0] ?? '';
  const known = ISO_LANGS[key];
  const cleanTitle = String(title ?? '').trim();
  if (cleanTitle && cleanTitle.toLowerCase() !== key) {
    return { label: cleanTitle.slice(0, 40), lang: known?.lang ?? key ?? '' };
  }
  if (known) return known;
  return { label: key && key !== 'und' ? `${fallback} (${key})` : fallback, lang: key === 'und' ? '' : key };
}

/**
 * @param {string} ts 例如 00:01:02.500 或 01:02.500
 * @returns {number} 秒
 */
function parseTimestamp(ts) {
  const parts = ts.split(':');
  const seconds = Number.parseFloat(parts.pop() ?? '0') || 0;
  const minutes = Number(parts.pop() ?? '0') || 0;
  const hours = Number(parts.pop() ?? '0') || 0;
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * 秒 → HH:MM:SS.mmm
 * @param {number} sec
 * @returns {string}
 */
export function formatVttTime(sec) {
  const ms = Math.round(Math.max(0, sec) * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const milli = ms % 1000;
  return `${pad(String(h))}:${pad(String(m))}:${pad(String(s))}.${String(milli).padStart(3, '0')}`;
}

/** @type {Array<{ re: RegExp, label: string, lang: string }>} */
const LANG_HINTS = [
  { re: /(双语|中英|chs\s*[&+_.-]\s*eng|zh\s*[&+_.-]\s*en|bilingual)/i, label: '中英双语', lang: 'zh' },
  { re: /(简|chs|zh[-_]?cn|zh[-_]?hans|\bsc\b|\bgb\b|简体)/i, label: '简体中文', lang: 'zh' },
  { re: /(繁|cht|zh[-_]?tw|zh[-_]?hant|\btc\b|big5|繁体)/i, label: '繁體中文', lang: 'zh' },
  { re: /(中文|汉语|chi|zh)/i, label: '中文', lang: 'zh' },
  { re: /(english|\beng\b|\ben\b)/i, label: 'English', lang: 'en' },
  { re: /(japanese|jpn|\bjp\b|日语|日文)/i, label: '日本語', lang: 'ja' },
  { re: /(korean|kor|\bko\b|韩语|韓語)/i, label: '한국어', lang: 'ko' },
  { re: /(french|fre|fra|法语)/i, label: 'Français', lang: 'fr' },
  { re: /(german|ger|deu|德语)/i, label: 'Deutsch', lang: 'de' },
  { re: /(spanish|spa|esp|西班牙语)/i, label: 'Español', lang: 'es' },
  { re: /(russian|rus|俄语)/i, label: 'Русский', lang: 'ru' },
];

/**
 * 根据字幕文件名推断语言标签，例如 "Movie.chs&eng.srt" → 中英双语
 * @param {string} baseName 不含扩展名
 * @param {string} videoBase 对应视频的不含扩展名文件名
 * @returns {{ label: string, lang: string }}
 */
export function inferLanguage(baseName, videoBase) {
  let suffix = baseName;
  if (videoBase && baseName.toLowerCase().startsWith(videoBase.toLowerCase())) {
    suffix = baseName.slice(videoBase.length);
  }
  for (const hint of LANG_HINTS) {
    if (hint.re.test(suffix)) return { label: hint.label, lang: hint.lang };
  }
  return { label: '字幕', lang: '' };
}

/**
 * 从容器里抽出内嵌字幕轨并转成 WebVTT（文本类字幕；位图字幕会失败，上层提前过滤）
 * @param {string} file 视频文件
 * @param {number} streamIndex -map 0:s:N 里的 N
 * @param {string} cacheDir
 * @returns {Promise<string>}
 */
export async function extractEmbeddedVtt(file, streamIndex, cacheDir) {
  const stat = await fsp.stat(file);
  const key = sha1(`${file.toLowerCase()}|${stat.size}|${Math.floor(stat.mtimeMs)}|s${streamIndex}`);
  const cachePath = path.join(cacheDir, 'subs', `emb-${key}.vtt`);

  try {
    return await fsp.readFile(cachePath, 'utf8');
  } catch {
    /* 未命中缓存 */
  }

  // 只解字幕轨，不解码画面，所以再长的片子也很快
  const stdout = await ffmpeg(
    ['-v', 'error', '-i', file, '-map', `0:s:${streamIndex}`, '-f', 'webvtt', '-'],
    { timeout: 180_000 },
  );
  let vtt = stdout.toString('utf8').replace(/\r\n?/g, '\n');
  if (!/^\uFEFF?WEBVTT/.test(vtt.trimStart())) vtt = `WEBVTT\n\n${vtt}`;

  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  await fsp.writeFile(cachePath, vtt, 'utf8');
  return vtt;
}

/**
 * 把字幕转换成 WebVTT 文本并缓存到磁盘
 * @param {string} file 字幕绝对路径
 * @param {string} cacheDir
 * @returns {Promise<string>} VTT 文本
 */
export async function toVttText(file, cacheDir) {
  const ext = path.extname(file).toLowerCase();
  const stat = await fsp.stat(file);
  const key = sha1(`${file.toLowerCase()}|${stat.size}|${Math.floor(stat.mtimeMs)}`);
  const cachePath = path.join(cacheDir, 'subs', `${key}.vtt`);

  try {
    return await fsp.readFile(cachePath, 'utf8');
  } catch {
    /* 未命中缓存，继续生成 */
  }

  /** @type {string} */
  let vtt;
  if (ext === '.vtt') {
    vtt = decodeText(await fsp.readFile(file));
    if (!/^\uFEFF?WEBVTT/.test(vtt.trimStart())) vtt = `WEBVTT\n\n${vtt}`;
  } else if (ext === '.srt') {
    vtt = srtToVtt(decodeText(await fsp.readFile(file)));
  } else if (ext === '.ass' || ext === '.ssa') {
    const stdout = await ffmpeg(['-v', 'error', '-i', file, '-f', 'webvtt', '-']);
    vtt = stdout.toString('utf8');
    if (!/^\uFEFF?WEBVTT/.test(vtt.trimStart())) vtt = `WEBVTT\n\n${vtt}`;
  } else {
    throw new Error(`不支持的字幕格式：${ext}`);
  }

  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  await fsp.writeFile(cachePath, vtt, 'utf8');
  return vtt;
}
