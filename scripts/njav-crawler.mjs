#!/usr/bin/env node
// 批量解析 njav 直链（薄 CLI，逻辑全在 server/njav.mjs）
//
//   # 单条
//   node scripts/njav-crawler.mjs --video https://njavtv.com/cn/pbd-530
//   node scripts/njav-crawler.mjs --video pbd-530
//
//   # 某个分类的前 N 条
//   node scripts/njav-crawler.mjs --genre "https://njavtv.com/dm796/cn/genres/%E5%90%88%E9%9B%86" --pages 2 --limit 5
//
// 只抓列表、不做直链解析用 scripts/njav-list.mjs（更快、支持本地索引）。
import fs from 'node:fs';
import path from 'node:path';

import { crawlSource, normalizeDvdId, resolveStream, sourceLabel, sleep } from '../server/njav.mjs';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ _: string[], [k: string]: any }} */
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

/** @param {any} args @param {string} key @param {number} fallback */
function num(args, key, fallback) {
  const raw = args[key];
  if (raw === undefined || raw === true) return fallback;
  const n = Number.parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outFile = typeof args.out === 'string' ? args.out : path.join('.tmp', 'njav-result.json');
  const delayMs = num(args, 'delay', 700);

  /** @type {any[]} */
  const results = [];

  if (typeof args.video === 'string') {
    console.log(`[直链] ${args.video}`);
    const s = await resolveStream(args.video);
    console.log(`  OK ${s.dvdId} ${s.title.slice(0, 40)} -> ${s.best}`);
    results.push({ ok: true, ...s });
  } else if (typeof args.genre === 'string') {
    const limit = num(args, 'limit', 5);
    const pages = num(args, 'pages', 1);
    console.log(`[列表] ${sourceLabel(args.genre)}（最多 ${pages} 页 / 取前 ${limit} 条）`);

    const crawled = await crawlSource(args.genre, {
      maxPages: pages,
      concurrency: num(args, 'concurrency', 3),
      delayMs: 250,
      onPage: ({ page, total, items }) => console.log(`  - 第 ${page}/${total} 页 → ${items.length} 条`),
    });

    const targets = crawled.items.slice(0, limit);
    for (let i = 0; i < targets.length; i++) {
      const it = targets[i];
      console.log(`[直链] ${i + 1}/${targets.length}: ${it.dvdId}`);
      try {
        const s = await resolveStream(it.pageUrl);
        console.log(`  OK -> ${s.best}`);
        results.push({ ok: true, ...s, duration: it.duration, chineseSubtitle: it.chineseSubtitle });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`  FAIL ${msg}`);
        results.push({ ok: false, pageUrl: it.pageUrl, dvdId: it.dvdId, error: msg });
      }
      if (delayMs > 0) await sleep(delayMs);
    }
  } else if (typeof args.code === 'string') {
    // 方便传单个番号
    const s = await resolveStream(normalizeDvdId(args.code));
    results.push({ ok: true, ...s });
  } else {
    console.log(`用法：
  node scripts/njav-crawler.mjs --video <番号|详情页URL> [--out 文件]
  node scripts/njav-crawler.mjs --genre <列表URL> [--pages N] [--limit N] [--out 文件]`);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  console.log(`\n写出 ${results.length} 条 -> ${outFile}`);

  const first = results.find((r) => r.ok);
  if (first) {
    console.log('\n示例：');
    console.log('  番号:', first.dvdId);
    console.log('  标题:', first.title);
    console.log('  封面:', first.cover);
    console.log('  master:', first.master);
    console.log('  直链:', first.best);
  }
}

main().catch((err) => {
  console.error(`✗ ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
