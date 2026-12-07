
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameDevice, transition, profile, onClose } from '../src/screenmirror.mjs';

test('同设备判定', () => {
  assert.equal(sameDevice({ id: 1, kind: 'tv' }, { id: 1, kind: 'tv' }), true);
});
test('不同类型不是同一设备', () => {
  assert.equal(sameDevice({ id: 1, kind: 'tv' }, { id: 1, kind: 'box' }), false);
});
test('搜索到连接合法', () => {
  assert.equal(transition('searching', 'connecting').ok, true);
});
test('空闲直接连接不合法', () => {
  assert.equal(transition('idle', 'connected').ok, false);
});
test('连接失败回空闲', () => {
  assert.equal(transition('connecting', 'idle').ok, true);
});
test('高带宽选 1080p', () => {
  assert.equal(profile(20).name, '1080p');
});
test('低带宽选 480p', () => {
  assert.equal(profile(2).name, '480p');
});
test('极低带宽只传音频', () => {
  assert.equal(profile(0.1).name, 'audio_only');
});
test('主动断开要通知', () => {
  assert.equal(onClose('user').notify, true);
});
test('被动断开要重连', () => {
  assert.equal(onClose('network').reconnect, true);
});
