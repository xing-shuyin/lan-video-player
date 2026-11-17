# 网站收藏 · 四版设计方案

给「局域网影院」加一个收藏网址的功能，先出方案再动手。四版共用一套设计令牌
（`public/assets/app.css` 里的颜色、圆角、阴影）和一份假数据，只改「收藏长在哪里」。

## 怎么看

直接双击 `index.html`，不需要起服务，也没有外链。

每一页右下角有个虚线胶囊，可以在 A / B / C / D 之间来回切，对比着看。

| 文件 | 方案 | 一句话 |
| --- | --- | --- |
| `index.html` | 总览 | 四版预览 + 对比表 + 数据模型 / 接口草案 |
| `a-shelf.html` | A 书架 | 独立页 `/bookmarks`，把收藏当第二个媒体库 |
| `b-omnibar.html` | B 收藏条 | 顶栏下方一行 favicon + ⌘K 命令面板 |
| `c-tiles.html` | C 磁贴 | 全屏磁贴主页，拖拽排序 |
| `d-drawer.html` | D 侧栏 | 右侧常驻抽屉，拖链接进去就收 |

## 推荐

**A 负责管理，B 负责入口。** 收藏是「低频整理 + 高频打开」，塞进一个界面必然牺牲一头：
整理分组、批量导入只有整页放得下；日常打开又不该打断播放。两版共用一份 API，
后面想加 C 的首屏磁贴只是多一个消费方。

## 每页都能点

不是静态图，交互都真的写了：

- **A**：搜索 / 分组筛选 / 网格↔列表 / 星标移除（带撤销）/ 新建收藏（输网址有抓取预览）
- **B**：⌘K 或 Ctrl+K 开关面板 / ↑↓ 选择 / ↵ 打开 / 粘贴网址出现「收藏这个网址」行
- **C**：编辑布局 → 拖拽排序 / 删除磁贴 / 搜索框回车直接把网址收进来
- **D**：⌥B 折叠侧栏 / ⌥S 收藏当前页 / 把「片源与资料」的链接拖进右栏收件箱 / 分组折叠

## 落地要写的东西

`index.html` 底部有完整的数据模型和接口清单，摘要：

```
.data/bookmarks.json      { version, items: [{ id, url, title, group, tags, note, order, opens, createdAt, lastOpenedAt }] }
GET    /api/bookmarks              列表
POST   /api/bookmarks              收一条，服务端抓标题与图标
PATCH  /api/bookmarks/:id          改名 / 换组 / 打标签
POST   /api/bookmarks/reorder      传 ids 数组，一次落盘
DELETE /api/bookmarks/:id
GET    /api/favicon?host=…         服务端抓取并缓存到 .cache/favicon/
POST   /api/bookmarks/import       贴 Chrome / Edge 导出的 bookmarks.html
```

两个细节：抓不到图标时先用「域名首字母 + 稳定色相」兜底，首屏不闪；导入浏览器书签是
Netscape HTML，纯文本解析几十行就够，比手动加省 99% 的力。

## 文件

```
index.html        总览与对比
proto.css         共享底座（令牌、顶栏、按钮、切换器、Toast）
proto.js          共享小工具（$ / esc / toast / 切换器）
data.js           20 条模拟收藏
preview-*.jpg     四版真机截图（总览缩略图用）
a-shelf.html  b-omnibar.html  c-tiles.html  d-drawer.html
```

脚本都是普通 `<script>`，没有 ES module，所以 `file://` 直接打开也能跑。
真实实现建议把样式并进 `public/assets/app.css`，把收藏页做成 `public/bookmarks.html`，
不需要引入任何构建步骤。
