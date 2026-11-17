# 局域网影院 · 改造计划

> 目标版本：v1.1 → v1.5  
> 前提：继续守住「Node 标准库 + ffmpeg、零运行时依赖、零构建」  
> 估时按 1 人日 = 6 小时有效编码，含自测，不含返工
>
> **实施状态（2026-11）**：P0–P3 已完成；P4.1（内嵌字幕）、P4.2（多音轨）、P4.3 本地部分（海报/NFO）已完成。
> 测试：36 个单元用例 + 47 项 HTTP 冒烟（`npm run verify`）。
> 实际落地与计划的差异见文末「实施记录」。

---

## 0. 结论先行

播放能力已经不是瓶颈。真正影响日常使用的是四件事：

1. **追剧不连续** —— 剧集在首页是散落的文件，下一集靠文件夹顺序碰运气；
2. **多人互相污染** —— 观看进度只有一份，“继续观看”全家共用；
3. **出不去也进不来** —— 手机拍的视频导不进媒体库，剪好的片子没有导出入口；
4. **谁都能改** —— 同网段任何人可以删除、改名、清空保险箱。

推荐顺序：**P0 地基 → P1 手感 → P2 追剧与多人 → P3 边界与安全 → P4 按需**。

| 阶段 | 主题 | 关键交付 | 人日 |
| --- | --- | --- | --- |
| P0 | 地基 | 测试骨架、数据版本与迁移、前端公共件 | 2.5 |
| P1 | 手感 | 锁屏控制、手势、字幕增强、导出/截图、首页筛选 | 4 |
| P2 | 追剧与多人 | 剧集聚合、剧集感知连播、多档进度、剪辑导出与字幕 | 7 |
| P3 | 边界与安全 | 写保护/访客模式、浏览器上传、目录即时发现、扫码与分享链接 | 5 |
| P4 | 深水区 | 内嵌字幕、多音轨、刮削、保险箱加密、PWA、ABR | 23（按需） |

P0–P3 合计约 **18.5 人日**，其中 P0+P1 一周内可落地。

---

## 1. 不变量（改任何东西都不能破）

1. **零运行时依赖**：只允许 Node 内置模块与 ffmpeg/ffprobe；前端不引入构建工具，浏览器端只用原生 ESM。需要第三方代码时以「vendored 单文件 + 许可证」形式放进 `public/vendor/`（参照 hls.js）。
2. **直连优先**：能原生解码就绝不转码；`publicItem().native` 是前端唯一判定入口，不能在别处另写一套编码判断。
3. **媒体响应语义**：`/media/:id` 支持 Range、**永不返回 304**（Chrome 媒体栈会当成空文件）；缩略图/预览可缓存。
4. **剪辑对上层透明**：`resolveItem(id)` 同时覆盖文件与虚拟剪辑，新增接口不得假设 `absPath` 一定存在。
5. **写操作原子化**：`.data/*.json` 一律「临时文件 + rename」，进程崩溃不能留下半截 JSON。
6. **转码会话按需回收**：最多 2 个并发会话；新增功能不得让会话常驻。
7. **不复制媒体字节**：除剪辑重编码缓存外，任何功能不得把原片复制一份。

---

## 2. 现状核实（先排除“伪需求”）

| 能力 | 现状（已核实） | 真实差距 |
| --- | --- | --- |
| 自动连播 | `watch.js onEnded()` 已有：同目录下一集 / 列表循环 / 随机，8 秒倒计时 | 排序依据是 `library.neighbours()` 的目录顺序，不是季集号；跨文件夹断开 |
| 下载 | `serveMedia` 已支持 `?dl=1`，文件与剪辑都支持，`Content-Disposition` 已写好 | UI 只在错误面板里出现一次；剪辑下载前缺少“准备中”流程 |
| 字幕 | 外挂字幕自动配对、ASS→VTT、延迟/字号可调 | 延迟只存内存、字号全局、不能临时挂载外部字幕、不记忆选择 |
| 剧集 | `title.mjs` 已解析 `title/year/season/episode`，`publicItem` 已下发 | 首页完全没用到，仍是扁平文件墙 |
| 进度 | `progress.json` 全局一份，key = itemId | 无用户/设备维度，多人互相覆盖 |
| 剪辑字幕 | `clips.mjs` 的 `virtualItem()` 里 `subs: []` | 剪辑播放没有字幕 |
| 剪辑导出 | 虚拟 MP4 本身就是合法文件，`?dl=1` 可直接下 | 无 UI；跨参数片段要等重编码，需进度反馈 |
| 权限 | 无任何校验，`DELETE /api/item/:id` 对所有人开放 | 删除/改名/保险箱/文件浏览全部裸奔 |
| 上传 | 无 | 只能通过保险箱浏览**服务端**磁盘，手机文件进不来 |
| 目录变化 | `rescanMinutes` 轮询（15 分钟） | 新文件不会立刻出现 |
| 测试 | 只有 `tsc` 类型检查，typecheck 当前通过 | 没有任何行为回归保护 |

