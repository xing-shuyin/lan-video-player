#!/usr/bin/env node
// 开机自启（固定域名可选），一键配置。
//
//   node scripts/lan-setup.mjs --install                        // 只装 Web 自启，按 IP 访问
//   node scripts/lan-setup.mjs --domain player.home --install   // 顺便固定域名（hosts + 局域网 DNS）
//   node scripts/lan-setup.mjs --status
//   node scripts/lan-setup.mjs --uninstall
//
// 原理（只做最稳的组合，不玩花活）：
//   1. 固定域名（可选）= hosts（本机） + 路由器 DNS（全网）。player.home 这类非 .local
//      域名广播不出去，必须有一台 DNS 告诉全网“这个名 = 哪台机器”，家用场景
//      就是路由器。脚本配好本机 hosts + 给出路由器侧的一条记录，手机/电视即生效。
//   2. 自启 = Windows 任务计划（ONLOGON 延迟 30s，无黑窗口）/ systemd / launchd。
//   自启产物（启动器 vbs + 任务 XML）落在 .data/，含本机绝对路径，不入库。
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TASK_NAME, launcherPath, taskXmlPath, buildLauncherVbs, buildTaskXml, parseTaskXml } from './autostart.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARK_BEGIN = '# >>> web-player >>>';
const MARK_END = '# <<< web-player <<<';

function parseArgs(argv) {
  const out = { domain: '', install: false, uninstall: false, status: false, start: false, stop: false, restart: false, ip: '', yes: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => (inline !== undefined ? inline : argv[++i] ?? '');
    switch (key) {
      case '--domain': out.domain = String(value()).trim().toLowerCase(); break;
      case '--ip': out.ip = String(value()).trim(); break;
      case '--install': out.install = true; break;
      case '--uninstall': out.uninstall = true; break;
      case '--status': out.status = true; break;
      case '--start': out.start = true; break;
      case '--stop': out.stop = true; break;
      case '--restart': out.restart = true; break;
      case '--yes':
      case '-y': out.yes = true; break;
      case '--help':
      case '-h': out.help = true; break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  if (!out.install && !out.uninstall && !out.status && !out.start && !out.stop && !out.restart && !out.help) out.status = true;
  return out;
}

/** 本机首选局域网 IPv4（192.168/10/172.16-31 优先） */
function lanIp() {
  const all = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) all.push(a.address);
    }
  }
  return (
    all.find((ip) => /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip)) ??
    all.find((ip) => !ip.startsWith('198.18.')) ??
    all[0] ?? '127.0.0.1'
  );
}

function hostsPath() {
  if (process.platform === 'win32') return 'C:\\Windows\\System32\\drivers\\etc\\hosts';
  return '/etc/hosts';
}

/** 读 hosts，返回 { text, hasBlock } */
async function readHosts() {
  const p = hostsPath();
  try {
    return { text: await fsp.readFile(p, 'utf8'), path: p };
  } catch (err) {
    throw new Error(`读 hosts 失败（${p}）：${err instanceof Error ? err.message : err}`);
  }
}

function buildBlock(domain, ip) {
  return `${MARK_BEGIN}\n127.0.0.1 ${domain}\n${ip} ${domain}\n${MARK_END}\n`;
}

function upsertBlock(text, domain, ip) {
  const re = new RegExp(`^${escapeRe(MARK_BEGIN)}[\\s\\S]*?^${escapeRe(MARK_END)}\\s*$\\n?`, 'm');
  const block = buildBlock(domain, ip);
  if (re.test(text)) return text.replace(re, block);
  const tail = text.endsWith('\n') ? text : `${text}\n`;
  return `${tail}\n${block}`;
}

function removeBlock(text) {
  const re = new RegExp(`^${escapeRe(MARK_BEGIN)}[\\s\\S]*?^${escapeRe(MARK_END)}\\s*$\\n?`, 'm');
  return text.replace(re, '');
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 检查证书 SAN 是否覆盖域名（只读，不自动重签——重签会让已装 CA 的设备重新信任） */
async function certCovers(domain) {
  try {
    const pem = await fsp.readFile(path.join(ROOT, '.certs', 'cert.pem'), 'utf8');
    const { X509Certificate } = await import('node:crypto');
    const x509 = new X509Certificate(pem);
    try {
      if (x509.checkHost(domain)) return { exists: true, covers: true };
    } catch { /* 老版本抛错就按不覆盖处理 */ }
    return { exists: true, covers: false };
  } catch {
    return { exists: false, covers: false };
  }
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? ''), err: String(stderr ?? err?.message ?? '') });
    });
  });
}

