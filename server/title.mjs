// 从文件名/相对路径推断片名、年份、季集号
// 目标：让海报墙上的标题干净可读，而不是一堆 x264-GROUP
import path from 'node:path';

/** 发行/压制标记词（拉丁字母类，内部不含点，避免被分隔符归一化破坏） */
const TECH_TOKENS = [
  // 分辨率 / 动态范围
  '2160p', '1440p', '1080p', '1080i', '720p', '576p', '480p', '4k', '8k', 'uhd',
  'hdr10', 'hdr', 'dovi', 'dv', 'sdr',
  // 片源
  'bluray', 'bdrip', 'brrip', 'bdremux', 'remux', 'webdl', 'webrip', 'web', 'hdtv',
  'hdrip', 'dvdrip', 'dvdr', 'dvd', 'hdts', 'hdtc', 'ts', 'tc', 'camrip', 'cam',
  'hdcam', 'ppv', 'nf', 'dsnp', 'amzn', 'hmax', 'atvp', 'itunes',
  // 视频编码
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1', 'vp9', 'vp8', '10bit', '8bit', 'hi10p',
  // 音频编码 / 声道
  'aac', 'ac3', 'eac3', 'ddp', 'dd', 'dts', 'dtshd', 'truehd', 'flac', 'atmos', 'opus', 'mp3',
  // 版本 / 其它
  'proper', 'repack', 'extended', 'unrated', 'remastered', 'imax', 'multi', 'internal',
  'complete', 'limited', 'directors', 'cut', 'dubbed', 'subbed', 'hardsub', 'softsub',
  'retail', 'uncut', 'yts', 'yify', 'fgt', 'evo', 'lol', 'ntb',
];

/** 分隔符：空白、点、下划线、连字符、括号，以及中日韩汉字（汉字天然起到分词作用） */
const SEP = '[\\s._\\-\\[\\]()（）【】\\u3400-\\u9fff]';
const TECH_RE = new RegExp(`(?:^|${SEP})(${TECH_TOKENS.join('|')})(?=$|${SEP})`, 'gi');
/** 同源但不带 g，供 .test() 使用（避免 lastIndex 状态污染） */
const TECH_TEST_RE = new RegExp(TECH_RE.source, 'i');

/** 含点的技术标记，必须在把 "." 归一化成空格之前处理 */
const DOTTED_TECH_RE = /(?:^|[\s._\-])((?:h|x|avc)\.?26[45]|ddp?[57]\.1|[57]\.1|2\.0|aac2\.0|blu-?ray|web-?dl|web-?rip|hdr10\+?|dolby\.?vision|dts-?hd)(?=$|[\s._\-])/gi;

/** 与分辨率粘连的写法：HD1080P / BD1280 / UHD2160 */
const GLUED_RES_RE = /(?:hd|bd|dvd|uhd|sd|web)[\s._-]?\d{3,4}[pi]?/gi;

/** 中文发行标记（中文没有词边界，直接子串删除） */
const CN_MARKERS_RE = /(国语|粤语|川话|中字|中英双字|中英字幕|中英双语|国英双语|英语中字|双语|简繁|简体|繁体|高清|超清|蓝光|完整版|修复版|未删减|无删减|抢先版|正式版|国配|内嵌|外挂|字幕组|电影天堂|阳光电影|韩语中字|日语中字|高清中英双字)/g;
/** 同上，不带 g，供 .test() 使用 */
const CN_MARKERS_TEST_RE = new RegExp(CN_MARKERS_RE.source, 'i');

/** 站点水印，例如 [阳光电影-www.ygdy8.com] */
const SITE_RE = /\[[^\]]*(?:www\.|https?:|\.(?:com|net|org|cc|me|tv)\b)[^\]]*\]/gi;
const BARE_URL_RE = /(?:www\.[\w-]+(?:\.[\w-]+)+)|(?:https?:\/\/\S+)/gi;

/** 季文件夹，例如 Season 1 / S01 / 第一季 / 第1季 */
const SEASON_FOLDER_RE = /^(?:season[\s._-]*\d{1,2}|s\d{1,2}|第\s*\d{1,2}\s*季|series[\s._-]*\d{1,2})$/i;

