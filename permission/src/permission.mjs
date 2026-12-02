
// 权限：状态机、被拒后引导、批量申请
const STATES = ['unknown', 'granted', 'denied', 'blocked'];

export function createPermission() {
  const state = new Map();
  return {
    status(p) { return state.get(p) ?? 'unknown'; },
    // 首次申请：用户同意 granted，拒绝 denied
    request(p, answer) {
      const cur = this.status(p);
      if (cur === 'granted') return { ok: true, status: 'granted', skipped: true };
      if (cur === 'blocked') return { ok: false, status: 'blocked', mustSettings: true };
      const next = answer === 'yes' ? 'granted' : 'denied';
      state.set(p, next);
      return { ok: next === 'granted', status: next, mustSettings: false };
    },
    // 再拒一次且勾选不再询问 → blocked，只能去设置页
    denyTwice(p) {
      if (this.status(p) === 'denied') { state.set(p, 'blocked'); return 'blocked'; }
      state.set(p, 'denied'); return 'denied';
    },
    reset(p) { state.delete(p); },
    snapshot() { return Object.fromEntries(state); },
  };
}

// 批量申请：任一失败就汇总，不静默
export async function requestAll(perm, list, ask) {
  const results = [];
  for (const p of list) {
    const cur = perm.status(p);
    if (cur === 'granted') { results.push({ p, status: 'granted' }); continue; }
    if (cur === 'blocked') { results.push({ p, status: 'blocked', mustSettings: true }); continue; }
    const answer = await ask(p);
    const r = perm.request(p, answer);
    results.push({ p, status: r.status, mustSettings: r.mustSettings });
  }
  return { results, allGranted: results.every((r) => r.status === 'granted') };
}
