// HTTPS：可选的 TLS 终结。证书由用户提供（或 scripts/gen-cert.mjs 生成的自签 CA）。
//
// 设计取舍：只做「能验证的校验 + 明确提示」，不做进程内签发证书。
// 进程内自签需要自己拼 X.509，标准库没有这个能力，vendored 一个证书生成器不值得；
// openssl 几乎每台机器都有（Git for Windows / Linux / macOS 自带）。
import { X509Certificate } from 'node:crypto';
import fsp from 'node:fs/promises';

/**
 * @typedef {object} CertInfo
 * @property {string} subject
 * @property {string} issuer
 * @property {string} validFrom ISO
 * @property {string} validTo ISO
 * @property {string[]} dns SAN 里的 DNS 名
 * @property {string[]} ips SAN 里的 IP
 * @property {boolean} expired
 * @property {boolean} notYet
 */

/**
 * 解析证书，取出我们关心的字段
 * @param {string|Buffer} pem
 * @returns {CertInfo}
 */
export function inspectCert(pem) {
  const x509 = new X509Certificate(pem);
  /** @type {string[]} */
  const dns = [];
  /** @type {string[]} */
  const ips = [];
  // subjectAltName 形如 "DNS:a.local, IP Address:192.168.1.5"
  for (const part of String(x509.subjectAltName ?? '').split(/,\s*/)) {
    const m = /^(DNS|IP Address|IP):(.+)$/i.exec(part.trim());
    if (!m) continue;
    if (/^dns$/i.test(m[1] ?? '')) dns.push(m[2] ?? '');
    else ips.push(m[2] ?? '');
  }
  const now = Date.now();
  return {
    subject: x509.subject.replace(/\n/g, ' '),
    issuer: x509.issuer.replace(/\n/g, ' '),
    validFrom: new Date(x509.validFrom).toISOString(),
    validTo: new Date(x509.validTo).toISOString(),
    dns,
    ips,
    expired: new Date(x509.validTo).getTime() < now,
    notYet: new Date(x509.validFrom).getTime() > now,
  };
}

/**
 * 读证书与私钥，做能立刻发现问题的检查：过期、没覆盖本机地址。
 * 不因为「没覆盖某个地址」直接退出——同一份证书常常只写了域名，用户可能就是那么用的。
 *
 * @param {{ cert: string, key: string }} paths
 * @param {string[]} hosts 本机可访问地址（IP 或主机名）
 * @returns {Promise<{ options: { cert: Buffer, key: Buffer }, info: CertInfo, missing: string[] }>}
 */
export async function loadTls(paths, hosts = []) {
  const [cert, key] = await Promise.all([fsp.readFile(paths.cert), fsp.readFile(paths.key)]);
  const [x509, info] = (() => {
    try {
      return [new X509Certificate(cert), inspectCert(cert)];
    } catch (err) {
      throw new Error(`证书解析失败（${paths.cert}）：${err instanceof Error ? err.message : err}`);
    }
  })();
  if (info.expired) throw new Error(`HTTPS 证书已过期（${info.validTo}），请重新生成`);
  if (info.notYet) throw new Error(`HTTPS 证书还没生效（${info.validFrom}）`);

  /** @type {string[]} */
  const missing = [];
  for (const host of hosts) {
    if (!host || host === '0.0.0.0' || host === '::') continue;
    const ok = /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')
      ? safeCheckIp(x509, host)
      : safeCheckHost(x509, host);
    if (!ok && !missing.includes(host)) missing.push(host);
  }

  return { options: { cert, key }, info, missing };
}

/**
 * @param {X509Certificate} x509
 * @param {string} ip
 */
function safeCheckIp(x509, ip) {
  try {
    return x509.checkIP(ip);
  } catch {
    return false;
  }
}

/**
 * @param {X509Certificate} x509
 * @param {string} host
 */
function safeCheckHost(x509, host) {
  try {
    return Boolean(x509.checkHost(host));
  } catch {
    return false;
  }
}

/**
 * 给人看的证书摘要
 * @param {CertInfo} info
 */
export function describeCert(info) {
  const names = [...info.dns, ...info.ips];
  const until = info.validTo.slice(0, 10);
  return `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` 等 ${names.length} 个` : ''}（有效至 ${until}）`;
}
