
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, bearing, smooth, declination, accuracy } from '../src/compass.mjs';

test('负角度归一到正', () => {
  assert.equal(normalize(-10), 350);
});
test('超过一圈取余', () => {
  assert.equal(normalize(370), 10);
});
test('零度是北', () => {
  assert.equal(bearing(0), 'N');
});
test('九十度是东', () => {
  assert.equal(bearing(90), 'E');
});
test('四十五度是东北', () => {
  assert.equal(bearing(45), 'NE');
});
test('接近三百六仍是北', () => {
  assert.equal(bearing(359), 'N');
});
test('平滑向目标靠近', () => {
  const r = smooth(0, 100, { alpha: 0.5 });
  assert.equal(r, 50);
});
test('跨零点走近路', () => {
  const r = smooth(350, 10, { alpha: 0.5 });
  assert.equal(r, 0);
});
test('不跨零点正常插值', () => {
  assert.equal(smooth(10, 20, { alpha: 1 }), 20);
});
test('偏角校正', () => {
  assert.equal(declination(10, 5), 15);
});
test('校正后归一到圈内', () => {
  assert.equal(declination(355, 10), 5);
});
test('高精度可用', () => {
  assert.equal(accuracy(3).ok, true);
});
test('弱精度给提示', () => {
  assert.equal(accuracy(2).warn, 'weak');
});
test('不可用要拒绝', () => {
  assert.equal(accuracy(0).reason, 'unavailable');
});
test('不可靠要拒绝', () => {
  assert.equal(accuracy(1).reason, 'unreliable');
});
