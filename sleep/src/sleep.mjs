
// 睡眠：双信号分期（活动+心率）、觉醒（翻身时长窗口）、睡眠日（作息分布切界）、
// 区间报告、跨层假设核对、采样计划（精度/耗电取舍）、充电时分期作业。
// 设计前提：单看加速度分不清"躺着刷手机"和"真深睡"，任何结论都要带得上假设核对。

// ---------- 统计工具 ----------

// 分位数：所有阈值都尽量从分布定，不写死固定值。空分布回退 fallback
export function quantile(samples, q, fallback = 0) {
  if (!Array.isArray(samples) || samples.length === 0) return fallback;
  const s = [...samples].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

function median(xs) {
  const v = xs.filter((x) => x != null);
  return quantile(v, 0.5, 0);
}

// ---------- 入睡 ----------

// 入睡：连续多帧低活动才算，一次静止（翻身、刷手机停顿）不算
export function sleepOnset(samples, { threshold = 0.05, stableFrames = 30 } = {}) {
  let run = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] < threshold) run++;
    else run = 0;
    if (run >= stableFrames) return { at: i - stableFrames + 1, found: true };
  }
  return { at: null, found: false };
}

// ---------- 分期：低活动 + 心率低于静息的一定比例，比例由人群分布定 ----------

// 深睡心率线：取人群"深睡心率 / 静息心率"比值分布的高分位（默认 0.75）。
// 固定比例抹掉个体差异，比例本身必须由分布算出
export function deepHrRatio(hrRatios, { q = 0.75, fallback = 0.95 } = {}) {
  return quantile(hrRatios, q, fallback);
}

// 单帧分期。加速度很低但心率还高（刷手机）只能是浅睡：两个信号里心率负责区分这段。
// 缺心率的帧降级为浅睡并打 degraded —— 没有第二信号就不许给深睡标签
export function stageSample(sample, restingHr, { ratio = 0.95, actDeep = 0.02, actWake = 0.2 } = {}) {
  if (sample.activity >= actWake) return { stage: "awake", degraded: false };
  if (sample.hr == null) return { stage: "light", degraded: true };
  if (sample.activity < actDeep && sample.hr < restingHr * ratio) {
    return { stage: "deep", degraded: false };
  }
  return { stage: "light", degraded: false };
}

// 整段分期：逐帧打上标签，保留原始波形字段
export function stageSeries(samples, restingHr, opts = {}) {
  return samples.map((s) => ({ ...s, ...stageSample(s, restingHr, opts) }));
}

// ---------- 觉醒：活动与心率同步变化，窗口按一次翻身动作的时长定 ----------

// 判定窗口取翻身动作时长分布的高分位。固定五分钟比一次翻身（几十秒到两分钟）长，
// 90 秒的觉醒永远够不到阈值
export function turnoverWindowMs(motionDurationsMs, { q = 0.95, fallbackMs = 120000 } = {}) {
  return quantile(motionDurationsMs, q, fallbackMs);
}

// 假设核对：窗口要盖得住一次典型翻身，又不能比最长的典型翻身长出太多。
// 这个假设不成立，整套分期结论都不可信（300 秒窗口 vs 90 秒翻身即反例）
export function checkWindowFit(windowMs, motionDurationsMs, { q = 0.95 } = {}) {
  if (!Array.isArray(motionDurationsMs) || motionDurationsMs.length === 0) {
    return { ok: false, reason: "no_motion_data" };
  }
  const p50 = quantile(motionDurationsMs, 0.5);
  const p95 = quantile(motionDurationsMs, q);
  const ok = windowMs >= p50 && windowMs <= 1.5 * p95;
  return { ok, p50, p95, windowMs };
}

