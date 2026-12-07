
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  refreshBeforeExpiry,
  locationScope,
  mergeWindowForEvolution,
  createAlertMerger,
  notifyCoverage,
  pipelineBlindSpot,
} from '../src/alert.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('拉取周期短于缓存有效期才安全', () => {
  // 周期 4 分钟、TTL 5 分钟，下一次拉取早于过期 1 分钟
  const r = refreshBeforeExpiry(0, 4 * 60000, 5 * 60000);
  assert.equal(r.safe, true);
  assert.equal(r.gapMs, 60000);
});
test('周期等于 TTL 时零余量，不算安全', () => {
  const r = refreshBeforeExpiry(0, 5 * 60000, 5 * 60000);
  assert.equal(r.safe, false);
  assert.equal(r.gapMs, 0);
});
test('周期长于 TTL 缓存先过期', () => {
  const r = refreshBeforeExpiry(0, 6 * 60000, 5 * 60000);
  assert.equal(r.safe, false);
  assert.equal(r.gapMs, -60000);
});

test('位置两小时内保持 gps 级', () => {
  const r = locationScope(0, 2 * 3600000);
  assert.equal(r.fresh, true);
  assert.equal(r.scope, 'gps');
});
test('超过两小时降到城市级', () => {
  const r = locationScope(0, 2 * 3600000 + 1);
  assert.equal(r.fresh, false);
  assert.equal(r.scope, 'city');
});
test('新鲜度输出年龄', () => {
  assert.equal(locationScope(1000, 5000).ageMs, 4000);
});

test('合并窗口取演变时长的一半', () => {
  assert.equal(mergeWindowForEvolution(30 * 60000), 15 * 60000);
});
test('演变时长非法返回 0', () => {
  assert.equal(mergeWindowForEvolution(0), 0);
});

test('窗口内同事件只保留最高级别', () => {
  const c = clock();
  const m = createAlertMerger({ windowMs: 60000, now: c.now });
  m.add({ id: '1', event: 'rain', level: 'yellow' });
  c.tick(1000);
  const r = m.add({ id: '2', event: 'rain', level: 'orange' });
  assert.equal(r.merged, true);
  assert.equal(r.kept, '2');
  assert.equal(m.size(), 1);
});
test('高级别先到不会被低级别覆盖', () => {
  const c = clock();
  const m = createAlertMerger({ windowMs: 60000, now: c.now });
  m.add({ id: '1', event: 'rain', level: 'red' });
  c.tick(1000);
  const r = m.add({ id: '2', event: 'rain', level: 'yellow' });
  assert.equal(r.kept, '1');
});
test('同级别保留先到的', () => {
  const c = clock();
  const m = createAlertMerger({ windowMs: 60000, now: c.now });
  m.add({ id: '1', event: 'rain', level: 'orange' });
  c.tick(1000);
  assert.equal(m.add({ id: '2', event: 'rain', level: 'orange' }).kept, '1');
});
test('窗口外按新事件分组', () => {
  const c = clock();
  const m = createAlertMerger({ windowMs: 60000, now: c.now });
  m.add({ id: '1', event: 'rain', level: 'yellow' });
  c.tick(60001);
  assert.equal(m.add({ id: '2', event: 'rain', level: 'orange' }).merged, false);
  assert.equal(m.size(), 2);
});
test('不同事件互不合并', () => {
  const m = createAlertMerger({ windowMs: 60000 });
  m.add({ id: '1', event: 'rain', level: 'orange' });
  m.add({ id: '2', event: 'wind', level: 'orange' });
  assert.equal(m.size(), 2);
});
test('drain 带合并计数并清空', () => {
  const c = clock();
  const m = createAlertMerger({ windowMs: 60000, now: c.now });
  m.add({ id: '1', event: 'rain', level: 'yellow' });
  m.add({ id: '2', event: 'rain', level: 'orange' });
  m.add({ id: '3', event: 'rain', level: 'red' });
  const out = m.drain();
  assert.equal(out.length, 1);
  assert.equal(out[0].level, 'red');
  assert.equal(out[0].mergedCount, 2);
  assert.equal(m.size(), 0);
});

test('通知覆盖率', () => {
  assert.equal(notifyCoverage(0, 100), 0);
  assert.equal(notifyCoverage(80, 100), 0.8);
});
test('零受影响返回 -1', () => {
  assert.equal(notifyCoverage(0, 0), -1);
});

test('链路全绿但零通知就是盲区', () => {
  const r = pipelineBlindSpot({ cacheHitRate: 0.997, apiSuccessRate: 1, coverage: 0 });
  assert.equal(r.blind, true);
  assert.equal(r.pipelineGreen, true);
  assert.equal(r.notified, false);
});
test('有通知时不是盲区', () => {
  const r = pipelineBlindSpot({ cacheHitRate: 0.997, apiSuccessRate: 1, coverage: 0.5 });
  assert.equal(r.blind, false);
  assert.equal(r.notified, true);
});
test('链路本身有问题不算盲区，是故障', () => {
  const r = pipelineBlindSpot({ cacheHitRate: 0.8, apiSuccessRate: 1, coverage: 0 });
  assert.equal(r.blind, false);
  assert.equal(r.pipelineGreen, false);
});
