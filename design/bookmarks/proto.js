/* 原型共享小工具。刻意用普通 script 而不是 ES module：
   双击用 file:// 打开也能跑，评审时不用起服务器。 */
(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function esc(str) {
    return String(str).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  let toastTimer;
  /** toast("<b>标题</b> 已收藏")
   *  注意：内部用 innerHTML，调用方必须自己 esc() 用户内容 */
  function toast(html, ok = true) {
    let el = $(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      el.setAttribute("role", "status");
      document.body.append(el);
    }
    el.innerHTML = `${ok ? '<span class="dot-ok"></span>' : ""}<span>${html}</span>`;
    el.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-on"), 2400);
  }

  /** 每页底部都有这一条原型切换器 */
  function mountSwitch(current) {
    const items = [
      ["index.html", "", "总览"],
      ["a-shelf.html", "A", "书架"],
      ["b-omnibar.html", "B", "收藏条"],
      ["c-tiles.html", "C", "磁贴"],
      ["d-drawer.html", "D", "侧栏"],
    ];
    const nav = document.createElement("nav");
    nav.className = "proto-switch";
    nav.setAttribute("aria-label", "切换设计方案");
    nav.innerHTML = items
      .map(([href, key, label], i) => {
        const on = href === current ? " is-on" : "";
        const sep = i === 1 ? '<span class="proto-switch__sep"></span>' : "";
        return `${sep}<a href="${href}" class="${on.trim()}">${key ? `<b>${key}</b>` : ""}${label}</a>`;
      })
      .join("");
    document.body.append(nav);
  }

  window.P = { $, $$, esc, toast, mountSwitch };
})();