> 修正上一轮的说法：**自动下一集已经实现**，缺的是“剧集感知的排序”，不是自动播放本身。

---

## 3. 分阶段计划

### P0 · 地基（2.5 人日）

后面每个阶段都会动 `.data` 格式。没有迁移和测试就打底，等于连续五次赌运气。

#### T0.1 测试骨架（1 人日）

- 用 Node 内置 `node --test`，新增 `test/`，`package.json` 加 `"test": "node --test test/"`、`"check": "npm run typecheck && npm test"`。
- 首批只测**纯函数**，不启服务：
  - `title.mjs`：12 组真实文件名 → 期望 `{title, year, season, episode}`（含 `S01E02`、`第3集`、`Season 2`、多语言、无季集）；
  - `subtitles.mjs`：SRT→VTT、正/负偏移、整条越界丢弃、编码嗅探；
  - 新增的 `sliceVtt()`（T2.5 用）：窗口裁剪 + 时间平移；
  - `mp4virtual` 的偏移累加与 `moov` 体积（喂合成段描述，不依赖真实媒体）；
  - `progress` 迁移：v1 扁平 → v2 分档；
  - 新增的 `auth` 令牌签名/过期。
- 验收：`npm run check` 全绿；任取一个改坏的常量能让至少一个用例失败。

#### T0.2 数据版本与迁移（0.75 人日）

- 统一入口 `server/datastore.mjs`：`readVersioned(file, migrations)` / `writeAtomic(file, data)`。
- 现有文件补 `_v`：`progress.json` → `_v: 2`；`clips.json` / `bookmarks.json` → `_v: 1`（先只加字段，不改结构）。
- 迁移在内存里做，写回前不破坏旧文件；迁移失败则备份为 `*.bak-<时间戳>` 并以空数据启动，不能卡死在启动阶段。
- 验收：把当前 `.data/progress.json` 复制一份到临时目录，跑迁移后结构与旧数据等价；重复启动幂等。

#### T0.3 前端公共件收敛（0.75 人日）

现在 `watch.js`（1786 行）里菜单、弹窗、toast、图标各自成段，P1/P2 会继续往里塞。先抽出：

- `public/assets/ui.js`：`openMenu/anchorMenu`、`confirmSheet`、`toast`、`hud`（手势反馈浮层）；
- `public/assets/media.js`：`mediaUrl(id)`、`posterUrl(id, mtime)`、`subUrl(id, key, offset)`，避免每种新功能各自拼 URL；
- 只做“搬移 + 统一签名”，不改行为；`watch.js` 目标降到 1500 行以内。
- 验收：所有页面功能不变；`npm run check` 通过。

---

### P1 · 手感（4 人日）

#### T1.1 锁屏 / 耳机控制（0.5 人日）

- `navigator.mediaSession.metadata`：title = `片名 · S01E02`，artist = 年份/分辨率，artwork = `/thumb/:id?v=mtime`（声明 640×360）。无封面时用 `favicon.svg` 兜底，不能因为封面未生成而卡住。
- handlers：`play` / `pause` / `seekbackward` / `seekforward` / `seekto` / `previoustrack` / `nexttrack`，全部复用现有 `togglePlay` / `nudge` / `navigate`。
- `setPositionState()` 在 `timeupdate` 里节流 1 秒调用；`duration` 未知或为 0 时跳过（否则 Safari 抛错）。
- 验收：Android Chrome 锁屏可暂停/快进；耳机线控单击暂停；切歌键切上一集/下一集；iOS 控制中心显示片名与封面。

#### T1.2 移动端手势（1 人日）

