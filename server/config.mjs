// 配置加载：config.json + 命令行参数 + 环境变量，命令行优先
import path from 'node:path';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 默认媒体目录：项目下的 media/，开箱即用 */
export const DEFAULT_MEDIA_DIR = path.join(PROJECT_ROOT, 'media');

/** @typedef {{ name: string, path: string }} Root */
/** @typedef {{ cert: string, key: string, port: number }} HttpsConfig */
/** @typedef {{ port: number, host: string, roots: Root[], usingDefaultMedia: boolean, dataDir: string, cacheDir: string, vaultDir: string, thumbWidth: number, probeConcurrency: number, thumbConcurrency: number, rescanMinutes: number, watchFs: boolean, maxUploadMB: number, trashDays: number, renditionGB: number, https: HttpsConfig|null, lanDomain: string, configPath: string|null }} Config */

const DEFAULTS = {
  port: 8080,
  host: '0.0.0.0',
  roots: /** @type {Root[]} */ ([]),
  dataDir: '.data',
  cacheDir: '.cache',
  vaultDir: '.vault',
  thumbWidth: 640,
  probeConcurrency: 4,
  thumbConcurrency: 2,
  rescanMinutes: 15,
  watchFs: true,
  maxUploadMB: 8192,
  trashDays: 30,
  // 转码结果缓存上限（GB，0 = 不限）。超出按「最久没播」回收
  renditionGB: 20,
  httpsPort: 8443,
  lanDomain: '',
};

/**
 * @param {string[]} [argv]
 * @returns {Promise<Config>}
 */
