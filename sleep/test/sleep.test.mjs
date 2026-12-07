
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  quantile,
  sleepOnset,
  deepHrRatio,
  stageSample,
  stageSeries,
  turnoverWindowMs,
  checkWindowFit,
  findAwakenings,
  segments,
  effective,
  dayAnchor,
  sleepDayOf,
  checkSampling,
  checkRecords,
  stagingJob,
  samplingPlan,
  summarize,
  intervalReport,
} from '../src/sleep.mjs';

const HOUR = 3600000;
const MIN = 60000;

// ---------- 工具 ----------

test('分位数线性插值，空分布回退', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([], 0.5, 7), 7);
});

test('深睡心率比例由人群分布定，不是固定值', () => {
  const r = deepHrRatio([0.8, 0.85, 0.9, 0.92, 0.98], { q: 0.75 });
  assert.ok(r > 0.9 && r < 0.98);
  assert.equal(deepHrRatio([], { fallback: 0.95 }), 0.95);
});

// ---------- 入睡（保留旧行为） ----------

test('连续静止后判定入睡，中间有活动则重来', () => {
  assert.equal(sleepOnset(new Array(50).fill(0.01)).found, true);
  const s = [...new Array(20).fill(0.01), 0.5, ...new Array(20).fill(0.01)];
  assert.equal(sleepOnset(s).found, false);
});

// ---------- 双信号分期：刷手机 vs 真深睡 ----------

test('低活动但高心率（刷手机）不是深睡', () => {
  // 23:41 那段：手腕几乎不动，心率 78
  assert.equal(stageSample({ activity: 0.01, hr: 78 }, 60, { ratio: 0.95 }).stage, 'light');
});

test('低活动且心率低于静息比例才是深睡', () => {
  // 00:12 之后：心率 54，静息 60，阈值 57
  assert.equal(stageSample({ activity: 0.01, hr: 54 }, 60, { ratio: 0.95 }).stage, 'deep');
});

test('两段加速度一样，标签由心率区分', () => {
  const scrolling = stageSample({ activity: 0.01, hr: 78 }, 60);
  const sleeping = stageSample({ activity: 0.01, hr: 54 }, 60);
  assert.notEqual(scrolling.stage, sleeping.stage);
});

test('缺心率的帧降级为浅睡，不允许给深睡', () => {
  const r = stageSample({ activity: 0.001, hr: null }, 60);
  assert.equal(r.stage, 'light');
  assert.equal(r.degraded, true);
});

test('高活动直接清醒，不看心率', () => {
  assert.equal(stageSample({ activity: 0.5, hr: 50 }, 60).stage, 'awake');
});

// ---------- 觉醒：翻身时长窗口 ----------

test('窗口由翻身动作时长分布定出', () => {
  // 翻身 40~120 秒，P95 落在 110 秒附近，而不是固定五分钟
  const durs = [40000, 50000, 60000, 70000, 90000, 110000, 120000];
  assert.ok(turnoverWindowMs(durs) <= 120000);
  assert.ok(turnoverWindowMs([], { fallbackMs: 120000 }) === 120000);
});

test('五分钟窗口通不过假设核对，翻身窗口能通过', () => {
  const durs = [40000, 50000, 60000, 70000, 90000, 110000, 120000];
  assert.equal(checkWindowFit(5 * MIN, durs).ok, false);
  assert.equal(checkWindowFit(120000, durs).ok, true);
  assert.equal(checkWindowFit(120000, []).ok, false);
});

// 构造整夜 30s 帧。前 31 分钟（23:41~00:12）躺着刷手机：低活动、高心率；
// 02:40 处有一次 90 秒翻身觉醒（活动+心率同步上升）；其余为真深睡，心率带自然抖动
function nightWithBriefArousal() {
  const t0 = Date.UTC(2026, 11, 7, 15, 41); // 23:41 UTC+8
  const frames = [];
  for (let i = 0; i < 900; i++) {
    const t = t0 + i * 30000;
    const scrolling = i < 62;                        // 23:41~00:12，31 分钟
    const arousal = i >= 358 && i <= 360;           // 02:40:00~02:41:30，90 秒
    const jitter = ((i * 7) % 5) - 2;               // 深睡心率在 53~57 间自然抖动
    frames.push({
      t,
      activity: arousal ? 0.3 : 0.01,
      hr: arousal ? 70 : scrolling ? 78 : 55 + jitter,
    });
  }
  return frames;
}

