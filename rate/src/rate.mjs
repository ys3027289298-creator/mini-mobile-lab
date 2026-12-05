
// 评分引导：触发条件、频率上限、正负反馈分流
export function shouldAsk(ctx, { minLaunches = 5, minDays = 3, cooldownDays = 90 } = {}) {
  if (ctx.promptedAt) {
    const days = (ctx.now - ctx.promptedAt) / 86400000;
    if (days < cooldownDays) return { ask: false, reason: 'cooldown', waitDays: Math.ceil(cooldownDays - days) };
  }
  if (ctx.negativeEvent) return { ask: false, reason: 'just_failed' };
  if ((ctx.launches ?? 0) < minLaunches) return { ask: false, reason: 'too_new' };
  if ((ctx.daysSinceInstall ?? 0) < minDays) return { ask: false, reason: 'too_early' };
  return { ask: true };
}

// 分流：先问满意度，不满意的引导去反馈而不是去商店打一星
export function route(satisfied) {
  if (satisfied === true) return { to: 'store', text: '去评分' };
  if (satisfied === false) return { to: 'feedback', text: '告诉我们哪里不好' };
  return { to: 'none' };
}

// 上限：一个版本最多问一次，且整个生命周期不超过两次
export function budget(history, { perVersion = 1, lifetime = 2 } = {}) {
  if (history.length >= lifetime) return { ok: false, reason: 'lifetime' };
  return { ok: true, remaining: lifetime - history.length };
}

// 时机：不要在启动首屏或关键流程中间弹，要等一次「完成」之后
export function goodMoment(event) {
  return ['task_completed', 'purchase_done', 'session_end'].includes(event);
}
