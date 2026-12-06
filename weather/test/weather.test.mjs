
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheTtl, locate, convert, shouldNotify } from '../src/weather.mjs';

test('实时天气缓存短', () => {
  assert.equal(cacheTtl('now'), 600000);
});
test('日预报缓存长', () => {
  assert.equal(cacheTtl('daily'), 10800000);
});
test('未知类型用实时', () => {
  assert.equal(cacheTtl('x'), 600000);
});
test('定位精度够用 gps', () => {
  assert.equal(locate({ lat: 1, lng: 2, accuracy: 100 }).source, 'gps');
});
test('精度不够退回缓存', () => {
  assert.equal(locate({ lat: 1, lng: 2, accuracy: 99999 }, { lat: 3, lng: 4 }).source, 'cached');
});
test('缓存的要标 stale', () => {
  assert.equal(locate(null, { lat: 3, lng: 4 }).stale, true);
});
test('都没有返回 none', () => {
  assert.equal(locate(null, null).source, 'none');
});
test('摄氏转华氏', () => {
  assert.equal(convert(0, 'F'), 32);
});
test('摄氏原样', () => {
  assert.equal(convert(25, 'C'), 25);
});
test('橙色预警推送', () => {
  assert.equal(shouldNotify('orange').notify, true);
});
test('蓝色预警不推送', () => {
  assert.equal(shouldNotify('blue').notify, false);
});
