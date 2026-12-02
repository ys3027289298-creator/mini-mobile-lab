
// 生物识别：可用性检测、失败降级、尝试上限
export function createBiometric({ maxAttempt = 5, now = () => Date.now() } = {}) {
  let enrolled = false;
  let failures = 0;
  let lockedUntil = 0;
  return {
    // 先检测硬件与录入状态，不做弹窗
    canUse() {
      if (!enrolled) return { ok: false, reason: 'not_enrolled' };
      if (now() < lockedUntil) return { ok: false, reason: 'locked', until: lockedUntil };
      return { ok: true };
    },
    enroll() { enrolled = true; failures = 0; lockedUntil = 0; },
    // 验证失败累计，达到上限就锁一段时间
    async verify(ask) {
      const c = this.canUse();
      if (!c.ok) return c;
      const ok = await ask();
      if (ok) { failures = 0; return { ok: true }; }
      failures++;
      if (failures >= maxAttempt) {
        lockedUntil = now() + 30000;
        failures = 0;
        return { ok: false, reason: 'locked', until: lockedUntil };
      }
      return { ok: false, reason: 'mismatch', left: maxAttempt - failures };
    },
    // 锁了之后要降级到密码，而不是一直弹指纹
    fallback() {
      return lockedUntil > now() ? 'password' : 'biometric';
    },
    get state() { return { enrolled, failures, lockedUntil }; },
  };
}
