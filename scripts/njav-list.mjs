#!/usr/bin/env node
// njav 列表 / 搜索 CLI —— 两种模式可选
//
//   index  一次抓全到本地，之后搜索纯本地（快、可离线、可增量）
//   live   每次现抓站点页面（新、但不落地）
//
// 用法：
//   # ① 全量落地：「合集」分类所有分页 -> .data/njav-index.json
//   node scripts/njav-list.mjs index --source "https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86" --all
//
//   # ② 本地搜索（秒回，不发网络请求）
//   node scripts/njav-list.mjs search "丝袜" --mode index
//   node scripts/njav-list.mjs search pbd --mode index --json
//
//   # ③ 实时搜索（现抓站点）
//   node scripts/njav-list.mjs search "pbd" --mode live --pages 2
//
//   # ④ 直接列某个分类/频道的第一页
//   node scripts/njav-list.mjs list "https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86" --pages 2
//
//   # ⑤ 番号 -> 可播 m3u8
//   node scripts/njav-list.mjs resolve pbd-530
//
//   # 索引状态 / 已收录来源
//   node scripts/njav-list.mjs status

import path from 'node:path';

import {
  NjavIndex,
  NJAV_BASE,
  crawlSource,
  fetchListPage,
  normalizeDvdId,
  resolveStream,
  sourceLabel,
} from '../server/njav.mjs';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ _: string[], [k: string]: any }} */
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    const isFlag = next === undefined || next.startsWith('--');
    if (isFlag) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

