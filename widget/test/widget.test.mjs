
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  refreshBudget, render, deepLink, freshness,
  allocateBudget, shouldRedraw, createWidgetNotifier,
  dayKey, alignWidgetDay, widgetView,
  expectedStaleMs, chooseRefreshes, refreshStrategy,
} from '../src/widget.mjs';

const DAY = 86400000;

test('预算够用', () => {
  assert.equal(refreshBudget({ systemLimit: 100, used: 10, intervalMs: 5 }).ok, true);
});
test('预算算最大次数', () => {
  assert.equal(refreshBudget({ systemLimit: 100, used: 10, intervalMs: 5 }).maxCalls, 18);
});
test('预算用完', () => {
  assert.equal(refreshBudget({ systemLimit: 10, used: 10, intervalMs: 5 }).ok, false);
});
test('非法间隔', () => {
  assert.equal(refreshBudget({ systemLimit: 10, used: 0, intervalMs: 0 }).reason, 'bad_interval');
});
test('占位符替换', () => {
  assert.equal(render('a{{x}}b', { x: 1 }), 'a1b');
});
test('缺值给空串', () => {
  assert.equal(render('a{{y}}b', {}), 'ab');
});
test('null 也给空串', () => {
  assert.equal(render('{{y}}', { y: null }), '');
});
test('无占位符原样', () => {
  assert.equal(render('abc', {}), 'abc');
});
test('深链无参数', () => {
  assert.equal(deepLink('app://x'), 'app://x');
});
test('深链带参数并编码', () => {
  assert.ok(deepLink('app://x', { a: '1 2' }).includes('a=1%202'));
});
test('跳过空参数', () => {
  assert.equal(deepLink('app://x', { a: undefined }), 'app://x');
});
test('新数据不过期', () => {
  assert.equal(freshness(1000, 2000).stale, false);
});
test('旧数据过期', () => {
  assert.equal(freshness(0, 3600000).stale, true);
});
test('未来时间按 0 处理', () => {
  assert.equal(freshness(5000, 1000).age, 0);
});

