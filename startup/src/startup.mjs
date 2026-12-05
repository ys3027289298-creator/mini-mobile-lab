
// 启动：三段拆分、按需注册、首屏资源打包、启动屏展示、冷启动确定性重放

export const PHASES = ['framework', 'data', 'frame'];
export const DEFAULT_READ = { seekMs: 4, perByteMs: 0.00002 };

// 首屏时间 = 框架初始化 + 数据请求 + 首帧渲染；先看各段占比，别把启动屏当瓶颈
export function splitStartup(timings = {}) {
  const values = {};
  for (const k of PHASES) values[k] = Math.max(0, Number(timings[k]) || 0);
  const total = PHASES.reduce((s, k) => s + values[k], 0);
  const shares = {};
  for (const k of PHASES) shares[k] = total > 0 ? values[k] / total : 0;
  let dominant = null;
  for (const k of PHASES) if (dominant === null || values[k] > values[dominant]) dominant = k;
  if (total === 0) dominant = null;
  return { values, total, shares, dominant };
}

// 首屏渲染真正依赖的模块集合：从入口沿 requires 取传递闭包。
// 这是注册边界的唯一依据，不按目录/包名前缀分组。
export function startupClosure({ entry, requires = {} } = {}) {
  const seen = new Set();
  const order = [];
  const visit = (m) => {
    if (seen.has(m)) return;
    seen.add(m);
    for (const dep of requires[m] ?? []) visit(dep);
    order.push(m);
  };
  if (entry != null) visit(entry);
  return order;
}

// 按需注册：首屏闭包内的先注册（依赖在前），其余等空闲再补
export function planRegistration({ modules = [], requires = {}, entry, initMs = {} } = {}) {
  const closure = startupClosure({ entry, requires });
  const inClosure = new Set(closure);
  const known = new Set(modules);
  const eager = closure.filter((m) => known.has(m));
  const missing = closure.filter((m) => !known.has(m));
  const deferred = modules.filter((m) => !inClosure.has(m));
  const cost = (list) => list.reduce((s, m) => s + Math.max(0, Number(initMs[m]) || 0), 0);
  const eagerMs = cost(eager);
  const deferredMs = cost(deferred);
  const totalInitMs = eagerMs + deferredMs;
  return {
    eager,
    deferred,
    missing,
    eagerMs,
    deferredMs,
    savedMs: deferredMs,
    savedRatio: totalInitMs > 0 ? deferredMs / totalInitMs : 0,
  };
}

// 首屏资源打包：只把首屏必需的资源打进一个包，其余的留在按需加载里。
// 冷启动要少读盘，一次随机读比多次随机读省的是寻道，不是字节量。
export function packFirstScreen({ resources = [], required = [] } = {}) {
  const need = required instanceof Set ? required : new Set(required ?? []);
  const names = new Set(resources.map((r) => r.name));
  const bundle = [];
  const excluded = [];
  let bytes = 0;
  for (const r of resources) {
    if (need.has(r.name)) {
      bundle.push(r.name);
      bytes += Math.max(0, Number(r.bytes) || 0);
    } else {
      excluded.push(r.name);
    }
  }
  const missing = [...need].filter((n) => !names.has(n));
  return { bundle, bytes, excluded, missing, reads: bundle.length };
}

// 冷读耗时：每次随机读一次寻道，加上按字节的传输成本（同样字节量打包前后不变）
export function coldReadMs({ reads = 0, bytes = 0 } = {}, opts = DEFAULT_READ) {
  const r = Math.max(0, Number(reads) || 0);
  if (r === 0) return 0;
  return r * Math.max(0, opts.seekMs ?? DEFAULT_READ.seekMs) +
    Math.max(0, Number(bytes) || 0) * Math.max(0, opts.perByteMs ?? DEFAULT_READ.perByteMs);
}

// 打包收益：字节不变，省下的是「文件数 - 1」次寻道
export function packingGain(packed, opts = DEFAULT_READ) {
  const bytes = packed?.bytes ?? 0;
  const files = packed?.reads ?? packed?.bundle?.length ?? 0;
  const beforeMs = coldReadMs({ reads: files, bytes }, opts);
  const afterMs = coldReadMs({ reads: files > 0 ? 1 : 0, bytes }, opts);
  return {
    beforeMs,
    afterMs,
    savedMs: beforeMs - afterMs,
    savedRatio: beforeMs > 0 ? (beforeMs - afterMs) / beforeMs : 0,
  };
}

