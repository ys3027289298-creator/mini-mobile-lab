
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, sessionState, readChunk, dedupe } from '../src/nfc.mjs';

test('NDEF 识别为标签', () => {
  assert.equal(classify('ndef'), 'tag');
});
test('ISO-DEP 识别为卡', () => {
  assert.equal(classify('iso-dep'), 'card');
});
test('FeliCa 识别为交通卡', () => {
  assert.equal(classify('felica'), 'transit');
});
test('多技术数组取第一个命中', () => {
  assert.equal(classify(['other', 'ndef']), 'tag');
});
test('未知技术', () => {
  assert.equal(classify('x'), 'unknown');
});
test('无会话', () => {
  assert.equal(sessionState(null, 0), 'none');
});
test('会话打开中', () => {
  assert.equal(sessionState({ openedAt: 0 }, 1000), 'open');
});
test('超时失效', () => {
  assert.equal(sessionState({ openedAt: 0 }, 6000), 'expired');
});
test('已关闭', () => {
  assert.equal(sessionState({ openedAt: 0, closedAt: 5 }, 100), 'closed');
});
test('首段读取', () => {
  assert.equal(readChunk(100, 0, 30).data, 30);
});
test('末段不足一块', () => {
  assert.equal(readChunk(100, 90, 30).data, 10);
});
test('读完标记 done', () => {
  assert.equal(readChunk(100, 90, 30).done, true);
});
test('越界读完', () => {
  assert.equal(readChunk(100, 200, 30).done, true);
});
test('短时间内重复读被跳过', () => {
  assert.equal(dedupe(0, 100).skip, true);
});
test('超过窗口可再读', () => {
  assert.equal(dedupe(0, 600).skip, false);
});
test('首次读不跳过', () => {
  assert.equal(dedupe(null, 0).skip, false);
});
