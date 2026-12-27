// 时间点标签：标签字典 + 时间点标记的增删改、落盘、随条目迁移 / 删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { Tags, TagsError } from '../server/tags.mjs';

async function fresh() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wp-tags-'));
  const tags = new Tags({ dataDir: dir });
  await tags.load();
  return { dir, tags };
}

test('标签名忽略大小写唯一，改名 / 改色生效', async () => {
  const { tags } = await fresh();
  const { tag } = tags.addTag({ name: '  高能  ' });
  assert.equal(tag.name, '高能');
  assert.match(tag.color, /^#[0-9a-f]{6}$/);
  assert.throws(() => tags.addTag({ name: '高能' }), TagsError);
  assert.throws(() => tags.addTag({ name: '' }), TagsError);

  const other = tags.addTag({ name: '教程' }).tag;
  assert.throws(() => tags.updateTag(other.id, { name: '高能' }), TagsError);
  const renamed = tags.updateTag(other.id, { name: '讲解', color: '#FF0000' });
  assert.equal(renamed.tag.name, '讲解');
  assert.equal(renamed.tag.color, '#ff0000');
  assert.throws(() => tags.updateTag(other.id, { color: 'red' }), TagsError);
  assert.throws(() => tags.updateTag('tg_missing', { name: 'x' }), TagsError);
});

test('打标记：按名字自动建标签、时间校验、超出片长被拒', async () => {
  const { tags } = await fresh();
  const first = tags.addMark({ itemId: 'item_a', name: '精彩', time: 12.345, duration: 600 });
  assert.equal(first.mark.time, 12.35);
  assert.equal(first.tag.name, '精彩');

  // 同名复用同一个标签，不会重复建
  const second = tags.addMark({ itemId: 'item_a', name: '精彩', time: 30 });
  assert.equal(second.mark.tagId, first.tag.id);
  assert.equal(tags.listTags().length, 1);

  // 已有 tagId 直接用
  const third = tags.addMark({ itemId: 'item_b', tagId: first.tag.id, time: 5, note: ' 记住这里 ' });
  assert.equal(third.mark.tagId, first.tag.id);
  assert.equal(third.mark.note, '记住这里');

  assert.throws(() => tags.addMark({ itemId: 'item_a', name: '精彩', time: -1 }), TagsError);
  assert.throws(() => tags.addMark({ itemId: 'item_a', name: '精彩', time: 'abc' }), TagsError);
  assert.throws(() => tags.addMark({ itemId: 'item_a', name: '精彩', time: 700, duration: 600 }), TagsError);
  assert.throws(() => tags.addMark({ itemId: '', name: '精彩', time: 1 }), TagsError);
  assert.throws(() => tags.addMark({ itemId: 'item_a', tagId: 'tg_missing', time: 1 }), TagsError);
});

test('标记按时间排序；改 / 删标记与改标签', async () => {
  const { tags } = await fresh();
  const { tag } = tags.addTag({ name: '重点' });
  const late = tags.addMark({ itemId: 'item_a', tagId: tag.id, time: 90 }).mark;
  const early = tags.addMark({ itemId: 'item_a', tagId: tag.id, time: 10 }).mark;
  tags.addMark({ itemId: 'item_b', tagId: tag.id, time: 1 });

  assert.deepEqual(
    tags.marksFor('item_a').map((m) => m.time),
    [10, 90],
  );

  const moved = tags.updateMark(late.id, { time: 3, note: '开场' }).mark;
  assert.equal(moved.time, 3);
  assert.equal(moved.note, '开场');
  assert.deepEqual(
    tags.marksFor('item_a').map((m) => m.id),
    [late.id, early.id],
  );

  const counts = tags.snapshot().counts;
  assert.equal(counts[tag.id], 3);

  tags.removeMark(early.id);
  assert.throws(() => tags.removeMark(early.id), TagsError);
  assert.equal(tags.marksFor('item_a').length, 1);
});

test('删标签连带删掉它的标记，别的标签不受影响', async () => {
  const { tags } = await fresh();
  const keep = tags.addTag({ name: '保留' }).tag;
  const drop = tags.addTag({ name: '删掉' }).tag;
  tags.addMark({ itemId: 'item_a', tagId: drop.id, time: 1 });
  tags.addMark({ itemId: 'item_a', tagId: drop.id, time: 2 });
  tags.addMark({ itemId: 'item_a', tagId: keep.id, time: 3 });

  const result = tags.removeTag(drop.id);
  assert.equal(result.removedMarks, 2);
  assert.deepEqual(
    tags.listTags().map((t) => t.id),
    [keep.id],
  );
  assert.equal(tags.marksFor('item_a').length, 1);
  assert.throws(() => tags.removeTag(drop.id), TagsError);
});

test('条目改名 / 删除时标记跟着走', async () => {
  const { tags } = await fresh();
  const { tag } = tags.addTag({ name: '位置' });
  tags.addMark({ itemId: 'old', tagId: tag.id, time: 4 });
  tags.addMark({ itemId: 'old', tagId: tag.id, time: 8 });
  tags.addMark({ itemId: 'other', tagId: tag.id, time: 1 });

  assert.equal(tags.remapItem('old', 'new'), 2);
  assert.equal(tags.marksFor('old').length, 0);
  assert.deepEqual(
    tags.marksFor('new').map((m) => m.time),
    [4, 8],
  );

  assert.equal(tags.dropItem('new'), 2);
  assert.equal(tags.marksFor('new').length, 0);
  assert.equal(tags.marksFor('other').length, 1);
  assert.equal(tags.dropItem('new'), 0);
});

test('落盘后重新加载保持一致；坏数据被丢弃不炸', async () => {
  const { dir, tags } = await fresh();
  const { tag } = tags.addTag({ name: '好片' });
  const mark = tags.addMark({ itemId: 'item_a', tagId: tag.id, time: 42, note: '重看' }).mark;
  await tags.flush();

  const again = new Tags({ dataDir: dir });
  await again.load();
  assert.deepEqual(again.listTags().map((t) => t.name), ['好片']);
  assert.deepEqual(again.marksFor('item_a'), [mark]);

  // 指向不存在标签的标记、缺字段的标签都被丢掉
  await fsp.writeFile(
    path.join(dir, 'tags.json'),
    JSON.stringify({
      _v: 1,
      tags: [{ id: 'tg_ok', name: '存活' }, { id: '', name: '坏' }, null],
      marks: [
        { id: 'mk_ok', itemId: 'item_a', tagId: 'tg_ok', time: 1 },
        { id: 'mk_orphan', itemId: 'item_a', tagId: 'tg_gone', time: 2 },
        { id: 'mk_bad', itemId: 'item_a', tagId: 'tg_ok', time: Number.NaN },
      ],
    }),
  );
  const repaired = new Tags({ dataDir: dir });
  await repaired.load();
  assert.deepEqual(repaired.listTags().map((t) => t.id), ['tg_ok']);
  assert.deepEqual(repaired.marksFor('item_a').map((m) => m.id), ['mk_ok']);

  // 文件损坏时当作空库
  await fsp.writeFile(path.join(dir, 'tags.json'), '{oops');
  const broken = new Tags({ dataDir: dir });
  await broken.load();
  assert.deepEqual(broken.snapshot(), { tags: [], marks: [], counts: {} });
});
