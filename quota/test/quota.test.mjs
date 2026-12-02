
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuota } from '../src/quota.mjs';

test('初始可用', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  assert.equal(q.canWrite('img', 100).ok, true);
});
test('预留空间不可用', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0.5 });
  assert.equal(q.canWrite('img', 600).reason, 'global_full');
});
test('分类上限生效', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  q.setCap('img', 100);
  assert.equal(q.canWrite('img', 150).reason, 'category_full');
});
test('写入后统计变', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  q.write('img', 100);
  assert.equal(q.stats.used, 100);
});
test('超额写入被拒', () => {
  const q = createQuota({ totalBytes: 100, reserve: 0 });
  q.write('a', 80);
  assert.equal(q.write('b', 50).ok, false);
});
test('释放空间', () => {
  const q = createQuota({ totalBytes: 100, reserve: 0 });
  q.write('a', 50);
  q.release('a', 50);
  assert.equal(q.stats.used, 0);
});
test('释放不返回负数', () => {
  const q = createQuota({ totalBytes: 100, reserve: 0 });
  q.release('a', 50);
  assert.equal(q.stats.used, 0);
});
test('回收从最大占用开始', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  q.write('a', 100); q.write('b', 300); q.write('c', 200);
  const r = q.reclaim(250, { keepTop: 0 });
  assert.equal(r.enough, true);
  assert.equal(r.cleared[0], 'b');
});
test('保留最大占用不清', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  q.write('a', 100); q.write('b', 300);
  const r = q.reclaim(50, { keepTop: 1 });
  assert.ok(!r.cleared.includes('b'));
});
test('回收不足时标记不够', () => {
  const q = createQuota({ totalBytes: 1000, reserve: 0 });
  q.write('a', 100);
  assert.equal(q.reclaim(500, { keepTop: 0 }).enough, false);
});
