
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavStack } from '../src/nav.mjs';

test('初始在根', () => {
  assert.equal(createNavStack().depth, 1);
});
test('入栈增加深度', () => {
  const n = createNavStack();
  assert.equal(n.push('/a').depth, 2);
});
test('重复跳同一页被拒', () => {
  const n = createNavStack();
  n.push('/a');
  assert.equal(n.push('/a').reason, 'same_route');
});
test('replace 不增加深度', () => {
  const n = createNavStack();
  n.replace('/login');
  assert.equal(n.depth, 1);
});
test('返回上一页', () => {
  const n = createNavStack();
  n.push('/a');
  assert.equal(n.back().current.route, '/');
});
test('根不能再返回', () => {
  assert.equal(createNavStack().back().reason, 'at_root');
});
test('回退到指定页', () => {
  const n = createNavStack();
  n.push('/a'); n.push('/b'); n.push('/c');
  assert.equal(n.popTo('/a').current.route, '/a');
  assert.equal(n.depth, 2);
});
test('回退到不存在的页报错', () => {
  assert.equal(createNavStack().popTo('/x').reason, 'not_found');
});
test('快照与恢复', () => {
  const n = createNavStack();
  n.push('/a'); n.push('/b');
  const snap = n.snapshot();
  const m = createNavStack();
  m.restore(snap);
  assert.equal(m.depth, 3);
  assert.equal(m.current.route, '/b');
});
test('空快照被拒', () => {
  assert.equal(createNavStack().restore([]).reason, 'bad_snapshot');
});
