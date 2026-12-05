
// 存储配额：按类别分配、超额回收、预留
export function createQuota({ totalBytes, reserve = 0.1 } = {}) {
  const used = new Map();
  const caps = new Map();
  const reserved = Math.floor(totalBytes * reserve);
  const usable = () => totalBytes - reserved;
  const sum = () => [...used.values()].reduce((a, b) => a + b, 0);
  return {
    setCap(category, bytes) { caps.set(category, bytes); return true; },
    // 写入前要判断：分类上限与全局可用都要够
    canWrite(category, bytes) {
      const cap = caps.get(category);
      const catUsed = used.get(category) ?? 0;
      if (cap !== undefined && catUsed + bytes > cap) return { ok: false, reason: 'category_full' };
      if (sum() + bytes > usable()) return { ok: false, reason: 'global_full', left: usable() - sum() };
      return { ok: true };
    },
    write(category, bytes) {
      const c = this.canWrite(category, bytes);
      if (!c.ok) return c;
      used.set(category, (used.get(category) ?? 0) + bytes);
      return { ok: true, used: used.get(category) };
    },
    release(category, bytes) {
      const cur = used.get(category) ?? 0;
      used.set(category, Math.max(0, cur - bytes));
      return used.get(category);
    },
    // 回收：从占用最大的分类开始清，直到腾出目标空间
    reclaim(bytes, { keepTop = 1 } = {}) {
      const order = [...used.entries()].sort((a, b) => b[1] - a[1]);
      let freed = 0;
      const cleared = [];
      for (let i = 0; i < order.length && freed < bytes; i++) {
        if (i < keepTop) continue;
        const [cat, n] = order[i];
        used.set(cat, 0);
        freed += n;
        cleared.push(cat);
      }
      return { freed, cleared, enough: freed >= bytes };
    },
    get stats() { return { total: totalBytes, reserved, usable: usable(), used: sum() }; },
  };
}