/** 标题化时不首字母大写的虚词 */
const SMALL_WORDS = new Set(['a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'at', 'to', 'for', 'with', 'from', 'vs']);

/**
 * @typedef {object} ParsedName
 * @property {string} title     干净片名
 * @property {number|null} year
 * @property {number|null} season
 * @property {number|null} episode
 */

/**
 * 解析相对路径（目录链 + 文件名），推断片名与季集
 * @param {string[]} segments 形如 ['Movies','流浪地球2.2023.1080p.BluRay.x264-GROUP.mkv']
 * @returns {ParsedName}
 */
export function parseEntry(segments) {
  const fileName = segments[segments.length - 1] ?? '';
  const dirs = segments.slice(0, -1).map((d) => d.trim()).filter(Boolean);

  const fromFile = parseFileBase(stripExt(fileName));
  let { year } = fromFile;
  let { season, episode, title } = fromFile;

  const parent = dirs[dirs.length - 1];
  const grandParent = dirs[dirs.length - 2];
  const parentIsSeason = parent ? SEASON_FOLDER_RE.test(parent) : false;

  if (parentIsSeason) {
    // Show/Season 1/S01E03.mkv —— 剧名应当取自上一级文件夹
    const show = grandParent ? parseFileBase(grandParent) : null;
    if (show?.title) {
      title = show.title;
      season ??= seasonFromFolder(parent ?? '');
      year ??= show.year;
    } else if (!title && parent) {
      title = parent;
    }
  } else if (!title && parent) {
    // 文件名只剩集号（01.mkv）或纯技术标记时，用文件夹名兜底
    const dir = parseFileBase(parent);
    if (dir.title) {
      title = dir.title;
      year ??= dir.year;
      season ??= dir.season;
      episode ??= dir.episode;
    }
  }

  if (!title && grandParent) title = parseFileBase(grandParent).title;
  if (!title) title = stripExt(fileName) || path.basename(fileName) || '未命名';

  return { title, year, season, episode };
}

/**
 * @param {string} name 不含扩展名的文件名
 * @returns {ParsedName}
 */
export function parseFileBase(name) {
  let s = ` ${name} `;

  // 1. 站点水印 / 裸链接
  s = s.replace(SITE_RE, ' ').replace(BARE_URL_RE, ' ');

  // 2. 方括号内容先收集为"标题候选"，然后整体剥离（大多是压制组信息）
  /** @type {string[]} */
  const brackets = [];
  s = s.replace(/[\[【]([^\]】]{1,80})[\]】]/g, (_m, inner) => {
    brackets.push(String(inner));
    return ' ';
  });

  // 3. 含点的技术标记（H.264 / 5.1 / Blu-Ray…）必须在归一化之前处理
  s = s.replace(DOTTED_TECH_RE, ' ');

  // 4. 中文发行标记（无词边界，直接删除）
  s = s.replace(CN_MARKERS_RE, ' ');

  // 5. 粘连的分辨率写法
  s = s.replace(GLUED_RES_RE, ' ');

  // 6. 分隔符归一化：下划线/点/加号 → 空格（连字符保留，避免破坏 Spider-Man）
  s = s.replace(/[_+.]/g, ' ')
    .replace(/\b\d{3,4}[x×]\d{3,4}\b/g, ' ')
    .replace(/[-–—~|]?\s*副本\s*$/g, ' ')
    .replace(/\s*[-–—~|.]+\s*$/g, ' ')
    .replace(/^\s*[-–—~|.]+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // 7. 季集号
  let season = /** @type {number|null} */ (null);
  let episode = /** @type {number|null} */ (null);

  const epPatterns = [
    /(?:^|\s)s(\d{1,2})[\s._-]*e(?:p)?(\d{1,4})(?=\s|$)/i,
    /(?:^|\s)(\d{1,2})x(\d{1,4})(?=\s|$)/,
    /第\s*(\d{1,2})\s*季\s*第\s*(\d{1,4})\s*[集话話期]/,
    /(?:^|\s)season[\s._-]*(\d{1,2})[\s._-]*episode[\s._-]*(\d{1,4})/i,
  ];
  for (const re of epPatterns) {
    const m = re.exec(s);
    if (m) {
      season = toInt(m[1]);
      episode = toInt(m[2]);
      s = s.replace(m[0], ' ');
      break;
    }
  }
  if (episode == null) {
    const m = /(?:^|\s)(?:ep?|第)\s*(\d{1,4})\s*[集话話期](?=\s|$)|(?:^|\s)(?:ep|episode)\s*(\d{1,4})(?=\s|$)/i.exec(s);
    if (m) {
      episode = toInt(m[1] ?? m[2]);
      s = s.replace(m[0], ' ');
    }
  }
  if (season == null) {
    const m = /(?:^|\s)(?:season|s)\s*(\d{1,2})(?=\s|$)|第\s*(\d{1,2})\s*季/i.exec(s);
    if (m) {
      season = toInt(m[1] ?? m[2]);
      s = s.replace(m[0], ' ');
    }
  }
  // 8. 年份（排除 1920x1080 这类分辨率）
  let year = /** @type {number|null} */ (null);
  for (const m of s.matchAll(/(?:^|[\s(\[])((?:19|20)\d{2})(?=$|[\s)\]])/g)) {
    const candidate = toInt(m[1]);
    if (candidate == null) continue;
    const after = s.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 5);
    if (/^x\d/.test(after.trim())) continue;
    year = candidate;
  }
  if (year != null) s = s.replace(new RegExp(`(^|[\\s(\\[])${year}(?=$|[\\s)\\]])`), ' ');

  // 中文个人命名（「7月14日 (2)」这种）既没有季集也没有年份，也不含任何压制标记，
  // 直接保留原名更可读，不要把人家的 (2) 当成静态信息删掉
  if (
    year == null &&
    season == null &&
    episode == null &&
    /[\u3400-\u9fff]/.test(name) &&
    !TECH_TEST_RE.test(name) &&
    !CN_MARKERS_TEST_RE.test(name)
  ) {
    const raw = name.replace(/_+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (raw.length >= 2) return { title: raw, year: null, season: null, episode: null };
  }

  // 9. 技术标记
  s = s.replace(TECH_RE, ' ').replace(/[()（）]/g, ' ');

  if (episode == null) {
    // 番剧常见写法：`Sousou no Frieren - 12`（技术标记清完再判断）
    const m = /(?:^|\s)-\s(\d{1,3})\s*$/.exec(s);
    if (m) {
      episode = toInt(m[1]);
      s = s.slice(0, m.index);
    }
  }

  // 10. 清理残留：孤立括号、末尾发布组、多余分隔符
  s = s.replace(/\s-\s*[A-Za-z0-9@._-]{2,24}$/, ' ')
    .replace(/\s*[-–—~|]+\s*$/g, ' ')
    .replace(/^[\s\-–—~|.]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  let title = s;

  // 11. 标题为空或太短时，回退到方括号里最像标题的一段
  if (title.length < 2) {
    const candidates = brackets
      .map((b) => b.replace(SITE_RE, ' ').replace(BARE_URL_RE, ' ').trim())
      .filter((b) => b.length >= 2 && !/^[\d\s.\-_]+$/.test(b) && !TECH_TEST_RE.test(b));
    if (candidates.length) {
      const best = candidates.sort((a, b) => b.length - a.length)[0];
      const reparsed = parseFileBase(best);
      title = reparsed.title;
      year ??= reparsed.year;
      season ??= reparsed.season;
      episode ??= reparsed.episode;
    }
  }

  return { title: titleize(title), year, season, episode };
}

/** @param {string} folder 例如 "Season 2" */
function seasonFromFolder(folder) {
  const m = /(?:season|s|第)\s*(\d{1,2})/i.exec(folder);
  return m ? toInt(m[1]) : null;
}

/**
 * @param {string|undefined} v
 * @returns {number|null}
 */
function toInt(v) {
  if (v == null) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

/** @param {string} file */
function stripExt(file) {
  return file.replace(/\.[^.\\/]+$/, '');
}

/**
 * 英文标题化：the.matrix → The Matrix；中文保持原样
 * @param {string} title
 * @returns {string}
 */
function titleize(title) {
  if (!title) return title;
  if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(title)) return title;

  const words = title.split(/\s+/).filter(Boolean);
  return words
    .map((word, index) => {
      // 全大写的缩写（NASA、IMAX）保持原样
      if (word === word.toUpperCase() && /[A-Z]/.test(word)) return word;
      const lower = word.toLowerCase();
      if (index > 0 && SMALL_WORDS.has(lower)) return lower;
      // 连字符后的首字母也大写：spider-man → Spider-Man
      return lower.replace(/(^|-)([a-z])/g, (_m, lead, ch) => lead + ch.toUpperCase());
    })
    .join(' ');
}
