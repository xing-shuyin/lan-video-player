#!/usr/bin/env node
// 生成本地自签证书：一个本地 CA + 一张覆盖本机地址的服务器证书。
//
// 为什么要两层：
//   手机/平板要「信任」这张证书，必须是 CA（basicConstraints=CA:TRUE），
//   而服务器证书本身不能是 CA。所以要先生成一个只在本机存在的 CA，
//   用它签服务器证书；把 ca.pem 装到设备上一次，之后所有地址都不再报警告。
//
// 用法：
//   node scripts/gen-cert.mjs                  # 自动收集本机局域网 IPv4
//   node scripts/gen-cert.mjs --host 10.0.0.9  # 追加额外地址/域名
//   node scripts/gen-cert.mjs --out .certs
import path from 'node:path';
import os from 'node:os';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout?.on('data', (d) => {
      out += String(d);
    });
    proc.stderr?.on('data', (d) => {
      err += String(d);
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${command} 失败（${code}）：${err.trim() || out.trim()}`));
    });
  });
}

/** @returns {Promise<string>} */
async function findOpenssl() {
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push('C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe');
  }
  candidates.push('openssl');
  for (const candidate of candidates) {
    try {
      await run(candidate, ['version'], ROOT);
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error('找不到 openssl。Windows 上装 Git for Windows 即自带；Linux/macOS 用包管理器安装。');
}

/** 本机局域网地址（不含 VPN/虚拟网卡优先排序，但都收进来） */
function localAddresses() {
  /** @type {string[]} */
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (!out.includes(addr.address)) out.push(addr.address);
    }
  }
  return out;
}

function parseArgs(argv) {
  /** @type {{ hosts: string[], out: string }} */
  const out = { hosts: [], out: '.certs' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (next === undefined) throw new Error(`参数 ${key} 缺少值`);
      return next;
    };
    if (key === '--host' || key === '-H') out.hosts.push(value());
    else if (key === '--out' || key === '-o') out.out = value();
    else if (key === '--help' || key === '-h') {
      console.log(`
生成本地自签证书（本地 CA + 服务器证书）

用法：
  node scripts/gen-cert.mjs [选项]

选项：
  -H, --host <地址>   追加一个要覆盖的 IP 或域名，可重复
  -o, --out <目录>    输出目录（默认 .certs）
  -h, --help          显示帮助

生成后：
  1. 启动时加 --https（或 config.json 里写 https.cert / https.key）
  2. 手机/平板装一次 ${'.certs/ca.pem'}，之后所有地址都不再报警告
`);
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(ROOT, args.out);
  const openssl = await findOpenssl();

  /** @type {string[]} */
  const ips = ['127.0.0.1', '::1', ...localAddresses()];
  /** @type {string[]} */
  const names = ['localhost', 'lanplay.local'];
  for (const host of args.hosts) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
      if (!ips.includes(host)) ips.push(host);
    } else if (!names.includes(host)) {
      names.push(host);
    }
  }

  await fsp.mkdir(outDir, { recursive: true });
  const file = (name) => path.join(outDir, name);

  const san = [
    ...names.map((n) => `DNS:${n}`),
    ...ips.map((ip) => `IP:${ip}`),
  ].join(',');

  await fsp.writeFile(
    file('ext.cnf'),
    [
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${san}`,
      '',
    ].join('\n'),
    'utf8',
  );

  // 1. 本地 CA（10 年；只用来签本机的服务器证书）
  await run(
    openssl,
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-keyout', file('ca-key.pem'), '-out', file('ca.pem'),
      '-days', '3650', '-subj', '/CN=LanPlayer Local CA',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ],
    outDir,
  );

  // 2. 服务器证书（825 天，避开 iOS 对超长有效期的限制）
  await run(
    openssl,
    [
      'req', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-keyout', file('cert-key.pem'), '-out', file('cert.csr'),
      '-subj', `/CN=${names[0]}`,
    ],
    outDir,
  );
  await run(
    openssl,
    [
      'x509', '-req', '-in', file('cert.csr'),
      '-CA', file('ca.pem'), '-CAkey', file('ca-key.pem'), '-CAcreateserial',
      '-out', file('cert.pem'), '-days', '825', '-sha256',
      '-extfile', file('ext.cnf'),
    ],
    outDir,
  );

  // 3. fullchain：叶证书在前、CA 在后，老客户端也能顺着链验
  const [leaf, ca] = await Promise.all([fsp.readFile(file('cert.pem'), 'utf8'), fsp.readFile(file('ca.pem'), 'utf8')]);
  await fsp.writeFile(file('fullchain.pem'), `${leaf.trimEnd()}\n${ca.trimEnd()}\n`, 'utf8');
  await fsp.rm(file('cert.csr'), { force: true });
  await fsp.rm(file('ext.cnf'), { force: true });

  console.log(`
✓ 证书已生成：${path.relative(ROOT, outDir) || '.'}

  服务器证书  ${path.relative(ROOT, file('fullchain.pem'))}
  服务器私钥  ${path.relative(ROOT, file('cert-key.pem'))}
  本地 CA     ${path.relative(ROOT, file('ca.pem'))}

覆盖地址：
  域名  ${names.join(', ')}
  IP    ${ips.join(', ')}

启动：
  npm start -- --https

手机上首次访问会有警告，装一次 CA 就没了：
  • iOS：把 ca.pem 发到手机 → 设置 → 已下载描述文件 → 安装 → 通用 → 关于本机 → 证书信任设置 → 打开
  • Android：设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书
  • Windows：双击 ca.pem → 安装证书 → 受信任的根证书颁发机构
`);
}

main().catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
});
