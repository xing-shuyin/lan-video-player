// 在线片源：列表解析 / m3u8 / 详情页 / 本地搜索。
// fixture 都是从真实页面上裁下来的片段（包括站内的敏感词替换），改解析规则时这里会先拦下来。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPackedSources,
  looksLikeDvdId,
  NjavIndex,
  normalizeDvdId,
  parseDetailPage,
  parseListPage,
  parseMasterM3U8,
  tokenize,
  withPage,
} from '../server/njav.mjs';

// 两个真实卡片：注意 img 的 alt（原片名）和标题 a 的文本（站内替换过敏感词）并不一样
const CARD_PBD = `
    <div>
    <div
            @mouseenter="setPreview('050c4965-0174-42d7-a7dd-290aaa16a40e')"
            @click="clickPreview('050c4965-0174-42d7-a7dd-290aaa16a40e')"
            class="thumbnail group">
        <div class="relative aspect-w-16 aspect-h-9">
            <a href="https://njavtv.com/cn/pbd-530" alt="pbd-530" >
                <video data-src="https://fourhoi.com/pbd-530/preview.mp4"></video>
                <img class="lozad w-full"
                        data-src="https://fourhoi.com/pbd-530/cover-t.jpg"
                        alt="OL丝袜被撕破、强奸和50次射精：职业妇女的丝袜" >
            </a>
            <a href="https://njavtv.com/cn/pbd-530" alt="pbd-530" >
                <span class="absolute bottom-1 right-1">4:00:57</span>
            </a>
        </div>
        <div class="my-2 text-sm text-nord4 truncate">
            <a class="text-secondary" href="https://njavtv.com/cn/pbd-530" alt="pbd-530" >
                    PBD-530 OL丝袜被撕破、play和50次射精：职业妇女的丝袜
            </a>
        </div>
    </div>
</div>`;

const CARD_CN_SUB = `
    <div>
    <div
            @mouseenter="setPreview('11111111-2222-3333-4444-555555555555')"
            class="thumbnail group">
        <div class="relative">
            <a href="https://njavtv.com/cn/jur-914-chinese-subtitle" alt="jur-914-chinese-subtitle" >
                <video data-src="https://fourhoi.com/jur-914/preview.mp4"></video>
                <img data-src="https://fourhoi.com/jur-914/cover-t.jpg" alt="JUR-914 中字标题">
            </a>
            <a href="https://njavtv.com/cn/jur-914-chinese-subtitle" alt="jur-914-chinese-subtitle" >
                <span>2:05:11</span>
            </a>
        </div>
        <div class="my-2 text-sm text-nord4 truncate">
            <a href="https://njavtv.com/cn/jur-914-chinese-subtitle" alt="jur-914-chinese-subtitle" >
                    JUR-914 中字标题
            </a>
        </div>
    </div>
</div>`;

const PAGE_WITH_PAGINATION = `
  ${CARD_PBD}
  ${CARD_CN_SUB}
  <a href="https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86?page=2">2</a>
  <a href="https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86?page=9">9</a>
  <a href="https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86?page=1466">1466</a>
`;

test('parseListPage 取标题而不是图片 alt（站内会替换敏感词）', () => {
  const { items } = parseListPage(CARD_PBD);
  assert.equal(items.length, 1);
  const it = items[0];
  assert.equal(it.dvdId, 'pbd-530');
  assert.equal(it.title, 'PBD-530 OL丝袜被撕破、play和50次射精：职业妇女的丝袜');
  assert.ok(!it.title.includes('强奸'), '不该用 img 的 alt 当标题');
  assert.equal(it.duration, '4:00:57');
  assert.equal(it.cover, 'https://fourhoi.com/pbd-530/cover-t.jpg');
  assert.equal(it.preview, 'https://fourhoi.com/pbd-530/preview.mp4');
  assert.equal(it.pageUrl, 'https://njavtv.com/cn/pbd-530');
  assert.equal(it.chineseSubtitle, false);
});

test('parseListPage 用番号后缀识别中文字幕', () => {
  const { items } = parseListPage(CARD_CN_SUB);
  assert.equal(items.length, 1);
  assert.equal(items[0].dvdId, 'jur-914-chinese-subtitle');
  assert.equal(items[0].chineseSubtitle, true);
  assert.equal(items[0].duration, '2:05:11');
});

