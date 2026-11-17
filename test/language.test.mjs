// 内嵌轨道命名：容器里的 title 优先，否则按 ISO 639 语言码兜底。
import test from 'node:test';
import assert from 'node:assert/strict';
import { languageLabel } from '../server/subtitles.mjs';

test('title 优先于语言码', () => {
  assert.deepEqual(languageLabel('chi', '简体中文'), { label: '简体中文', lang: 'zh' });
  assert.deepEqual(languageLabel('eng', 'Commentary'), { label: 'Commentary', lang: 'en' });
});

test('没有 title 时按语言码映射', () => {
  assert.deepEqual(languageLabel('chi', ''), { label: '中文', lang: 'zh' });
  assert.deepEqual(languageLabel('jpn', ''), { label: '日本語', lang: 'ja' });
  assert.deepEqual(languageLabel('ENG', ''), { label: 'English', lang: 'en' });
  // 三字母与两位码都要认
  assert.deepEqual(languageLabel('en', ''), { label: 'English', lang: 'en' });
  // 带地区的标签取主语言
  assert.deepEqual(languageLabel('pt-BR', ''), { label: 'Português', lang: 'pt' });
});

test('未知 / 未标注语言有可读兜底', () => {
  assert.deepEqual(languageLabel('und', ''), { label: '字幕', lang: '' });
  assert.deepEqual(languageLabel('', ''), { label: '字幕', lang: '' });
  assert.deepEqual(languageLabel('xyz', ''), { label: '字幕 (xyz)', lang: 'xyz' });
  // title 恰好等于语言码时不要重复显示
  assert.deepEqual(languageLabel('eng', 'eng'), { label: 'English', lang: 'en' });
});
