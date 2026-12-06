
// 计步：峰值检测、步频过滤、去抖、日切
export function steps(accel, { threshold = 1.2, minGap = 250 } = {}) {
  const out = [];
  let last = -Infinity;
  for (const s of accel) {
    // 只有上升沿且超过阈值才算一步，否则一次振动会被数成很多步
    if (s.v < threshold) continue;
    if (s.t - last < minGap) continue;
    out.push(s.t);
    last = s.t;
  }
  return out.length;
}

// 步频：太低或太高都不算真实走路，用来过滤坐车抖动
export function cadence(timestamps, { min = 30, max = 220 } = {}) {
  if (timestamps.length < 2) return { value: 0, valid: false };
  const span = (timestamps[timestamps.length - 1] - timestamps[0]) / 60000;
  const value = span > 0 ? (timestamps.length - 1) / span : 0;
  return { value, valid: value >= min && value <= max };
}

// 日切：跨零点的步数要拆到两天，不能全算在一天
export function splitByDay(timestamps, tzOffsetMinutes = 0) {
  const m = new Map();
  for (const t of timestamps) {
    const d = new Date(t + tzOffsetMinutes * 60000).toISOString().slice(0, 10);
    m.set(d, (m.get(d) ?? 0) + 1);
  }
  return [...m.entries()].map(([date, count]) => ({ date, count }));
}

// 校准：步长因人而异，距离由步数乘步长定，步长可由身高估算
export function distance(stepCount, heightCm) {
  const stride = heightCm * 0.415;
  return Math.round(stepCount * stride) / 100;
}

// 步行判定：峰值和频率要同时落在步行区间，只看峰值会把坐车抖动算成步数
// 频率区间由正常步频的分布定出，比 cadence 的宽口径收得更紧
export function walkSteps(accel, { threshold = 1.2, minGap = 250, cadenceMin = 80, cadenceMax = 200 } = {}) {
  const raw = [];
  for (const s of accel) {
    if (s.v < threshold) continue;
    raw.push(s.t);
  }
  // 频率要在去抖之前算：去抖会把高频振动稀疏成"像走路"的节奏，就漏掉了坐车
  const c = cadence(raw, { min: cadenceMin, max: cadenceMax });
  if (!c.valid) return { count: 0, cadence: c.value, valid: false };
  // 频率落在步行区间后再去抖计数，同一次落地的多次过阈只算一步
  const ts = [];
  let last = -Infinity;
  for (const t of raw) {
    if (t - last < minGap) continue;
    ts.push(t);
    last = t;
  }
  return { count: ts.length, cadence: c.value, valid: true };
}

// 生理上限：单位时间步数不能超过人类极限，取值由极限步频乘极限时长定出，再留一点余量
export function dailyLimit({ cadenceLimit = 240, hoursLimit = 6, margin = 0.15 } = {}) {
  return Math.round(cadenceLimit * 60 * hoursLimit * (1 + margin));
}

// 服务端校验：客户端可以改总数，日汇总必须在服务端过一遍上限
export function checkDaily(count, opts = {}) {
  const limit = dailyLimit(opts);
  return { ok: count <= limit, limit };
}

// 时间戳：客户端生成的时间戳可以改早，要和服务端接收时间比对
// 容忍度由网络延迟定出，偏差超过延迟的若干倍就拒绝
export function timestampOk(clientTs, serverTs, { latencyMs = 300, factor = 3 } = {}) {
  return Math.abs(serverTs - clientTs) <= latencyMs * factor;
}

// 设备去重：同一台设备登录多个账号，实际走路的只有一个人
// 同设备的步数只计给最先登录的账号，其余账号当日不计
export function attributeByDevice(reports) {
  const firstLoginByDevice = new Map();
  for (const r of reports) {
    const cur = firstLoginByDevice.get(r.device);
    if (cur === undefined || r.loginAt < cur) firstLoginByDevice.set(r.device, r.loginAt);
  }
  return reports.map((r) =>
    r.loginAt === firstLoginByDevice.get(r.device)
      ? { account: r.account, credited: r.steps }
      : { account: r.account, credited: 0, reason: "duplicate_device" }
  );
}

// 可信度评分：设备稳定性、上报规律性、历史异常次数三项加权
// 前两项是 0~1 的分，异常次数越多分越低，结果仍在 0~1
export function trustScore(
  { deviceStability, regularity, anomalies },
  { wDevice = 0.4, wRegularity = 0.4, wAnomaly = 0.2 } = {}
) {
  const anomalyScore = 1 / (1 + anomalies);
  return deviceStability * wDevice + regularity * wRegularity + anomalyScore * wAnomaly;
}

// 兑换路由：评分低的走人工审核，评分高的直接通过
export function redemptionRoute(score, { threshold = 0.6 } = {}) {
  return score < threshold ? "manual" : "auto";
}

// 审核比例：送审单数除以兑换单数，没有兑换时比例为零
export function reviewRatio(manualCount, totalCount) {
  return totalCount === 0 ? 0 : manualCount / totalCount;
}