test('parseListPage 从分页链接推出最后一页', () => {
  const { items, lastPage, hasNext, page } = parseListPage(PAGE_WITH_PAGINATION, { page: 1 });
  assert.equal(items.length, 2);
  assert.equal(page, 1);
  assert.equal(lastPage, 1466);
  assert.equal(hasNext, true);
});

test('parseListPage 同一番号只留一条（一卡三个 anchor）', () => {
  const { items } = parseListPage(PAGE_WITH_PAGINATION);
  const ids = items.map((i) => i.dvdId);
  assert.deepEqual(ids, ['pbd-530', 'jur-914-chinese-subtitle']);
});

test('parseMasterM3U8 解出三档清晰度并补全相对路径', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TOKEN=ABC

#EXT-X-STREAM-INF:BANDWIDTH=1425792,RESOLUTION=640x360
360p/video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3481008,RESOLUTION=1280x720
720p/video.m3u8
`;
  const variants = parseMasterM3U8(master, 'https://surrit.com/uuid-1/playlist.m3u8');
  assert.deepEqual(variants.map((v) => v.resolution), ['640x360', '1280x720']);
  assert.equal(variants[1].url, 'https://surrit.com/uuid-1/720p/video.m3u8');
  assert.equal(variants[1].bandwidth, 3481008);
});

test('parseDetailPage 认得 HTML 里 \\/ 转义的 surrit UUID', () => {
  const html = `<meta property="og:title" content="PBD-530 标题">
<meta property="og:image" content="https://fourhoi.com/pbd-530/cover-n.jpg">
dvd_id: 'pbd-530',
["https:\\/\\/surrit.com\\/4c2a57d4-c26e-4d77-8af9-be9c4bb3045e\\/seek\\/_0.jpg"]`;
  const info = parseDetailPage(html, 'https://njavtv.com/cn/pbd-530');
  assert.equal(info.dvdId, 'pbd-530');
  assert.equal(info.uuid, '4c2a57d4-c26e-4d77-8af9-be9c4bb3045e');
  assert.equal(info.master, 'https://surrit.com/4c2a57d4-c26e-4d77-8af9-be9c4bb3045e/playlist.m3u8');
});

test('extractPackedSources 能解开详情页的 packer', () => {
  // 老版详情页才带这段 eval，现版直接给 UUID；这里锁住解码能力，以防站点改回去
  const esc = String.fromCharCode(92) + "'";
  const payload = [
    "eval(function(p,a,c,k,e,d){e=function(c){return c.toString(36)};",
    "if(!''.replace(/^/,String)){while(c--){d[c.toString(a)]=k[c]||c.toString(a)}",
    "k=[function(e){return d[e]}];e=function(){return''};c=1};",
    "while(c--){if(k[c]){p=p.replace(new RegExp(''+e(c)+'','g'),k[c])}}return p}(",
    "('e=" + esc + "8://7.6/5-4-3-2-1/d.0" + esc + ";",
    "c=" + esc + "8://7.6/5-4-3-2-1/a/9.0" + esc + ";",
    "b=" + esc + "8://7.6/5-4-3-2-1/a/9.0" + esc + ";",
    "',15,15,",
    "'m3u8|be9c4bb3045e|8af9|4d77|c26e|4c2a57d4|com|surrit|https|video|720p|source1280|source842|playlist|source'.split('|'),0,{}))",
  ].join('');

  const vars = extractPackedSources(payload);
  assert.ok(vars, '应该解开');
  assert.equal(vars.source, 'https://surrit.com/4c2a57d4-c26e-4d77-8af9-be9c4bb3045e/playlist.m3u8');
  assert.equal(vars.source842, 'https://surrit.com/4c2a57d4-c26e-4d77-8af9-be9c4bb3045e/720p/video.m3u8');
});

test('extractPackedSources 对没有 packer 的页面返回 null 而不是抛错', () => {
  assert.equal(extractPackedSources('<html><body>nothing</body></html>'), null);
  assert.equal(extractPackedSources(''), null);
});

test('番号判定与归一化', () => {
  assert.equal(normalizeDvdId(' PBD-530 '), 'pbd-530');
  assert.equal(looksLikeDvdId('ppr-013'), true);
  assert.equal(looksLikeDvdId('ppbd321'), true);
  assert.equal(looksLikeDvdId('丝袜'), false);
  assert.equal(looksLikeDvdId('julia'), false);
  assert.deepEqual(tokenize('PBD 丝袜'), ['pbd', '丝袜']);
  // 番号带连字符时整串和拆开的都要有
  assert.ok(tokenize('ppr-013').includes('ppr-013'));
  assert.ok(tokenize('ppr-013').includes('013'));
});

test('withPage 保留百分号编码的中文路径', () => {
  const url = withPage('https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86', 3);
  assert.ok(url.includes('%E5%90%88%E9%9B%86'), url);
  assert.ok(url.endsWith('page=3'), url);
  // 已有 page 参数要被替换而不是叠加
  const again = withPage(url, 5);
  assert.equal(again.split('page=').length - 1, 1, again);
});

/** 造一个内存索引，不落盘 */
function memoryIndex(items) {
  const idx = new NjavIndex({ file: ':memory:' });
  const now = new Date().toISOString();
  for (const it of items) {
    idx.data.items[it.dvdId] = {
      title: it.dvdId.toUpperCase(),
      cover: '',
      preview: '',
      duration: '4:00:00',
      pageUrl: `https://njavtv.com/cn/${it.dvdId}`,
      chineseSubtitle: false,
      sources: ['test'],
      firstSeen: now,
      lastSeen: now,
      ...it,
    };
  }
  return idx;
}

