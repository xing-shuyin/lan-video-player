// 把 node_modules 里的 hls.js 精简版同步到 public/vendor（前端按需加载）
// 用法：npm run vendor:hls
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'node_modules', 'hls.js', 'dist', 'hls.light.min.mjs');
const LICENSE = path.join(ROOT, 'node_modules', 'hls.js', 'LICENSE');
const OUT_DIR = path.join(ROOT, 'public', 'vendor');

if (!fs.existsSync(SRC)) {
  console.error('找不到 hls.js，请先运行 npm install');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

// 去掉 sourceMappingURL，避免浏览器去请求一个我们不发布的 .map
const code = fs
  .readFileSync(SRC, 'utf8')
  .replace(/\/\/# sourceMappingURL=\S+\s*$/, '');

fs.writeFileSync(path.join(OUT_DIR, 'hls.light.min.mjs'), code, 'utf8');
if (fs.existsSync(LICENSE)) {
  fs.copyFileSync(LICENSE, path.join(OUT_DIR, 'hls.LICENSE.txt'));
}

const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'hls.js', 'package.json'), 'utf8')).version;
console.log(`已同步 hls.js ${version} → public/vendor/hls.light.min.mjs (${(code.length / 1024).toFixed(0)} KB)`);
