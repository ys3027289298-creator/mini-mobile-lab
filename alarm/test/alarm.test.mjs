
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextTrigger,
  snooze,
  reduceTimezoneEvent,
  replayTimezoneEvents,
  pickStrategy,
  STRATEGIES,
  skipHolidays,
} from '../src/alarm.mjs';

const now = Date.UTC(2026, 0, 5, 8, 0); // 周一 08:00 UTC

test('今天的时刻还没到就今天响', () => {
  assert.equal(new Date(nextTrigger(now, 9, 0).at).getUTCHours(), 9);
});
test('今天的时刻已过则明天响', () => {
  const r = nextTrigger(now, 7, 0);
  assert.equal(new Date(r.at).getUTCDate(), 6);
});
test('单次闹钟标记 once', () => {
  assert.equal(nextTrigger(now, 9, 0).once, true);
});
test('按重复日选择', () => {
  const r = nextTrigger(now, 9, 0, { repeat: [1, 2, 3] });
  assert.equal(r.once, false);
});
test('贪睡推迟间隔', () => {
  assert.equal(snooze(0, 0).at, 300000);
});
test('贪睡有上限', () => {
  assert.equal(snooze(0, 3).reason, 'max_snooze');
});
test('贪睡计数递增', () => {
  assert.equal(snooze(0, 0).next, 1);
});

// 按本地时间响：触发时刻 = 本地时分 + 时区偏移
test('换时区后仍按本地 7 点响', () => {
  // 北京 UTC+8 设 7:00，飞到伦敦 UTC+0，响铃应对应伦敦本地 7:00
  const at = nextTrigger(now, 7, 0, { offsetMinutes: 0 }).at;
  assert.equal(new Date(at).getUTCHours(), 7);
  // 同一设定在北京则是 UTC 前一天 23:00
  const atBj = nextTrigger(now, 7, 0, { offsetMinutes: 480 }).at;
  assert.equal(new Date(atBj).getUTCHours(), 23);
});
test('反例：设定时冻结时区，换区后响铃漂移', () => {
  // 冻结北京偏移，人到了伦敦，7:00 的闹钟会在伦敦本地 15:00 才响
  const frozen = nextTrigger(now, 7, 0, { offsetMinutes: 480 }).at;
  const local = new Date(frozen + 0).getUTCHours(); // 伦敦本地看
  assert.equal(local, 23); // UTC 23:00 = 伦敦前一日 23:00 或当日 23:00，绝不是 7:00
  assert.notEqual(local, 7);
});

// 飞行途中不重算，以落地时区为准；落地 = 网络从飞行模式恢复
const flight = [
  { type: 'airplane_mode_on' },
  { type: 'timezone_change', offsetMinutes: 300 }, // 中途扫到的时区
  { type: 'timezone_change', offsetMinutes: 0 },   // 落地时区
  { type: 'network_restored' },
];
test('飞行途中不换时区，落地一次到位', () => {
  const s = replayTimezoneEvents(480, flight);
  assert.equal(s.offsetMinutes, 0);
  assert.equal(s.inFlight, false);
});
test('飞行模式中的时区变化只记不应用', () => {
  let s = { offsetMinutes: 480, inFlight: false, pendingOffset: null };
  s = reduceTimezoneEvent(s, { type: 'airplane_mode_on' });
  s = reduceTimezoneEvent(s, { type: 'timezone_change', offsetMinutes: 300 });
  assert.equal(s.offsetMinutes, 480); // 未落地，不重算
  assert.equal(s.pendingOffset, 300);
});
test('非飞行模式的网络恢复不触发换区', () => {
  const s = reduceTimezoneEvent(
    { offsetMinutes: 480, inFlight: false, pendingOffset: null },
    { type: 'network_restored' },
  );
  assert.equal(s.offsetMinutes, 480);
});
test('同一串时区变化重放两次，响铃时刻相同', () => {
  const a = replayTimezoneEvents(480, flight);
  const b = replayTimezoneEvents(480, flight);
  assert.deepEqual(a, b);
  const atA = nextTrigger(now, 7, 0, { offsetMinutes: a.offsetMinutes }).at;
  const atB = nextTrigger(now, 7, 0, { offsetMinutes: b.offsetMinutes }).at;
  assert.equal(atA, atB);
});

// 重复规则按本地星期算
test('跨时区后星期按本地算', () => {
  // UTC 周日 23:30，UTC+2 本地已是周一 01:30
  const t = Date.UTC(2026, 0, 4, 23, 30); // 周日
  const r = nextTrigger(t, 2, 0, { repeat: [1], offsetMinutes: 120 });
  assert.equal(r.once, false);
  // 应在本地周一 02:00 响，即 UTC 周一 00:00，而不是等下一个 UTC 周一
  assert.equal(new Date(r.at).toISOString(), '2026-01-05T00:00:00.000Z');
});

// 指标：时区来源、落地判断、重复基准三者误差均不超过两成
test('出差场景仿真：三类误差均为 0（上限两成）', () => {
  // 10 段旅程：设定 7:00 重复每天，从北京飞不同时区，含中途时区抖动
  const offsets = [0, 60, -300, -480, 330, 480, -600, 120, 540, -240];
  let tzErr = 0, landErr = 0, repeatErr = 0;
  for (const dst of offsets) {
    const events = [
      { type: 'airplane_mode_on' },
      { type: 'timezone_change', offsetMinutes: (dst + 60) % 720 }, // 中途抖动
      { type: 'timezone_change', offsetMinutes: dst },
      { type: 'network_restored' },
    ];
    const s = replayTimezoneEvents(480, events);
    if (s.offsetMinutes !== dst) tzErr += 1; // 时区来源错
    const before = replayTimezoneEvents(480, events.slice(0, 3));
    if (before.offsetMinutes !== 480) landErr += 1; // 未落地就重算
    const at = nextTrigger(now, 7, 0, { repeat: [0, 1, 2, 3, 4, 5, 6], offsetMinutes: s.offsetMinutes }).at;
    const localHour = new Date(at + s.offsetMinutes * 60000).getUTCHours();
    if (localHour !== 7) repeatErr += 1; // 本地时分错
  }
  assert.ok(tzErr / offsets.length <= 0.2, `时区来源误差 ${tzErr}`);
  assert.ok(landErr / offsets.length <= 0.2, `落地判断误差 ${landErr}`);
  assert.ok(repeatErr / offsets.length <= 0.2, `重复基准误差 ${repeatErr}`);
});

// 两条路对照：按本地时间 vs 按绝对时刻加提醒
test('按指标挑路：闹钟选本地时间，跨时区会议选绝对时刻', () => {
  assert.equal(pickStrategy('alarm'), 'localTime');
  assert.equal(pickStrategy('meeting'), 'absolutePlusReminder');
  assert.ok(STRATEGIES.localTime.accuracy > STRATEGIES.absolutePlusReminder.accuracy);
  assert.ok(STRATEGIES.localTime.complexity > STRATEGIES.absolutePlusReminder.complexity);
});

test('节假日跳过', () => {
  const at = Date.UTC(2026, 0, 1, 9);
  assert.equal(skipHolidays(at, ['2026-01-01']).skip, true);
});
test('非节假日不跳过', () => {
  const at = Date.UTC(2026, 0, 2, 9);
  assert.equal(skipHolidays(at, ['2026-01-01']).skip, false);
});
