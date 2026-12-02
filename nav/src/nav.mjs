// 导航栈：入栈出栈、返回、推送入口的层级补全、状态恢复、跳转去重。
//
// 旧实现的问题：从推送进入时只压入目标页，栈里只有一层，返回直接退出应用。
// 修复分三层，策略常量与纯函数见 src/policy.mjs：
//   1. 补全的层数 = 目标页在层级中的深度（层级由导航配置的 parent 声明，不从页面名猜）；
//   2. 构造出来的下层页面带 BACK_ONLY 标记，只用于返回，不参与正常跳转；
//   3. 冷启动先按带时间戳的快照恢复，太旧（> 24h）的快照不用，退回按层级补全。
import {
  BACK_ONLY_KEY,
  SNAPSHOT_MAX_AGE_MS,
  ancestorsOf,
  depthOf,
  isModal,
  normalizeNavConfig,
  planCompletion,
  snapshotUsable,
} from './policy.mjs';

function entryOf(route, params, at, backOnly = false) {
  const e = { route, params, at };
  if (backOnly) e[BACK_ONLY_KEY] = true;
  return e;
}

function isBackOnly(e) {
  return !!e?.[BACK_ONLY_KEY];
}

export function createNavStack({ config = null, root } = {}) {
  const cfg = config ? normalizeNavConfig(config) : null;
  const startRoute = cfg?.root ?? root ?? '/';
  const stack = [entryOf(startRoute, {}, 0)];

  // 只保留真实页面：构造页不属于用户的浏览路径，不能写进快照/恢复。
  function realEntries() {
    return stack
      .filter((s) => !isBackOnly(s))
      .map((s) => ({ route: s.route, params: { ...s.params } }));
  }

  function isCold() {
    // 冷启动：栈里只有初始根，且没有用户真实走过的内容。
    return stack.length === 1 && stack[0].route === (cfg?.root ?? startRoute) && !isBackOnly(stack[0]);
  }

  function pushReal(route, params) {
    stack.push(entryOf(route, params, stack.length, false));
    return { ok: true, depth: stack.length };
  }

  // 冷启动时把栈重建为「补全层 + 目标页」。层数由配置深度决定，构造层带 backOnly 标记。
  function rebuildCold(plan, route, params) {
    stack.length = 0;
    for (const layer of plan.layers) stack.push(entryOf(layer.route, {}, stack.length, true));
    pushReal(route, params);
    return { ok: true, mode: 'complete', depth: stack.length };
  }

  const api = {
    // 普通跳转：目标页是真实页面，参数来自调用方。
    // 栈顶是构造页时拒绝：构造页没有真实参数，不能作为跳转的起点（否则点进去参数是空的）。
    push(route, params = {}) {
      const top = stack[stack.length - 1];
      if (isBackOnly(top)) return { ok: false, reason: 'back_only_top', needMaterialize: true };
      // 连续跳同一页面是误触，直接忽略
      if (top.route === route) return { ok: false, reason: 'same_route' };
      return pushReal(route, params);
    },
    // 内部/补全用：压入一个构造页（仅用于返回）。只能由补全逻辑调用。
    pushBackOnly(route, params = {}) {
      stack.push(entryOf(route, params, stack.length, true));
      return { ok: true, depth: stack.length };
    },
    // 构造页在用户真正点它上面的入口之前，需要先补上真实参数、转为真实页。
    // 返回 false 表示栈顶本来就是真实页，无需处理。
    materialize(params = {}) {
      const top = stack[stack.length - 1];
      if (!isBackOnly(top)) return { ok: false, reason: 'not_back_only' };
      delete top[BACK_ONLY_KEY];
      top.params = { ...params };
      return { ok: true, route: top.route, params: top.params };
    },
    // 用户从构造页上点入口时的统一入口：先用页面真实数据把构造页「实体化」，
    // 再压入目标页。originParams 来自页面自身状态（如首页当前 tab / 频道），
    // 绝不沿用构造页的空参数。返回 jumped=false 表示无需实体化且目标被守卫拒绝。
    openFrom(route, params = {}, { originParams = {} } = {}) {
      const top = stack[stack.length - 1];
      let materialized = false;
      if (isBackOnly(top)) {
        api.materialize(originParams);
        materialized = true;
      }
      const r = api.push(route, params);
      return { ...r, materialized };
    },
    // replace 不增加栈深，用于登录后跳转；同样拒绝从构造页出发。
    replace(route, params = {}) {
      const top = stack[stack.length - 1];
      if (isBackOnly(top)) return { ok: false, reason: 'back_only_top', needMaterialize: true };
      stack[stack.length - 1] = entryOf(route, params, stack.length - 1, false);
      return { ok: true, depth: stack.length };
    },
    back() {
      if (stack.length <= 1) return { ok: false, reason: 'at_root' };
      stack.pop();
      return { ok: true, current: stack[stack.length - 1] };
    },
    // 回退到指定页（返回类操作，允许穿过构造页）
    popTo(route) {
      const i = stack.findIndex((s) => s.route === route);
      if (i < 0) return { ok: false, reason: 'not_found' };
      stack.length = i + 1;
      return { ok: true, current: stack[i] };
    },
    // 推送入口：从推送点进来的统一入口。三路：
    //   A. 冷启动 + 有效快照（时间戳合法且年龄 <= maxAgeMs）：先恢复用户的真实栈，再压目标页；
    //   B. 冷启动 + 无有效快照：按配置深度补全下层（构造层 backOnly），再压目标页；
    //   C. 应用已在运行：用户当前的真实栈优先，不拿快照覆盖，直接压目标页。
    //   弹窗类页面（kind='modal'）没有下层，补全层数为 0，栈里只有目标页自己。
    // 确定性：结果只由 (cfg, route, params, snapshot, now) 决定，不读随机/墙钟——
    // 同一条推送重放两次得到同一栈结构。
    enterFromPush({ route, params = {}, snapshot = null, now = () => Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
      if (!cfg) {
        // 没有配置就无从推导层级，退回旧行为：只压目标页，但明确告知调用方无法补全。
        const top = stack[stack.length - 1];
        if (top.route === route && !isBackOnly(top)) {
          stack[stack.length - 1] = entryOf(route, params, stack.length - 1, false);
          return { ok: true, mode: 'legacy_replace', depth: stack.length, completed: 0 };
        }
        pushReal(route, params);
        return { ok: true, mode: 'legacy', depth: stack.length, completed: 0, reason: 'no_config' };
      }

      const plan = planCompletion(cfg, route);
      if (!plan.ok) return { ok: false, reason: plan.reason };

      if (isCold()) {
        const usable = snapshotUsable(snapshot, { now, maxAgeMs });
        if (usable.ok) {
          api.restore(snapshot);
          const top = stack[stack.length - 1];
          if (top.route === route) {
            if (isBackOnly(top)) return { ok: false, reason: 'back_only_top', needMaterialize: true };
            stack[stack.length - 1] = entryOf(route, params, stack.length - 1, false);
          } else {
            pushReal(route, params);
          }
          return { ok: true, mode: 'restore', depth: stack.length, age: usable.age };
        }
        const r = rebuildCold(plan, route, params);
        return { ...r, reason: usable.reason, depthInHierarchy: plan.depth, modal: plan.modal };
      }

      // 应用已在运行：用户当前的真实栈优先，不拿快照覆盖。
      const top = stack[stack.length - 1];
      if (top.route === route) {
        if (isBackOnly(top)) return { ok: false, reason: 'back_only_top', needMaterialize: true };
        stack[stack.length - 1] = entryOf(route, params, stack.length - 1, false);
        return { ok: true, mode: 'append_replace', depth: stack.length, completed: 0, depthInHierarchy: plan.depth };
      }
      pushReal(route, params);
      return { ok: true, mode: 'append', depth: stack.length, completed: 0, depthInHierarchy: plan.depth };
    },
    get current() { return stack[stack.length - 1]; },
    get depth() { return stack.length; },
    get cold() { return isCold(); },
    // 当前是否停在构造页上（UI 可据此提示「此处不可跳转」/先 materialize）
    get onBackOnly() { return isBackOnly(stack[stack.length - 1]); },
    get syntheticCount() { return stack.filter(isBackOnly).length; },
    // 规范化结构：同一串操作重放两次应逐字段相等（含 backOnly 标记与 params）。
    structure() {
      return stack.map((s) => ({
        route: s.route,
        params: { ...s.params },
        backOnly: isBackOnly(s),
      }));
    },
    // 直接替换栈内容：跳过所有普通跳转的守卫，供「直接改栈内容」策略使用。
    // 入参是 [{ route, params?, backOnly? }]，返回新栈深。
    replaceContents(entries = []) {
      stack.length = 0;
      for (const e of entries) {
        if (!e || typeof e.route !== 'string') continue;
        stack.push(entryOf(e.route, { ...(e.params ?? {}) }, stack.length, !!e.backOnly));
      }
      return { ok: true, depth: stack.length };
    },
    // 快照：按栈结构保存 route/params，并保留 backOnly 标记。
    // 构造页照样进快照，但标记随行——恢复后它们仍然是「仅用于返回」的构造页，
    // 不会变成用户真实走过的页面。若只想拿用户的真实浏览路径，用 realSnapshot()。
    snapshot() {
      return stack.map((s) => {
        const e = { route: s.route, params: { ...s.params } };
        if (isBackOnly(s)) e[BACK_ONLY_KEY] = true;
        return e;
      });
    },
    // 只含真实页面（不含构造层）的快照，用于业务侧「最近浏览路径」。
    realSnapshot() { return realEntries(); },
    // 带时间戳的快照，用于冷启动恢复。savedAt 由注入时钟提供，便于测试与确定性重放。
    snapshotWithTimestamp({ now = () => Date.now(), realOnly = false } = {}) {
      return { savedAt: now(), stack: realOnly ? api.realSnapshot() : api.snapshot() };
    },
    // 恢复：栈结构（含构造页标记）原样还原，保证「恢复后再返回」与恢复前同构。
    restore(snap) {
      const list = Array.isArray(snap) ? snap : snap?.stack;
      if (!Array.isArray(list) || !list.length) return { ok: false, reason: 'bad_snapshot' };
      const clean = list.filter((s) => s && typeof s.route === 'string');
      if (!clean.length) return { ok: false, reason: 'bad_snapshot' };
      stack.length = 0;
      for (const s of clean) stack.push(entryOf(s.route, { ...(s.params ?? {}) }, stack.length, isBackOnly(s)));
      return { ok: true, depth: stack.length };
    },
    // 层级查询透传，方便调用方在推送入口前先从配置推导。
    depthOf(route) { return cfg ? depthOf(cfg, route) : -1; },
    ancestorsOf(route) { return cfg ? ancestorsOf(cfg, route) : []; },
    isModal(route) { return cfg ? isModal(cfg, route) : false; },
    get config() { return cfg; },
  };
  return api;
}
