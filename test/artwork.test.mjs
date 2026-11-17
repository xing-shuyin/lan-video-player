// 本地海报与 NFO：解析规则 + 候选顺序。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { parseNfo, mergeNfo, artworkNames, pickArtwork, pickNfo, findArtwork, readNfo } from '../server/artwork.mjs';

test('parseNfo 取片名、年份、季集', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<episodedetails>
  <title>试播集</title>
  <showtitle>Demo Show</showtitle>
  <year>2020</year>
  <season>1</season>
  <episode>1</episode>
</episodedetails>`;
  assert.deepEqual(parseNfo(xml), { title: '试播集', showTitle: 'Demo Show', year: 2020, season: 1, episode: 1 });
});

test('parseNfo 处理 CDATA 与实体，缺失字段不出现', () => {
  const xml = '<movie><title><![CDATA[A &amp; B <C>]]></title><year>1999</year></movie>';
  assert.deepEqual(parseNfo(xml), { title: 'A & B <C>', year: 1999 });
});

test('parseNfo 对空标签与坏值不抛错', () => {
  assert.deepEqual(parseNfo('<movie><title></title><year>unknown</year></movie>'), {});
  assert.deepEqual(parseNfo('not xml at all'), {});
});

test('mergeNfo：showtitle 覆盖剧名，单集标题不抢戏', () => {
  const fromName = { title: 'Demo Show', year: null, season: 1, episode: 2 };
  assert.deepEqual(mergeNfo(fromName, { title: 'Hello World', showTitle: 'Demo Show', year: 2020 }), {
    title: 'Demo Show',
    year: 2020,
    season: 1,
    episode: 2,
  });

  // 没有 showtitle、文件名又解析不出季集：这时 NFO 标题才是片名
  assert.equal(mergeNfo({ title: 'abc123', year: null, season: null, episode: null }, { title: '真正的片名' }).title, '真正的片名');
});

test('artworkNames 同目录优先于文件夹级', () => {
  const list = artworkNames('Movie.2020');
  assert.equal(list[0], 'Movie.2020-poster.jpg');
  assert.ok(list.includes('poster.jpg'));
  assert.ok(list.indexOf('Movie.2020.jpg') < list.indexOf('poster.jpg'));
});

test('pickArtwork 在目录清单里按优先级选，且保留真实大小写', () => {
  const files = new Map([
    ['poster.jpg', 'Poster.JPG'],
    ['movie.2020.jpg', 'Movie.2020.jpg'],
  ]);
  assert.equal(pickArtwork('Movie.2020', files), 'Movie.2020.jpg');
  assert.equal(pickArtwork('Other', files), 'Poster.JPG');
  assert.equal(pickArtwork('Other', new Map()), null);
});

test('pickNfo 优先同名 NFO，其次 movie/tvshow', () => {
  assert.equal(pickNfo('Show.S01E02', new Map([['show.s01e02.nfo', 'Show.S01E02.nfo']])), 'Show.S01E02.nfo');
  assert.equal(pickNfo('Show.S01E02', new Map([['tvshow.nfo', 'tvshow.nfo']])), 'tvshow.nfo');
  assert.equal(pickNfo('Show', new Set(['movie.nfo'])), 'movie.nfo');
  assert.equal(pickNfo('Show', new Map()), null);
});

test('findArtwork 按顺序命中第一个存在的文件', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-art-'));
  const video = path.join(dir, 'Movie.2020.mkv');
  await fsp.writeFile(video, 'x');

  assert.equal(await findArtwork(video), null);
  await fsp.writeFile(path.join(dir, 'poster.jpg'), 'p');
  assert.equal(await findArtwork(video), path.join(dir, 'poster.jpg'));
  // 同名海报优先级更高
  await fsp.writeFile(path.join(dir, 'Movie.2020-poster.png'), 'p');
  assert.equal(await findArtwork(video), path.join(dir, 'Movie.2020-poster.png'));
});

test('readNfo 找不到时返回 null，找到就解析', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-nfo-'));
  const video = path.join(dir, 'Show.S01E02.mkv');
  await fsp.writeFile(video, 'x');
  assert.equal(await readNfo(video), null);

  await fsp.writeFile(path.join(dir, 'Show.S01E02.nfo'), '<episodedetails><title>E2</title><season>1</season><episode>2</episode></episodedetails>');
  assert.deepEqual(await readNfo(video), { title: 'E2', season: 1, episode: 2 });
});
