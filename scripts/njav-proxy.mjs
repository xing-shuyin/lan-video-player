#!/usr/bin/env node
// njav 直链本地代理：给 surrit.m3u8 加上 Referer: https://njavtv.com/ 才能播
// 浏览器里改不了 Referer，Node fetch 又会被 CF 按 TLS 指纹拦，所以这里统一用系统 curl 去源站取，浏览器只跟本代理说话。
//
//   node scripts/njav-proxy.mjs --port 8787
//   浏览器打开 http://127.0.0.1:8787/play?code=pbd-530  -> 自动跳到可播的 proxied master
//   或已有 master：http://127.0.0.1:8787/hls?url=https%3A%2F%2Fsurrit.com%2Fxxx%2Fplaylist.m3u8
//
// 只允许代理 surrit.com，避免变成开放代理。

import http from 'node:http';
import { execFile } from 'node:child_process';

const UA = 'Mozilla/5.0 Windows NT 10.0 Win64 x64 AppleWebKit/537.36 Chrome/126 Safari/537.36';
const REFERER = 'https://njavtv.com/';
const ALLOWED = /^https:\/\/surrit\.com\//;

function curlBuffer(url) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-L', '-s', '--compressed', '--max-time', '60',
      '-A', UA, '-H', `Referer: ${REFERER}`, '-H', 'Origin: https://njavtv.com',
      url, '--output', '-', // stdout 输出二进制
    ], { maxBuffer: 100 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

function rewriteM3U8(text, masterUrl, port) {
  const base = masterUrl.slice(0, masterUrl.lastIndexOf('/') + 1);
  return text.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    const abs = t.startsWith('http') ? t : base + t;
    if (!ALLOWED.test(abs)) return line;
    return `/hls?url=${encodeURIComponent(abs)}`;
  }).join('\n');
}

function getPort() {
  const i = process.argv.indexOf('--port');
  if (i >= 0 && process.argv[i + 1]) {
    const p = parseInt(process.argv[i + 1], 10);
    if (p > 0 && p < 65536) return p;
  }
  return 18787;
}
const port = getPort();

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.pathname === '/hls') {
      const target = u.searchParams.get('url') || '';
      if (!ALLOWED.test(target)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('只允许代理 surrit.com');
        return;
      }
      const buf = await curlBuffer(target);
      const head = buf.slice(0, 400).toString('utf8');
      if (head.includes('#EXTM3U')) {
        const text = buf.toString('utf8');
        const out = rewriteM3U8(text, target, port);
        res.writeHead(200, {
          'content-type': 'application/vnd.apple.mpegurl',
          'access-control-allow-origin': '*',
          'cache-control': 'no-cache',
        });
        res.end(out);
      } else {
        // ts 分片（虽然扩展名是 .jpeg，实际是 mpeg-ts）
        res.writeHead(200, {
          'content-type': 'video/mp2t',
          'access-control-allow-origin': '*',
          'cache-control': 'max-age=31536000',
        });
        res.end(buf);
      }
      return;
    }
    if (u.pathname === '/play') {
      const code = (u.searchParams.get('code') || '').trim().toLowerCase();
      if (!code) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('用法 /play?code=pbd-530');
        return;
      }
      const { resolveVideo } = await import('./njav-crawler.mjs');
      const v = await resolveVideo(`https://njavtv.com/cn/${code}`);
      const proxied = `/hls?url=${encodeURIComponent(v.master)}`;
      // 直接 302 到 proxied master，方便粘到播放器；同时输出 JSON 方便调试
      if (u.searchParams.get('format') === 'json') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ ...v, proxied: `http://127.0.0.1:${port}${proxied}`, masterText: undefined }, null, 2));
      } else {
        res.writeHead(302, { location: proxied });
        res.end();
      }
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<h3>njav 代理跑起来了</h3>
      <p>试试：<a href="/play?code=pbd-530&format=json">/play?code=pbd-530&format=json</a></p>
      <p>拿到 proxied 后，用 hls.js / vlc / 你这个局域网播放器打开 <code>http://127.0.0.1:${port}/hls?url=...</code> 即可，不用再带 Referer。</p>`);
  } catch (e) {
    res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('代理失败: ' + (e.message || e));
  }
});

server.listen(port, () => console.log(`njav-proxy: http://127.0.0.1:${port}/  (Referer 已伪装为 ${REFERER})`));