async function taskExists() {
  if (process.platform !== 'win32') return false;
  const r = await run('schtasks', ['/Query', '/TN', TASK_NAME]);
  return r.ok;
}

/** 当前用户 SID（写进任务 XML 比用户名稳，微软账户/改名都不受影响） */
async function currentUserSid() {
  const whoami = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
  const r = await run(whoami, ['/user', '/fo', 'csv', '/nh']);
  return r.out.match(/S-1-[0-9-]+/)?.[0] ?? process.env.USERNAME ?? '';
}

/**
 * 读已注册任务的定义：先导出成 UTF-8 文件，避免控制台 GBK 把中文路径解码成乱码。
 * @returns {Promise<{state: 'missing'|'broken'|'ok', info?: ReturnType<typeof parseTaskXml>, reason?: string}>}
 */
async function taskInfo() {
  if (!(await taskExists())) return { state: 'missing' };
  const tmp = path.join(ROOT, '.data', 'task-query.xml');
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  await fsp.mkdir(path.dirname(tmp), { recursive: true });
  const r = await run('powershell', ['-NoProfile', '-Command',
    `Export-ScheduledTask -TaskName ${q(TASK_NAME)} | Out-File -LiteralPath ${q(tmp)} -Encoding utf8`]);
  try {
    if (!r.ok) return { state: 'broken', reason: '任务存在但读不出定义' };
    return { state: 'ok', info: parseTaskXml(await fsp.readFile(tmp, 'utf8')) };
  } catch {
    return { state: 'broken', reason: '任务存在但读不出定义' };
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

/** hosts 里记录的域名对应 IP（本工具会写 127.0.0.1 和局域网 IP 两行，这里取后者） */
function recordedHostsIp(text, domain) {
  const re = new RegExp(`^([0-9.]+) ${escapeRe(domain)}\\s*$`, 'gm');
  for (const m of text.matchAll(re)) {
    if (m[1] !== '127.0.0.1') return m[1];
  }
  return '';
}

/** --status 的自启一行：不只看任务名在不在，还要验证指向当前目录、启动器没丢、关键设置没被改坏 */
function autostartLine(task) {
  if (task.state === 'missing') return '✗ 未安装（--install 一起装）';
  if (task.state !== 'ok') return `✗ ${task.reason}，重跑 --install`;
  const { info } = task;
  const expected = launcherPath(ROOT);
  if (path.resolve(info.launcher).toLowerCase() !== expected.toLowerCase()) {
    return `✗ 任务指向旧路径 ${info.launcher || '（空）'}（重跑 --install 修复）`;
  }
  if (!existsSync(expected)) return `✗ 启动器文件丢了：${expected}（重跑 --install）`;
  const odd = [
    info.logonTrigger ? '' : '缺登录触发器',
    info.delaySeconds === null ? '延迟未知' : '',
    // LeastPrivilege 是默认值，任务计划回读时会被省掉，空值同样算正常
    info.runLevel && info.runLevel !== 'LeastPrivilege' ? `权限=${info.runLevel}（提权运行会停不掉）` : '',
    info.stopOnBatteries ? '用电池会停' : '',
    info.executionTimeLimit && info.executionTimeLimit !== 'PT0S' ? `超时=${info.executionTimeLimit}` : '',
  ].filter(Boolean);
  return odd.length
    ? `· 已装但设置异常：${odd.join('、')}（重跑 --install）`
    : `✓ 任务计划 ${TASK_NAME}（登录后 ${info.delaySeconds} 秒静默启动）`;
}

/** 写 config.json 的 lanDomain（保留其他字段，没有文件则新建最小配置） */
async function ensureConfigDomain(domain) {
  const p = path.join(ROOT, 'config.json');
  let cfg = {};
  try {
    cfg = JSON.parse(await fsp.readFile(p, 'utf8'));
  } catch {
    cfg = {};
  }
  if (cfg.lanDomain === domain) return 'unchanged';
  cfg.lanDomain = domain;
  await fsp.writeFile(p, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return 'updated';
}

async function installWindows(domain, ip) {
  // 1. 固定域名是可选能力：只有传了 --domain 才碰 hosts / config / DNS
  if (domain) {
    const { text, path: hp } = await readHosts();
    const next = upsertBlock(text, domain, ip);
    try {
      await fsp.writeFile(hp, next, 'utf8');
      console.log(`✓ hosts 已写：${domain} → 127.0.0.1 / ${ip}`);
    } catch {
      console.log(`✗ hosts 写不进去（要管理员权限）。请用管理员终端执行：\n\n  node scripts/lan-setup.mjs --domain ${domain} --install\n`);
      console.log(`  或手动在 ${hp} 末尾加两行：\n    127.0.0.1 ${domain}\n    ${ip} ${domain}\n`);
    }

    const st = await ensureConfigDomain(domain);
    console.log(st === 'updated' ? `✓ config.json 已写入 lanDomain=${domain}` : `✓ config.json 已是 lanDomain=${domain}`);
  }

  // 2. 自启：vbs（无窗口；有域名时连 DNS 一起）+ 任务计划（登录后 30s）
  //   普通权限就够：Windows 不限制 53 端口；提权跑反而让普通终端的 --stop 杀不掉进程
  const launcher = launcherPath(ROOT);
  const xmlPath = taskXmlPath(ROOT);
  await fsp.mkdir(path.dirname(launcher), { recursive: true });
  // 两个文件都带 BOM 存 UTF-16：wscript 按 GBK 解码会毁掉中文路径；schtasks /XML 也要求 Unicode
  await fsp.writeFile(launcher, '\ufeff' + buildLauncherVbs({ root: ROOT, nodeExe: process.execPath, domain }), 'utf16le');
  await fsp.writeFile(xmlPath, '\ufeff' + buildTaskXml({ launcher, sid: await currentUserSid() }), 'utf16le');
  const r = await run('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', xmlPath, '/F']);
  if (r.ok) console.log(`✓ 开机自启已装好（任务计划 ${TASK_NAME}：登录后 30 秒静默启动${domain ? ' Web + DNS' : ' Web 服务'}，无窗口）`);
  else console.log(`✗ 任务计划创建失败，可能需要管理员终端。手动执行：\n  schtasks /Create /TN ${TASK_NAME} /XML "${xmlPath}" /F\n  报错：${r.err.trim().slice(0, 300)}`);

  // 3. 立即启动：装完就能用，不用等下次登录（和自启是同一套 vbs）
  await startNow(domain || ip, await configPort());
}

/** config.json 里配的端口（没有就 8080） */
async function configPort() {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(ROOT, 'config.json'), 'utf8'));
    if (Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536) return cfg.port;
  } catch { /* 默认端口 */ }
  return 8080;
}

