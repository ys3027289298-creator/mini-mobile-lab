
// 触感反馈：强度选择、节流、与音效协同、关闭开关
const LEVELS = { light: 1, medium: 2, heavy: 3 };

export function pickLevel(context) {
  const table = { tap: 'light', toggle: 'light', success: 'medium', warning: 'medium', error: 'heavy' };
  return table[context] ?? 'light';
}

// 节流：连续触发时只保留最后一次，避免连续震动耗电
export function createThrottle({ waitMs = 50, now = () => Date.now() } = {}) {
  let last = -Infinity, pending = null;
  return {
    fire(level) {
      const t = now();
      if (t - last < waitMs) { pending = level; return { fired: false }; }
      last = t;
      return { fired: true, level };
    },
    flush() { const p = pending; pending = null; return p; },
  };
}

// 与音效协同：同时播会导致「嗡」的一声被盖住，要么错开要么只留一个
export function coordinate(hapticOn, soundOn, { prefer = 'haptic' } = {}) {
  if (hapticOn && soundOn) return { play: prefer, skip: prefer === 'haptic' ? 'sound' : 'haptic' };
  if (hapticOn) return { play: 'haptic' };
  if (soundOn) return { play: 'sound' };
  return { play: null };
}

// 系统设置：用户关掉之后不该再有任何震动
export function respect(systemEnabled, appEnabled) {
  return !!(systemEnabled && appEnabled);
}

export function rank(level) {
  return LEVELS[level] ?? 0;
}
