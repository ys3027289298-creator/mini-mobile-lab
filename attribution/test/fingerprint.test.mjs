import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModel, normalizeOsVersion, normalizeScreen, normalizeIpSegment,
  normalizeFingerprint, fingerprintKey, fnv1a32, fingerprintCollisionStats,
} from '../src/fingerprint.mjs';

test('机型规范化：小写去空白但保留型号标点', () => {
  assert.equal(normalizeModel('  Xiaomi 2304FPN6DG '), 'xiaomi2304fpn6dg');
  assert.equal(normalizeModel('iPhone15,2'), 'iphone15,2');
  assert.equal(normalizeModel(null), 'unknown');
});

test('系统版本规范化为 族/主.次', () => {
  assert.equal(normalizeOsVersion('Android', '14.2.1'), 'android/14.2');
  assert.equal(normalizeOsVersion('ios', '17.5'), 'ios/17.5');
  assert.equal(normalizeOsVersion('android', '14'), 'android/14.0');
  assert.equal(normalizeOsVersion('weird', 'x'), 'weird/0.0');
});

test('屏幕规范化为物理分辨率', () => {
  assert.equal(normalizeScreen(1179.4, 2556.6), '1179x2557');
  assert.equal(normalizeScreen('1080', '2400'), '1080x2400');
});

test('IP 段：/24 取前三段，/16 取前两段，非法归 unknown', () => {
  assert.equal(normalizeIpSegment('112.97.42.137', 24), '112.97.42.0');
  assert.equal(normalizeIpSegment('112.97.118.9', 16), '112.97.0.0');
  assert.equal(normalizeIpSegment('not-an-ip', 24), 'unknown');
  assert.equal(normalizeIpSegment('1.2.3.999', 24), 'unknown');
});

test('normalizeFingerprint 兼容摊平与原始两种输入', () => {
  const a = normalizeFingerprint({
    model: 'iPhone14,5', os: 'ios', osVersion: '17.5.1',
    screenWidth: 1170, screenHeight: 2532, ip: '112.97.42.101',
  });
  assert.deepEqual(a, {
    model: 'iphone14,5',
    osVersion: 'ios/17.5',
    screen: '1170x2532',
    ipSegment: '112.97.42.0',
  });
  const b = normalizeFingerprint({
    model: 'M2010J19SC', osVersion: 'android/13.0', screen: '1080x2340', ipSegment: '36.112.24.0',
  });
  assert.equal(b.osVersion, 'android/13.0');
  assert.equal(b.ipSegment, '36.112.24.0');
});

test('同一设备的指纹键跨输入形态稳定，不同字段不同键', () => {
  const fp1 = { model: 'SM-A546B', os: 'android', osVersion: '14', screenWidth: 1080, screenHeight: 2340, ip: '183.232.96.7' };
  const fp2 = { model: 'sm-a546b', os: 'ANDROID', osVersion: '14.0.1', screenWidth: 1080.0, screenHeight: 2340, ip: '183.232.96.200' };
  assert.equal(fingerprintKey(fp1), fingerprintKey(fp2));
  const otherModel = { ...fp1, model: 'SM-S918B' };
  assert.notEqual(fingerprintKey(fp1), fingerprintKey(otherModel));
  const otherIp = { ...fp1, ip: '183.232.201.7' };
  assert.notEqual(fingerprintKey(fp1), fingerprintKey(otherIp));
});

test('/16 粒度下同 /16 不同 /24 聚成同键，/24 不聚', () => {
  const a = { model: 'X', os: 'android', osVersion: '14', screenWidth: 100, screenHeight: 200, ip: '112.97.42.1' };
  const b = { ...a, ip: '112.97.118.2' };
  assert.notEqual(fingerprintKey(a, { ipPrefix: 24 }), fingerprintKey(b, { ipPrefix: 24 }));
  assert.equal(fingerprintKey(a, { ipPrefix: 16 }), fingerprintKey(b, { ipPrefix: 16 }));
});

test('FNV-1a 确定性且为 32 位正整数', () => {
  assert.equal(fnv1a32('fp|a'), fnv1a32('fp|a'));
  assert.notEqual(fnv1a32('a'), fnv1a32('b'));
  assert.ok(Number.isInteger(fnv1a32('x')) && fnv1a32('x') >= 0 && fnv1a32('x') <= 0xffffffff);
});

test('碰撞统计识别共享键簇', () => {
  const records = [
    { fpKey: 'k1' }, { fpKey: 'k1' }, { fpKey: 'k1' },
    { fpKey: 'k2' }, { fpKey: 'k3' },
  ];
  const s = fingerprintCollisionStats(records);
  assert.equal(s.distinctKeys, 3);
  assert.equal(s.maxKeySize, 3);
  assert.equal(s.totalRecords, 5);
  assert.ok(Math.abs(s.sharedKeyRecordFraction - 3 / 5) < 1e-9);
  assert.deepEqual(s.keySizeHistogram, { 3: 1, 1: 2 });
});
