// 两种跳转方式对照：直接改栈内容 vs 重新走一遍导航流程。
//
//   direct（直接改栈内容）：一次性把栈替换成目标结构，最快；但守卫（路由声明、
//     参数必填、登录、去重、同页抑制）全部绕过——跳转的「合法性」没人检查。
//   replay（重新走导航流程）：从当前栈出发，逐层 push 直到目标页，风格与用户
//     真实跳转完全一致；每一步都过守卫，慢，但逻辑一致。
//
// 两者各算一次「跳转耗时」与「守卫覆盖率」，按这两项排序选一个：
//   1. 先按调用方要求的最低守卫覆盖率过滤（requiredCoverage，默认 0）；
//   2. 过关者按耗时升序、覆盖率降序、名称字典序破并列，取第一个。
// 因此：补全构造下层（构造页本来就不该参与跳转逻辑）→ 选 direct；
//       真实用户跳转（必须过守卫）→ 选 replay。
export const GUARD_NAMES = Object.freeze([
  'route_declared', // 目标路由在导航配置里声明过
  'param_required', // 必填参数非空
  'auth', // 需要登录的页面已登录
  'dedupe', // 同一链接窗口内去重
  'same_route', // 栈顶已是目标页，抑制重复跳转
]);

// 成本模型：毫秒，常量集中，bench 可复核。数值取本机一次典型守卫检查的量级。
export const JUMP_COST_MS = Object.freeze({
  guardMs: 0.12, // 一次守卫检查
  stepMs: 0.04, // 一层导航步骤（含该层守卫编排）
  writeMs: 0.003, // 一次栈项替换
});

// 默认守卫集合；调用方可注入自己的守卫函数（返回 true 表示放行）。
export function defaultGuards({ loggedIn = true } = {}) {
  return [
    { name: 'route_declared', check: (ctx) => ctx.declared !== false },
    { name: 'param_required', check: (ctx) => ctx.paramsOk !== false },
    { name: 'auth', check: (ctx) => (ctx.requiresAuth ? loggedIn : true) },
    { name: 'dedupe', check: (ctx) => !ctx.isDuplicate },
    { name: 'same_route', check: (ctx) => ctx.topRoute !== ctx.route },
  ];
}

// 各算一次：耗时与守卫覆盖率。
//   steps：本次跳转要经过的导航步骤数（层数）。
//   guards：会参与的守卫总数。
//   requiredGuards：本次必须通过的守卫数（默认全部）。
export function scoreStrategies({ steps = 1, guardCount = GUARD_NAMES.length } = {}) {
  const direct = {
    name: 'direct',
    jumpMs: steps * JUMP_COST_MS.writeMs,
    guardsRun: 0,
    guardCoverage: guardCount > 0 ? 0 : 1, // 没有守卫时两者覆盖率都记 1
    note: '最快，但绕过全部守卫',
  };
  const replay = {
    name: 'replay',
    jumpMs: steps * JUMP_COST_MS.stepMs + guardCount * JUMP_COST_MS.guardMs,
    guardsRun: guardCount,
    guardCoverage: 1,
    note: '慢，但与真实跳转逻辑一致',
  };
  return { direct, replay };
}

// 按「守卫覆盖率达标 → 耗时升序 → 覆盖率降序 → 名称」排序，取第一个。
export function rankStrategies(scores, { requiredCoverage = 0 } = {}) {
  const list = scores.map((s) => ({ ...s }));
  list.sort((a, b) => {
    const ea = a.guardCoverage >= requiredCoverage ? 0 : 1;
    const eb = b.guardCoverage >= requiredCoverage ? 0 : 1;
    if (ea !== eb) return ea - eb; // 不达标的排最后
    if (a.jumpMs !== b.jumpMs) return a.jumpMs - b.jumpMs; // 快者优先
    if (a.guardCoverage !== b.guardCoverage) return b.guardCoverage - a.guardCoverage; // 平手时覆盖高者优先
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; // 字典序，保证确定性
  });
  return { chosen: list[0], ranked: list };
}

export function chooseJumpStrategy({ steps = 1, guardCount = GUARD_NAMES.length, requiredCoverage = 0 } = {}) {
  const scores = scoreStrategies({ steps, guardCount });
  return rankStrategies([scores.direct, scores.replay], { requiredCoverage });
}

// 实际执行 direct：直接替换栈内容。不跑任何守卫，成功与否只看入参结构。
export function runDirect(stack, entries) {
  const t0 = hrnow();
  const r = stack.replaceContents(entries);
  const jumpMs = hrnow() - t0;
  return { ok: r.ok, jumpMs, guardsRun: [], guardsSkipped: [...GUARD_NAMES], depth: r.depth };
}

// 实际执行 replay：逐层 push 到目标页，每层都过守卫；任一守卫拒绝就停在原地。
//   target: { route, params }
//   guards: [{ name, check(ctx) }]
//   ctx: 由调用方提供的上下文（declared/paramsOk/requiresAuth/loggedIn/...）
export function runReplay(stack, target, guards = defaultGuards(), ctx = {}) {
  const t0 = hrnow();
  const ran = [];
  const blocked = [];
  let stoppedAt = null;
  for (const g of guards) {
    ran.push(g.name);
    if (!g.check({ ...ctx, route: target.route, params: target.params, topRoute: stack.current.route })) {
      blocked.push(g.name);
      stoppedAt = g.name;
      break;
    }
  }
  let pushed = false;
  if (!blocked.length) pushed = stack.push(target.route, target.params).ok;
  const jumpMs = hrnow() - t0;
  return { ok: !blocked.length && pushed, jumpMs, guardsRun: ran, guardsSkipped: GUARD_NAMES.filter((n) => !ran.includes(n)), blocked, stoppedAt, depth: stack.depth };
}

// 高精度时钟：优先 performance.now（单调、纳秒级），否则回退 Date.now。
export function hrnow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}
