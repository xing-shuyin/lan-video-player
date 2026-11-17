// 本地海报与 NFO：不联网，只读媒体目录里已有的 .nfo / poster.jpg（Kodi / Jellyfin / Emby 的常见约定）。
// 命中就用它当封面、用 NFO 里的片名与季集号，避免把 `Movie.2020.1080p.WEB-DL.x264-GRP` 直接糊在墙上。
import path from 'node:path';
import fsp from 'node:fs/promises';

/** 可作为封面的图片扩展名（按优先级） */
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

/** 文件夹级封面文件名（按优先级） */
const FOLDER_NAMES = ['poster', 'folder', 'cover', 'fanart'];

/**
 * 列出候选封面路径（同目录优先，其次文件夹级），不含存在性判断
 * @param {string} videoAbsPath
 * @returns {string[]}
 */
export function artworkCandidates(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  /** @type {string[]} */
  const out = [];

  // 1. 同名海报：Movie-poster.jpg / Movie.jpg / Movie.tbn
  for (const suffix of ['-poster', '.poster', '', '-thumb', '.thumb']) {
    for (const ext of IMAGE_EXTS) out.push(path.join(dir, `${base}${suffix}${ext}`));
  }
  out.push(path.join(dir, `${base}.tbn`));

  // 2. 文件夹海报：poster.jpg / folder.jpg …
  for (const name of FOLDER_NAMES) {
    for (const ext of IMAGE_EXTS) out.push(path.join(dir, `${name}${ext}`));
  }
  return out;
}

/**
 * 找第一个真实存在的封面
 * @param {string} videoAbsPath
 * @returns {Promise<string|null>}
 */
export async function findArtwork(videoAbsPath) {
  for (const candidate of artworkCandidates(videoAbsPath)) {
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isFile() && stat.size > 0) return candidate;
    } catch {
      /* 不存在，继续 */
    }
  }
  return null;
}

/**
 * @param {string} value
 */
function decodeEntities(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
    .trim();
}

/**
 * 解析 Kodi 风格 NFO 里我们关心的几个字段。
 * 只做「取第一个同名标签」这种保守解析：NFO 是外部文件，不值得为它引入 XML 解析器。
 * @param {string} xml
 * @returns {{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }}
 */
export function parseNfo(xml) {
  const text = String(xml ?? '').replace(/^\uFEFF/, '');
  /**
   * @param {string} name
   * @returns {string|undefined}
   */
  const tag = (name) => {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(text);
    if (!m) return undefined;
    const value = decodeEntities(m[1] ?? '');
    return value || undefined;
  };
  /**
   * @param {string} name
   * @returns {number|undefined}
   */
  const num = (name) => {
    const raw = tag(name);
    if (!raw) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : undefined;
  };

  /** @type {{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }} */
  const out = {};
  // 剧集 NFO 里 <title> 是单集标题，<showtitle> 才是剧名
  const showTitle = tag('showtitle');
  const title = tag('title');
  const original = tag('originaltitle');
  if (showTitle) out.showTitle = showTitle;
  if (title) out.title = title;
  else if (original) out.title = original;
  const year = num('year');
  if (year != null) out.year = year;
  const season = num('season');
  if (season != null) out.season = season;
  const episode = num('episode');
  if (episode != null) out.episode = episode;
  return out;
}

/**
 * 读同目录的 NFO：先找 `<文件名>.nfo`，再找 `movie.nfo` / `tvshow.nfo`
 * @param {string} videoAbsPath
 * @returns {Promise<{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }|null>}
 */
export async function readNfo(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  const candidates = [
    path.join(dir, `${base}.nfo`),
    path.join(dir, 'movie.nfo'),
    path.join(dir, 'tvshow.nfo'),
  ];
  for (const file of candidates) {
    try {
      const xml = await fsp.readFile(file, 'utf8');
      const parsed = parseNfo(xml);
      if (Object.keys(parsed).length) return parsed;
    } catch {
      /* 不存在或读不动，继续 */
    }
  }
  return null;
}

/**
 * 把 NFO 里的信息合并到从文件名推断出的结果上。
 * 规则：单集 NFO 的 title 只有在文件名推断不出季集时才覆盖（避免把单集标题当成剧名），
 * showtitle 永远优先（它就是剧名）。
 * @param {{ title: string, year: number|null, season: number|null, episode: number|null }} parsed
 * @param {{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }|null} nfo
 */
export function mergeNfo(parsed, nfo) {
  if (!nfo) return parsed;
  const out = { ...parsed };
  if (nfo.showTitle) out.title = nfo.showTitle;
  if (nfo.year != null) out.year = nfo.year;
  if (nfo.season != null) out.season = nfo.season;
  if (nfo.episode != null) out.episode = nfo.episode;
  // 没有剧名但有单集标题、且文件名解析不出季集时，说明这是单集 NFO，用它当片名更可读
  if (!nfo.showTitle && nfo.title && out.episode == null) out.title = nfo.title;
  return out;
}
