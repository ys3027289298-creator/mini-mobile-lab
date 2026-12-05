
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, route, fallback, createDeduper } from '../src/deeplink.mjs';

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