- 只在 `stage` 上生效，`pointer` 事件统一处理：
  - 双击左/右 30% → ±10 秒，中央 → 播放/暂停；
  - 纵向滑动：右半屏调音量，左半屏调亮度（`video.style.filter = brightness()`，纯显示层，不改输出）；
  - 长按 500ms → 2× 临时倍速，松手恢复；
  - 位移 < 8px 才算点击，避免与拖动进度条冲突。
- 触发时显示 `hud`：圆形箭头 + 目标时间 / 音量百分比；260ms 后淡出。
- 菜单打开、`document.pictureInPictureElement` 存在、或控件区域（`.controls`）内不响应。
- 验收：手机 Chrome/Safari 上双击快进 10 秒准确；拖动音量不出进度条；桌面鼠标行为不变。

#### T1.3 字幕增强（1 人日）

三件事，共用一套“字幕标识”：

1. **加载本地字幕（持久）**：`PUT /api/subs/:itemId/local?name=<文件名>`，body 为原始字节（≤8MB），服务端复用 `toVttText()` 处理编码与 ASS，转换为 VTT 后落到 `.data/subs/<itemId>/<hash>.vtt`，索引写入 `.data/subtitles.json`。前端在字幕菜单加「加载本地字幕…」。
2. **稳定标识**：`item.subs` 每项增加 `key`（`side:<i>` 或 `local:<hash>`）。`localStorage` 只存 key，不存数组下标——加一个字幕文件不会让用户的偏好错位。
3. **按片记忆**：`subPrefs:<itemId> = {key, offset, size}`；没有记录时沿用旧的全局 `subSize`。字幕菜单里选择时即时写入。
- 服务端 `library` 合并顺序：外挂字幕在前，本地字幕在后，保持 `i` 连续；`applySubtitle()` 继续按 `i` 拼 URL。
- 验收：拖入一个 GB18030 的 SRT 能直接显示；调过延迟后刷新页面仍生效；删掉本地字幕文件后自动回落到无字幕且不报错。

#### T1.4 播放器菜单补齐（0.5 人日）

- 「⋯」菜单增加：
  - **下载原片 / 导出剪辑**：剪辑先 `GET /media/:id?probe=1`，返回 `pending` 时显示进度条（复用 `clipPanel` 的轮询），就绪后再 `location.href = '/media/:id?dl=1'`；
  - **复制链接**：`navigator.clipboard` 在 HTTP 局域网不可用（非安全上下文），必须降级为弹窗展示选中文本；
  - **保存当前帧**：新增 `/preview/:id?t=<sec>&w=1920&dl=1`，`thumbs` 增加 `frame(item, t, width)` 与按宽度区分的缓存名。
- 验收：剪辑未就绪时点导出不会下载出一个 503 文本；截图能存成 1920 宽的 JPG；复制链接在 HTTP 下给出可手动复制的内容。

#### T1.5 首页观看状态（0.75 人日）

- 新增筛选下拉：全部 / 未看 / 在看 / 已看（与根目录 chips 正交，存 `localStorage`）。
- 播放页「⋯」增加「标记为已看 / 未看」，直接写 `/api/progress`（`position=duration` 或 `0`）。
- 卡片角标补充：`已看` 已有，增加 `未看` 状态不额外画角标（避免噪音），只影响筛选。
- 搜索框支持 `s01e02`、`第2季` 形式，复用 `title` 的解析结果。
- 验收：标记已看后首页筛选立即生效；`continue` 轨道同步移除。

#### T1.6 快捷键帮助（0.25 人日）

- `?` 打开半屏面板，按「播放 / 通用」分组列出 `README` 里的快捷键；支持 `Esc` 关闭。
- 验收：TV 浏览器遥控器焦点不进入隐藏面板。

---

### P2 · 追剧与多人（7 人日）

#### T2.1 剧集聚合（2 人日）

**方案：纯前端聚合 + 独立剧集页**（服务端只加一条静态路由）。

