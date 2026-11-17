// 本地海报与 NFO：不联网，只读媒体目录里已有的 .nfo / poster.jpg（Kodi / Jellyfin / Emby 的常见约定）。
// 命中就用它当封面、用 NFO 里的片名与季集号，避免把 `Movie.2020.1080p.WEB-DL.x264-GRP` 直接糊在墙上。
//
// 性能约定：扫描时目录内容已经读过一遍，所以这里的主要 API 只做「在已知文件名集合里挑一个」，
// 不额外 stat。findArtwork / readNfo 是给没有目录缓存的调用方准备的薄封装。
import path from 'node:path';
import fsp from 'node:fs/promises';

/** 可作为封面的图片扩展名（按优先级） */
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

/** 文件夹级封面名（按优先级） */
const FOLDER_NAMES = ['poster', 'folder', 'cover', 'fanart'];

/** 同名前缀（按优先级） */
const BASE_SUFFIXES = ['-poster', '.poster', '', '-thumb', '.thumb'];

/**
 * 候选封面文件名（不含目录），按优先级排列
 * @param {string} base 视频文件名去掉扩展名
 * @returns {string[]}
 */
export function artworkNames(base) {
  /** @type {string[]} */
  const out = [];
  for (const suffix of BASE_SUFFIXES) {
    for (const ext of IMAGE_EXTS) out.push(`${base}${suffix}${ext}`);
  }
  out.push(`${base}.tbn`);
  for (const name of FOLDER_NAMES) {
    for (const ext of IMAGE_EXTS) out.push(`${name}${ext}`);
  }
  return out;
}

/**
 * 在「目录里已有的文件名」中挑一个封面。
 * @param {string} base 视频文件名去掉扩展名
 * @param {Map<string, string>|Set<string>} files 小写名 → 真实名（Set 时视为大小写已一致）
 * @returns {string|null} 真实文件名
 */
export function pickArtwork(base, files) {
  for (const name of artworkNames(base)) {
    const key = name.toLowerCase();
    if (files instanceof Map) {
      const actual = files.get(key);
      if (actual) return actual;
    } else if (files.has(key)) {
      return name;
    }
  }
  return null;
}

/**
 * 在目录清单里挑 NFO：`<文件名>.nfo` → `movie.nfo` → `tvshow.nfo`
 * @param {string} base
 * @param {Map<string, string>|Set<string>} files
 * @returns {string|null}
 */
export function pickNfo(base, files) {
  for (const name of [`${base}.nfo`, 'movie.nfo', 'tvshow.nfo']) {
    const key = name.toLowerCase();
    if (files instanceof Map) {
      const actual = files.get(key);
      if (actual) return actual;
    } else if (files.has(key)) {
      return name;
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

/**
 * 读目录清单（小写名 → 真实名）
 * @param {string} dir
 * @returns {Promise<Map<string, string>>}
 */
async function readDirNames(dir) {
  /** @type {Map<string, string>} */
  const out = new Map();
  try {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (entry.isFile() || entry.isSymbolicLink()) out.set(entry.name.toLowerCase(), entry.name);
    }
  } catch {
    /* 目录读不到就当作空 */
  }
  return out;
}

/**
 * 找第一个真实存在的封面（没有目录缓存时用；扫描流程请用 pickArtwork）
 * @param {string} videoAbsPath
 * @returns {Promise<string|null>}
 */
export async function findArtwork(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  const names = await readDirNames(dir);
  const picked = pickArtwork(base, names);
  return picked ? path.join(dir, picked) : null;
}

/**
 * 读同目录的 NFO（没有目录缓存时用；扫描流程请用 pickNfo）
 * @param {string} videoAbsPath
 * @returns {Promise<{ title?: string, year?: number, season?: number, episode?: number, showTitle?: string }|null>}
 */
export async function readNfo(videoAbsPath) {
  const dir = path.dirname(videoAbsPath);
  const base = path.basename(videoAbsPath).replace(/\.[^.]+$/, '');
  const names = await readDirNames(dir);
  const picked = pickNfo(base, names);
  if (!picked) return null;
  try {
    const parsed = parseNfo(await fsp.readFile(path.join(dir, picked), 'utf8'));
    return Object.keys(parsed).length ? parsed : null;
  } catch {
    return null;
  }
}
