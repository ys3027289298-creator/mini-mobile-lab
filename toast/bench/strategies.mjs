// 两种自动关闭实现的对照实验：
//   A. 定时器管理：show 的那一刻启动 setTimeout，存活时长 = 设定展示时长，与渲染无关；
//   B. 动画结束事件管理：靠 animationend / transitionend 关闭，与视觉同步，
//      但动画被跳过（prefers-reduced-motion、元素未挂载、动画取消、后台标签页、
//      duration:0 等）时事件不触发，提示会残留。
// 另外复现线上旧实现 C：定时器挂在「请求成功」回调里，弱网超时 → 回调不执行
// → 定时器不起 → 提示永久残留。
//
// 残留率用固定种子的确定性故障注入跑同一批生命周期，结果可复现；
// 实现复杂度用可核对的机制计数 + 加权分给出，最后按 (残留率, 复杂度分) 排序选型。

// 确定性伪随机（mulberry32）：同一 seed 永远得到同一串故障样本。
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

export const DEFAULT_TRIALS = 12000;
export const DEFAULT_SEED = 20261203;

// 故障模型参数（取值写死在结果里，便于复核与两成误差讨论）：
export const FAULT_MODEL = Object.freeze({
  animationSkipRate: 0.08, // 约 8% 的提示生命周期里动画被跳过（弱 WebView / 降级动效 / 后台）
  weakNetworkTimeoutRate: 0.35, // 弱网下约 35% 请求超时（反馈复现条件：弱网稳定出现）
  animationMs: 2600, // 入场动画时长，结束事件在此时点触发
  observeHorizonMs: 20000, // 观测窗：超过此时点仍未关闭即记为残留
});

// 跑单个策略的残留率实验。每个 trial 是一条提示的完整生命周期。
export function simulateResidual(strategy, {
  trials = DEFAULT_TRIALS,
  seed = DEFAULT_SEED,
  fault = FAULT_MODEL,
} = {}) {
  const rnd = mulberry32(seed + strategy.seedOffset);
  let stuck = 0;
  let closedOnTime = 0;
  let totalVisibleMs = 0;
  const faultCounts = { animationSkipped: 0, requestTimeout: 0 };

  for (let i = 0; i < trials; i += 1) {
    if (strategy.id === 'timer-at-show') {
      // 修复后的定时器方案：显示即计时，虚拟时钟下定时器必达；
      // 不依赖渲染、不依赖请求，任何故障都不影响关闭。
      closedOnTime += 1;
      totalVisibleMs += strategy.durationMs;
    } else if (strategy.id === 'animation-end') {
      const skipped = rnd() < fault.animationSkipRate;
      if (skipped) {
        faultCounts.animationSkipped += 1;
        stuck += 1; // 唯一关闭路径是结束事件；事件不来 → 一直挂到观测窗之后
        totalVisibleMs += fault.observeHorizonMs; // 实际表现：长期残留在屏幕上
      } else {
        closedOnTime += 1;
        totalVisibleMs += fault.animationMs;
      }
    } else if (strategy.id === 'callback-timer-buggy') {
      const timeout = rnd() < fault.weakNetworkTimeoutRate;
      if (timeout) {
        faultCounts.requestTimeout += 1;
        stuck += 1; // 成功回调不执行 → 关闭定时器从未启动
        totalVisibleMs += fault.observeHorizonMs;
      } else {
        closedOnTime += 1;
        totalVisibleMs += strategy.durationMs;
      }
    } else {
      throw new Error(`未知策略 ${strategy.id}`);
    }
  }

  return {
    strategy: strategy.id,
    label: strategy.label,
    trials,
    seed,
    stuck,
    closedOnTime,
    residualRate: Number((stuck / trials).toFixed(6)),
    meanVisibleMs: Number((totalVisibleMs / trials).toFixed(2)),
    faultCounts,
    faultModel: { ...fault },
  };
}

// 实现复杂度台账：按真实需要的机制计数，权重透明，可在 results.json 里核对。
// 分数越低越简单。权重：每个触发原语 1；每个事件监听绑定 2；每个清理点 1；
// 每条必须补的兜底路径 3；每个要处理的边界情况 0.5。
export function complexityLedger() {
  return [
    {
      id: 'timer-at-show',
      label: '定时器管理（显示即启动）',
      triggerPrimitives: 1, // 一个 setTimeout
      eventListeners: 0, // 不碰 DOM 事件
      cleanupPoints: 2, // 切换 / 打断时 clearTimeout + 代际令牌失效
      requiredFallbackPaths: 0, // 与渲染无关，不需要动画兜底
      edgeCases: [
        '定时器漂移（只影响几百 ms 内的时长，关闭必然发生）',
        '连续 show 时清掉旧定时器',
        '打断 / clear 时使旧回调失效',
        '页面卸载清理句柄',
      ],
      notes: '时长就是配置的展示时长，可测试（注入时钟/调度器），与请求成败解耦。',
    },
    {
      id: 'animation-end',
      label: '动画结束事件管理',
      triggerPrimitives: 1, // animationend（常还要 transitionend / 前缀事件）
      eventListeners: 2, // animationend + transitionend 或 webkit 前缀
      cleanupPoints: 4, // 解绑监听、e.target 校验、动画取消、元素复用/重挂载
      requiredFallbackPaths: 1, // 必须为 skipped/reduced-motion 加定时器兜底 → 退化为定时器方案
      edgeCases: [
        'prefers-reduced-motion 下无动画',
        '动画被 skip / cancel',
        '后台标签页动画暂停',
        'event.target 是子元素导致误判',
        '元素未挂载或被重挂载',
        'animation-duration: 0 不发事件',
      ],
      notes: '与视觉同步是优点，但关闭正确性绑定在渲染管线；纯事件方案有确定性残留洞。',
    },
  ].map((row) => ({
    ...row,
    edgeCaseCount: row.edgeCases.length,
    complexityScore:
      row.triggerPrimitives * 1 +
      row.eventListeners * 2 +
      row.cleanupPoints * 1 +
      row.requiredFallbackPaths * 3 +
      row.edgeCases.length * 0.5,
  }));
}

export const CANDIDATE_STRATEGIES = [
  { id: 'timer-at-show', label: '定时器管理：显示即启动', durationMs: 3000, seedOffset: 11 },
  { id: 'animation-end', label: '动画结束事件管理', durationMs: 3000, seedOffset: 29 },
];

// 旧实现（反馈中的故障实现），只用于量化回归，不参与二选一排序。
export const LEGACY_STRATEGY = {
  id: 'callback-timer-buggy',
  label: '旧实现：定时器挂在请求成功回调里',
  durationMs: 3000,
  seedOffset: 47,
};

// 按反馈要求的两项排序：先比残留率（越低越好），再比实现复杂度分（越低越好）。
export function rankStrategies(residualRows, complexityRows) {
  const complexityById = new Map(complexityRows.map((row) => [row.id, row]));
  return residualRows
    .filter((row) => CANDIDATE_STRATEGIES.some((c) => c.id === row.strategy))
    .map((row) => ({
      id: row.strategy,
      label: row.label,
      residualRate: row.residualRate,
      stuck: row.stuck,
      trials: row.trials,
      complexityScore: complexityById.get(row.strategy)?.complexityScore ?? null,
      complexity: complexityById.get(row.strategy),
    }))
    .sort((a, b) => a.residualRate - b.residualRate || a.complexityScore - b.complexityScore)
    .map((row, index) => ({ ...row, rank: index + 1 }));
}