- 分组键：`episode != null` 的条目按 `title|year` 聚合；`title` 长度 < 2 或解析失败时回落到 `folder`；`source === 'clip'` 不参与聚合；电影（无季集）保持单卡。
- 剧卡：封面用第一集的 `/thumb`，角标 `S1–S3 · 24 集`，元信息显示最近观看进度（按集数加权，不做假进度条）。
- 新增 `public/series.html` + `serveStatic` 一行路由：`rel.startsWith('series/') → series.html`；URL 用 `title|year` 的 FNV-1a 8 位散列，页面重新拉 `/api/library` 后重算并匹配，不新增接口（散列冲突时 URL 追加序号）。
- 剧集页结构：头部（剧名/年份/海报/继续观看按钮）+ 季标签页 + 集列表（集号、标题、时长、进度、已看勾）。桌面两列、手机单列，全部用现有 `cardHTML` 的样式变量。
- 首页排序新增「按剧集」（默认仍是目录顺序）；剧卡点击进 `/series/:key`，集卡片点击进 `/watch/:id`。
- 验收：`让子弹飞` 与同名剧不会混组（年份不同）；同一部剧跨两个根目录能聚到一起；200 集列表滚动不卡（一次性渲染 DOM，不做虚拟滚动，先测再说）。

#### T2.2 剧集感知连播（0.5 人日）

- 客户端已有 `state.queue`（`/api/queue` 返回全量 slim 项），在 `watch.js` 里给每项补 `seriesKey`，`pickNext()` 优先取“同剧、下一集”；到季末再进下一季；没有下一集才回落到现有逻辑。
- `/api/item/:id` 的 `prev/next` 仍按目录顺序（服务端不改），前端以队列为准覆盖。
- 结束页文案区分「下一集」与「下一个」，倒计时保持 8 秒。
- 验收：任意一集播完自动进同剧下一集；最后一集播完按当前播放模式走列表循环/随机；随机模式不会连续两次同一集。

#### T2.3 多档观看进度（2 人日）

- 数据：`progress.json` → `{ "_v": 2, "profiles": { "<pid>": { "<itemId>": {position,duration,finished,updatedAt} } } }`；v1 扁平数据整体迁到 `"default"`。
- 新增 `.data/profiles.json`：`{ "_v":1, "items":[{id,name,color,createdAt}] }`，首次启动生成 `default / 默认`。
- API：
  - `GET /api/profiles`、`POST /api/profiles`（新建/改名/删除，删除只清该档进度）；
  - `GET /api/library?profile=<pid>`、`GET /api/item/:id?profile=`、`GET /api/queue?profile=`；
  - `POST /api/progress` body 增加 `profile`（缺省 `default`，兼容旧客户端）。
- 客户端：`localStorage.profile` 记住本设备选择（设备级，不要求登录）；顶栏加头像/名字下拉，切换后刷新列表；播放页顶部显示当前档位。
- 迁移与兼容：`ProgressStore` 内部保持 `get(id)` 签名不变，新增 `get(profile, id)` 重载会让所有调用点变味——直接改成显式 `getFor(profile, id)`，调用点全部改，类型检查兜底。
- 验收：两个浏览器分别选不同档位，同一视频进度互不影响；删档后「继续观看」清空但视频仍在；旧 `progress.json` 自动迁移且只执行一次。

#### T2.4 剪辑导出流程（1 人日）

- HTTP 层已可用，补三件事：
  1. `watch.js` 与剪辑面板的导出按钮；
  2. 预检 `?probe=1`：`PendingError` 已带 `done/total`，转成进度条（`正在统一参数 3/7 段`）；
  3. 导出完成提示 + 文件名规范化（`clip.title.mp4`，禁用字符已由 `safeBaseName` 处理）。
- 服务端：`serveVirtual` 已经写好 `Content-Length` 与 Range，验收时确认即可；超大剪辑（>4GB）不做特殊处理，浏览器自行分块。
- 验收：混剪（不同分辨率）导出后能直接播放；导出期间关闭页面不会留下半截文件（服务端是流式，无临时文件）；下载体积与剪辑时长一致。

#### T2.5 剪辑字幕（1.5 人日）

**核心洞察**：剪辑的每个片段在剪辑时间轴上占一段互不重叠的窗口，所以不同源片的字幕可以**合并进同一条轨道**，不会撞车。

- `clips.virtualItem()` 生成 `subs`：
  - 按语言分组（`zh` / `en` / `other`），每组一条轨道；
  - key = `clip:<lang>`，label = `简体中文（合并）`；
  - 只收同一条剪辑内实际出现过的源片字幕。
