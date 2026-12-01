
// 崩溃与 ANR 归因：堆栈归一化、指纹聚合、阈值判定
export function normalizeStack(stack) {
  return String(stack ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/:\d+:\d+/g, '').replace(/@[0-9a-f]+/gi, '@x'))
    .join('\n');
}

export function fingerprint(stack) {
  const norm = normalizeStack(stack);
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) { h ^= norm.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

// 同一指纹聚合成一条，用于排序处理优先级
export function aggregate(crashes) {
  const by = new Map();
  for (const c of crashes) {
    const f = fingerprint(c.stack);
    const e = by.get(f) ?? { fingerprint: f, count: 0, devices: new Set(), first: c.at, last: c.at, sample: c.stack };
    e.count++;
    e.devices.add(c.device ?? 'unknown');
    e.first = Math.min(e.first, c.at);
    e.last = Math.max(e.last, c.at);
    by.set(f, e);
  }
  return [...by.values()]
    .map((e) => ({ ...e, devices: e.devices.size }))
    .sort((a, b) => b.count - a.count);
}

// ANR：主线程阻塞超过阈值；采样间隔决定了最小可测时长
export function isANR(blockedMs, { thresholdMs = 5000 } = {}) {
  return blockedMs >= thresholdMs;
}
export function minDetectable(sampleMs) {
  if (!(sampleMs > 0)) return -1;
  return sampleMs * 2;
}

// 未符号化帧占比上限：规格值 0.10（一成），允许 ±20%（0.08–0.12），实现取精确值；超过即归因不可信
export const MAX_UNSYMBOLICATED_RATIO = 0.10;
// 机型聚集阈值：规格值 3（机型错误率/整体错误率），允许 ±20%（2.4–3.6），实现取精确值；超过才算聚集
export const CLUSTER_RATIO_THRESHOLD = 3;
// 机型最小样本量：规格未给数值，做成参数；低于它时聚集比值本身不可靠
export const DEFAULT_MIN_DEVICE_SAMPLES = 30;

// 帧归类：app（我们的）/ sdk（第三方）/ system（系统库）/ unknown（未符号化）
// appModules、sdkModules 传模块名前缀列表，如 ['com.example.app']、['com.thirdparty']
export function classifyFrame(frame, { appModules = [], sdkModules = [] } = {}) {
  if (!frame || frame.symbolicated === false) return 'unknown';
  const mod = frame.module ?? '';
  if (appModules.some((p) => mod.startsWith(p))) return 'app';
  if (sdkModules.some((p) => mod.startsWith(p))) return 'sdk';
  return 'system';
}

// 符号化覆盖情况：未符号化帧会被当成系统帧跳过，占比超上限时第一个非系统帧可能选错
export function symbolicationCoverage(frames) {
  const total = frames.length;
  const unsymbolicated = frames.filter((f) => f.symbolicated === false).length;
  const ratio = total === 0 ? 0 : unsymbolicated / total;
  return { total, unsymbolicated, unsymbolicatedRatio: ratio, trusted: total > 0 && ratio <= MAX_UNSYMBOLICATED_RATIO };
}

// 根因归因：崩溃点所在模块不算根因。栈按崩溃点在顶的顺序传入，自上而下扫描：
// 1) 有 app 帧 → 取第一个 app 帧；2) 没有 app 帧再取第一个 sdk 帧；
// 3) 都没有才可能是系统问题。未符号化帧按系统帧跳过；覆盖率不足时结果仍返回但 trusted=false
export function attributeRootCause(frames, options = {}) {
  const coverage = symbolicationCoverage(frames);
  const tiers = frames.map((f) => classifyFrame(f, options));
  const appIdx = tiers.indexOf('app');
  const sdkIdx = tiers.indexOf('sdk');

  let tier = 'system';
  let reason = 'no-nonsystem-frame';
  let rootCause = frames[0] ?? null;
  if (appIdx !== -1) {
    tier = 'app'; reason = 'first-app-frame'; rootCause = frames[appIdx];
  } else if (sdkIdx !== -1) {
    tier = 'sdk'; reason = 'first-sdk-frame'; rootCause = frames[sdkIdx];
  } else if (frames.length === 0) {
    tier = 'unknown'; reason = 'empty-stack'; rootCause = null;
  }
  return { tier, reason, rootCause, trusted: coverage.trusted, unsymbolicatedRatio: coverage.unsymbolicatedRatio };
}

// 机型聚集判定：先筛样本量，再算机型错误率 / 整体错误率。
// stats: { deviceErrors, deviceSamples, totalErrors, totalSamples }
export function deviceCluster(stats, { minDeviceSamples = DEFAULT_MIN_DEVICE_SAMPLES, clusterRatio = CLUSTER_RATIO_THRESHOLD } = {}) {
  const { deviceErrors = 0, deviceSamples = 0, totalErrors = 0, totalSamples = 0 } = stats;
  if (deviceSamples < minDeviceSamples) {
    return { clustered: false, reliable: false, ratio: null, reason: 'sample-too-small' };
  }
  if (!(totalSamples > 0) || !(totalErrors > 0)) {
    return { clustered: false, reliable: false, ratio: null, reason: 'insufficient-overall' };
  }
  const deviceRate = deviceErrors / deviceSamples;
  const overallRate = totalErrors / totalSamples;
  const ratio = deviceRate / overallRate;
  return { clustered: ratio > clusterRatio, reliable: true, ratio, deviceRate, overallRate, threshold: clusterRatio, reason: 'ok' };
}
