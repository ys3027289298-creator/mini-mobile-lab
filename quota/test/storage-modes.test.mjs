
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY_MS } from '../src/retention.mjs';
import { evaluateStorageModes, formatBytes, offlineAvailability, rankStorageModes } from '../src/storage-modes.mjs';

const NOW = Date.UTC(2026, 11, 3);
const dayAgo = (d, extra = {}) => ({ id: `m${d}-${Math.random().toString(36).slice(2, 7)}`, type: 'text', createdAt: NOW - d * DAY_MS, bodyBytes: 100, indexBytes: 30, ...extra });

function viewEvents(ages) {
  return ages.map((ageDays) => ({ ageDays }));
}

test('离线可用率：按本地是否覆盖该次查看统计', () => {
  const events = viewEvents([1, 5, 12, 40, 100]);
  const recent = offlineAvailability(events, (e) => e.ageDays <= 30);
  assert.equal(recent.total, 5);
  assert.equal(recent.offline, 3); // 1,5,12 在窗口内；40,100 需服务端
  assert.equal(recent.rate, 0.6);
  const all = offlineAvailability(events, () => true);
  assert.equal(all.rate, 1);
  assert.equal(offlineAvailability([], () => true).rate, 0);
});

test('两种架构各算一次占用与离线率：A 全量、B 只留窗口', () => {
  const history = [
    dayAgo(1, { id: 'new1', attachmentBytes: 0 }),
    dayAgo(10, { id: 'new2', type: 'image', attachmentBytes: 1000, bodyBytes: 0, indexBytes: 300 }),
    dayAgo(100, { id: 'old1', type: 'image', attachmentBytes: 5000, bodyBytes: 0, indexBytes: 1500 }),
    dayAgo(200, { id: 'old2', type: 'video', attachmentBytes: 9000, bodyBytes: 0, indexBytes: 2700 }),
  ];
  const events = viewEvents([1, 8, 25, 60, 150]);
  const evalResult = evaluateStorageModes({ history, viewEvents: events, now: NOW, windowDays: 30, availableBytes: 1_000_000 });

  const [a, b] = evalResult.modes;
  assert.equal(a.id, 'full-local-db');
  assert.equal(b.id, 'recent-local-server');
  assert.equal(evalResult.capBytes, 100_000); // 1_000_000 × 10%

  // A 的占用是全量四条
  assert.equal(a.recordCount, 4);
  assert.equal(a.localBytes, 100 + 30 + (1000 + 300) + (5000 + 1500) + (9000 + 2700));
  // B 只含 30 天内两条（new1 + new2）
  assert.equal(b.recordCount, 2);
  assert.equal(b.localBytes, 130 + 1300);

  // 离线率：A 全部 5 次查看都离线；B 只有年龄 ≤30 的 3 次
  assert.equal(a.offline.rate, 1);
  assert.equal(b.offline.offline, 3);
  assert.equal(b.offline.rate, 0.6);
});

test('排序规则：小设备上 A 超比例上限被硬约束淘汰，选 B', () => {
  const history = [];
  // 全量 180 天的媒体语料，构造 A 占用远超小设备上限
  for (let d = 1; d <= 180; d += 1) {
    history.push(dayAgo(d, { id: `img-${d}`, type: 'image', attachmentBytes: 2_000_000, bodyBytes: 0, indexBytes: 600_000 }));
  }
  const events = viewEvents(Array.from({ length: 100 }, (_, i) => (i % 10 === 0 ? 60 : i % 28 === 0 ? 20 : 3)));
  const small = evaluateStorageModes({ history, viewEvents: events, now: NOW, windowDays: 30, availableBytes: 4_000_000_000 });
  const [fullMode, recentMode] = small.modes;
  assert.equal(fullMode.fitsCap, false, 'A 全量 468MB > 400MB 比例上限');
  assert.equal(recentMode.fitsCap, true, 'B 最近 30 天 78MB，装得下');
  const ranked = rankStorageModes(small);
  assert.equal(ranked.chosen.id, 'recent-local-server');
  assert.deepEqual(ranked.ranked.map((m) => m.id), ['recent-local-server', 'full-local-db']);
});

test('排序规则：大设备上两者都装得下时，离线率 100% 的 A 胜出', () => {
  const history = [dayAgo(100, { id: 'old', type: 'image', attachmentBytes: 1000, bodyBytes: 0, indexBytes: 300 })];
  const events = viewEvents([100]); // 查看的是窗口外旧消息
  const large = evaluateStorageModes({ history, viewEvents: events, now: NOW, windowDays: 30, availableBytes: 120_000_000_000 });
  const ranked = rankStorageModes(large);
  assert.equal(ranked.chosen.id, 'full-local-db');
  assert.equal(ranked.ranked[0].offline.rate, 1);
  assert.equal(ranked.ranked[1].offline.rate, 0); // B 窗口外，离线不了
});

test('排序确定性：同一评估结果排序两次一致', () => {
  const history = [dayAgo(1), dayAgo(40, { type: 'video', attachmentBytes: 100, bodyBytes: 0, indexBytes: 30 })];
  const events = viewEvents([1, 40]);
  const e1 = evaluateStorageModes({ history, viewEvents: events, now: NOW, windowDays: 30, availableBytes: 10_000 });
  const r1 = rankStorageModes(e1);
  const r2 = rankStorageModes(e1);
  assert.deepEqual(r2.ranked.map((m) => m.id), r1.ranked.map((m) => m.id));
});

test('formatBytes 可读且单位递进', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(2048), '2.0 KiB');
  assert.match(formatBytes(400_000_000), /MiB/);
  assert.match(formatBytes(4_000_000_000), /GiB/);
});
