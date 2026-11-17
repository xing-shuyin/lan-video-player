/* 四版方案共用的一份模拟数据 —— 只有交互不同，内容保持同一套，方便对比。
   普通 script，file:// 直接打开也能跑。 */
(function () {
  "use strict";

  const GROUPS = ["全部", "开发", "设计", "影音", "阅读", "工具", "生活", "稍后读"];

  /** last: 距上次打开多少分钟（null = 从未打开） */
  const BOOKMARKS = [
    { id: "gh", title: "GitHub", url: "https://github.com", group: "开发", tags: ["代码", "协作"], opens: 128, last: 12 },
    { id: "mdn", title: "MDN Web Docs", url: "https://developer.mozilla.org", group: "开发", tags: ["文档", "Web"], opens: 96, last: 480 },
    { id: "node", title: "Node.js API 文档", url: "https://nodejs.org/api", group: "开发", tags: ["文档", "Node"], opens: 61, last: 1440 },
    { id: "next", title: "Next.js 文档", url: "https://nextjs.org/docs", group: "开发", tags: ["文档", "React"], opens: 44, last: 2200 },
    { id: "so", title: "Stack Overflow", url: "https://stackoverflow.com", group: "开发", tags: ["问答"], opens: 88, last: 60 },
    { id: "jj", title: "掘金", url: "https://juejin.cn", group: "开发", tags: ["社区"], opens: 33, last: 3000 },
    { id: "figma", title: "Figma", url: "https://figma.com", group: "设计", tags: ["协作", "UI"], opens: 72, last: 240 },
    { id: "dribbble", title: "Dribbble", url: "https://dribbble.com", group: "设计", tags: ["灵感"], opens: 18, last: 5000 },
    { id: "coolors", title: "Coolors", url: "https://coolors.co", group: "设计", tags: ["配色"], opens: 12, last: 8000 },
    { id: "bili", title: "哔哩哔哩", url: "https://bilibili.com", group: "影音", tags: ["番剧", "UP"], opens: 210, last: 30 },
    { id: "yt", title: "YouTube", url: "https://youtube.com", group: "影音", tags: ["视频"], opens: 165, last: 90 },
    { id: "douban", title: "豆瓣电影", url: "https://movie.douban.com", group: "影音", tags: ["评分"], opens: 40, last: 4000 },
    { id: "hn", title: "Hacker News", url: "https://news.ycombinator.com", group: "阅读", tags: ["科技"], opens: 150, last: 20 },
    { id: "sspai", title: "少数派", url: "https://sspai.com", group: "阅读", tags: ["效率"], opens: 55, last: 700 },
    { id: "v2ex", title: "V2EX", url: "https://v2ex.com", group: "阅读", tags: ["社区"], opens: 70, last: 150 },
    { id: "excal", title: "Excalidraw", url: "https://excalidraw.com", group: "工具", tags: ["白板", "画图"], opens: 26, last: 1500 },
    { id: "regex", title: "Regex101", url: "https://regex101.com", group: "工具", tags: ["正则"], opens: 31, last: 2400 },
    { id: "12306", title: "12306 火车票", url: "https://12306.cn", group: "生活", tags: ["出行"], opens: 4, last: 20000 },
    { id: "webgpu", title: "WebGPU 规范", url: "https://gpuweb.github.io/gpuweb", group: "稍后读", tags: ["规范"], opens: 0, last: null },
    { id: "wd", title: "Web.dev 性能指南", url: "https://web.dev/learn", group: "稍后读", tags: ["性能"], opens: 0, last: null },
  ];

  const hostOf = (url) =>
    url.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];

  const hueOf = (str) => {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) % 360;
    return h;
  };

  const letterOf = (title) => {
    const first = [...title.trim()][0] || "?";
    return /[\u4e00-\u9fa5]/.test(first) ? first : first.toUpperCase();
  };

  const ago = (min) => {
    if (min == null) return "从未打开";
    if (min < 1) return "刚刚";
    if (min < 60) return `${Math.round(min)} 分钟前`;
    if (min < 1440) return `${Math.round(min / 60)} 小时前`;
    const d = Math.round(min / 1440);
    if (d === 1) return "昨天";
    if (d < 30) return `${d} 天前`;
    return `${Math.round(d / 30)} 个月前`;
  };

  /** 模拟"服务端抓网页标题"：真实实现走 /api/bookmarks/preview */
  const KNOWN = {
    "sspai.com": "少数派", "github.com": "GitHub", "bilibili.com": "哔哩哔哩",
    "youtube.com": "YouTube", "figma.com": "Figma", "zhihu.com": "知乎",
    "juejin.cn": "掘金", "v2ex.com": "V2EX", "douban.com": "豆瓣",
  };
  const titleOf = (host) =>
    KNOWN[host] || host.split(".")[0].replace(/^./, (c) => c.toUpperCase());

  /** 字母商标。真实实现换成 /api/favicon?host=… 的本地缓存图，离线首屏不闪 */
  const favHTML = (b, size = "") =>
    `<span class="fav ${size}" style="--h:${hueOf(hostOf(b.url))}" aria-hidden="true">${letterOf(b.title)}</span>`;

  /** 常看：按打开次数取前 n 个 */
  const frequent = (list, n = 6) =>
    [...list].filter((b) => b.opens > 0).sort((a, b) => b.opens - a.opens).slice(0, n);

  /** 最近打开 */
  const recent = (list, n = 6) =>
    [...list].filter((b) => b.last != null).sort((a, b) => a.last - b.last).slice(0, n);

  window.DATA = { GROUPS, BOOKMARKS, hostOf, hueOf, letterOf, ago, favHTML, frequent, recent, titleOf };
})();
