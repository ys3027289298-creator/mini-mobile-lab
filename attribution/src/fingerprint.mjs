// 设备指纹：待匹配记录与首次打开上报共用的同一套规范化编码。
//
// 题面给定的指纹组成是四个信号：机型、系统版本、屏幕尺寸、IP 段。
// 区分度不够通常不是信号选错了，而是粒度太粗 / 规范化不一致：
//   - 机型要用精确型号代码（iPhone15,2 / 2304FPN6DG），不是「红米 Note12」这种系列名；
//   - 系统版本取 系统族 + 主.次版本（Android 14.2 这类），补丁号不稳定且两端常不一致；
//   - 屏幕用物理分辨率 宽x高(px)，不用「6.7 寸」这种尺寸档位（同档位分辨率五花八门）；
//   - IP 取 IPv4 /24 段（前三段），同一运营商 NAT 池内的设备才会聚到一起；
//     /16 太粗会把整城/整省的人压成一个键，完全失去区分度。
// 指纹键只回答「是不是同一台设备的可能性」；时间间隔是独立的硬门限（见 engine.mjs），
// 不塞进指纹哈希 —— 否则阈值一变指纹就变，也无法对同一批事件重放。

export const FINGERPRINT_FIELDS = Object.freeze(['model', 'osVersion', 'screen', 'ipSegment']);

// 规范化机型：去空白、小写；保留型号代码里的逗号/连字符（如 iPhone15,2）。
export function normalizeModel(model) {
  return String(model ?? 'unknown').trim().toLowerCase().replace(/\s+/g, '');
}

// 规范化系统版本 → `${os}/${major}.${minor}`。
// os 只认 android / ios（其余归 unknown）；版本号只取前两段，缺 minor 补 0。
export function normalizeOsVersion(os, version) {
  const family = String(os ?? 'unknown').trim().toLowerCase();
  const m = /(\d+)(?:\.(\d+))?/.exec(String(version ?? ''));
  const major = m ? Number(m[1]) : 0;
  const minor = m && m[2] !== undefined ? Number(m[2]) : 0;
  return `${family}/${major}.${minor}`;
}

// 规范化屏幕 → `${width}x${height}` 物理像素（四舍五入到整数）。
export function normalizeScreen(width, height) {
  const w = Math.round(Number(width) || 0);
  const h = Math.round(Number(height) || 0);
  return `${w}x${h}`;
}

// 规范化 IP 段：prefix=24 取前三段（默认），prefix=16 取前两段；非法 IP 归 unknown。
export function normalizeIpSegment(ip, prefix = 24) {
  const parts = String(ip ?? '').trim().split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return 'unknown';
  const octets = parts.map((p) => Number(p));
  if (octets.some((o) => o > 255)) return 'unknown';
  const keep = prefix >= 24 ? 3 : prefix >= 16 ? 2 : 1;
  const padded = [...octets.slice(0, keep), ...Array(4 - keep).fill(0)];
  return padded.join('.');
}

// 把一次上报的原始指纹组件规范化成标准四元组。
// 输入既可以是 {model, os, osVersion, screenWidth, screenHeight, ip}，
// 也可以是已经摊平的 {model, osVersion, screen, ipSegment}。
export function normalizeFingerprint(raw = {}, { ipPrefix = 24 } = {}) {
  const osFamily = raw.os ?? raw.osFamily ?? '';
  const osVersion = raw.osVersion ?? raw.version ?? '';
  const screen =
    raw.screen ??
    normalizeScreen(raw.screenWidth ?? raw.width, raw.screenHeight ?? raw.height);
  const ip = raw.ip ?? raw.ipAddress ?? '';
  return {
    model: normalizeModel(raw.model ?? raw.deviceModel),
    osVersion: osVersion && String(osVersion).includes('/')
      ? String(osVersion).toLowerCase()
      : normalizeOsVersion(osFamily, osVersion),
    screen: String(screen),
    ipSegment: raw.ipSegment ?? normalizeIpSegment(ip, ipPrefix),
  };
}

// 指纹匹配键：稳定、可排序、跨进程一致（不依赖 Map 迭代顺序）。
export function fingerprintKey(fp, opts = {}) {
  const n = normalizeFingerprint(fp, opts);
  return `fp|${n.model}|${n.osVersion}|${n.screen}|${n.ipSegment}`;
}

// 稳定 32 位 FNV-1a（仅用于日志/分片；归因相等性一律用 fingerprintKey 字符串）。
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// 指纹区分度统计：键频分布、共享键占比、最大簇大小。
// 用来量化「同一机型同系统的人很多」到底有多严重，以及不同编码粒度的改善。
export function fingerprintCollisionStats(records, { keyOf = (r) => r.fpKey ?? fingerprintKey(r.fp) } = {}) {
  const freq = new Map();
  for (const r of records) {
    const k = keyOf(r);
    freq.set(k, (freq.get(k) ?? 0) + 1);
  }
  const counts = [...freq.values()].sort((a, b) => b - a);
  const total = records.length;
  const sharedRecords = counts.filter((c) => c > 1).reduce((s, c) => s + c, 0);
  return {
    distinctKeys: freq.size,
    totalRecords: total,
    maxKeySize: counts[0] ?? 0,
    meanKeySize: total / Math.max(1, freq.size),
    // 落在「被 ≥2 条记录共用」的键上的记录比例：越高说明裸指纹越容易张冠李戴。
    sharedKeyRecordFraction: total ? sharedRecords / total : 0,
    keySizeHistogram: counts.reduce((h, c) => {
      h[c] = (h[c] ?? 0) + 1;
      return h;
    }, {}),
  };
}
