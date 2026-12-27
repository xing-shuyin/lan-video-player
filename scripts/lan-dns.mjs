#!/usr/bin/env node
// 轻量局域网 DNS：只干两件事，别的不碰。
//   1. 问到自家域名（如 player.home）→ 直接回本机局域网 IP
//   2. 问别的 → 原样转发给上游（默认路由器），回包原样捎回去
//
// 用法：
//   node scripts/lan-dns.mjs --domain player.home [--ip 192.168.0.111] [--port 53]
//   手机 WiFi 设置里把 DNS 改成这台电脑的 IP，即可全网用域名打开。
//
// 注意：Unix 上 53 端口要 root，Windows 不限制端口；只在局域网地址上监听，不会跑成开放 DNS。
import dgram from 'node:dgram';
import os from 'node:os';

function parseArgs(argv) {
  const out = { domain: 'player.home', ip: '', port: 53, upstream: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = () => (inline !== undefined ? inline : argv[++i] ?? '');
    switch (key) {
      case '--domain': out.domain = String(value()).trim().toLowerCase(); break;
      case '--ip': out.ip = String(value()).trim(); break;
      case '--port': out.port = Number(value()); break;
      case '--upstream': out.upstream = String(value()).trim(); break;
      case '--help':
      case '-h': out.help = true; break;
      default: throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

function lanIp() {
  const all = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) all.push(a.address);
    }
  }
  return (
    all.find((ip) => /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip)) ??
    all[0] ?? '127.0.0.1'
  );
}

/** 解析第一个 question，返回 { name, type, end }（end = question 结束偏移） */
function parseQuestion(buf) {
  if (buf.length < 12) return null;
  const qd = buf.readUInt16BE(4);
  if (qd !== 1) return null;
  const labels = [];
  let off = 12;
  while (off < buf.length) {
    const len = buf[off];
    if (len === undefined || len === 0) { off++; break; }
    // 压缩指针出现在 question 里属于畸形包，直接转交上游
    if ((len & 0xc0) === 0xc0) return null;
    if (off + 1 + len > buf.length) return null;
    labels.push(buf.subarray(off + 1, off + 1 + len).toString('latin1'));
    off += 1 + len;
  }
  if (off + 4 > buf.length) return null;
  return { name: labels.join('.').toLowerCase(), type: buf.readUInt16BE(off), end: off + 4 };
}

function ipBytes(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`IP 无效：${ip}`);
  }
  return Buffer.from(parts);
}

/** 拼 A 记录应答：ID 照抄、question 照抄、answer 用指针指回 question */
function buildAnswer(query, questionEnd, ip) {
  const out = Buffer.alloc(questionEnd + 16);
  query.copy(out, 0, 0, 2); // ID
  out.writeUInt16BE(0x8180, 2); // 标准应答、无错
  out.writeUInt16BE(1, 4); // QDCOUNT
  out.writeUInt16BE(1, 6); // ANCOUNT
  out.writeUInt16BE(0, 8);
  out.writeUInt16BE(0, 10);
  query.copy(out, 12, 12, questionEnd); // question
  let off = questionEnd;
  out.writeUInt16BE(0xc00c, off); off += 2; // NAME → question 开头
  out.writeUInt16BE(1, off); off += 2; // TYPE A
  out.writeUInt16BE(1, off); off += 2; // CLASS IN
  out.writeUInt32BE(300, off); off += 4; // TTL 5 分钟
  out.writeUInt16BE(4, off); off += 2;
  ipBytes(ip).copy(out, off);
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`
轻量局域网 DNS（只解析自家域名，其余转发上游）

  node scripts/lan-dns.mjs --domain player.home [--ip 192.168.0.111] [--port 53] [--upstream 192.168.0.1]
`);
    return;
  }
  const ip = args.ip || lanIp();
  const gateway = ip.split('.').slice(0, 3).join('.') + '.1';
  const upstreams = [args.upstream || gateway, '223.5.5.5'].filter(Boolean);
  const domain = args.domain.replace(/\.$/, '');

  const sock = dgram.createSocket('udp4');
  /** 待转发的请求：key = 上游看到的 ID，value = { client, reqId }（ID 冲突概率极低，够用） */
  const pending = new Map();
  const upstream = dgram.createSocket('udp4');
  upstream.on('message', (msg, rinfo) => {
    if (msg.length < 2) return;
    const key = `${rinfo.address}:${msg.readUInt16BE(0)}`;
    const wait = pending.get(key);
    if (!wait) return;
    pending.delete(key);
    msg.writeUInt16BE(wait.reqId, 0); // 把 ID 换回客户端原来的
    sock.send(msg, wait.port, wait.address);
  });

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 12) return;
    const q = parseQuestion(msg);
    // 自家域名的 A/ANY 查询就地回答（大小写、尾点都兼容）
    if (q && (q.type === 1 || q.type === 255) && q.name.replace(/\.$/, '') === domain) {
      sock.send(buildAnswer(msg, q.end, ip), rinfo.port, rinfo.address);
      return;
    }
    // 其余原样转发，2 秒无回包就换下一个上游
    const reqId = msg.readUInt16BE(0);
    let idx = 0;
    const trySend = () => {
      if (idx >= upstreams.length) return;
      const host = upstreams[idx++];
      const key = `${host}:${reqId}`;
      pending.set(key, { address: rinfo.address, port: rinfo.port, reqId });
      upstream.send(msg, 53, host, (err) => {
        if (err) { pending.delete(key); trySend(); }
      });
      setTimeout(() => {
        if (pending.has(key)) { pending.delete(key); trySend(); }
      }, 2000).unref?.();
    };
    trySend();
  });

  await new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(args.port, '0.0.0.0', resolve);
  });
  console.log(`[lan-dns] ${domain} → ${ip}，其余转发 ${upstreams.join(' / ')}（监听 0.0.0.0:${args.port}）`);
}

main().catch((err) => {
  console.error(`\n✗ ${err instanceof Error ? err.message : err}`);
  if (String(err?.message ?? '').includes('EACCES')) {
    console.error('  53 端口被占用或权限不足：Unix 要用 root；端口被占就换 --port 5353 测试');
  }
  process.exit(1);
});
