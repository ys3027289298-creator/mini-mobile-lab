
// 权限：状态机、被拒后引导、批量申请
//
// 三个关键参数（都来自用户反馈，不要随手调）：
// 1. 并发申请的串行化方式——按权限 key 复用 in-flight Promise，
//    同一权限的并发调用只有第一个真正弹窗，其余等同一个结果，
//    避免三个并发调用同时发现没权限、同时弹三次窗。
// 2. 冷却期 COOLDOWN_MS——由「用户重新考虑的概率随时间的变化」定出，
//    经验拐点是七天：短于七天再问会惹恼用户，长于七天用户想用时找不到入口。
//    误差容忍不超过两成（5.6～8.4 天），默认取整七天。
// 3. 核心功能判定——由「该权限缺失时功能可用性」定出，
//    availability 为 0 即核心：不授权就完全用不了，冷却期不适用，
//    被拒后直接引导去设置页，省掉中间的等待。
//    例外：系统层面一次性（本次允许）的权限，下次调用本就要重新申请，
//    按权限类型豁免冷却，否则冷却会挡住正常使用。

export const DAY_MS = 24 * 60 * 60 * 1000;
export const COOLDOWN_MS = 7 * DAY_MS;
export const STATES = ['unknown', 'granted', 'denied', 'blocked'];

// 申请结果三种，必须分别处理：granted 已授权 / denied 临时拒绝（可再问）/
// blocked 永久拒绝（勾选不再询问，只能去设置页）。混为一谈就会把永久拒绝
// 当临时拒绝，之后反复尝试、反复弹窗。
export function createPermission({ now = () => Date.now(), cooldownMs = COOLDOWN_MS } = {}) {
  // status: unknown | granted | denied | blocked
  const state = new Map();
  const deniedAt = new Map();   // 临时拒绝的时间戳，冷却期从这里算
  const inflight = new Map();   // key -> 正在进行的申请 Promise，串行化靠它
  const descs = new Map();      // 权限描述：{ availability, kind }

  // 注册权限元数据。availability：缺权限时功能可用性（0=核心功能）；
  // kind: 'normal' 普通 | 'oneshot' 系统一次性（本次允许）
  function describe(p, { availability = 1, kind = 'normal' } = {}) {
    descs.set(p, { availability, kind });
  }
  const isCore = (p) => (descs.get(p)?.availability ?? 1) === 0;
  const isOneshot = (p) => descs.get(p)?.kind === 'oneshot';

  return {
    describe,
    status(p) { return state.get(p) ?? 'unknown'; },
    // 首次申请：用户同意 granted，拒绝 denied，勾选不再询问 blocked
    request(p, answer) {
      const cur = this.status(p);
      if (cur === 'granted') return { ok: true, status: 'granted', skipped: true };
      if (cur === 'blocked') return { ok: false, status: 'blocked', mustSettings: true };
      const next = answer === 'yes' ? 'granted' : answer === 'never' ? 'blocked' : 'denied';
      state.set(p, next);
      if (next === 'denied') deniedAt.set(p, now());
      else deniedAt.delete(p);
      // blocked 只有设置页一条路；denied 的核心功能也直接引导设置页（见 ensure）
      return {
        ok: next === 'granted',
        status: next,
        mustSettings: next === 'blocked',
      };
    },
    // 再拒一次且勾选不再询问 → blocked，只能去设置页
    denyTwice(p) {
      if (this.status(p) === 'denied') { state.set(p, 'blocked'); deniedAt.delete(p); return 'blocked'; }
      state.set(p, 'denied');
      deniedAt.set(p, now());
      return 'denied';
    },
    // 一次性权限被「本次允许」消费后回到 unknown，下次调用重新申请
    consume(p) {
      if (isOneshot(p) && this.status(p) === 'granted') {
        state.set(p, 'unknown');
        return true;
      }
      return false;
    },
    // 冷却期剩余毫秒；不适用冷却（核心功能 / 一次性权限 / 非 denied）返回 0
    cooldownLeft(p) {
      if (this.status(p) !== 'denied') return 0;
      if (isCore(p) || isOneshot(p)) return 0;
      const at = deniedAt.get(p) ?? 0;
      return Math.max(0, at + cooldownMs - now());
    },
    reset(p) { state.delete(p); deniedAt.delete(p); inflight.delete(p); },
    snapshot() { return Object.fromEntries(state); },

    // 统一入口：检查、串行化、冷却、核心/一次性分流都收敛在这里。
    // ask 为真正弹窗的函数；返回的 prompts 表示本次调用是否产生了弹窗，
    // 同一批并发调用重放，弹窗次数必须稳定一致（确定性）。
    async ensure(p, ask) {
      const cur = this.status(p);

      if (cur === 'granted') return { ok: true, status: 'granted', prompts: 0 };

      // 永久拒绝：只有设置页一条路，绝不当临时拒绝重试
      if (cur === 'blocked') {
        return { ok: false, status: 'blocked', mustSettings: true, prompts: 0 };
      }

      if (cur === 'denied') {
        // 核心功能不授权就用不了：不等待冷却，直接引导去设置页
        if (isCore(p)) {
          return { ok: false, status: 'denied', mustSettings: true, core: true, prompts: 0 };
        }
        // 一次性权限下次调用本就要重新申请，冷却会挡住正常使用，豁免
        if (!isOneshot(p)) {
          const left = this.cooldownLeft(p);
          if (left > 0) {
            return { ok: false, status: 'denied', cooldown: true, retryAfter: left, prompts: 0 };
          }
        }
      }

      // 串行化：已有同权限申请在飞就复用，不再发起第二次弹窗
      if (inflight.has(p)) {
        const r = await inflight.get(p);
        return { ...r, prompts: 0, shared: true };
      }

      const job = (async () => {
        try {
          const answer = await ask(p);
          const r = this.request(p, answer);
          // denied 的核心功能：同步状态机只记 denied，引导动作在这里补上
          if (r.status === 'denied' && isCore(p)) {
            return { ok: false, status: 'denied', mustSettings: true, core: true, prompts: 1 };
          }
          return { ...r, prompts: 1 };
        } finally {
          inflight.delete(p);
        }
      })();
      inflight.set(p, job);
      return job;
    },
  };
}

// 批量申请：串行走统一入口，任一失败就汇总，不静默
export async function requestAll(perm, list, ask) {
  const results = [];
  let prompts = 0;
  for (const p of list) {
    const r = await perm.ensure(p, ask);
    prompts += r.prompts ?? 0;
    results.push({ p, status: r.status, mustSettings: r.mustSettings === true });
  }
  return { results, prompts, allGranted: results.every((r) => r.status === 'granted') };
}