test('本地搜索：番号精确命中不会带出邻近番号', () => {
  const idx = memoryIndex([
    { dvdId: 'ppr-013', title: 'PPR-013 泷本静叶 8 小时 BEST PRESTIGE PREMIUM' },
    { dvdId: 'ppr-012', title: 'PPR-012 泷本静叶 8 小时 BEST PRESTIGE PREMIUM' },
    { dvdId: 'pbd-530', title: 'PBD-530 OL丝袜被撕破' },
  ]);

  const hits = idx.search('ppr-013');
  assert.equal(hits.length, 1, `应该只命中 ppr-013，实际：${hits.map((h) => h.dvdId).join(',')}`);
  assert.equal(hits[0].dvdId, 'ppr-013');
  assert.equal(hits[0].score, 1000);
});

test('本地搜索：标题关键词与多 token', () => {
  const idx = memoryIndex([
    { dvdId: 'pbd-530', title: 'PBD-530 OL丝袜被撕破、play和50次射精 - JULIA' },
    { dvdId: 'ppr-013', title: 'PPR-013 Umi Hachigake 8 Hours' },
  ]);

  assert.equal(idx.search('丝袜').length, 1);
  assert.equal(idx.search('julia')[0].dvdId, 'pbd-530');
  assert.equal(idx.search('pbd 丝袜').length, 1, '多 token 应全部命中');
  assert.equal(idx.search('丝袜 ppr').length, 0, '有 token 不命中就不算');
});

test('本地搜索：中文字幕过滤', () => {
  const idx = memoryIndex([
    { dvdId: 'jur-914-chinese-subtitle', title: 'JUR-914 标题', chineseSubtitle: true },
    { dvdId: 'pbd-530', title: 'PBD-530 标题', chineseSubtitle: false },
  ]);
  const only = idx.search('', { chineseOnly: true });
  assert.deepEqual(only.map((i) => i.dvdId), ['jur-914-chinese-subtitle']);
  assert.equal(idx.stats().chineseSubtitle, 1);
});

test('索引 upsert 只补空字段，不让残缺页面冲掉旧数据', () => {
  const idx = memoryIndex([]);
  idx.upsert([{ dvdId: 'pbd-530', title: '完整标题', cover: 'c.jpg', preview: 'p.mp4', duration: '4:00:57', pageUrl: 'u', chineseSubtitle: false }], 'src-A');
  const added = idx.upsert([{ dvdId: 'pbd-530', title: '', cover: '', preview: '', duration: '', pageUrl: '', chineseSubtitle: false }], 'src-B');

  assert.equal(added, 0);
  const it = idx.get('pbd-530');
  assert.equal(it?.title, '完整标题');
  assert.equal(it?.cover, 'c.jpg');
  assert.deepEqual(it?.sources, ['src-A', 'src-B']);
});
