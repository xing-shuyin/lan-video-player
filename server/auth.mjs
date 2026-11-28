// 管理权限：局域网里默认只读，删除/改名/保险箱/收藏/上传需要管理员令牌或 PIN。
// 不做账号体系：一个共享令牌 + 可选 PIN，足够区分"自己人"和"同一 Wi-Fi 下的访客"。
import path from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readVersioned, writeJsonAtomic } from './datastore.mjs';

const COOKIE = 'lanplay_admin';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;

/** @param {string} value @param {string} salt */
function hashPin(value, salt) {
  return scryptSync(value, salt, 32).toString('hex');
}

/**
 * @param {string|null|undefined} header
 * @returns {Record<string, string>}
 */
function parseCookies(header) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export class Auth {
  /** @type {string} */
  #file;
  /** @type {string} */
  #secret = '';
  /** @type {{ salt: string, hash: string }|null} */
  #pin = null;

  /** @param {string} dataDir */
  constructor(dataDir) {
    this.#file = path.join(dataDir, 'auth.json');
  }

  async load() {
    const { data, changed } = /** @type {{ data: { _v: number, secret: string, pin: { salt: string, hash: string }|null }, changed: boolean }} */ (await readVersioned(this.#file, {
      version: 1,
      empty: () => ({ _v: 1, secret: '', pin: null }),
      validate: (d) => typeof d.secret === 'string',
    }));
    const saved = typeof data.secret === 'string' ? data.secret : '';
    // 旧版本是 64 位随机串、新版本允许界面改成任意 4–128 位：已存的值照用，只有空才生成随机串
    this.#secret = saved.length >= 4 ? saved : randomBytes(32).toString('hex');
    this.#pin = data.pin && typeof data.pin.hash === 'string' ? data.pin : null;
    if (changed || !saved) await this.#save();
  }

  get token() {
    return this.#secret;
  }

  hasPin() {
    return Boolean(this.#pin);
  }

  /** @param {string} value */
  verifyValue(value) {
    if (!value || !this.#secret) return false;
    const a = Buffer.from(String(value));
    const b = Buffer.from(this.#secret);
    if (a.length !== b.length) return false;
    try {
      return timingSafeEqual(a, b);
    } catch {
      return false;
    }
  }

  /**
   * 管理权限：Authorization: Bearer / cookie / ?token=
   * @param {import('node:http').IncomingMessage} req
   * @param {URL} [url]
   */
  verify(req, url) {
    const header = req.headers.authorization;
    if (typeof header === 'string') {
      const m = /^Bearer\s+(.+)$/i.exec(header.trim());
      if (m && this.verifyValue(m[1] ?? '')) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    if (this.verifyValue(cookies[COOKIE] ?? '')) return true;
    const queryToken = url?.searchParams.get('token');
    if (queryToken && this.verifyValue(queryToken)) return true;
    return false;
  }

  /** @param {string} pinOrToken */
  login(pinOrToken) {
    if (this.verifyValue(pinOrToken)) return true;
    if (!this.#pin) return false;
    const hash = hashPin(String(pinOrToken), this.#pin.salt);
    const a = Buffer.from(hash);
    const b = Buffer.from(this.#pin.hash);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** @param {string} token 新管理令牌（4–128 位，不能含空白） */
  async setToken(token) {
    const value = String(token ?? '').trim();
    if (value.length < 4 || value.length > 128) throw new Error('管理令牌长度需要 4–128 位');
    if (/\s/.test(value)) throw new Error('管理令牌不能包含空格或换行');
    this.#secret = value;
    await this.#save();
  }

  /** @param {string} pin 传空字符串表示关闭 PIN */
  async setPin(pin) {
    const value = String(pin ?? '').trim();
    if (!value) {
      this.#pin = null;
    } else {
      if (value.length < 4 || value.length > 32) throw new Error('PIN 长度需要 4–32 位');
      const salt = randomBytes(16).toString('hex');
      this.#pin = { salt, hash: hashPin(value, salt) };
    }
    await this.#save();
  }

  cookieHeader() {
    return `${COOKIE}=${encodeURIComponent(this.#secret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}`;
  }

  clearCookieHeader() {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }

  /** 用于日志/诊断，不泄露完整密钥 */
  fingerprint() {
    return createHash('sha256').update(this.#secret).digest('hex').slice(0, 8);
  }

  async #save() {
    await writeJsonAtomic(this.#file, { _v: 1, secret: this.#secret, pin: this.#pin });
  }
}