- 新路由 `GET /api/subs/:clipId/:i`：遍历 `clip.segments`，对每段取源片字幕 VTT → 用新增 `sliceVtt(vtt, start, end)` 裁窗口 → 平移 `-start + 累计偏移` → 拼接 → 缓存到 `.cache/clips/subs/<clipId>-<lang>-<updatedAt>.vtt`。
- 字幕偏移：`applySubtitle()` 现有的 `offset` 参数继续叠加在服务端结果上，用户仍可微调。
- 剪辑没有字幕时菜单项置灰，提示「这条剪辑的源片没有字幕」。
- 验收：跨两部片子的混剪，两条字幕在自己片段内正确出现、片段外不出现；剪辑改名/增删段后缓存失效重算；`npm test` 覆盖 `sliceVtt` 的边界（cue 横跨切点、整条落在窗口外）。

---

### P3 · 边界与安全（5 人日）

#### T3.1 写保护与访客模式（1.5 人日）

- `.data/auth.json`：`{ "_v":1, "secret": <32B hex>, "pinHash": null|scrypt, "createdAt" }`，首次启动生成。
- 启动横幅打印一次性管理链接 `http://<lan>:<port>/?token=<t>`；访问后换取 `HttpOnly; SameSite=Lax` cookie（30 天），随后从地址栏消失。
- 中间件 `requireAdmin(req)`：
  - 保护所有非 GET；保护 `GET /api/vault*`、`/api/fs/*`、`/api/bookmarks*`（这些暴露隐私）；
  - `GET /media|/thumb|/preview|/api/subs|/hls` 对普通媒体保持开放，否则任何新设备都播不了；
  - **保险箱媒体不开放**：`/api/vault/*` 全部要求 cookie。同源的 `<video>` 请求会自动带 cookie，所以已解锁的设备照常播放；代价是每台设备需首次用 PIN/token 解锁一次（电视也一样）；
  - 失败返回 401 + `{ok:false,error:'需要管理权限'}`，前端统一 toast。
- 可选 PIN：`config.pin` 或网页设置；`POST /api/auth/login`，每 IP 每分钟 5 次失败上限，超限 429。
- 前端：无权限时隐藏删除/改名/保险箱/上传入口（服务端仍是最终防线）。
- 验收：未带 cookie 的 `curl -X DELETE /api/item/x` 返回 401；带 token 的浏览器能正常改名；PIN 连续错 6 次被限流。

#### T3.2 浏览器上传（1.25 人日）

- **不用 multipart**：标准库没有解析器，手写容易出边界 bug。用裸 body：
  - `PUT /api/upload?root=<rootName>&name=<文件名>`，要求 `Content-Length`，流式写入 `<root>/.incoming-<pid>-<rand>.part`，完成后 `rename` 到唯一路径；
  - 拒绝路径穿越（`path.basename`）、拒绝非视频扩展名（复用 `VIDEO_EXTS`）、限制单文件 ≤ `config.maxUploadMB`（默认 8192）；
  - 目标 root 必须在配置的 `roots` 里；`root=vault` 时走 `vault.adopt(tmpPath, name)`（新增方法：接受已落盘的临时文件，校验后进 manifest）。
- 前端：首页/保险箱页拖拽区 + 文件选择；XHR `upload.onprogress` 画进度；顺序 2 并发，失败可重试；全部完成自动 `POST /api/rescan`。
- 验收：手机上传 2GB 文件不爆内存（服务端 RSS 平稳）；中文文件名保留；上传中断只留 `.part` 且下次启动可清理。

#### T3.3 目录即时发现（0.5 人日）

- `fs.watch(root, {recursive:true})`，800ms 去抖后调用 `library.startScan()`（本身已合并并发）。
- 忽略 `.trash` / `.cache` / `.vault` / `.incoming-*` / `*.part`；网络盘（SMB/NFS）把 `watchFs` 设 `false`，保留轮询兜底。
- 监听失败只 warn 一次，不阻塞启动。
- 验收：往 `media/` 拷一个文件，3 秒内首页出现且封面开始生成；删除后 3 秒内消失。

#### T3.4 扫码与分享链接（1.5 人日）

- **二维码**：`server/qr.mjs` 实现一个纯 JS QR 编码器（约 200 行，无依赖），`GET /api/qr.svg?u=<url>` 输出 SVG；启动横幅用半块字符在终端画一个 21×21 的码。前端顶栏加「手机扫码」按钮弹窗。
- **分享链接**：`token = base64url({id, exp, dl}) + '.' + HMAC-SHA256(secret, payload).slice(0,16)`；`/s/:token` 校验后 302 到 `/watch/:id?share=<token>`；播放器把 `share` 透传给 `/media`、`/api/subs`、`/thumb`。**保险箱内的条目拒绝签发分享链接**，否则等于绕过 T3.1。
- 撤销：轮换 `.data/auth.json` 的 `secret` 即全部失效；单条撤销不做（v1）。
- 验收：分享链接 7 天后 403；换 secret 后旧链接立即失效；`dl=0` 的分享链接下载被拒。

