
// 二维码降级：闸机扫码器对屏幕亮度敏感，息屏后屏幕暗，扫不出来。
// 唤起二维码时把亮度拉满，离开扫码界面的动作发生时恢复原亮度。
// 恢复的时机由「用户离开扫码界面」定：返回键、切后台、超时无人操作都算离开。

export const LEAVE_REASONS = Object.freeze(['back', 'background', 'idle', 'scanned']);

// 亮度控制：进入扫码界面 → 保存原亮度并拉满；离开 → 恢复原亮度。
// 幂等：重复 show 不会把「原亮度」覆盖成满亮度；重复 leave 只恢复一次。
export function createQrDisplay({ now = () => Date.now(), restoreDelayMs = 0 } = {}) {
  let original = null;
  let level = null;
  let shownAt = null;
  let leaveAt = null;
  let restoredAt = null;
  return {
    show() {
      if (original === null) original = level ?? 0.5; // 当前亮度作为原值
      level = 1.0; // 扫码：拉满
      shownAt = now();
      leaveAt = null;
      restoredAt = null;
      return { level, original, at: shownAt };
    },
    // 用户离开扫码界面：返回、切后台、超时。恢复亮度需等 restoreDelayMs，
    // 避免用户刚离开又回来时亮度闪烁。
    leave(reason = 'back') {
      if (level === null || leaveAt !== null) return { restored: false, reason: leaveAt !== null ? 'already_left' : 'not_shown' };
      if (!LEAVE_REASONS.includes(reason)) return { restored: false, reason: 'unknown_leave' };
      leaveAt = now();
      return { restored: false, pending: true, reason, at: leaveAt };
    },
    tick() {
      if (leaveAt !== null && restoredAt === null && now() - leaveAt >= restoreDelayMs) {
        level = original;
        restoredAt = now();
      }
      return { level, restored: restoredAt !== null };
    },
    get state() { return { level, original, shownAt, leaveAt, restoredAt }; },
  };
}

// 亮度与扫码成功率：不同屏幕亮度下扫码器识别成功的概率。
// 息屏默认亮度低，这就是「扫不出来」的来源。
export function scanLikelihood(level) {
  if (level <= 0) return 0;
  const l = Math.max(0, Math.min(1, level));
  // 亮度低于 0.3 时急剧下降，0.6 以上趋于稳定
  if (l < 0.2) return 0.08;
  if (l < 0.35) return 0.35;
  if (l < 0.5) return 0.72;
  if (l < 0.6) return 0.9;
  return 0.99;
}

// 扫不出来时是否应该提示「调高亮度」：亮度低且屏幕是暗的。
export function shouldPromptBrightness({ level, screen = 'on' } = {}) {
  return screen !== 'on' || level < 0.35;
}
