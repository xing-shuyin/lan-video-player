// HTTPS 证书：解析、有效期、地址覆盖检查。
// 证书用 openssl 现生成（Git for Windows / Linux / macOS 都自带）；没装就跳过，不让测试变成环境依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { inspectCert, loadTls, describeCert } from '../server/tls.mjs';

const OPENSSL_CANDIDATES = [
  'C:/Program Files/Git/usr/bin/openssl.exe',
  'C:/Program Files/Git/mingw64/bin/openssl.exe',
  '/usr/bin/openssl',
  '/usr/local/bin/openssl',
];
const openssl = OPENSSL_CANDIDATES.find((p) => existsSync(p)) ?? null;

/** @param {string[]} args */
function open(...args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(openssl ?? 'openssl', args, { windowsHide: true, stdio: 'ignore' });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve(undefined) : reject(new Error(`openssl ${args[0]} 失败`))));
  });
}

/**
 * 生成一张自签证书（带指定 SAN）
 * @param {string} dir
 * @param {string} san
 */
async function makeCert(dir, san) {
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  await open(
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-keyout', key, '-out', cert, '-days', '2',
    '-subj', '/CN=lanplay.local',
    '-addext', `subjectAltName=${san}`,
  );
  return { cert, key };
}

test('inspectCert 读出 SAN 里的域名与 IP', { skip: openssl ? false : '没有 openssl' }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-tls-'));
  const { cert } = await makeCert(dir, 'DNS:lanplay.local,IP:127.0.0.1,IP:192.168.1.5');
  const info = inspectCert(await fsp.readFile(cert));
  assert.deepEqual(info.dns, ['lanplay.local']);
  assert.deepEqual(info.ips, ['127.0.0.1', '192.168.1.5']);
  assert.equal(info.expired, false);
  assert.equal(info.notYet, false);
  assert.match(describeCert(info), /lanplay\.local/);
});

test('loadTls 报告证书没覆盖的地址', { skip: openssl ? false : '没有 openssl' }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-tls-'));
  const { cert, key } = await makeCert(dir, 'DNS:lanplay.local,IP:127.0.0.1');
  const loaded = await loadTls({ cert, key }, ['127.0.0.1', 'localhost', '10.0.0.9', 'lanplay.local']);
  assert.deepEqual(loaded.missing, ['localhost', '10.0.0.9']);
  assert.ok(loaded.options.cert.byteLength > 0 && loaded.options.key.byteLength > 0);
});

test('不是证书的文件会直接报错，不会带着无效证书启动', { skip: openssl ? false : '没有 openssl' }, async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-tls-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  await fsp.writeFile(cert, 'not a certificate\n');
  await fsp.writeFile(key, 'not a key\n');
  await assert.rejects(() => loadTls({ cert, key }, []), /证书/);
});
