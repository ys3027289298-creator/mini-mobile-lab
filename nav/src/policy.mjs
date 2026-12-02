// 导航补全的策略常量与纯函数。
//
// 三个结论的常量集中在这里，调参只改一处：
//   1. 补全层数 = 目标页在层级中的深度（层级由 config.nodes 的 parent 声明，不从页面名猜）。
//   2. 构造出来的下层页面带 backOnly 标记，只用于返回，不参与正常跳转。
//   3. 快照带 savedAt，只有「时间戳合法且年龄 <= 24h」才恢复。

// 快照最大年龄：24 小时。
// 依据：进程被杀到冷启动的间隔通常在同一天内；超过一天，用户上次的浏览路径
// 基本已经无关（详情页里的商品/文章早已换掉），恢复只会带用户回到不相关的位置。
// 24h 是「当天会话」的上界；可接受带约 19.2–28.8h（±20%）。
export const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// 构造页面的标记字段。跳转逻辑只认这个结构字段，不靠路由名匹配。
export const BACK_ONLY_KEY = 'backOnly';

// 配置里把一个路由声明为弹窗类页面：它没有下层，补全不会为它造父页。
export const MODAL_KIND = 'modal';

// 默认根路由。
export const DEFAULT_ROOT = '/';

// 归一化导航配置。输入允许两种写法：
//   nodes: [{ route, parent, kind? }]
//   nodes: { '/route': { parent, kind } }
// parent 是父路由名（根为 null/undefined），根可以用 config.root 另行指定。
// 不从页面名猜父子关系。
export function normalizeNavConfig(config = {}) {
  const raw = config?.nodes ?? config ?? {};
  const root = config?.root ?? DEFAULT_ROOT;
  // 已经归一化过的配置（nodes 是 Map）直接复用，幂等。
  if (raw instanceof Map) {
    return { nodes: new Map(raw), root };
  }
  const nodes = new Map();
  const entries = Array.isArray(raw)
    ? raw.map((n) => [n.route, n])
    : Object.entries(raw).map(([route, n]) => [route, { ...n, route }]);
  for (const [route, n] of entries) {
    if (!route) continue;
    nodes.set(route, {
      route,
      parent: n.parent ?? null,
      kind: n.kind ?? 'page',
    });
  }
  return { nodes, root };
}

function chainOf(cfg, route) {
  if (!cfg.nodes.has(route)) return { ok: false, reason: 'unknown_route', chain: [], depth: -1 };
  const out = [];
  const seen = new Set([route]);
  let cur = route;
  while (true) {
    const parent = cfg.nodes.get(cur).parent;
    if (parent == null) return { ok: true, chain: out.slice().reverse(), depth: out.length };
    if (seen.has(parent)) return { ok: false, reason: 'cycle', chain: [], depth: -1 };
    seen.add(parent);
    if (!cfg.nodes.has(parent)) {
      // 未声明的父节点：恰为配置根时合法终止，否则视为链断（声明有误，不猜）。
      if (parent === cfg.root) {
        out.push(parent);
        return { ok: true, chain: out.slice().reverse(), depth: out.length };
      }
      return { ok: false, reason: 'broken_chain', chain: [], depth: -1 };
    }
    out.push(parent);
    cur = parent;
  }
}

// 目标页的祖先链（自顶向下，不含目标页本身）。
export function ancestorsOf(cfg, route) {
  return chainOf(cfg, route).chain;
}

// 目标页在层级中的深度 = 从它沿 parent 走到根的边数 = 祖先层数。
// 例：'/' → '/list' → '/list/item' 的目标页深度 2，压 2 层下层，再压目标页。
export function depthOf(cfg, route) {
  return chainOf(cfg, route).depth;
}

export function isModal(cfg, route) {
  return cfg.nodes.get(route)?.kind === MODAL_KIND;
}

// 开推送时需要的下层：由配置声明推导。弹窗类页面没有下层，返回空层。
// 不能从页面名猜父子关系：未登记的路由或断链的配置返回 ok=false，调用方退回旧行为。
export function planCompletion(cfg, route) {
  if (!cfg.nodes.has(route)) return { ok: false, reason: 'unknown_route', layers: [], depth: -1, modal: false };
  const modal = isModal(cfg, route);
  if (modal) return { ok: true, depth: 0, modal: true, layers: [] };
  const c = chainOf(cfg, route);
  if (!c.ok) return { ok: false, reason: c.reason, layers: [], depth: -1, modal: false };
  return {
    ok: true,
    depth: c.depth,
    modal: false,
    // 构造的下层：参数为空，只用于返回。
    layers: c.chain.map((r) => ({ route: r, params: {}, backOnly: true })),
  };
}

// 快照是否可恢复：带 savedAt，三个条件同时成立——
//   1. stack 是非空数组；savedAt 是合法数字且不是未来时间（未来时间戳不可信）；
//   2. 年龄 >= 0；
//   3. 年龄 <= maxAgeMs（默认 24h，太旧的不用）。
export function snapshotUsable(snapshot, { now = () => Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return { ok: false, reason: 'missing' };
  const { savedAt, stack } = snapshot;
  if (!Array.isArray(stack) || !stack.length) return { ok: false, reason: 'bad_stack' };
  if (!Number.isFinite(savedAt)) return { ok: false, reason: 'bad_timestamp' };
  const age = now() - savedAt;
  if (age < 0) return { ok: false, reason: 'future_timestamp' };
  if (age > maxAgeMs) return { ok: false, reason: 'stale', age };
  return { ok: true, age };
}

// 冷启动的恢复判定：有效快照则恢复，否则按层级补全。
export function coldStartPlan(snapshot, { cfg, route, now = () => Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
  const usable = snapshotUsable(snapshot, { now, maxAgeMs });
  if (usable.ok) return { mode: 'restore', snapshot, age: usable.age };
  return { mode: 'complete', reason: usable.reason, depth: depthOf(cfg, route) };
}
