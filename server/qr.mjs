// 二维码 SVG：用 vendored 的 qrcode-generator（MIT），无运行时依赖。
import qrcode from '../public/vendor/qrcode.mjs';

/**
 * @param {string} text
 * @param {{ margin?: number, scale?: number }} [opts]
 * @returns {string} SVG
 */
export function qrSvg(text, opts = {}) {
  const margin = Math.max(0, Math.min(16, opts.margin ?? 4));
  const scale = Math.max(2, Math.min(16, opts.scale ?? 6));
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();

  const count = qr.getModuleCount();
  const size = (count + margin * 2) * scale;
  /** @type {string[]} */
  const parts = [];
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (!qr.isDark(row, col)) continue;
      parts.push(`M${(col + margin) * scale} ${(row + margin) * scale}h${scale}v${scale}h-${scale}z`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="二维码"><rect width="100%" height="100%" fill="#ffffff"/><path d="${parts.join('')}" fill="#000000"/></svg>`;
}