#### T3.5 数据备份与回收站清理（0.25 人日）

- `GET /api/export` 打包 `bookmarks.json`、`clips.json`、`progress.json`、`profiles.json` 为单个 JSON（不打包媒体）；
- `POST /api/import` 覆盖式导入（带 `_v` 校验）；
- `.trash` 超过 `config.trashDays`（默认 30）的文件启动时清理，日志列出清单。
- 验收：导出后清空 `.data` 再导入，书签/剪辑/进度完全恢复。

---

### P4 · 深水区（按需，23 人日）

| 编号 | 功能 | 做法要点 | 风险 / 代价 | 人日 |
| --- | --- | --- | --- | --- |
| T4.1 | 内嵌字幕轨 | `ffprobe -show_streams` 结果存进 `meta.json`（升 `_v`）；`ffmpeg -map 0:s:N -f webvtt` 抽到 `.cache/subs/`；`item.subs` 增加 `kind:'embedded'`，与 T1.3 的 key 体系合并 | 抽取大文件字幕有 CPU 峰值，需复用 `thumbConcurrency` 式限流 | 2 |
| T4.2 | 多音轨切换 | `transcode.buildArgs` 的 `-map 0:a:0?` 参数化；HLS 会话 key 加 `audio`；原生播放时切音轨强制转码；UI 显示语言/声道 | 直连路径无法切轨，用户会困惑“为什么切了音轨变卡”；需要在 UI 明示 | 2.5 |
| T4.3 | 元数据刮削 | provider 接口 + TMDB（需 Key）或本地 NFO 优先；海报落 `.cache/posters/`；匹配支持手动搜索/覆盖 | 引入外网与隐私问题，匹配纠错是长期负担；建议**默认关闭** | 4 |
| T4.4 | 保险箱加密 | 1MiB 分块 AES-256-GCM，密钥 `scrypt(PIN, salt)` + HKDF；Range 请求按块解密再切片；manifest 存每块 IV/Tag | 与“零拷贝/秒开”冲突；解锁态才可播；迁移是后台长任务 | 6 |
| T4.5 | HTTPS + PWA | 只接受外部证书路径（`--cert/--key`，文档给 mkcert 用法），不在进程内造证书；Service Worker 只缓存壳，绝不缓存 `/media` | iOS 上 HLS/PiP 行为需逐项验证；自签证书在电视上装不上 | 2 |
| T4.6 | 自适应码率 | 单 ffmpeg `-var_stream_map` 出多档 + master.m3u8，或双进程 | 与“最多 2 会话”冲突，CPU/显存翻倍；局域网带宽不是瓶颈 | 5 |
| T4.7 | 缩略图雪碧图 | 每片预生成 100 帧一张大图，hover 用背景位移 | 只影响拖动预览手感，机械盘收益明显 | 1.5 |

**关于 ABR 的判断**：局域网千兆/5GHz Wi-Fi 下 1080p 8 Mbps 不是瓶颈，真正的瓶颈是转码算力。现在的手动画质切换已经覆盖 95% 场景；要做也先做“起点选档”（根据上一部片的卡顿情况自动选 720P），成本不到 ABR 的 1/10。

**关于加密的判断**：如果目标是“防别人翻硬盘”，BitLocker/VeraCrypt 更彻底且零开发；本项目的加密只能防“通过本服务访问”。两者边界要说清楚，避免做出一个心理安慰功能。

---

## 4. 接口与数据变更汇总

| 端点 | 变更 | 阶段 |
| --- | --- | --- |
| `PUT /api/subs/:id/local` | 新增：上传本地字幕 | P1 |
| `POST /api/progress` | 增加 `profile` 字段 | P2 |
| `GET /api/profiles`、`POST /api/profiles` | 新增 | P2 |
| `GET /api/library`、`/api/item/:id`、`/api/queue` | 增加 `?profile=` | P2 |
| `GET /api/subs/:clipId/:i` | 扩展：剪辑字幕映射 | P2 |
| `PUT /api/upload` | 新增 | P3 |
| `POST /api/auth/login` | 新增（可选 PIN） | P3 |
| `GET /api/qr.svg` | 新增 | P3 |
| `GET /s/:token` | 新增 | P3 |
| `GET /api/export`、`POST /api/import` | 新增 | P3 |
| `GET /preview/:id` | 增加 `w` / `dl` 参数 | P1 |

