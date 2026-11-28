// 管理权限：令牌持久化、PIN 校验、cookie/查询参数识别。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Auth } from '../server/auth.mjs';

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'wp-auth-'));
}

/** @param {Record<string, string>} headers */
function req(headers = {}) {
  return /** @type {any} */ ({ headers });
}

test('首次启动生成 64 位随机令牌并持久化，可在界面修改', async () => {
  const dir = await tempDir();
  const auth = new Auth(dir);
  await auth.load();
  assert.match(auth.token, /^[0-9a-f]{64}$/);

  const again = new Auth(dir);
  await again.load();
  assert.equal(again.token, auth.token);

  await auth.setToken('NewToken123!');
  assert.equal(auth.token, 'NewToken123!');
  const reloaded = new Auth(dir);
  await reloaded.load();
  assert.equal(reloaded.token, 'NewToken123!');
  await assert.rejects(() => auth.setToken('ab'), /4–128/);
});

test('令牌 / cookie / query 三种方式都能通过', async () => {
  const dir = await tempDir();
  const auth = new Auth(dir);
  await auth.load();

  assert.equal(auth.verify(req()), false);
  assert.equal(auth.verify(req({ authorization: `Bearer ${auth.token}` })), true);
  assert.equal(auth.verify(req({ cookie: `foo=1; lanplay_admin=${auth.token}` })), true);
  assert.equal(auth.verify(req(), new URL(`http://x/?token=${auth.token}`)), true);
  assert.equal(auth.verify(req({ cookie: 'lanplay_admin=wrong' })), false);
});

test('PIN 设置后可用 PIN 登录，错误 PIN 被拒', async () => {
  const dir = await tempDir();
  const auth = new Auth(dir);
  await auth.load();

  await auth.setPin('2468');
  assert.equal(auth.hasPin(), true);
  assert.equal(auth.login('2468'), true);
  assert.equal(auth.login('1357'), false);
  // 令牌始终可用，避免忘 PIN 后把自己锁死
  assert.equal(auth.login(auth.token), true);

  await auth.setPin('');
  assert.equal(auth.hasPin(), false);
  assert.equal(auth.login('2468'), false);
});

test('过短的 PIN 被拒绝', async () => {
  const dir = await tempDir();
  const auth = new Auth(dir);
  await auth.load();
  await assert.rejects(() => auth.setPin('12'), /4–32/);
});