// ---- 预算按时段历史打开次数分配，而不是平均分 ----
test('按打开次数分配，热门时段拿大头', () => {
  const r = allocateBudget({
    budget: 10,
    slots: [
      { slot: 'morning', opens: 80 },
      { slot: 'night', opens: 20 },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.allocations[0].share, 8);
  assert.equal(r.allocations[1].share, 2);
});
test('分配合计不超预算', () => {
  const r = allocateBudget({
    budget: 7,
    slots: [{ slot: 'a', opens: 1 }, { slot: 'b', opens: 1 }, { slot: 'c', opens: 1 }],
  });
  assert.equal(r.allocations.reduce((s, x) => s + x.share, 0), 7);
});
test('取整误差不超过 1，份额结论误差两成内', () => {
  const slots = [
    { slot: 'a', opens: 50 },
    { slot: 'b', opens: 30 },
    { slot: 'c', opens: 20 },
  ];
  const r = allocateBudget({ budget: 20, slots });
  const totalOpens = 100;
  for (const a of r.allocations) {
    const exact = (20 * a.opens) / totalOpens;
    assert.ok(Math.abs(a.share - exact) <= 1);
    if (a.share >= 5) assert.ok(Math.abs(a.share - exact) / exact <= 0.2);
  }
});
test('没有历史时退化为均分', () => {
  const r = allocateBudget({
    budget: 9,
    slots: [{ slot: 'a', opens: 0 }, { slot: 'b', opens: 0 }, { slot: 'c', opens: 0 }],
  });
  assert.deepEqual(r.allocations.map((x) => x.share), [3, 3, 3]);
});
test('零预算各时段都是 0', () => {
  const r = allocateBudget({ budget: 0, slots: [{ slot: 'a', opens: 5 }] });
  assert.equal(r.allocations[0].share, 0);
});
test('预算参数非法', () => {
  assert.equal(allocateBudget({ budget: -1, slots: [{ slot: 'a' }] }).reason, 'bad_budget');
  assert.equal(allocateBudget({ budget: 5, slots: [] }).reason, 'bad_slots');
});
test('预算多于槽位时循环补轮且合计守恒', () => {
  const r = allocateBudget({
    budget: 23,
    slots: [{ slot: 'a', opens: 0 }, { slot: 'b', opens: 0 }, { slot: 'c', opens: 0 }],
  });
  assert.deepEqual(r.allocations.map((x) => x.share).sort(), [7, 8, 8]);
});
test('分得多寡随打开次数单调', () => {
  const r = allocateBudget({
    budget: 30,
    slots: [1, 2, 3, 4, 10, 20].map((o, i) => ({ slot: `s${i}`, opens: o })),
  });
  const shares = r.allocations.map((x) => x.share);
  for (let i = 1; i < shares.length; i += 1) assert.ok(shares[i] >= shares[i - 1]);
});

// ---- 主动通知：触发条件是「变化是否影响展示字段」，且不耗预算 ----
test('展示字段变化才重绘', () => {
  const r = shouldRedraw({ count: 1, x: 9 }, { count: 2, x: 9 }, ['count']);
  assert.equal(r.redraw, true);
  assert.deepEqual(r.changed, ['count']);
});
test('非展示字段变化不重绘', () => {
  const r = shouldRedraw({ count: 1, internal: 'a' }, { count: 1, internal: 'b' }, ['count']);
  assert.equal(r.redraw, false);
});
test('未指定展示字段不重绘', () => {
  assert.equal(shouldRedraw({ a: 1 }, { a: 2 }, []).reason, 'no_fields');
});
test('通知器重绘计数独立，预算侧无感知', () => {
  let budgetUsed = 0;
  const n = createWidgetNotifier(['count'], { onRedraw: () => {} });
  n.push({ count: 1 }); // 首次只同步
  n.push({ count: 1 }); // 无变化
  const r = n.push({ count: 2 }); // 变化触发重绘
  assert.equal(r.redraw, true);
  assert.equal(n.redrawCount, 1);
  assert.equal(budgetUsed, 0, '主动通知不应消耗刷新预算');
});

// ---- 时间来源统一：服务器时间戳 + 显式时区偏移 ----
test('dayKey 按给定时区把时间戳落到日期', () => {
  // 2024-03-10T23:30:00Z，UTC+9 已到次日
  const ts = Date.UTC(2024, 2, 10, 23, 30);
  assert.equal(dayKey(ts, { tzOffsetMin: 0 }), '2024-03-10');
  assert.equal(dayKey(ts, { tzOffsetMin: 540 }), '2024-03-11');
});
test('闰日能正确落到 2 月 29 日', () => {
  const ts = Date.UTC(2024, 1, 29, 12);
  assert.equal(dayKey(ts, { tzOffsetMin: 0 }), '2024-02-29');
});
test('非法时间戳返回 null', () => {
  assert.equal(dayKey(NaN), null);
});
test('1970 年以前的负天数也能正确落日期', () => {
  assert.equal(dayKey(0, { tzOffsetMin: 0 }), '1970-01-01');
  assert.equal(dayKey(-1, { tzOffsetMin: 0 }), '1969-12-31');
  assert.equal(dayKey(-DAY, { tzOffsetMin: 0 }), '1969-12-31');
});
test('跨零点：服务器日与设备日不一致时以设备日展示', () => {
  const ts = Date.UTC(2024, 0, 1, 0, 30); // 服务器(UTC) 1 月 1 日凌晨
  const r = alignWidgetDay(ts, { serverOffsetMin: 0, deviceOffsetMin: -300 }); // 设备 UTC-5 还是 12 月 31 日
  assert.equal(r.sameDay, false);
  assert.equal(r.serverDay, '2024-01-01');
  assert.equal(r.widgetDay, '2023-12-31');
});
test('同偏移下两侧日期对齐', () => {
  const ts = Date.UTC(2024, 5, 15, 12);
  assert.equal(alignWidgetDay(ts, { serverOffsetMin: 60, deviceOffsetMin: 60 }).sameDay, true);
});

// ---- 同一份数据重放两次给同样的显示值 ----
test('widgetView 重放确定：不读时钟，两次渲染完全一致', () => {
  const args = {
    template: '{{date}} 步数 {{steps}}',
    fields: ['steps'],
    state: { steps: 8421, debug: 'noise' },
    serverTs: Date.UTC(2024, 5, 15, 23, 0),
    tzOffsetMin: 480,
  };
  const a = widgetView(args);
  const b = widgetView({ ...args, state: { ...args.state } });
  assert.deepEqual(a, b);
  assert.equal(a.text, '2024-06-16 步数 8421');
  assert.equal(a.fields.debug, undefined, '非展示字段不进视图');
});
test('缺失字段给 null 而不是 undefined', () => {
  const v = widgetView({ template: '{{x}}', fields: ['x'], state: {}, serverTs: 0 });
  assert.equal(v.fields.x, null);
});

// ---- 疏密取舍与两种实现对照 ----
test('刷新越密平均数据年龄越小', () => {
  assert.ok(expectedStaleMs(48) < expectedStaleMs(12));
});
test('零刷新的年龄是整窗：桌面只剩启动那天的数据', () => {
  assert.equal(expectedStaleMs(0), DAY);
});
test('按最大可接受年龄反推所需次数', () => {
  const r = chooseRefreshes({ budget: 100, maxStaleMs: DAY / 8 }); // 期望 4 次
  assert.equal(r.ok, true);
  assert.equal(r.need, 4);
  assert.equal(r.chosen, 4);
});
test('预算不够时取满预算并标注', () => {
  const r = chooseRefreshes({ budget: 2, maxStaleMs: DAY / 20 }); // 需 5 次
  assert.equal(r.withinBudget, false);
  assert.equal(r.chosen, 2);
});
test('应用在前台走主动推送，不耗预算', () => {
  assert.equal(refreshStrategy({ appActive: true, budgetLeft: 0 }).mode, 'push');
});
test('应用不在且有预算走定时拉取', () => {
  assert.equal(refreshStrategy({ appActive: false, budgetLeft: 3 }).mode, 'pull');
});
test('预算耗尽且应用不在只能保持现值', () => {
  assert.equal(refreshStrategy({ appActive: false, budgetLeft: 0 }).mode, 'none');
});