test('90 秒觉醒被翻身窗口识别，旧的五分钟最短时长规则识别不到', () => {
  const frames = nightWithBriefArousal();
  const awak = findAwakenings(frames, { windowMs: 2 * MIN, actSpike: 0.1, hrSpikeBpm: 10 });
  assert.equal(awak.length, 1);
  assert.equal(awak[0].end - awak[0].start, 90000);
  // 旧 segments 的 awakeMs=300000 最短时长规则：90 秒事件被直接丢弃
  assert.deepEqual(awak.filter((a) => a.end - a.start >= 5 * MIN), []);
});

test('只动不升心率不算觉醒（无意识翻身）', () => {
  const t0 = 0;
  const frames = Array.from({ length: 20 }, (_, i) => ({
    t: t0 + i * MIN,
    activity: i === 10 ? 0.4 : 0.01,
    hr: 55,
  }));
  assert.deepEqual(findAwakenings(frames, { windowMs: 2 * MIN }), []);
});

test('觉醒事件把睡眠段切开', () => {
  const frames = nightWithBriefArousal();
  const awak = findAwakenings(frames, { windowMs: 2 * MIN });
  const segs = segments(frames, awak);
  assert.equal(segs.length, 2);
  // 有效时长扣掉觉醒的 90 秒
  assert.equal(effective(segs), 450 * MIN - 90000);
});

test('无觉醒时整夜一段', () => {
  const frames = nightWithBriefArousal().map((f) => ({ ...f, activity: 0.01, hr: 55 }));
  assert.equal(segments(frames, []).length, 1);
});

test('窗口参数非法直接报错', () => {
  assert.throws(() => findAwakenings([], { windowMs: 0 }));
});

// ---------- 睡眠日：作息分布切界 ----------

test('锚点选最少人入睡的钟点，平分偏向白天', () => {
  // 历史入睡都集中在 22~2 点，凌晨 3~13 点无人入睡，应偏向中午
  const history = [22, 23, 23, 0, 1, 2];
  const anchor = dayAnchor(history);
  assert.ok(anchor >= 3 && anchor <= 13);
});

test('同一次跨夜睡眠归同一个睡眠日，零点不切', () => {
  const anchor = 12;
  const tz = 480; // UTC+8
  const before = Date.UTC(2026, 11, 7, 16, 0);  // 本地 00:00
  const after = Date.UTC(2026, 11, 7, 22, 0);   // 本地 06:00
  assert.equal(sleepDayOf(before, anchor, tz), sleepDayOf(after, anchor, tz));
  assert.equal(sleepDayOf(before, anchor, tz), '2026-12-07');
});

test('锚点之后入睡归当天', () => {
  const tz = 480;
  const night = Date.UTC(2026, 11, 7, 14, 0); // 本地 22:00
  assert.equal(sleepDayOf(night, 12, tz), '2026-12-07');
});

// ---------- 跨层假设核对 ----------