// 两个冷启动优化方向对照：打包（省寻道） vs 裁代码（省字节）
export function compareColdFixes({ files, bytes, slimRatio = 0.3 } = {}, opts = DEFAULT_READ) {
  const bundleSavedMs = Math.max(0, files - 1) * opts.seekMs;
  const slimSavedMs = Math.max(0, bytes) * slimRatio * opts.perByteMs;
  return {
    bundleSavedMs,
    slimSavedMs,
    better: bundleSavedMs >= slimSavedMs ? 'bundle' : 'slim',
  };
}

// 启动屏：最短展示只是下限，真正关闭时间由首帧就绪决定。
// 下限高于首帧就成了用固定时长掩盖问题，返回 limitedBy 便于暴露。
export function planSplash({ firstFrameMs = 0, minShowMs = 0 } = {}) {
  const frame = Math.max(0, Number(firstFrameMs) || 0);
  const floor = Math.max(0, Number(minShowMs) || 0);
  const visibleMs = Math.max(frame, floor);
  let limitedBy = 'firstFrame';
  if (floor > frame) limitedBy = 'minShow';
  else if (floor === frame) limitedBy = 'both';
  return {
    minShowMs: floor,
    firstFrameMs: frame,
    visibleMs,
    beyondFloorMs: Math.max(0, frame - floor),
    limitedBy,
  };
}

// 两条优化路线各测一次启动耗时与后台干扰，按这两项排序选一个
export function rankStrategies(strategies = []) {
  const ranked = strategies
    .map((s) => ({
      name: s.name,
      launchMs: Math.max(0, Number(s.launchMs) || 0),
      interferenceMs: Math.max(0, Number(s.interferenceMs ?? s.backgroundMs) || 0),
    }))
    .sort((a, b) => a.launchMs - b.launchMs || a.interferenceMs - b.interferenceMs)
    .map((s, i) => ({ ...s, rank: i + 1 }));
  return { chosen: ranked[0] ?? null, ranked };
}

// 结论校验：估算与实测的相对误差，默认允许两成以内
export function withinTolerance(estimated, actual, tolerance = 0.2) {
  const a = Math.abs(Number(actual) || 0);
  const e = Math.abs(Number(estimated) || 0);
  if (a === 0) return { within: e === 0, relError: e === 0 ? 0 : Infinity };
  const relError = Math.abs(e - a) / a;
  return { within: relError <= tolerance, relError };
}

// 确定性伪随机：同一 seed 永远同一序列，冷启动重放不引入新噪声
export function createRng(seed = 1) {
  let a = (Number(seed) >>> 0) || 1;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normTiming(v) {
  if (typeof v === 'number') return { baseMs: Math.max(0, v), jitterMs: 0 };
  const t = v ?? {};
  return {
    baseMs: Math.max(0, Number(t.baseMs) || 0),
    jitterMs: Math.max(0, Number(t.jitterMs) || 0),
  };
}

const round1 = (x) => Math.round(x * 10) / 10;

// 一次冷启动：把分段计时、注册、打包、启动屏串起来。
// 同一 spec + seed 输出完全一致，可直接拿来重放对比。
export function simulateColdStart(spec = {}, { seed = 1 } = {}) {
  const rand = createRng(seed);
  const values = {};
  for (const k of PHASES) {
    const t = normTiming(spec.timings?.[k]);
    values[k] = t.baseMs + t.jitterMs * rand();
  }
  const phaseMs = {};
  for (const k of PHASES) phaseMs[k] = round1(values[k]);
  const split = splitStartup(phaseMs);

  const registration = planRegistration({
    modules: spec.modules,
    requires: spec.requires,
    entry: spec.entry,
    initMs: spec.initMs,
  });
  const packed = packFirstScreen({ resources: spec.resources, required: spec.required });
  const gain = packingGain(packed, spec.read);
  const splash = planSplash({
    firstFrameMs: split.total,
    minShowMs: spec.splash?.minShowMs ?? 0,
  });
  const strategies = rankStrategies(spec.strategies);

  return {
    seed,
    phaseMs,
    totalMs: round1(split.total),
    split,
    registration,
    resources: { ...packed, ...gain },
    splash,
    strategies,
  };
}

// 同一份冷启动重放若干次：每次由主 seed 派生，分布可完全复现
export function replay(spec, runs = 5, { seed = 1 } = {}) {
  const n = Math.max(1, Math.floor(runs));
  const results = [];
  for (let i = 0; i < n; i++) results.push(simulateColdStart(spec, { seed: seed + i }));
  const totals = results.map((r) => r.totalMs);
  const sum = totals.reduce((a, b) => a + b, 0);
  return {
    runs: results,
    totals,
    minMs: Math.min(...totals),
    maxMs: Math.max(...totals),
    avgMs: round1(sum / n),
  };
}
