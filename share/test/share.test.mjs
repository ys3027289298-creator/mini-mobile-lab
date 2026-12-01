
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShare } from '../src/share.mjs';

const targets = [
  { id: 'chat', supportsImage: true, supportsText: true },
  { id: 'sms', supportsImage: false, supportsText: true },
  { id: 'copy', supportsImage: false, supportsText: true },
];

test('纯文本可有全部目标', () => {
  const r = createShare().targetsFor({ hasImage: false }, targets);
  assert.equal(r.length, 3);
});
test('带图片只剩支持图片的', () => {
  const r = createShare().targetsFor({ hasImage: true }, targets);
  assert.deepEqual(r.map((t) => t.id), ['chat']);
});
test('内容为空被拒', () => {
  assert.deepEqual(createShare().validate({}).issues, ['empty']);
});
test('图片过大被拒', () => {
  const r = createShare().validate({ imageBytes: 6 * 1024 * 1024, images: 1 });
  assert.ok(r.issues.includes('image_too_large'));
});
test('图片过多被拒', () => {
  assert.ok(createShare().validate({ images: 10 }).issues.includes('too_many_images'));
});
test('合法内容通过', () => {
  assert.equal(createShare().validate({ images: 1, text: 'hi' }).ok, true);
});
test('分享成功', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => 'done');
  assert.equal(r.value, 'done');
});
test('用户取消单独标记', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => {
    const e = new Error('cancel'); e.code = 'USER_CANCELLED'; throw e;
  });
  assert.equal(r.reason, 'cancelled');
});
test('错误与取消分开', async () => {
  const r = await createShare().share('chat', { text: 'x' }, async () => { throw new Error('boom'); });
  assert.equal(r.reason, 'error');
});
test('非法内容不调用 run', async () => {
  let called = 0;
  await createShare().share('chat', {}, async () => { called++; });
  assert.equal(called, 0);
});
