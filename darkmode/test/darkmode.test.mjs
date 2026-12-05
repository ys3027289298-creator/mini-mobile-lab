
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, assetFor, allowInvert, contrast } from '../src/darkmode.mjs';

test('自动跟随系统深色', () => {
  assert.equal(resolve('auto', true), 'dark');
});
test('自动跟随系统浅色', () => {
  assert.equal(resolve('auto', false), 'light');
});
test('强制深色', () => {
  assert.equal(resolve('dark', false), 'dark');
});
test('非法设置按浅色', () => {
  assert.equal(resolve('x', true), 'light');
});
test('浅色下用浅色资源', () => {
  assert.ok(assetFor('icon', 'light').src.includes('light'));
});
test('深色下图标可重着色', () => {
  assert.equal(assetFor('icon', 'dark').recolor, true);
});
test('深色下照片不重着色', () => {
  assert.equal(assetFor('photo', 'dark').recolor, false);
});
test('纯灰可反色', () => {
  assert.equal(allowInvert(['#000000', '#ffffff']), true);
});
test('带彩色不可反色', () => {
  assert.equal(allowInvert(['#ff6600']), false);
});
test('空列表不可反色', () => {
  assert.equal(allowInvert([]), false);
});
test('黑白对比度接近 21', () => {
  assert.ok(Math.abs(contrast('#000000', '#ffffff') - 21) < 0.1);
});
test('同色对比度为 1', () => {
  assert.ok(Math.abs(contrast('#888888', '#888888') - 1) < 1e-9);
});
test('非法色值返回 -1', () => {
  assert.equal(contrast('red', '#fff'), -1);
});
