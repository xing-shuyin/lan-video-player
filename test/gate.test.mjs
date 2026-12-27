// 访问门：默认无密码 = 开放模式，全部放行；设置访问密码后全站锁，登录/健康检查/静态页面除外。
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsAuth } from '../server/gate.mjs';

test('没设访问密码：开放模式，浏览和导入/删除都不拦', () => {
  for (const [method, path] of [
    ['GET', '/api/library'],
    ['GET', '/api/fs/list'],
    ['GET', '/api/vault'],
    ['GET', '/api/bookmarks'],
    ['PUT', '/api/upload'],
    ['DELETE', '/api/item/abc'],
    ['POST', '/api/auth/token'],
    ['POST', '/api/auth/pin'],
  ]) {
    assert.equal(needsAuth(method, path, false), false, `${method} ${path}`);
  }
});

test('设了访问密码：数据与媒体全锁', () => {
  for (const path of ['/api/library', '/api/item/abc', '/api/fs/list', '/api/vault', '/api/qr.svg', '/media/abc', '/thumb/abc', '/preview/abc', '/rendition/abc', '/hls/abc']) {
    assert.equal(needsAuth('GET', path, true), true, path);
  }
  assert.equal(needsAuth('POST', '/api/auth/pin', true), true);
  assert.equal(needsAuth('POST', '/api/share', true), true);
});

test('设了访问密码：登录、状态、健康检查、静态页面放行', () => {
  assert.equal(needsAuth('GET', '/api/auth/status', true), false);
  assert.equal(needsAuth('POST', '/api/auth/login', true), false);
  assert.equal(needsAuth('POST', '/api/auth/logout', true), false);
  assert.equal(needsAuth('GET', '/api/health', true), false);
  assert.equal(needsAuth('GET', '/', true), false);
  assert.equal(needsAuth('GET', '/index.html', true), false);
  assert.equal(needsAuth('GET', '/assets/auth.js', true), false);
  assert.equal(needsAuth('GET', '/vendor/hls.js', true), false);
  assert.equal(needsAuth('GET', '/watch/abc', true), false);
  assert.equal(needsAuth('GET', '/series/abc', true), false);
  assert.equal(needsAuth('GET', '/s/token', true), false);
  assert.equal(needsAuth('GET', '/favicon.ico', true), false);
});
