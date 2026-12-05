
// 页面生命周期里用到的数值常量集中在这里，便于 bench 与运行时共用同一组数。

// 内存压力档位 → 保活比例的缩放系数。压力高时收缩、低时放宽。
export const MEMORY_PRESSURE = Object.freeze({
  low: { keepFactor: 1.5, label: '内存宽裕' },
  medium: { keepFactor: 1.0, label: '内存适中' },
  high: { keepFactor: 0.75, label: '内存偏紧' },
  critical: { keepFactor: 0, label: '内存告急，只留当前页' },
});

// 保活绝对上限：防止无限保活把内存耗光。按「页数 × 单页均值」估算后的硬顶。
export const KEEPALIVE_LIMITS = Object.freeze({
  maxKeepAlive: 8, // 单进程最多保活 8 页
  minKeepAlive: 1,
});