/** /api/health 就绪探针 */
function healthOk(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

/**
 * 装完立即拉起服务：Windows 上直接触发同一个任务（和自启完全同一条路径，顺带验证任务真能跑），
 * 不等下次登录；最多等约 10 秒确认就绪。触发失败再退回直拉 vbs。
 * 端口被占时服务会自动顺延，探针只确认“能用了”，具体端口看启动日志。
 */
async function startNow(host, port) {
  if (process.platform === 'win32') {
    const r = await run('schtasks', ['/Run', '/TN', TASK_NAME]);
    if (!r.ok) await run('wscript.exe', [launcherPath(ROOT)]);
  } else {
    const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, detached: true, stdio: 'ignore' });
    child.unref();
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await healthOk(port)) {
      console.log(`✓ 服务已启动：http://${host}:${port}（手机/电视同网段可直接打开）`);
      return;
    }
  }
  console.log(`· 没等到服务就绪（首次扫描媒体库会慢），自己打开 http://${domain}:${port} 看看`);
}

/**
 * 找出本项目跑着的服务进程（Web + DNS），只认命令行里带项目路径的 node。
 * 注意排除自己：lan-setup 自己的命令行里也有项目路径。
 * @returns {Promise<number[]|null>} null 表示查不出来（换手动）
 */
async function listServicePids() {
  const self = process.pid;
  if (process.platform === 'win32') {
    const r = await run('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -match 'server[/\\\\]index\\.mjs|lan-dns\\.mjs' } | ForEach-Object { $_.ProcessId }"]);
    if (!r.ok) return null;
    return r.out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== self);
  }
  const r = await run('pgrep', ['-f', '(server/index\\.mjs|lan-dns\\.mjs)']);
  if (!r.ok) return [];
  return r.out.split(/\s+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== self);
}

