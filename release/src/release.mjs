
// 出包：版本号比较、灰度分流、渠道包与回滚判定
export function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(\w+))?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null };
}
export function compareVersion(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error('bad version');
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre > y.pre ? 1 : -1;
}

// 灰度：按用户 id 稳定分桶，同一用户永远同一桶
export function bucketOf(userId, buckets = 100) {
  const s = String(userId);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h % buckets;
}
export function inRollout(userId, percent) {
  if (!(percent >= 0) || percent > 100) return false;
  return bucketOf(userId) < percent;
}

// 回滚判定：崩溃率或启动失败率超线就回
export function shouldRollback(metrics, { crashRate = 0.01, launchFail = 0.02 } = {}) {
  const reasons = [];
  if ((metrics.crashRate ?? 0) > crashRate) reasons.push('crash');
  if ((metrics.launchFail ?? 0) > launchFail) reasons.push('launch');
  return { rollback: reasons.length > 0, reasons };
}
