// 字幕：SRT→VTT 与时间轴平移。转码起点偏移、剪辑片段时间映射都依赖这两个函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { srtToVtt, shiftVtt, formatVttTime, decodeText } from '../server/subtitles.mjs';

test('srtToVtt 处理 BOM、CRLF、逗号毫秒与缺少序号的块', () => {
  const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n第一行\r\n第二行\r\n\r\n00:00:04,000 --> 00:00:05,250\r\n<i>斜体</i>\r\n';
  const vtt = srtToVtt(srt);
  assert.match(vtt, /^WEBVTT\n\n/);
  assert.match(vtt, /00:00:01\.500 --> 00:00:03\.000/);
  assert.match(vtt, /第一行\n第二行/);
  assert.match(vtt, /<i>斜体<\/i>/);
});

test('srtToVtt 丢弃没有时间轴的块', () => {
  const vtt = srtToVtt('随便一段没有时间轴的文字\n\n');
  assert.equal(vtt.trim(), 'WEBVTT');
});

test('shiftVtt 正向延后整条时间轴', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA\n';
  assert.match(shiftVtt(vtt, 2), /00:00:03\.000 --> 00:00:04\.000/);
});

test('shiftVtt 负向偏移时丢掉整条已经播完的 cue', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA\n\n00:00:10.000 --> 00:00:12.000\nB\n';
  const out = shiftVtt(vtt, -5);
  assert.ok(!out.includes('\nA\n'), '早于窗口的 cue 应被删除');
  assert.match(out, /00:00:05\.000 --> 00:00:07\.000/);
  assert.match(out, /\nB\n/);
});

test('shiftVtt 不把负时间写成负数', () => {
  const vtt = 'WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nA\n';
  assert.match(shiftVtt(vtt, -1), /00:00:00\.000 --> 00:00:01\.000/);
});

test('formatVttTime 进位正确', () => {
  assert.equal(formatVttTime(0), '00:00:00.000');
  assert.equal(formatVttTime(3661.234), '01:01:01.234');
  assert.equal(formatVttTime(-1), '00:00:00.000');
});

test('decodeText 依次尝试 UTF-8 / UTF-16', () => {
  assert.equal(decodeText(Buffer.from('\uFEFF你好', 'utf8')), '你好');
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')]);
  assert.equal(decodeText(utf16), '你好');
});