数据文件：

| 文件 | 版本 | 迁移 |
| --- | --- | --- |
| `.data/progress.json` | v1 → v2 | 扁平表整体迁入 `profiles.default` |
| `.data/profiles.json` | 新增 v1 | 首次生成 `default` |
| `.data/subtitles.json` | 新增 v1 | 本地字幕索引 |
| `.data/auth.json` | 新增 v1 | 启动生成 secret，PIN 可空 |
| `.data/meta.json` | v1 → v2 | P4 才加 `streams` 字段；旧记录视为“未探测” |
| `.data/clips.json` / `bookmarks.json` | 加 `_v` | 结构不变 |

---

## 5. 测试与验收

**自动化（`npm run check`）**

- 单元：标题解析、字幕转换/裁剪/偏移、MP4 偏移计算、进度迁移、令牌签名与过期、上传文件名净化。
- 冒烟（`scripts/smoke.mjs`，可选，0.5 人日）：临时目录 + `npm run samples`，启动服务后断言：
  - `/api/library` 200 且条目数正确；
  - `/media/:id` 带 `Range: bytes=0-99` 返回 206 且长度 100；
  - 无 Range 的重复请求不会返回 304；
  - 进度写入后 `/api/library` 能读到；
  - 一个单段剪辑 `?probe=1` 就绪、`?dl=1` 的 `Content-Length` 与 `size` 一致。

**手工设备矩阵（每阶段结束跑一遍）**

| 设备 | 必测 |
| --- | --- |
| 桌面 Chrome/Edge | 直连、转码、字幕、剪辑、下载、快捷键 |
| Android Chrome | 手势、锁屏控制、全屏、投屏按钮不出现回归 |
| iOS Safari | 原生 HLS、PiP、字幕渲染、`setPositionState` 不抛错 |
| 电视浏览器 | 焦点导航、遥控器方向键、无鼠标操作 |
| 机械盘 + 大文件 | 拖动预览不卡死、转码起点定位正确 |

---

## 6. 风险登记

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 多档进度改造波及所有读取点 | 漏改一处就出现“进度不保存” | 先加 `getFor(profile,id)` 显式签名，靠 `tsc` 找全调用点；不做重载 |
| 剪辑字幕映射时间轴出错 | 字幕整体偏移/串片 | `sliceVtt` 单测覆盖切点；服务端缓存 key 带 `updatedAt` |
| 上传绕过鉴权 | 任意人往媒体目录写文件 | **P3 先做 T3.1 再做 T3.2**；上传路径只允许配置内的 root |
| `fs.watch` 在网络盘失效 | 新文件不出现 | `watchFs` 可关；保留轮询；启动时校验一次可写 |
| 前端聚合在超大库上卡顿 | 万级条目首屏慢 | 先测 2000 条；超过阈值再评估把分组搬到服务端（新增 `GET /api/library?group=series`，本计划不预留实现） |
| PWA/HTTPS 与现有 HTTP 局域网习惯冲突 | 用户仍用 HTTP 访问，SW 不生效 | 文档明确“HTTP 可用，PWA 需 HTTPS”；不做强制跳转 |
| 保险箱加密后忘密码 | 数据不可恢复 | 初始化时强制下载恢复码；不做“后门密钥” |

---

## 7. 明确不做

- **DLNA / Chromecast 投屏**：接收器依赖外网，协议栈工程量大，回报低；电视直接用浏览器更稳。
- **弹幕**：与“本地媒体库”定位无关，且需要额外存储与时间轴同步。
- **拼音首字母搜索**：需要内嵌数万字的拼音表（>100KB），与“零依赖小体积”冲突；用季集号/英文别名搜索替代。
- **用户账号体系**：局域网场景下 PIN + 档位足够，引入账号会连带密码重置、会话管理等一整套负担。
- **转码任务队列 UI**：现有“按需会话 + 最多 2 个”更简单；队列只会让用户等待更久。
- **虚拟滚动**：200 集以内直接渲染，先测量再优化。
- **进程内自签证书生成**：标准库没有 X.509 签发能力，vendored 证书生成器不值得；交给 mkcert。

---

## 8. 需要拍板的 6 个决策

