// 顶栏结构测试：导航必须由 assets/topbar.js 统一渲染，页面里不许再手写导航链接、
// 也不许让账号按钮以外的元素排在它后面 —— 否则「每页按钮数量固定、只变高亮」会悄悄失效。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** 带顶栏的页面（播放页 watch.html 是全屏播放器，没有顶栏） */
const PAGES = ['index.html', 'njav.html', 'bookmarks.html', 'vault.html', 'series.html', 'njav-watch.html'];

/** 主导航的四个地址：只允许 topbar.js 生成 */
const NAV_HREFS = ['/', '/njav', '/bookmarks', '/vault'];

/** @param {string} page */
async function readPage(page) {
  return fsp.readFile(path.join(PUBLIC, page), 'utf8');
}

/**
 * 抠出 `.topbar-actions` 那一块（页面里它是 header 里最后一个 div）
 * @param {string} html
 * @param {string} page
 */
function actionsBlock(html, page) {
  const start = html.indexOf('class="topbar-actions"');
  assert.ok(start > 0, `${page} 应该有 .topbar-actions`);
  const end = html.indexOf('\n    </div>', start);
  assert.ok(end > start, `${page} 的 .topbar-actions 应该正常闭合`);
  return html.slice(start, end);
}

test('每个页面都留了账号按钮占位，并且它排在最后', async () => {
  for (const page of PAGES) {
    const html = await readPage(page);
    const block = actionsBlock(html, page);
    const hits = block.split('id="authBtn"').length - 1;
    assert.equal(hits, 1, `${page} 应该恰好有一个 #authBtn`);

    // 账号按钮之后不能再有别的东西：导航会被插在它左边，位置才稳定
    const lines = block.split('\n');
    const authLine = lines.findIndex((line) => line.includes('id="authBtn"'));
    const rest = lines.slice(authLine + 1).join('\n');
    assert.ok(!/<(?:a|button|label|select)\b/.test(rest), `${page} 的 #authBtn 之后不该再有按钮或控件`);
  }
});

test('导航不在页面里手写，统一交给 assets/topbar.js', async () => {
  for (const page of PAGES) {
    const html = await readPage(page);
    const block = actionsBlock(html, page);
    for (const href of NAV_HREFS) {
      assert.ok(!block.includes(`href="${href}"`), `${page} 的顶栏不该手写导航链接 ${href}`);
    }
    assert.match(html, /assets\/topbar\.js/, `${page} 应该引入 assets/topbar.js`);
  }
});

test('首页的访客工具靠 data-admin-only 变灰，而不是整块消失', async () => {
  const html = await readPage('index.html');
  for (const id of ['profileManage', 'uploadBtn', 'refresh']) {
    assert.match(
      html,
      new RegExp(`id="${id}"[^>]*data-admin-only|data-admin-only[^>]*id="${id}"`),
      `#${id} 需要 data-admin-only（访客态只变暗、保留位置）`,
    );
  }

  const css = await fsp.readFile(path.join(PUBLIC, 'assets', 'app.css'), 'utf8');
  assert.match(css, /body\.is-guest \.topbar-actions \[data-admin-only\]/, '缺少访客态变灰的样式');
  for (const id of ['#profileManage', '#refresh', '#uploadBtn']) {
    assert.ok(!new RegExp(`body\\.is-guest ${id}[^{]*\\{[^}]*display:\\s*none`).test(css), `${id} 不该在访客态隐藏`);
  }
});

/**
 * 抠出 `@media (max-width: Npx) { ... }` 的内容（只处理一层，够用）
 * @param {string} css
 * @param {number} px
 */
function mediaBlock(css, px) {
  const start = css.indexOf(`@media (max-width: ${px}px) {`);
  assert.ok(start >= 0, `缺少 @media (max-width: ${px}px)`);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(start, i + 1);
    }
  }
  assert.fail('媒体查询没有闭合');
}

test('手机上顶栏换行，而不是把按钮挤出屏幕', async () => {
  const css = await fsp.readFile(path.join(PUBLIC, 'assets', 'app.css'), 'utf8');
  const mobile = mediaBlock(css, 860);

  // 以前 .topbar-actions 是一条不换行的横排：手机上直接溢出，导航和账号按钮都点不到
  assert.match(mobile, /\.topbar\s*{[^}]*flex-wrap:\s*wrap/, '顶栏在手机上必须允许换行');
  assert.match(mobile, /\.topbar-actions\s*{[^}]*display:\s*contents/, '工具按钮要交还给顶栏排版，导航才能独占一行');
  assert.match(mobile, /\.topbar-nav\s*{[^}]*flex:\s*1 1 100%/, '主导航在手机上应独占一整行');
  assert.match(mobile, /\.brand\s*{[^}]*margin-right:\s*auto/, '品牌要靠左，工具按钮靠右');

  // 窄屏上真正没用的两个控件让位：库体积、扫码（人就在手机上）
  const narrow = mediaBlock(css, 520);
  assert.match(narrow, /#stat-pill[\s\S]{0,80}#qrBtn[\s\S]{0,80}display:\s*none|#qrBtn[\s\S]{0,80}#stat-pill[\s\S]{0,80}display:\s*none/);
});