test('采样缺口和低心率覆盖率被检出', () => {
  const frames = [
    { t: 0, activity: 0.01, hr: 55 },
    { t: 20 * MIN, activity: 0.01, hr: 55 }, // 缺口 20 分钟
    { t: 21 * MIN, activity: 0.01, hr: null },
  ];
  const r = checkSampling(frames, { maxGapMs: 10 * MIN, minHrCoverage: 0.8 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.issues.map((i) => i.type).sort(), ['gap', 'low_hr_coverage']);
});

test('完整采样通过核对', () => {
  const frames = Array.from({ length: 10 }, (_, i) => ({ t: i * MIN, activity: 0.01, hr: 55 }));
  assert.equal(checkSampling(frames).ok, true);
});

test('数据库里旧配置的记录被判过期', () => {
  const config = { key: 'v2', hrUsed: true, dayAnchor: 12 };
  const records = [
    { configKey: 'v2', hrUsed: true, dayAnchor: 12 },
    { configKey: 'v1', hrUsed: false, dayAnchor: 0 },
  ];
  const r = checkRecords(records, config);
  assert.equal(r.ok, false);
  assert.equal(r.stale, 1);
});

test('分期作业：不充电不跑，假设失败不跑，全过才跑', () => {
  assert.equal(stagingJob({ charging: false }, {}).run, false);
  const r = stagingJob(
    { charging: true },
    { sampling: { ok: true }, window: { ok: false } }
  );
  assert.equal(r.run, false);
  assert.deepEqual(r.failed, ['window']);
  assert.equal(stagingJob({ charging: true }, { sampling: { ok: true } }).run, true);
});

// ---------- 采样计划：精度/耗电取舍 ----------

test('省电模式没有心率，深睡结论不可得', () => {
  assert.equal(samplingPlan('saver').deepLabel, 'unavailable');
  assert.equal(samplingPlan('fine').hr, 'continuous');
  assert.throws(() => samplingPlan('turbo'));
});

// ---------- 汇总与区间 ----------

test('深睡占比带分母和觉醒次数一起返回', () => {
  const staged = stageSeries(nightWithBriefArousal(), 60, { ratio: 0.95 });
  const awak = findAwakenings(staged, { windowMs: 2 * MIN });
  const sum = summarize(staged, { awakenings: awak });
  assert.equal(sum.awakenings, 1);
  assert.ok(sum.deepRatio > 0 && sum.deepRatio < 1);
  assert.equal(sum.totalSleepMs + sum.awakeMs, 450 * MIN);
});

test('深睡占比对分母敏感：同一份波形，漏判觉醒会虚增睡眠分母', () => {
  const staged = stageSeries(nightWithBriefArousal(), 60, { ratio: 0.95 });
  const deepMs = staged.filter((f) => f.stage === 'deep').length * 30000;

  // 新切法：02:40 的觉醒被识别并切段，分母扣掉这 90 秒
  const awak = findAwakenings(staged, { windowMs: 2 * MIN });
  const correctDen = effective(segments(staged, awak));
  // 旧切法：五分钟最短时长规则漏掉 90 秒觉醒，整夜被当成连续睡眠，分母虚高
  const missedDen = effective(segments(staged, []));

  assert.equal(awak.length, 1);
  assert.ok(missedDen > correctDen);
  assert.equal(missedDen - correctDen, 90000);
  // 分子（深睡）不变、分母变大，占比必然被压低——这就是比值对分母的敏感性
  assert.ok(deepMs / correctDen > deepMs / missedDen);
});

test('区间报告给范围而不是精确单值，且只采用通过窗口核对的组合', () => {
  const frames = nightWithBriefArousal();
  const durs = [40000, 50000, 60000, 70000, 90000, 110000, 120000];
  const rep = intervalReport(frames, 60, {
    ratios: [0.9, 0.95, 1.0],
    windows: [90000, 120000, 5 * MIN], // 5 分钟组合应被窗口核对弃用
    motionDurationsMs: durs,
  });
  assert.ok(rep.deepRatio[0] <= rep.deepRatio[1]);
  assert.ok(rep.totalSleepMs[0] <= rep.totalSleepMs[1]);
  assert.ok(rep.awakenings[1] >= 1);
  assert.ok(rep.runs < 9); // 有组合被弃用
});

test('区间报告缺输入报错', () => {
  assert.throws(() => intervalReport([], 60));
  assert.throws(() => intervalReport(nightWithBriefArousal(), null));
});

// ---------- 端到端：还原叙述中的那一夜，同一份波形两套结论 ----------

test('同一夜：旧切法（固定窗口+零点切界）与新切法结论显著不同', () => {
  const frames = nightWithBriefArousal();

  // 新切法：双信号 + 翻身窗口 + 区间
  const durs = [40000, 50000, 60000, 70000, 90000, 110000, 120000];
  const rep = intervalReport(frames, 60, { motionDurationsMs: durs });
  assert.ok(rep.awakenings[1] >= 1, '新切法必须数出 02:40 的觉醒');

  // 旧切法：五分钟窗口漏掉 90 秒觉醒，整夜被当成连续睡眠
  const oldAwak = findAwakenings(frames, { windowMs: 5 * MIN }).filter(
    (a) => a.end - a.start >= 5 * MIN
  );
  assert.equal(oldAwak.length, 0);

  // 睡眠日修复：零点前后两段归同一天
  const anchor = dayAnchor([22, 23, 0, 1]);
  assert.equal(
    sleepDayOf(frames[0].t, anchor, 480),
    sleepDayOf(frames[frames.length - 1].t, anchor, 480)
  );

  // 分母敏感性：漏掉觉醒时总睡眠虚高 90 秒
  const segs = segments(frames, findAwakenings(frames, { windowMs: 2 * MIN }));
  assert.equal(effective(segs), 450 * MIN - 90000);
});
