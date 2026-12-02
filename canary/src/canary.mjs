
// 灰度分层：稳定分桶、分层分流、最小样本量、指标门禁、回滚延迟、接口兼容
// 事故背景：纯随机按设备 id 哈希分组，崩溃集中在只占几十台的小机型上，
// 总指标被稀释看不出来。这里改成「机型 × 系统大版本 × 地域」分层，每层独立按比例取量。

// 与 release/update 模块同款 FNV-1a，保证同一设备任何时候算出同一个值
export function fnv1a(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// 层键：机型 × 系统大版本 × 地域。rareModels 里的长尾机型折叠进 other，
// 避免拆出海量每层只有几台的碎层
export function stratumOf(device, { rareModels = [] } = {}) {
  const model = rareModels.includes(device.model) ? 'other' : String(device.model);
  const osMaj = String(device.os).split('.')[0];
  return [model, osMaj, String(device.region)].join('|');
}

// 全局稳定排名：同一设备重放任意次结果一致；加 experiment 盐让不同实验互不干扰，
// 但同一实验内永远用同一个盐，保证扩量单调、不翻组
export function stableRank(deviceId, experiment) {
  return fnv1a(`${experiment}::${deviceId}`) / 0x100000000;
}

// 方案 A：独立分层后按层分配比例。服务端对全量设备分组：每层按稳定排名取前
// ceil(层大小 × percent/100) 台，且至少 minPerStratum 台，保证每层都有样本。
// 纯哈希阈值在「层总体 × percent < 1」时会取到 0，正是事故里小机型消失的原因。
// percent<=0 不取、>=100 全取。返回命中设备 id 的 Set，重放结果逐位一致。
export function assignStratified(devices, percent, experiment, { rareModels = [], minPerStratum = 1 } = {}) {
  const picked = new Set();
  if (percent <= 0) return picked;
  if (percent >= 100) return new Set(devices.map((d) => d.id));
  const byStratum = new Map();
  for (const d of devices) {
    const k = stratumOf(d, { rareModels });
    if (!byStratum.has(k)) byStratum.set(k, []);
    byStratum.get(k).push(d);
  }
  for (const group of byStratum.values()) {
    // 全局稳定排名（hash 优先、id 字典序兜底，全序无歧义）。32 位哈希在 5 万台层上
    // 生日碰撞概率约 30%，复合排序保证批量与单设备判定严格一致。
    // 层内取排名最靠前的 quota 台；服务端把层游标随配置下发，客户端即可本地复现。
    const ranked = group
      .map((d) => ({ d, r: fnv1a(`${experiment}::${d.id}`) }))
      .sort((a, b) => (a.r - b.r) || (a.d.id < b.d.id ? -1 : a.d.id > b.d.id ? 1 : 0));
    const quota = Math.max(minPerStratum, Math.ceil((group.length * percent) / 100));
    for (const { d } of ranked.slice(0, Math.min(quota, group.length))) picked.add(d.id);
  }
  return picked;
}

// 单设备判定，供客户端/查询路径复用，与 assignStratified 严格一致：
// 调用方提供该设备所在层的游标（层内第 quota 名的 {hash,id}，由服务端随配置下发）。
// 不知道游标时退化为纯哈希百分比判定（大层误差可忽略，小层失去保底）。
export function stratifiedAssign(device, percent, experiment, opts = {}) {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  const { rankCutoff = null } = opts;
  const order = fnv1a(`${experiment}::${device.id}`);
  if (rankCutoff !== null) {
    return order < rankCutoff.hash ||
      (order === rankCutoff.hash && String(device.id) <= rankCutoff.id);
  }
  return order % 100000 < percent * 1000;
}

// 计算每个层的游标，随灰度配置一起下发给客户端
export function rankCutoffs(devices, percent, experiment, { rareModels = [], minPerStratum = 1 } = {}) {
  const cutoffs = new Map();
  if (percent <= 0 || percent >= 100) return cutoffs;
  const byStratum = new Map();
  for (const d of devices) {
    const k = stratumOf(d, { rareModels });
    if (!byStratum.has(k)) byStratum.set(k, []);
    byStratum.get(k).push(d);
  }
  for (const [k, group] of byStratum) {
    const ranked = group
      .map((d) => ({ id: d.id, hash: fnv1a(`${experiment}::${d.id}`) }))
      .sort((a, b) => (a.hash - b.hash) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const quota = Math.max(minPerStratum, Math.ceil((group.length * percent) / 100));
    const last = ranked[Math.min(quota, group.length) - 1];
    cutoffs.set(k, { hash: last.hash, id: last.id });
  }
  return cutoffs;
}

// 方案 B：先全局随机再检查分层是否均衡。实现简单，小分层可能一台都分不到
export function randomAssign(deviceId, percent, experiment) {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  return fnv1a(`${experiment}::${deviceId}`) % 100000 < percent * 1000;
}

// 分组方案统计：每层取到的样本量、覆盖率（非零层占比）、组内占比变异系数
export function summarizeGroups(devices, assigned, keyOf) {
  const size = new Map(), got = new Map();
  for (const d of devices) {
    const k = keyOf(d);
    size.set(k, (size.get(k) ?? 0) + 1);
    if (assigned.has(d.id)) got.set(k, (got.get(k) ?? 0) + 1);
  }
  const rows = [...size.keys()].map((k) => ({
    stratum: k,
    size: size.get(k),
    taken: got.get(k) ?? 0,
  }));
  const shares = rows.map((r) => r.taken / r.size);
  const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
  const cv = mean === 0 ? 0 : Math.sqrt(shares.reduce((a, b) => a + (b - mean) ** 2, 0) / shares.length) / mean;
  return {
    rows,
    covered: rows.filter((r) => r.taken > 0).length,
    strata: rows.length,
    minTaken: Math.min(...rows.map((r) => r.taken)),
    cv,
  };
}

// 最小样本量（每组，单侧检验）。
// 比例指标（崩溃率、首屏成功率）：n = (zα√(2p̄q̄) + zβ√(p0q0+p1q1))² / Δ²
// 连续指标（启动耗时，毫秒）：n = (zα+zβ)² · 2σ² / Δ²
// 劣化幅度 Δ 越小，n 按 1/Δ² 增长——平方关系。
export function minSampleProportion(p0, relLift, { alpha = 0.05, power = 0.8 } = {}) {
  const Z = { 0.05: 1.6449, 0.025: 1.96, 0.01: 2.3263 };
  const zA = Z[alpha] ?? 1.6449;
  const zB = power === 0.8 ? 0.8416 : power === 0.9 ? 1.2816 : 0.8416;
  const p1 = p0 * (1 + relLift);
  const pBar = (p0 + p1) / 2;
  const num = (zA * Math.sqrt(2 * pBar * (1 - pBar)) + zB * Math.sqrt(p0 * (1 - p0) + p1 * (1 - p1))) ** 2;
  return Math.ceil(num / (p1 - p0) ** 2);
}

export function minSampleMean(sigma, delta, { alpha = 0.05, power = 0.8 } = {}) {
  const Z = { 0.05: 1.6449, 0.025: 1.96, 0.01: 2.3263 };
  const zA = Z[alpha] ?? 1.6449;
  const zB = power === 0.8 ? 0.8416 : power === 0.9 ? 1.2816 : 0.8416;
  return Math.ceil(((zA + zB) ** 2 * 2 * sigma ** 2) / delta ** 2);
}

// 指标门禁：前置指标先判（启动耗时、首屏成功率、启动失败率），崩溃率是滞后兜底。
// 任一门禁超线即判停；lead 用单侧劣化检验，crash 用绝对护栏 + 相对劣化双条件。
export function evaluateGate(stats, {
  p50LatencyDeltaMs = 50,
  firstScreenMin = 0.98,
  launchFailMax = 0.02,
  crashRateMax = 0.01,
  crashRelLift = 2,
} = {}) {
  const breaches = [];
  if ((stats.p50LatencyDeltaMs ?? 0) >= p50LatencyDeltaMs) breaches.push('startup_latency');
  if ((stats.firstScreenRate ?? 1) < firstScreenMin) breaches.push('first_screen');
  if ((stats.launchFail ?? 0) > launchFailMax) breaches.push('launch_fail');
  if ((stats.crashRate ?? 0) > crashRateMax && (stats.crashRelLift ?? 1) >= crashRelLift) {
    breaches.push('crash_rate');
  }
  return { pass: breaches.length === 0, breaches };
}

// 回滚靠服务端开关，生效延迟由客户端配置拉取周期定出：
// 在线设备最坏等一个周期 + 推送/处理耗时；拉取失败有指数退避，取 2 个周期兜底。
export function rollbackLatencyMs({ pullPeriodMs, pushMs = 30_000, jitterMs = 10_000 } = {}) {
  if (!(pullPeriodMs > 0)) throw new Error('bad pullPeriodMs');
  return {
    push: pushMs + jitterMs,                 // 在线且收到紧急推送
    typical: pullPeriodMs + pushMs,          // 常规：下次轮询拿到新配置
    worst: 2 * pullPeriodMs + pushMs + jitterMs, // 一次轮询失败、退避后重试
  };
}

// 接口向后兼容：老客户端回滚后仍要能调新版本服务端。
// 只允许加可选字段/新接口，删字段、改类型、改语义都视为破坏。
export function isBackwardCompatible({ removed = [], changedType = [], redefined = [] } = {}) {
  const breaking = [];
  if (removed.length) breaking.push(...removed.map((f) => `removed:${f}`));
  if (changedType.length) breaking.push(...changedType.map((f) => `type:${f}`));
  if (redefined.length) breaking.push(...redefined.map((f) => `semantic:${f}`));
  return { ok: breaking.length === 0, breaking };
}
