
// 应用内更新：版本比较、灰度、强制更新、下载校验
export function compareVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// 更新策略：低于最低支持版本必须强制更新，否则只能提示
export function policy({ current, latest, minSupported }) {
  if (compareVersion(current, latest) >= 0) return { action: 'none' };
  if (compareVersion(current, minSupported) < 0) return { action: 'force', to: latest };
  return { action: 'optional', to: latest };
}

// 灰度：按设备分桶，同一设备每次都落在同一组
export function inRollout(deviceId, percent) {
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  let h = 0x811c9dc5;
  const s = String(deviceId);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return (h % 100) < percent;
}

// 包校验：大小与摘要都要对，防止下到半截的包
export function verifyPackage({ size, expectedSize, digest, expectedDigest }) {
  const issues = [];
  if (size !== expectedSize) issues.push('size_mismatch');
  if (digest !== expectedDigest) issues.push('digest_mismatch');
  return { ok: issues.length === 0, issues };
}
