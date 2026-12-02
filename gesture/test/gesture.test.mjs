
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecognizer, pinchScale } from '../src/gesture.mjs';

test('短按位移小是点击', () => {
  const g = createRecognizer();
  g.down(10, 10, 0);
  assert.equal(g.up(12, 11, 100).type, 'tap');
});
test('长按后抬起不算点击', () => {
  const g = createRecognizer();
  g.down(10, 10, 0);
  assert.equal(g.up(10, 10, 300).type, 'none');
});
test('水平滑动识别方向', () => {
  const g = createRecognizer();
  g.down(0, 0, 0);
  const r = g.up(100, 5, 100);
  assert.equal(r.type, 'swipe');
  assert.equal(r.dir, 'right');
});
test('垂直滑动识别方向', () => {
  const g = createRecognizer();
  g.down(0, 0, 0);
  assert.equal(g.up(5, 100, 100).dir, 'down');
});
test('位移不足不算滑动', () => {
  const g = createRecognizer();
  g.down(0, 0, 0);
  assert.equal(g.up(10, 10, 100).type, 'none');
});
test('长按判定', () => {
  const g = createRecognizer({ longPressMs: 500 });
  g.down(0, 0, 0);
  assert.equal(g.checkLongPress(400), false);
  assert.equal(g.checkLongPress(600), true);
});
test('未按下时长按为 false', () => {
  assert.equal(createRecognizer().checkLongPress(1000), false);
});
test('抬起后状态清空', () => {
  const g = createRecognizer();
  g.down(0, 0, 0);
  g.up(0, 0, 10);
  assert.equal(g.checkLongPress(1000), false);
});
test('cancel 丢弃当前手势', () => {
  const g = createRecognizer();
  g.down(0, 0, 0);
  g.cancel();
  assert.equal(g.up(0, 0, 10).type, 'none');
});

test('放大倍率', () => {
  const s = pinchScale([{ x: 0, y: 0 }, { x: 10, y: 0 }], [{ x: 0, y: 0 }, { x: 20, y: 0 }]);
  assert.equal(s, 2);
});
test('缩小倍率', () => {
  const s = pinchScale([{ x: 0, y: 0 }, { x: 20, y: 0 }], [{ x: 0, y: 0 }, { x: 10, y: 0 }]);
  assert.equal(s, 0.5);
});
test('倍率有上限', () => {
  const s = pinchScale([{ x: 0, y: 0 }, { x: 1, y: 0 }], [{ x: 0, y: 0 }, { x: 100, y: 0 }]);
  assert.equal(s, 3);
});
test('零距离返回 1', () => {
  const s = pinchScale([{ x: 0, y: 0 }, { x: 0, y: 0 }], [{ x: 0, y: 0 }, { x: 10, y: 0 }]);
  assert.equal(s, 1);
});