// 觉醒帧 = 活动和心率相对整夜基线同时跳变；只动不升心率可能是无意识翻身，不算醒。
// 相邻热帧之间冷却不超过一个翻身窗口就接成同一次事件
export function findAwakenings(frames, { windowMs, actSpike = 0.1, hrSpikeBpm = 10, minMs } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error("windowMs 必须为正数：窗口要和翻身动作时长匹配");
  }
  if (frames.length < 2) return [];
  const frameMs = frames[1].t - frames[0].t;
  const floor = minMs ?? frameMs;
  const baseAct = median(frames.map((f) => f.activity));
  const baseHr = median(frames.map((f) => f.hr));
  const hot = frames.map(
    (f) =>
      f.hr != null &&
      f.activity - baseAct >= actSpike &&
      f.hr - baseHr >= hrSpikeBpm
  );

  const events = [];
  let run = null;
  const close = () => {
    if (run && run.end + frameMs - run.start >= floor) {
      events.push({ start: run.start, end: run.end + frameMs, frames: run.n });
    }
    run = null;
  };
  for (let i = 0; i < frames.length; i++) {
    if (!hot[i]) {
      if (run && frames[i].t - run.end > windowMs) close();
      continue;
    }
    if (!run) run = { start: frames[i].t, end: frames[i].t, n: 1 };
    else {
      run.end = frames[i].t;
      run.n++;
    }
  }
  close();
  return events;
}