1. **剧集聚合放前端还是后端？** 建议前端（零接口、规则可迭代）；若库会超过 5000 条，改服务端。
2. **多档进度是“设备级”还是“全家可见的档案”？** 建议设备记住选择 + 服务端存档案，不做登录。
3. **写保护强度**：只保护写操作，还是整站 PIN？建议默认只保护写 + 隐私读接口，PIN 可选。
4. **剪辑字幕**：接受“同语言合并成一条轨”的方案吗？（跨源混剪可用，但不能按源片分别开关）
5. **刮削要不要**：一旦联网就涉及隐私与外网依赖，建议默认关闭、手动开启。
6. **节奏**：先做 P0+P1（一周内可见效果），还是直接进 P2 的剧集聚合？

---

*文档随实现更新；每个 T 编号对应一次可独立提交的改动，避免一个大 PR 混多种语义。*

---

## 实施记录（2026-11）

**已完成**

- P0：`server/datastore.mjs`、`test/*.test.mjs`（21 例）、`public/assets/ui.js` / `media.js`
- P1：MediaSession、触摸手势 + HUD、本地字幕上传与按片记忆、下载/截图/复制链接、
  观看状态筛选与「标记为已看」、`?` 快捷键面板
- P2：剧集聚合 + `/series/:key`、剧集感知连播、观看档案（`profiles.json` + progress v2）、
  剪辑导出预检、剪辑字幕按语言合并（`sliceVtt` / `sortVtt`）
- P3：管理令牌/PIN/访客模式、浏览器上传（裸 PUT，媒体库与保险箱）、
  `fs.watch` 即时发现、二维码、分享链接、备份导入导出、回收站与 .part 清理

**与计划的差异**

- ~~没做独立的冒烟脚本~~ → 已补上：`scripts/smoke.mjs`（`npm run smoke`，45 项 HTTP 断言），并顺带修了一个真实缺陷：`/api/export` 可能在进度去抖写入之前读到旧数据（现在导出前主动 `flush()`）。
- 二维码改用「首页弹窗」，没有在终端画 ASCII 码；启动横幅仍打印管理链接。
- PIN 设置、分享参数用 `prompt/confirm` 原生对话框，没有单独做表单；功能完整，样式一般。
- P0.3 的 `ui.js/media.js` 只抽了 `toast/HUD/剪贴板` 与 URL 拼装，没有把 `watch.js` 整体拆薄——
  避免为了行数重排已验证的播放逻辑。
- `subs` 的本地字幕索引实际落在 `.data/subtitles.json` + `.data/subs/<itemId>/`。

**P4 进展**

- T4.1 内嵌字幕（已完成）：`ffprobe` 现在会读 `stream_tags`，内嵌文本字幕（subrip/ass/ssa/mov_text/webvtt）
  以 `key: emb:<n>` 列进字幕菜单；`extractEmbeddedVtt()` 只解字幕轨转 WebVTT 并按文件指纹缓存。
  位图字幕（PGS/DVD）跳过；没有 ffmpeg 时不列。
- T4.2 多音轨（已完成）：`publicItem().audios` 暴露音轨列表；`/api/transcode` 接受 `audio`，
  `buildArgs` 用 `-map 0:a:N?`；前端在画质菜单里选轨，非默认轨自动转码（直连只能播默认轨）。
  已用「一条 440Hz 正弦 + 一条静音」的双音轨样本验证：选轨 0 输出 -21dB，选轨 1 输出 -91dB。
- T4.3 刮削（**部分完成**）：先做了零网络的本地一半——`server/artwork.mjs` 读同目录/文件夹级海报
  （`poster/folder/cover/fanart` + `<片名>-poster`）与 `.nfo`（`title/showtitle/year/season/episode`），
  命中时 `/thumb` 直接回原图、标题用 NFO 覆盖文件名推断。**TMDB 联网刮削仍未做**（需要 Key、涉及外网与匹配纠错）。
- T4.5 HTTPS（**部分完成**）：`scripts/gen-cert.mjs` 用 openssl 生成本地 CA + 服务器证书（SAN 含本机所有 IPv4），
  `server/tls.mjs` 校验有效期与地址覆盖，`--https` 起双监听（HTTP 保留）。**PWA（manifest + Service Worker）未做**。
- 未开始：T4.4 保险箱加密、T4.6 ABR（继续建议不做）、T4.7 雪碧图。
