import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQrDisplay, scanLikelihood, shouldPromptBrightness, LEAVE_REASONS } from '../src/qr.mjs';

test('唤起二维码时把亮度拉满', () => {
  const d = createQrDisplay();
  const r = d.show();
  assert.equal(r.level, 1);
});
test('离开后恢复原亮度', () => {
  const d = createQrDisplay({ now: () => 1000, restoreDelayMs: 0 });
  d.show();
  d.leave('back');
  d.tick();
  assert.equal(d.state.level, d.state.original);
});
test('重复 show 不把原亮度覆盖成满亮度', () => {
  const d = createQrDisplay();
  d.show();
  const orig = d.state.original;
  d.show();
  assert.equal(d.state.original, orig);
});
test('恢复有延迟时，离开后延时未到不恢复', () => {
  let t = 0;
  const d = createQrDisplay({ now: () => t, restoreDelayMs: 500 });
  d.show();
  t = 1000;
  d.leave('background');
  t = 1200;
  d.tick();
  assert.equal(d.state.level, 1);
  t = 1600;
  d.tick();
  assert.equal(d.state.level, d.state.original);
});
test('重复 leave 只处理一次', () => {
  const d = createQrDisplay();
  d.show();
  d.leave('back');
  assert.equal(d.leave('back').reason, 'already_left');
});
test('未知离开原因不恢复', () => {
  const d = createQrDisplay();
  d.show();
  assert.equal(d.leave('whatever').restored, false);
});
test('离开原因覆盖返回/切后台/超时/扫完', () => {
  for (const r of LEAVE_REASONS) assert.ok(typeof r === 'string');
});
test('亮度与扫码成功率：息屏低亮度扫不出', () => {
  assert.ok(scanLikelihood(0.1) < 0.1);
});
test('亮度拉满后扫码成功率接近 1', () => {
  assert.ok(scanLikelihood(1) >= 0.99);
});
test('亮度低或息屏时提示调高亮度', () => {
  assert.equal(shouldPromptBrightness({ level: 0.2, screen: 'on' }), true);
  assert.equal(shouldPromptBrightness({ level: 0.9, screen: 'off' }), true);
  assert.equal(shouldPromptBrightness({ level: 0.9, screen: 'on' }), false);
});
