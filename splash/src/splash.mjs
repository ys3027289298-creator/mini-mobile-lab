
// 启动屏：最短展示、预加载完成、超时兜底、动画衔接
export function shouldHide({ elapsedMs, minShowMs, preloadDone, maxWaitMs }) {
  if (elapsedMs >= maxWaitMs) return { hide: true, reason: 'timeout' };
  if (preloadDone && elapsedMs >= minShowMs) return { hide: true, reason: 'ready' };
  return { hide: false };
}

// 预加载：多个任务并行，任一失败不该卡住启动
export async function preload(tasks, { failFast = false } = {}) {
  const results = await Promise.allSettled(tasks.map((t) => t()));
  const failed = results.filter((r) => r.status === 'rejected').length;
  const ok = failFast ? failed === 0 : true;
  return { ok, failed, total: results.length };
}

// 进度：按任务数均分，不按耗时（耗时不可预知，进度条会卡）
export function progressOf(done, total) {
  if (total <= 0) return 1;
  return Math.min(1, done / total);
}

// 动画衔接：启动屏淡出比直接消失观感好，时长由「可感知延迟」定出
export function fadeOutMs(reducedMotion) {
  return reducedMotion ? 0 : 200;
}
