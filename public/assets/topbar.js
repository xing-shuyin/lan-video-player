// 顶栏主导航：每个页面都是同一组按钮、同一顺序，只用高亮标当前页。
// 以前是各页手写一段链接：njav 少保险箱、vault 用文字「返回媒体库」、bookmarks 自带 is-active，
// 翻页时按钮数量一直在变。现在统一从这里渲染，页面里只留「本页工具」。
import { icon } from './common.js';

/**
 * @typedef {object} NavItem
 * @property {string} href
 * @property {string} label
 * @property {string} icon
 * @property {(path: string) => boolean} match
 */

/** @type {NavItem[]} */
const NAV = [
  { href: '/', label: '媒体库', icon: 'home', match: (p) => p === '/' || p.startsWith('/series') || p.startsWith('/watch') },
  { href: '/njav', label: '在线', icon: 'globe', match: (p) => p.startsWith('/njav') },
  { href: '/bookmarks', label: '收藏', icon: 'star', match: (p) => p.startsWith('/bookmarks') },
  { href: '/vault', label: '保险箱', icon: 'lock', match: (p) => p.startsWith('/vault') },
];

/**
 * @param {NavItem} item
 * @param {boolean} active
 */
function linkHTML(item, active) {
  const cls = active ? 'ghost-btn topbar-link is-active' : 'ghost-btn topbar-link';
  const aria = active ? ' aria-current="page"' : '';
  return `<a class="${cls}" href="${item.href}"${aria} title="${item.label}">${icon(item.icon)}<span class="hide-md">${item.label}</span></a>`;
}

/** 把主导航放到账号按钮左边：它右边的只有账号按钮，左边的工具再变宽也挤不动它 */
export function mountTopbar() {
  const actions = document.querySelector('.topbar-actions');
  if (!(actions instanceof HTMLElement)) return;
  if (actions.querySelector('.topbar-nav')) return;

  const path = location.pathname.replace(/\/+$/, '') || '/';
  const nav = document.createElement('nav');
  nav.className = 'topbar-nav';
  nav.setAttribute('aria-label', '主导航');
  nav.innerHTML = NAV.map((item) => linkHTML(item, item.match(path))).join('');

  const auth = actions.querySelector('#authBtn');
  if (auth) auth.before(nav);
  else actions.append(nav);
}

mountTopbar();
