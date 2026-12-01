
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, route, fallback, createDeduper, whiteScreenBound, createPendingStore, createEntryGate } from '../src/deeplink.mjs';

test('解析 scheme 与 host', () => {
  const l = parse('myapp://open/a');
  assert.equal(l.scheme, 'myapp');
  assert.equal(l.host, 'open');
  assert.equal(l.path, '/a');
});
test('解析参数并解码', () => {
  const l = parse('myapp://open/a?id=1&name=%E5%BC%A0');
  assert.equal(l.params.id, '1');
  assert.equal(l.params.name, '张');
});
test('无参数', () => {
  assert.deepEqual(parse('myapp://open/a').params, {});
});
test('非法链接返回 null', () => {
  assert.equal(parse('not a link'), null);
});
test('无路径默认根', () => {
  assert.equal(parse('myapp://open').path, '/');
});

const table = [
  { name: 'detail', host: 'item', path: '/:id' },
  { name: 'home', host: 'open', path: '/' },
];
test('路径参数匹配', () => {
  const r = route(parse('myapp://item/42'), table);
  assert.equal(r.name, 'detail');
  assert.equal(r.params.id, '42');
});
test('host 不符不匹配', () => {
  assert.equal(route(parse('myapp://other/42'), table), null);
});
test('查询参数合并进结果', () => {
  const r = route(parse('myapp://item/42?from=push'), table);
  assert.equal(r.params.from, 'push');
});
test('无匹配返回 null', () => {
  assert.equal(route(parse('myapp://item/1/2'), table), null);
});

test('ios 兜底', () => {
  assert.equal(fallback('ios', { ios: 'https://apps.apple.com/x' }), 'https://apps.apple.com/x');
});
test('未知平台返回 null', () => {
  assert.equal(fallback('web', { ios: 'a', android: 'b' }), null);
});

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }
test('窗口内重复链接被拒', () => {
  const c = clock();
  const d = createDeduper({ windowMs: 100, now: c.now });
  assert.equal(d.accept('a'), true);
  c.tick(50);
  assert.equal(d.accept('a'), false);
});
test('窗口外放行', () => {
  const c = clock();
  const d = createDeduper({ windowMs: 100, now: c.now });
  d.accept('a'); c.tick(200);
  assert.equal(d.accept('a'), true);
});
test('不同链接互不影响', () => {
  const d = createDeduper();
  d.accept('a');
  assert.equal(d.accept('b'), true);
});
test('缺少商店时落落地页', () => {
  assert.equal(fallback('ios', { landing: 'https://example.com/app' }), 'https://example.com/app');
});
test('商店优先于落地页', () => {
  assert.equal(fallback('android', { android: 'store', landing: 'landing' }), 'store');
});
test('兜底与来源无关，重放结果一致', () => {
  const opts = { ios: 'store', landing: 'landing' };
  const a = fallback('ios', opts);
  const b = fallback('ios', opts);
  assert.equal(a, b);
  assert.equal(a, 'store');
});

test('白屏上界是请求与跳转之和', () => {
  assert.equal(whiteScreenBound({ requestMs: 1500, redirectMs: 300 }), 1800);
});
test('参数非法返回 -1', () => {
  assert.equal(whiteScreenBound({ requestMs: -1 }), -1);
});

test('暂存后按原始 URL 取回', () => {
  const c = clock();
  const s = createPendingStore({ ttlMs: 300000, now: c.now });
  s.save('myapp://item/42?from=share', 'detail:42');
  c.tick(1000);
  assert.equal(s.take('myapp://item/42?from=share').target, 'detail:42');
});
test('键是完整原始 URL，参数不同不串', () => {
  const s = createPendingStore();
  s.save('myapp://item/42?from=share', 'detail:42');
  assert.equal(s.take('myapp://item/42'), null);
});
test('过期取回为 null', () => {
  const c = clock();
  const s = createPendingStore({ ttlMs: 100, now: c.now });
  s.save('myapp://item/42', 'detail:42');
  c.tick(150);
  assert.equal(s.take('myapp://item/42'), null);
});
test('取回即消费，第二次为空', () => {
  const s = createPendingStore();
  s.save('u', 't');
  assert.equal(s.take('u').target, 't');
  assert.equal(s.take('u'), null);
});
test('prune 清掉过期项', () => {
  const c = clock();
  const s = createPendingStore({ ttlMs: 100, now: c.now });
  s.save('a', 1); s.save('b', 2);
  c.tick(150);
  s.save('c', 3);
  assert.equal(s.prune(), 1);
});

test('来源等于自身直接丢弃', () => {
  const g = createEntryGate({ self: 'myapp', windowMs: 800 });
  const r = g.accept({ url: 'myapp://share/1', landing: '/detail/1', source: 'myapp' });
  assert.deepEqual(r, { ok: false, reason: 'self' });
});
test('来源缺失时窗口内同链接同落地页被去重', () => {
  const c = clock();
  const g = createEntryGate({ self: 'myapp', windowMs: 800, now: c.now });
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/1' }).ok, true);
  c.tick(100);
  assert.deepEqual(g.accept({ url: 'myapp://share/1', landing: '/detail/1' }), { ok: false, reason: 'duplicate' });
});
test('短时间窗内两个不同深链都放行', () => {
  const c = clock();
  const g = createEntryGate({ self: 'myapp', windowMs: 800, now: c.now });
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/1' }).ok, true);
  c.tick(100);
  assert.equal(g.accept({ url: 'myapp://share/2', landing: '/detail/2' }).ok, true);
});
test('同链接不同落地页各算各的', () => {
  const c = clock();
  const g = createEntryGate({ self: 'myapp', windowMs: 800, now: c.now });
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/1' }).ok, true);
  c.tick(100);
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/2' }).ok, true);
});
test('窗口外同一目标再次放行', () => {
  const c = clock();
  const g = createEntryGate({ self: 'myapp', windowMs: 800, now: c.now });
  g.accept({ url: 'myapp://share/1', landing: '/detail/1' });
  c.tick(900);
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/1' }).ok, true);
});
test('来源是别的应用时不走去重', () => {
  const g = createEntryGate({ self: 'myapp', windowMs: 800 });
  g.accept({ url: 'myapp://share/1', landing: '/detail/1' });
  assert.equal(g.accept({ url: 'myapp://share/1', landing: '/detail/1', source: 'browser' }).ok, true);
});
