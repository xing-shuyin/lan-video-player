// 媒体 URL 的唯一拼装处：新增参数（分享令牌、宽度、字幕偏移）只改这里。
// 路径都相对于站点根，调用方不用关心编码细节。

/**
 * @param {string} id
 * @param {{ download?: boolean, share?: string }} [opts]
 */
export function mediaUrl(id, opts = {}) {
  const q = new URLSearchParams();
  if (opts.download) q.set('dl', '1');
  if (opts.share) q.set('share', opts.share);
  const query = q.toString();
  return `/media/${encodeURIComponent(id)}${query ? `?${query}` : ''}`;
}

/**
 * 海报 / 列表封面
 * @param {{ id: string, mtime?: number }} item
 */
export function posterUrl(item) {
  return `/thumb/${encodeURIComponent(item.id)}?v=${item.mtime ?? 0}`;
}

/**
 * 指定时间点的画面（拖动预览 / 保存当前帧）
 * @param {string} id
 * @param {number} seconds
 * @param {{ width?: number, download?: boolean, share?: string }} [opts]
 */
export function previewUrl(id, seconds, opts = {}) {
  const q = new URLSearchParams();
  q.set('t', Math.max(0, seconds).toFixed(3));
  if (opts.width) q.set('w', String(Math.round(opts.width)));
  if (opts.download) q.set('dl', '1');
  if (opts.share) q.set('share', opts.share);
  return `/preview/${encodeURIComponent(id)}?${q.toString()}`;
}

/**
 * 字幕（offset 为相对源文件时间轴的平移秒数）
 * @param {string} id
 * @param {number} index
 * @param {number} offset
 * @param {string} [share]
 */
export function subUrl(id, index, offset, share = '') {
  const q = new URLSearchParams();
  if (offset) q.set('offset', offset.toFixed(1));
  if (share) q.set('share', share);
  const query = q.toString();
  return `/api/subs/${encodeURIComponent(id)}/${index}${query ? `?${query}` : ''}`;
}