export async function loadConfig(argv = process.argv.slice(2)) {
  const cli = parseArgs(argv);
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  const configPath = cli.config ? path.resolve(cli.config) : path.join(PROJECT_ROOT, 'config.json');
  /** @type {Record<string, any>} */
  let fileCfg = {};
  let found = false;
  try {
    fileCfg = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    found = true;
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code !== 'ENOENT') {
      throw new Error(`配置文件解析失败 ${configPath}\n  ${err instanceof Error ? err.message : err}\n  提示：JSON 不支持注释与尾随逗号，可参考 config.example.json`);
    }
  }

  const lanDomain = normalizeDomain(cli.lanDomain ?? process.env.LAN_DOMAIN ?? fileCfg.lanDomain ?? DEFAULTS.lanDomain);

  /** @type {Root[]} */
  const rawRoots = [];
  if (Array.isArray(fileCfg.roots)) {
    for (const r of fileCfg.roots) {
      if (typeof r === 'string') rawRoots.push({ name: path.basename(path.resolve(PROJECT_ROOT, r)), path: r });
      else if (r && typeof r.path === 'string') rawRoots.push({ name: r.name || path.basename(r.path), path: r.path });
    }
  }
  for (const p of cli.roots) rawRoots.push({ name: path.basename(path.resolve(PROJECT_ROOT, p)), path: p });

  /** @type {Root[]} */
  const roots = [];
  const seen = new Set();
  for (const r of rawRoots) {
    const abs = path.resolve(PROJECT_ROOT, r.path);
    const key = abs.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let stat = null;
    try {
      stat = await fsp.stat(abs);
    } catch {
      /* 下面统一告警 */
    }
    if (!stat || !stat.isDirectory()) {
      console.warn(`⚠ 媒体库目录不存在，已跳过：${abs}`);
      continue;
    }
    roots.push({ name: r.name, path: abs });
  }

  // 没配置任何目录（或者配的都不可用）就用默认的 media/
  let usingDefaultMedia = false;
  if (!roots.length) {
    const made = await fsp.mkdir(DEFAULT_MEDIA_DIR, { recursive: true }).then(
      () => true,
      () => false,
    );
    if (made) {
      roots.push({ name: 'media', path: DEFAULT_MEDIA_DIR });
      usingDefaultMedia = true;
    }
  }

  const port = Number(cli.port ?? process.env.PORT ?? fileCfg.port ?? DEFAULTS.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口无效：${cli.port ?? fileCfg.port}`);
  }

  /** @type {HttpsConfig|null} */
  let https = null;
  const wantHttps = Boolean(cli.https || cli.cert || cli.key || fileCfg.https);
  if (wantHttps) {
    const fileHttps = fileCfg.https && typeof fileCfg.https === 'object' ? fileCfg.https : {};
    const cert = path.resolve(PROJECT_ROOT, cli.cert ?? fileHttps.cert ?? path.join('.certs', 'fullchain.pem'));
    const key = path.resolve(PROJECT_ROOT, cli.key ?? fileHttps.key ?? path.join('.certs', 'cert-key.pem'));
    const httpsPort = toPosInt(cli.httpsPort ?? fileHttps.port, DEFAULTS.httpsPort);
    for (const [label, target] of [['证书', cert], ['私钥', key]]) {
      const ok = await fsp.access(target).then(() => true, () => false);
      if (!ok) {
        throw new Error(`HTTPS ${label}不存在：${target}\n  先生成一张本地证书：npm run cert`);
      }
    }
    https = { cert, key, port: httpsPort };
  }

  return {
    port,
    host: cli.host ?? fileCfg.host ?? DEFAULTS.host,
    roots,
    usingDefaultMedia,
    dataDir: path.resolve(PROJECT_ROOT, fileCfg.dataDir ?? DEFAULTS.dataDir),
    cacheDir: path.resolve(PROJECT_ROOT, fileCfg.cacheDir ?? DEFAULTS.cacheDir),
    vaultDir: path.resolve(PROJECT_ROOT, fileCfg.vaultDir ?? DEFAULTS.vaultDir),
    thumbWidth: toPosInt(fileCfg.thumbWidth, DEFAULTS.thumbWidth),
    probeConcurrency: toPosInt(fileCfg.probeConcurrency, DEFAULTS.probeConcurrency),
    thumbConcurrency: toPosInt(fileCfg.thumbConcurrency, DEFAULTS.thumbConcurrency),
    rescanMinutes: Number.isFinite(fileCfg.rescanMinutes) ? Math.max(0, Number(fileCfg.rescanMinutes)) : DEFAULTS.rescanMinutes,
    watchFs: fileCfg.watchFs !== false,
    maxUploadMB: toPosInt(fileCfg.maxUploadMB, DEFAULTS.maxUploadMB),
    trashDays: toPosInt(fileCfg.trashDays, DEFAULTS.trashDays),
    renditionGB: toCount(fileCfg.renditionGB, DEFAULTS.renditionGB),
    https,
    lanDomain,
    configPath: found ? configPath : null,
  };
}

/**
 * 局域网域名的合法性校验：要求至少带一个点（如 player.home），不接受纯单标签。
 * @param {unknown} value
 * @returns {string} 合法返回小写域名，不合法抛错；空值返回 ''（表示不启用）
 */
function normalizeDomain(value) {
  if (value === undefined || value === null || value === '') return '';
  const name = String(value).trim().toLowerCase();
  if (name.length > 253 || !/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(name)) {
    throw new Error(`局域网域名无效：${value}（示例：player.home）`);
  }
  return name;
}

/**
 * @param {number|undefined} value
 * @param {number} fallback
 */
function toPosInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * 允许 0（= 不限）的整数配置
 * @param {number|undefined} value
 * @param {number} fallback
 */
function toCount(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ roots: string[], port?: string, host?: string, config?: string, help: boolean, https?: boolean, cert?: string, key?: string, httpsPort?: string, lanDomain?: string }} */
  const out = { roots: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    /** @param {string} name */
    const value = (name) => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`参数 ${name} 缺少值`);
      return next;
    };
    switch (key) {
      case '--root':
      case '-r':
        out.roots.push(value(key));
        break;
      case '--port':
      case '-p':
        out.port = value(key);
        break;
      case '--host':
        out.host = value(key);
        break;
      case '--config':
      case '-c':
        out.config = value(key);
        break;
      case '--https':
        out.https = true;
        break;
      case '--cert':
        out.cert = value(key);
        break;
      case '--key':
        out.key = value(key);
        break;
      case '--https-port':
        out.httpsPort = value(key);
        break;
      case '--lan-domain':
        out.lanDomain = value(key);
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}（用 --help 查看用法）`);
    }
  }
  return out;
}

function printHelp() {
  console.log(`
局域网视频播放器

用法：
  node server/index.mjs [选项]

选项：
  -r, --root <目录>     添加媒体库目录，可重复指定
  -p, --port <端口>     监听端口（默认 8080，被占用时自动顺延）
      --host <地址>     监听地址（默认 0.0.0.0，即局域网可访问）
  -c, --config <文件>   指定配置文件（默认 ./config.json）
      --https           启用 HTTPS（默认读 .certs/fullchain.pem + cert-key.pem）
      --cert <文件>     自定义证书路径
      --key <文件>      自定义私钥路径
      --https-port <端口>  HTTPS 监听端口（默认 8443）
      --lan-domain <域名> 局域网固定域名，如 player.home（需配合 hosts/路由器 DNS，见 npm run lan-setup）
  -h, --help            显示帮助

示例：
  node server/index.mjs --root "D:\\\\Movies" --root "E:\\\\TV" --port 9000
  node scripts/gen-cert.mjs && npm start -- --https
`);
}