/** @param {any} args */
function num(args, key, fallback) {
  const v = args[key];
  if (v === undefined || v === true) return fallback;
  const n = Number.parseInt(String(v), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * @param {import('../server/njav.mjs').NjavItem | import('../server/njav.mjs').IndexedItem} it
 * @param {number} [i]
 */
function formatLine(it, i) {
  const idx = i === undefined ? '' : `${String(i + 1).padStart(3)}. `;
  const dur = it.duration ? ` ${it.duration}` : '';
  const sub = it.chineseSubtitle ? ' [中字]' : '';
  const title = it.title.length > 64 ? `${it.title.slice(0, 64)}…` : it.title;
  return `${idx}${it.dvdId.toUpperCase().padEnd(12)}${dur}${sub}  ${title}`;
}

/**
 * @param {import('../server/njav.mjs').NjavItem[]} items
 * @param {{ total?: number, label?: string }} [meta]
 */
function printTable(items, meta = {}) {
  if (meta.label) console.log(`\n${meta.label}${meta.total ? `（共 ${meta.total} 条）` : ''}`);
  for (let i = 0; i < items.length; i++) console.log(formatLine(items[i], i));
  if (!items.length) console.log('  （没有结果）');
}

/** @param {any} obj */
function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] ?? 'help';
  const indexFile = args['index-file'] ? path.resolve(String(args['index-file'])) : undefined;

  if (cmd === 'help' || args.help) {
    console.log(`njav 列表 / 搜索

  index --source <URL> [--all|--pages N] [--resume]   抓全到本地索引
  search <关键词> [--mode index|live|auto] [--pages N] [--limit N] [--json]
  list <URL> [--pages N] [--json]                     直接列某分类/频道
  resolve <番号|URL> [--json]                          解析可播 m3u8
  status [--json]                                     索引状态与已收录来源

通用：--index-file <路径> 指定索引文件（默认 .data/njav-index.json）`);
    return;
  }

  if (cmd === 'status') {
    const idx = await new NjavIndex({ file: indexFile }).load();
    const stats = idx.stats();
    const sources = idx.sourceList();
    if (args.json) {
      printJson({ stats, sources, file: idx.file });
      return;
    }
    console.log(`索引文件：${idx.file}`);
    console.log(`条目 ${stats.total} 条，其中中文字幕 ${stats.chineseSubtitle} 条；来源 ${stats.sources} 个`);
    console.log(`最近更新：${stats.updatedAt || '（从未）'}`);
    if (sources.length) {
      console.log('\n已收录来源：');
      for (const s of sources) {
        const progress = s.lastPage ? `${s.crawledPage}/${s.lastPage} 页` : `${s.crawledPage} 页`;
        console.log(`  ${s.label.padEnd(24)} ${progress.padEnd(12)} ${s.count} 条  ${s.url}`);
      }
    }
    return;
  }

  if (cmd === 'index') {
    const source = typeof args.source === 'string' ? args.source : args._[1];
    if (!source) throw new Error('缺少 --source <URL>');

    const idx = await new NjavIndex({ file: indexFile }).load();
    const all = args.all === true;
    const pages = all ? 0 : num(args, 'pages', 0);
    const prev = idx.data.sources[source];
    const resume = args.resume === true && prev ? prev.crawledPage + 1 : 1;

    console.log(`来源：${sourceLabel(source)}`);
    console.log(`模式：index${all ? '（全部分页）' : pages ? `（${pages} 页）` : '（全部，等同 --all）'}${resume > 1 ? `，从第 ${resume} 页续抓` : ''}`);

    let seen = 0;
    const result = await crawlSource(source, {
      startPage: resume,
      maxPages: all || pages === 0 ? undefined : pages,
      concurrency: num(args, 'concurrency', 3),
      delayMs: num(args, 'delay', 250),
      onPage: ({ page, total, items }) => {
        seen += items.length;
        console.log(`  第 ${page}/${total} 页 → ${items.length} 条（累计 ${seen}）`);
      },
    });

    const added = idx.upsert(result.items, source);
    const contributed = Object.values(idx.data.items).filter((it) => it.sources.includes(source)).length;
    idx.recordSource(source, {
      lastPage: result.lastPage,
      crawledPage: resume + result.pages - 1,
      count: contributed,
    });
    await idx.save();

    console.log(`\n完成：本次抓到 ${result.items.length} 条（新增 ${added} 条），索引现有 ${idx.size} 条`);
    console.log(`已保存 -> ${idx.file}`);
    if (!args.json) {
      printTable(result.items.slice(0, 10), { label: '前 10 条：' });
    } else {
      printJson({ source, crawled: result.pages, items: result.items.length, added, total: idx.size });
    }
    return;
  }

  if (cmd === 'list') {
    const url = args._[1];
    if (!url) throw new Error('缺少列表 URL');
    const pages = num(args, 'pages', 1);
    const all = args.all === true;

    /** @type {import('../server/njav.mjs').NjavItem[]} */
    const items = [];
    /** @type {Map<string, import('../server/njav.mjs').NjavItem>} */
    const map = new Map();
    const first = await fetchListPage(url, { page: 1 });
    for (const it of first.items) map.set(it.dvdId, it);
    const lastPage = first.lastPage || 1;
    const end = all ? lastPage : Math.min(pages, lastPage);

    for (let p = 2; p <= end; p++) {
      const res = await fetchListPage(url, { page: p });
      for (const it of res.items) map.set(it.dvdId, it);
      console.log(`  第 ${p}/${end} 页 → ${res.items.length} 条`);
    }
    items.push(...map.values());

    if (args.json) {
      printJson({ url, lastPage, count: items.length, items });
      return;
    }
    printTable(items, { label: sourceLabel(url), total: items.length });
    return;
  }

  if (cmd === 'resolve') {
    const target = args._[1];
    if (!target) throw new Error('缺少番号或详情页 URL');
    const stream = await resolveStream(target);
    if (args.json) {
      printJson(stream);
      return;
    }
    console.log(`番号：${stream.dvdId.toUpperCase()}`);
    console.log(`标题：${stream.title}`);
    console.log(`封面：${stream.cover}`);
    console.log(`预览：${stream.preview}`);
    console.log(`master：${stream.master}`);
    console.log(`清晰度：`);
    for (const v of stream.variants) console.log(`  ${v.resolution.padEnd(10)} ${v.url}`);
    console.log(`\n直接播：${stream.best}`);
    console.log('（surrit 要求 Referer: https://njavtv.com/，浏览器直连会被 403，用 scripts/njav-proxy.mjs 中转）');
    return;
  }

  if (cmd === 'search') {
    const query = args._.slice(1).join(' ').trim();
    if (!query) throw new Error('缺少关键词');

    const modeArg = typeof args.mode === 'string' ? args.mode : 'auto';
    const limit = num(args, 'limit', 30);
    const pages = num(args, 'pages', 3);

    const idx = await new NjavIndex({ file: indexFile }).load();
    const mode = modeArg === 'auto' ? (idx.size > 0 ? 'index' : 'live') : modeArg;

    if (mode === 'index') {
      if (idx.size === 0) {
        throw new Error('本地索引还是空的：先跑 `index --source <URL> --all`，或加 --mode live');
      }
      const hits = idx.search(query, { limit, chineseOnly: args.chinese === true, sort: args.sort === 'added' ? 'added' : 'relevance' });
      if (args.json) {
        printJson({ mode, query, count: hits.length, total: idx.size, items: hits });
        return;
      }
      printTable(hits, { label: `本地索引命中「${query}」`, total: hits.length });
      console.log(`\n（本地共 ${idx.size} 条；要最新结果用 --mode live）`);
      return;
    }

    // live：现抓站点搜索页
    const url = `${NJAV_BASE}/cn/search/${encodeURIComponent(query)}`;
    console.log(`实时搜索：${url}`);
    const result = await crawlSource(url, {
      maxPages: pages,
      concurrency: 2,
      delayMs: 300,
      onPage: ({ page, total, items }) => console.log(`  第 ${page}/${total} 页 → ${items.length} 条`),
    });

    if (args.json) {
      printJson({ mode: 'live', query, url, count: result.items.length, items: result.items });
      return;
    }
    printTable(result.items, { label: `站内搜索「${query}」`, total: result.items.length });
    console.log(`\n（实时模式不落盘；想以后秒搜就 index --source "${url}" --all）`);
    return;
  }

  throw new Error(`未知命令：${cmd}（试试 help）`);
}

main().catch((err) => {
  console.error(`✗ ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
