// 固定种子随机源：仿真里所有随机性都经过这里，保证同一种子重放得到同一批事件。
// 不使用 Math.random / Date.now —— 归因结果的可复现性是硬性验收项。

// mulberry32：小巧、确定性、分布足够均匀的 32 位 PRNG。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// [0,1) 均匀数
export function uniform(rng) {
  return rng();
}

// [min, max] 闭区间整数
export function randInt(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}

// 按权重抽一个下标；weights 不必归一化，长度与 items 一致。
export function weightedIndex(rng, weights) {
  const total = weights.reduce((s, w) => s + Math.max(0, w), 0);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(0, weights[i]);
    if (r < 0) return i;
  }
  return weights.length - 1;
}

export function weightedPick(rng, items, weights) {
  return items[weightedIndex(rng, weights)];
}

// 伯努利试验
export function bernoulli(rng, p) {
  return rng() < p;
}

// 对数正态分布（单位：分钟）。median = exp(mu)，sigma 是对数标准差。
// 用 Box-Muller 生成标准正态；点击→安装耗时是右偏分布（下载+安装+打开，长尾），
// 对数正态比正态更贴近真实，且分位数可解析复核。
export function lognormalMinutes(rng, mu, sigma) {
  const u = Math.max(rng(), Number.EPSILON);
  const v = rng();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.exp(mu + sigma * z);
}

// 从数组里确定性地洗牌（Fisher–Yates，使用注入的 rng）；本项目目前未直接使用，
// 保留给需要打乱顺序的夹具，保证洗牌结果也随种子固定。
export function shuffled(rng, arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
