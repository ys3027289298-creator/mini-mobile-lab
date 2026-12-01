
// 确定性 trace 生成器：同一 seed 产出同一串调用，保证重放判定稳定
// 真实环境里应替换成线上埋点采样，这里只负责提供一份可复现的输入

// mulberry32：无外部状态的种子 PRNG，避免 Math.random 破坏可重放性
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 高斯采样（Box-Muller），用两个确定性均匀数合成
function gaussian(rand, mu, sigma) {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// 方法画像：baseMs 为典型耗时，spreadMs 为离散度；
// lossRate 是「原生根本不回调」的概率（题目里某些机型的坑）；
// tailRate/tailMs 制造右尾；longRun 标记选图这类天生长跑方法
export const DEFAULT_PROFILES = {
  getVersion: { baseMs: 8, spreadMs: 3, lossRate: 0.01, tailRate: 0.03, tailMs: 40, qps: 12, priority: 3 },
  getLocation: { baseMs: 26, spreadMs: 9, lossRate: 0.02, tailRate: 0.05, tailMs: 160, qps: 5, priority: 2 },
  saveFile: { baseMs: 42, spreadMs: 14, lossRate: 0.02, tailRate: 0.06, tailMs: 260, qps: 4, priority: 2 },
  reportEvent: { baseMs: 12, spreadMs: 4, lossRate: 0.01, tailRate: 0.02, tailMs: 60, qps: 14, priority: 1 },
  // 反例：选图本身要跑很久，统一阈值必然误杀，必须单独给阈值
  pickImage: { baseMs: 2600, spreadMs: 700, lossRate: 0.03, tailRate: 0.1, tailMs: 4000, qps: 0.4, priority: 2, longRun: true },
};

// 生成一条 trace：calls 为发起事件，completions 为原生完成事件（不回调的调用没有对应项）
// burst：突发段配置，在 {at, durationMs} 窗口内把高频方法的到达压缩 burstFactor 倍
export function generateTrace({
  seed = 42,
  durationMs = 60_000,
  profiles = DEFAULT_PROFILES,
  burst = { at: 0.45, durationMs: 4000, factor: 4 },
} = {}) {
  const rand = mulberry32(seed);
  const calls = [];
  const completions = [];
  let seq = 0;

  for (const [method, prof] of Object.entries(profiles)) {
    // 低频方法（如 pickImage）按泊松到达；高频方法在时间窗内均匀铺点加抖动
    const count = Math.max(1, Math.round(durationMs * prof.qps / 1000));
    const times = [];
    if (prof.qps < 1) {
      let tt = 0;
      for (let i = 0; i < count; i++) {
        tt += -Math.log(Math.max(rand(), 1e-12)) / prof.qps * 1000;
        times.push(tt);
      }
    } else {
      for (let i = 0; i < count; i++) {
      let at = (i + rand()) * (durationMs / count);
      // 落入突发窗口的调用向窗口中心压缩，制造短时高并发
      const b0 = durationMs * burst.at;
      if (at >= b0 && at <= b0 + burst.durationMs) {
        at = b0 + (at - b0) / burst.factor;
      }
      times.push(at);
      }
    }

    for (const at of times) {
      if (at > durationMs) continue;
      const id = ++seq;
      calls.push({ id, method, at: Math.round(at) });
      // lossRate 命中：原生侧不回调，trace 里不产生 completion
      if (rand() < prof.lossRate) continue;
      let dur = Math.max(1, gaussian(rand, prof.baseMs, prof.spreadMs));
      if (rand() < prof.tailRate) dur += prof.tailMs * (0.5 + rand());
      completions.push({ id, method, at: Math.round(at + dur), durationMs: Math.round(dur) });
    }
  }

  // 事件按时间排序；同刻按 id 破并列，保证重放顺序确定
  calls.sort((a, b) => a.at - b.at || a.id - b.id);
  completions.sort((a, b) => a.at - b.at || a.id - b.id);
  return { seed, durationMs, profiles: structuredCloneSafe(profiles), calls, completions };
}

function structuredCloneSafe(obj) {
  return JSON.parse(JSON.stringify(obj));
}

// 按比例切出校准段：只用前一段观测定阈值，后一段检验误判率
export function splitTrace(trace, ratio = 0.6) {
  const cut = Math.round(trace.durationMs * ratio);
  const inWindow = (e) => e.at <= cut;
  return {
    cut,
    train: {
      ...trace,
      calls: trace.calls.filter(inWindow),
      completions: trace.completions.filter(inWindow),
    },
    test: {
      ...trace,
      calls: trace.calls.filter((e) => e.at > cut),
      completions: trace.completions.filter((e) => e.at > cut),
    },
  };
}