/** 停掉正在跑的服务（Web + DNS 一起停），返回停掉的数量 */
async function stopServices() {
  const pids = await listServicePids();
  if (pids === null) {
    console.log('· 查不到进程列表，手动停：在任务管理器里结束 node.exe（一般有两个：Web + DNS）');
    return 0;
  }
  if (!pids.length) {
    console.log('· 服务本来就没在跑');
    return 0;
  }
  if (process.platform === 'win32') {
    await run('taskkill', ['/F', ...pids.flatMap((p) => ['/PID', String(p)])]);
  } else {
    for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch { /* 已退出 */ } }
  }
  // 确认真的退出了
  await new Promise((r) => setTimeout(r, 800));
  const left = await listServicePids();
  const stopped = pids.length - (left?.length ?? 0);
  console.log(stopped > 0 ? `✓ 已停止 ${stopped} 个服务进程` : '· 进程还在，手动在任务管理器里结束 node.exe');
  return stopped;
}

async function uninstallWindows() {
  const { text, path: hp } = await readHosts().catch(() => ({ text: '', path: hostsPath() }));
  if (text.includes(MARK_BEGIN)) {
    try {
      await fsp.writeFile(hp, removeBlock(text), 'utf8');
      console.log('✓ hosts 里的域名记录已清除');
    } catch {
      console.log(`✗ hosts 清不掉，请用管理员终端再跑一次 --uninstall`);
    }
  } else {
    console.log('· hosts 里没有本工具的记录，不用动');
  }
  const r = await run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F']);
  console.log(r.ok ? `✓ 自启任务 ${TASK_NAME} 已删除` : `· 自启任务不存在（或需管理员权限删除）`);
  if (r.ok) {
    await fsp.rm(launcherPath(ROOT), { force: true });
    await fsp.rm(taskXmlPath(ROOT), { force: true });
  }
  console.log('· 正在跑的服务不受影响（重启后不再自启；想现在就停：在任务管理器里结束 node 进程）');
}

