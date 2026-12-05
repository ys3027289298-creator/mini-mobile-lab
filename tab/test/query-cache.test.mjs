
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheKey, parseCacheKey, createQueryCache, createRequestDeduper } from '../src/query-cache.mjs';

test('键由接口与参数序列化组成', () => {
  assert.equal(cacheKey('/api/list', { page: 2 }), '/api/list?{"page":2}');
});

test('参数键顺序不影响键', () => {
  assert.equal(cacheKey('/api/list', { sort: 'new', page: 2 }), cacheKey('/api/list', { page: 2, sort: 'new' }));
});

test('接口不同则键不同', () => {
  assert.notEqual(cacheKey('/api/list', { page: 2 }), cacheKey('/api/detail', { page: 2 }));
});

test('键里不含页面实例标识', () => {
  const k = cacheKey('/api/list', { tab: 7, filters: { status: 'all' } });
  assert.ok(!k.includes('page-instance'));
  assert.deepEqual(Object.keys(parseCacheKey(k)), ['endpoint', 'params']);
});

test('页面实例重建后缓存仍命中', async () => {
  const cache = createQueryCache({ capacity: 10 });
  let calls = 0;
  const fetcher = async () => { calls += 1; return { page: 1, items: [1, 2] }; };
  const first = await cache.get('/api/list', { page: 1 }, fetcher);
  assert.equal(first.fromCache, false);
  // 新页面实例：页面 id 不在键里，同一个查询直接命中
  const second = await cache.get('/api/list', { page: 1 }, fetcher);
  assert.equal(second.fromCache, true);
  assert.deepEqual(second.value, { page: 1, items: [1, 2] });
  assert.equal(calls, 1);
});

test('参数顺序不同但内容相同的查询命中同一份缓存', async () => {
  const cache = createQueryCache({ capacity: 10 });
  let calls = 0;
  await cache.get('/api/list', { sort: 'new', page: 2 }, async () => { calls += 1; return 'x'; });
  await cache.get('/api/list', { page: 2, sort: 'new' }, async () => { calls += 1; return 'y'; });
  assert.equal(calls, 1);
});

test('不同参数不串缓存', async () => {
  const cache = createQueryCache({ capacity: 10 });
  cache.set('/api/list', { page: 1 }, 'one');
  cache.set('/api/list', { page: 2 }, 'two');
  assert.equal(cache.peek('/api/list', { page: 1 }), 'one');
  assert.equal(cache.peek('/api/list', { page: 2 }), 'two');
});

test('并发同 key 请求合流，只打一次网络', async () => {
  const deduper = createRequestDeduper();
  let calls = 0;
  const factory = async () => { calls += 1; return 'v'; };
  const [a, b] = await Promise.all([
    deduper.run('k', factory),
    deduper.run('k', factory),
  ]);
  assert.equal(calls, 1);
  assert.equal(a, b);
});

test('缓存里同一个 key 在飞时复用 promise', async () => {
  const cache = createQueryCache({ capacity: 10 });
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const fetcher = async () => { calls += 1; await gate; return 'v'; };
  const p1 = cache.get('/api/list', { page: 1 }, fetcher);
  const p2 = cache.get('/api/list', { page: 1 }, fetcher);
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(a.value, 'v');
  assert.equal(b.value, 'v');
  assert.equal(a.shared || b.shared, true);
});

test('失败不写入缓存，下一次会重试', async () => {
  const cache = createQueryCache({ capacity: 10 });
  let calls = 0;
  const bad = await cache.get('/api/list', { page: 1 }, async () => { calls += 1; throw new Error('net'); });
  assert.equal(bad.ok, false);
  const good = await cache.get('/api/list', { page: 1 }, async () => { calls += 1; return 'v'; });
  assert.equal(good.ok, true);
  assert.equal(calls, 2);
});

test('TTL 过期后重新请求', async () => {
  let t = 0;
  const cache = createQueryCache({ capacity: 10, ttlMs: 100, now: () => t });
  let calls = 0;
  await cache.get('/api/list', {}, async () => { calls += 1; return 'v'; });
  t = 200;
  await cache.get('/api/list', {}, async () => { calls += 1; return 'v2'; });
  assert.equal(calls, 2);
});

test('容量上限：淘汰最久未用', () => {
  const cache = createQueryCache({ capacity: 2 });
  cache.set('/api/list', { p: 1 }, 'a');
  cache.set('/api/list', { p: 2 }, 'b');
  cache.set('/api/list', { p: 3 }, 'c');
  assert.equal(cache.size, 2);
  assert.equal(cache.peek('/api/list', { p: 1 }), undefined);
  assert.equal(cache.peek('/api/list', { p: 3 }), 'c');
});

test('访问刷新 LRU 顺序', () => {
  const cache = createQueryCache({ capacity: 2 });
  cache.set('/api/list', { p: 1 }, 'a');
  cache.set('/api/list', { p: 2 }, 'b');
  cache.peek('/api/list', { p: 1 });
  cache.set('/api/list', { p: 3 }, 'c');
  assert.equal(cache.peek('/api/list', { p: 1 }), 'a');
  assert.equal(cache.peek('/api/list', { p: 2 }), undefined);
});

test('统计命中与未命中', async () => {
  const cache = createQueryCache({ capacity: 10 });
  await cache.get('/api/list', {}, async () => 'v');
  await cache.get('/api/list', {}, async () => 'v');
  assert.deepEqual(cache.stats, { size: 1, hits: 1, misses: 1, inflight: 0 });
});
