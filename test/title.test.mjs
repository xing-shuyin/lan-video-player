// 片名/季集解析：真实文件名回归。改 title.mjs 的清洗规则时这里必须一起看。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEntry, parseFileBase } from '../server/title.mjs';

/** @type {Array<[string[], {title: string, year: number|null, season: number|null, episode: number|null}]>} */
const CASES = [
  [['Movies', '让子弹飞.2010.1080p.BluRay.x264-GROUP.mkv'], { title: '让子弹飞', year: 2010, season: null, episode: null }],
  [['Movies', '阿凡达.2009.国语中字.BD1080P.mp4'], { title: '阿凡达', year: 2009, season: null, episode: null }],
  [['Movies', '[阳光电影-www.ygdy8.com]让子弹飞.2010.HD1080P.中英双字.mp4'], { title: '让子弹飞', year: 2010, season: null, episode: null }],
  [['TV', 'Show.Name.S01E02.1080p.WEB-DL.mkv'], { title: 'Show Name', year: null, season: 1, episode: 2 }],
  [['TV', '某剧', 'S02E10.2160p.mkv'], { title: '某剧', year: null, season: 2, episode: 10 }],
  [['Show', 'Season 2', 'S01E03.mkv'], { title: 'Show', year: null, season: 1, episode: 3 }],
  [['Show', 'Season 2', '第3集.mkv'], { title: 'Show', year: null, season: 2, episode: 3 }],
  [['TV', '进击的巨人 第3季 第5集.mp4'], { title: '进击的巨人', year: null, season: 3, episode: 5 }],
  [['Anime', 'Sousou no Frieren - 12.mkv'], { title: 'Sousou No Frieren', year: null, season: null, episode: 12 }],
  [['Movies', 'The.Matrix.1999.REMASTERED.2160p.UHD.BluRay.x265.mkv'], { title: 'The Matrix', year: 1999, season: null, episode: null }],
  [['Movies', 'Spider-Man.No.Way.Home.2021.mkv'], { title: 'Spider-Man No Way Home', year: 2021, season: null, episode: null }],
  // 个人命名不该被当成技术标记清掉
  [['Clips', '7月14日 (2).mp4'], { title: '7月14日 (2)', year: null, season: null, episode: null }],
];

test('parseEntry 覆盖常见发行命名', () => {
  for (const [segments, expected] of CASES) {
    assert.deepEqual(parseEntry(segments), expected, segments.join('/'));
  }
});

test('parseFileBase 保留中文原名，不误伤年份', () => {
  assert.deepEqual(parseFileBase('流浪地球2.2023.HD1080P.国语中字'), {
    title: '流浪地球2',
    year: 2023,
    season: null,
    episode: null,
  });
  assert.equal(parseFileBase('1920x1080').year, null);
});
