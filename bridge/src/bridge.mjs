
// 原生桥接：异步调用、超时、错误码、并发与回调
export function createBridge({ timeoutMs = 1000, now = () => Date.now() } = {}) {
  const pending = new Map();
  let seq = 0;
  return {
    // 调用原生：返回 promise，超时或原生返回错误时 reject
    call(method, args, send) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Object.assign(new Error('bridge timeout'), { code: 'TIMEOUT', method }));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
        try { send({ id, method, args }); }
        catch (err) {
          clearTimeout(timer); pending.delete(id); reject(err);
        }
      });
    },
    // 原生回调入口
    resolve(id, payload) {
      const p = pending.get(id);
      if (!p) return false;
      clearTimeout(p.timer); pending.delete(id);
      p.resolve(payload);
      return true;
    },
    reject(id, err) {
      const p = pending.get(id);
      if (!p) return false;
      clearTimeout(p.timer); pending.delete(id);
      p.reject(Object.assign(new Error(err?.message ?? 'native error'), { code: err?.code ?? 'NATIVE' }));
      return true;
    },
    pendingCount() { return pending.size; },
  };
}

// 原生方法名与前端别名的映射，避免拼错
export function createRegistry() {
  const map = new Map();
  return {
    register(alias, native) {
      if (map.has(alias)) return { ok: false, reason: 'duplicate' };
      map.set(alias, native);
      return { ok: true };
    },
    resolve(alias) { return map.get(alias) ?? null; },
    list() { return [...map.keys()]; },
  };
}