// 睡眠段：按实测觉醒事件切段，不再用固定五分钟清醒阈值
export function segments(frames, awakenings, { frameMs } = {}) {
  const step = frameMs ?? (frames.length > 1 ? frames[1].t - frames[0].t : 0);
  const awakeAt = new Set();
  for (const a of awakenings) {
    for (let t = a.start; t < a.end; t += step) awakeAt.add(t);
  }
  const out = [];
  let cur = null;
  for (const f of frames) {
    if (awakeAt.has(f.t)) {
      if (cur) {
        out.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) cur = { start: f.t, end: f.t };
    cur.end = f.t + step;
  }
  if (cur) out.push(cur);
  return out;
}

// 有效时长：各睡眠段求和
export function effective(segs) {
  return segs.reduce((a, s) => a + (s.end - s.start), 0);
}

// ---------- 睡眠日：按作息分布定边界，不以零点为界 ----------

// 锚点小时：历史入睡时刻落在每个钟点的计数，选"最少人正在入睡"的钟点；
// 平分时偏向白天。零点切界会把跨夜的一觉劈成两段
export function dayAnchor(history, { fallbackHour = 12 } = {}) {
  const counts = new Array(24).fill(0);
  for (const h of history) counts[((Math.round(h) % 24) + 24) % 24]++;
  let best = fallbackHour;
  for (let h = 0; h < 24; h++) {
    if (
      counts[h] < counts[best] ||
      (counts[h] === counts[best] && Math.abs(12 - h) < Math.abs(12 - best))
    ) {
      best = h;
    }
  }
  return best;
}

// 某时刻属于哪个睡眠日：锚点之前归前一天，锚点之后归当天
export function sleepDayOf(t, anchorHour, tzOffsetMinutes = 0) {
  const ms = t + tzOffsetMinutes * 60000 - anchorHour * 3600000;
  return new Date(ms).toISOString().slice(0, 10);
}

// ---------- 跨层假设核对：客户端、服务端、数据库各做各的假设，要在边界上核对 ----------

// 客户端层：采样缺口和心率覆盖率。覆盖率太低的整夜数据撑不起双信号分期
export function checkSampling(frames, { maxGapMs = 600000, minHrCoverage = 0.8 } = {}) {
  const issues = [];
  for (let i = 1; i < frames.length; i++) {
    const gap = frames[i].t - frames[i - 1].t;
    if (gap > maxGapMs) issues.push({ type: "gap", at: frames[i].t, ms: gap });
  }
  const withHr = frames.filter((f) => f.hr != null).length;
  const coverage = frames.length ? withHr / frames.length : 0;
  if (coverage < minHrCoverage) issues.push({ type: "low_hr_coverage", coverage });
  return { ok: issues.length === 0, issues, hrCoverage: coverage };
}

// 数据库层：报告从睡眠记录表读出，表里记录的配置要和当前分期配置对得上，
// 否则就是旧假设下的结论冒充新结论
export function checkRecords(records, config) {
  const stale = records.filter(
    (r) =>
      r.configKey !== config.key ||
      r.hrUsed !== config.hrUsed ||
      r.dayAnchor !== config.dayAnchor
  );
  return { ok: stale.length === 0, stale: stale.length, total: records.length };
}

// 分期作业：定时任务在充电时跑，跑完写表。缺电或假设核对不过就跳过，不许硬跑
export function stagingJob(ctx, checks) {
  if (!ctx.charging) return { run: false, reason: "not_charging" };
  const failed = Object.entries(checks)
    .filter(([, v]) => !v.ok)
    .map(([k]) => k);
  if (failed.length) return { run: false, reason: "assumption_failed", failed };
  return { run: true };
}

// ---------- 采样计划：细粒度准但心率一直采着耗电，省电就给不出深睡，两头只能顾一头 ----------

export function samplingPlan(mode) {
  const table = {
    fine: { hr: "continuous", deepLabel: "interval", power: "high" },
    balanced: { hr: "periodic", deepLabel: "interval_wide", power: "medium" },
    saver: { hr: "off", deepLabel: "unavailable", power: "low" },
  };
  const p = table[mode];
  if (!p) throw new Error(`未知采样模式: ${mode}`);
  return { mode, ...p };
}

// ---------- 汇总与区间报告：精确到分钟的单值在暗示可信，输出范围 ----------

function stageDurations(staged, frameMs) {
  const acc = { deep: 0, light: 0, awake: 0 };
  for (const f of staged) acc[f.stage] = (acc[f.stage] ?? 0) + frameMs;
  return acc;
}

// 深睡占比 = 深睡 / 总睡眠。这个比值对分母极敏感：觉醒漏判会同时虚增分母和总时长，
// 所以分母、觉醒次数、降级帧数一并返回，数字不能脱离分母单独读
export function summarize(staged, { frameMs, awakenings = [] } = {}) {
  const step = frameMs ?? (staged.length > 1 ? staged[1].t - staged[0].t : 0);
  const d = stageDurations(staged, step);
  const totalSleep = d.deep + d.light;
  return {
    totalSleepMs: totalSleep,
    deepMs: d.deep,
    awakeMs: d.awake,
    deepRatio: totalSleep > 0 ? d.deep / totalSleep : null,
    awakenings: awakenings.length,
    degradedFrames: staged.filter((f) => f.degraded).length,
  };
}

// 区间报告：同一份波形在多组可信参数下各跑一遍，取最小最大值。
// 参数只在分布支持的可信带内扫描；通不过窗口假设核对的组合直接弃用，不参与区间
export function intervalReport(
  frames,
  restingHr,
  {
    ratios = [0.92, 0.95, 0.98],
    windows = [90000, 120000, 180000],
    motionDurationsMs = [],
  } = {}
) {
  if (!restingHr || !frames.length) throw new Error("需要静息心率和波形数据");
  const frameMs = frames.length > 1 ? frames[1].t - frames[0].t : 0;
  const runs = [];
  for (const ratio of ratios) {
    const staged = stageSeries(frames, restingHr, { ratio });
    for (const windowMs of windows) {
      if (motionDurationsMs.length && !checkWindowFit(windowMs, motionDurationsMs).ok) {
        continue;
      }
      const awak = findAwakenings(frames, { windowMs });
      runs.push(summarize(staged, { frameMs, awakenings: awak }));
    }
  }
  if (!runs.length) throw new Error("没有通过假设核对的参数组合");
  const nums = (k) => runs.map((r) => r[k]).filter((v) => v != null);
  const range = (k) => [Math.min(...nums(k)), Math.max(...nums(k))];
  return {
    totalSleepMs: range("totalSleepMs"),
    deepRatio: range("deepRatio"),
    awakenings: range("awakenings"),
    runs: runs.length,
  };
}