async function status(domain, ip) {
  const task = process.platform === 'win32' ? await taskInfo() : { state: 'missing' };
  const autostart = process.platform === 'win32' ? autostartLine(task) : '· 非 Windows，见下方手动方法';
  const port = await configPort();
  const cert = await certCovers(domain);
  let cfgDomain = '';
  try {
    cfgDomain = JSON.parse(await fsp.readFile(path.join(ROOT, 'config.json'), 'utf8')).lanDomain ?? '';
  } catch { /* 无 config.json */ }

  if (!domain) {
    console.log(`
本机IP  ${ip}（网关一般是 ${ip.split('.').slice(0, 3).join('.')}.1）
地址    http://${ip}:${port}（手机/电视同网段直接打开这个）
自启    ${autostart}
配置    ${cfgDomain ? `· config.json 里有 lanDomain=${cfgDomain}，但没传 --domain，域名不生效` : '· 未启用固定域名（要的话：--domain player.home --install）'}
证书    ${!cert.exists ? '· 还没生成证书（默认 HTTP 不需要；要用 HTTPS 再管它）' : '✓ 已生成（HTTPS 可选）'}
`);
    if (process.platform !== 'win32') {
      console.log(`非 Windows 自启参考：`);
      console.log(`  Linux (systemd --user)：见 docs/autostart.md；macOS (launchd)：同上。`);
    }
    return;
  }

  const { text } = await readHosts().catch(() => ({ text: '' }));
  const hostsOk = text.includes(domain);
  const recordedIp = recordedHostsIp(text, domain);
  const ipNote = hostsOk && recordedIp && recordedIp !== ip
    ? `（记录的是 ${recordedIp}，本机现在 ${ip}；重跑 --install 刷新，路由器里的记录也要同步改）`
    : '';

  console.log(`
域名    ${domain}
本机IP  ${ip}（网关一般是 ${ip.split('.').slice(0, 3).join('.')}.1，即路由器地址）
hosts   ${hostsOk ? `✓ 已配（本机可用域名打开）${ipNote}` : '✗ 未配（本机域名打不开，先 --install）'}
自启    ${autostart}
配置    ${cfgDomain === domain ? '✓ config.json lanDomain 已生效' : `· config.json lanDomain=${cfgDomain || '（空）'}，--install 会写成 ${domain}`}
证书    ${!cert.exists ? '· 还没生成证书（默认 HTTP 不需要；要用 HTTPS 再管它）' : cert.covers ? `✓ 当前证书已覆盖 ${domain}` : `✗ 当前证书没覆盖 ${domain}，HTTPS 下用域名会报。重签：npm run cert -- --host ${domain}（注意换 CA 后手机要重装 ca.pem）`}
`);
  console.log(`手机/电视/平板生效方法（二选一，做一次就行）：`);
  console.log(`  A. 路由器加一条记录（推荐，一次管全网，设备端零配置）：`);
  console.log(`     进 ${ip.split('.').slice(0, 3).join('.')}.1 → DNS / DHCP-DNS / 自定义 hosts / 去广告之类的位置，加一条：`);
  console.log(`       ${domain} → ${ip}`);
  console.log(`     （小米/红米叫“自定义 DNS 记录”，OpenWrt 在 DHCP and DNS→静态地址，爱快/ROS 在 DNS 缓存里加）`);
  console.log(`     然后全网设备打开 http://${domain}:${port} 即可，IP 变了只改这一条。`);
  console.log(`  B. 不碰路由器（本机多跑一个 DNS，手机 WiFi 里手填 DNS）：`);
  console.log(`     管理员终端跑：node scripts/lan-dns.mjs --domain ${domain}`);
  console.log(`     （--install 装好自启后这个会开机自己跑，不用手动）`);
  console.log(`     手机连 WiFi → 改 DNS 为 ${ip} → 打开 http://${domain}:${port}`);
  console.log(`     iPhone：WiFi 名旁 ⓘ → DNS → 手动，删掉原来的填 ${ip}`);
  console.log(`     安卓：WiFi 长按 → 修改 → 高级 → IP 设静态（IP 照抄当前），DNS1 填 ${ip}`);
  console.log(`     首次启动防火墙弹窗选“专用网络”允许。电视同理，在网络设置里改 DNS。`);
  console.log(`\n建议再做一步（否则域名会飘）：路由器里把本机 MAC 绑定固定 IP ${ip}（DHCP 静态分配），一劳永逸。`);
  if (process.platform !== 'win32') {
    console.log(`\n非 Windows 自启参考：`);
    console.log(`  Linux (systemd --user)：见 docs/autostart.md；macOS (launchd)：同上。`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
开机自启（Windows 任务计划）

  node scripts/lan-setup.mjs --install                      # 只装 Web 自启（默认，按 IP 访问）
  node scripts/lan-setup.mjs --domain player.home --install # 顺便固定域名（hosts + 局域网 DNS）
  node scripts/lan-setup.mjs --status [--domain player.home]
  node scripts/lan-setup.mjs --stop | --start | --restart
  node scripts/lan-setup.mjs --uninstall

说明：
  --install 建任务计划（登录后 30 秒静默启动，无窗口），最后立即拉起服务。
  不传 --domain 时不写 hosts、不启动局域网 DNS。
  全网用域名访问才需要 --domain：路由器加一条 DNS，或手机 WiFi 手填本机 DNS（见 --status）。
  服务默认无密码（完全开放）；访问密码在网页顶栏设置（设置后全站生效）。
`);
    return;
  }
  const domain = args.domain;
  if (domain && !/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
    throw new Error(`域名无效：${domain}（示例：player.home）`);
  }
  const ip = args.ip || lanIp();
  if (args.stop || args.restart) {
    await stopServices();
    if (!args.restart) return;
  }
  if (args.start || args.restart) {
    await startNow(domain || ip, await configPort());
    return;
  }
  if (args.uninstall) {
    if (process.platform === 'win32') await uninstallWindows();
    else console.log('非 Windows：删 /etc/hosts 里 web-player 段即可，自启见 docs/autostart.md');
    return;
  }
  if (args.install) {
    if (process.platform === 'win32') await installWindows(domain, ip);
    else {
      if (domain) {
        const { text } = await readHosts().catch(() => ({ text: '' }));
        console.log(`在 /etc/hosts 末尾加：\n${buildBlock(domain, ip)}\n自启见 docs/autostart.md（systemd/launchd 模板）`);
        console.log(text.includes(domain) ? '（hosts 里好像已经有了）' : '');
        await ensureConfigDomain(domain);
      }
      await startNow(domain || ip, await configPort());
    }
  }
  await status(domain, ip);
}

main().catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}\n`);
  process.exit(1);
});
