
// 扫码：内容识别、跨帧去重、跳转后暂停、返回后需手动恢复、超时、手电筒
export function parse(text) {
  const s = String(text ?? '').trim();
  if (/^https?:\/\//i.test(s)) return { type: 'url', value: s };
  if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s)) return { type: 'email', value: s };
  if (/^\d{8,}$/.test(s)) return { type: 'number', value: s };
  if (!s) return { type: 'empty', value: '' };
  return { type: 'text', value: s };
}

// 跨帧去重：按「内容」记最后一次处理的时间，而不是只看上一帧。
// 同一个内容在 windowMs 内只放行一次；不同内容互不影响。
// 窗口由「用户把手机移开需要多久」定出：移开之后再扫同一个码是新意图。
export function createContentDebounce({ windowMs = 750, now = () => Date.now(), maxKeys = 64 } = {}) {
  const seen = new Map();
  let lastValue = null;
  let lastAt = -Infinity;

  function sweep(t) {
    for (const [k, ts] of seen) if (t - ts >= windowMs) seen.delete(k);
  }

  return {
    accept(value) {
      const t = now();
      sweep(t);
      const prev = seen.get(value);
      if (prev !== undefined && t - prev < windowMs) {
        return { skip: true, value, sinceLast: t - prev };
      }
      seen.set(value, t);
      lastValue = value;
      lastAt = t;
      if (seen.size > maxKeys) seen.delete(seen.keys().next().value);
      return { skip: false, value };
    },
    reset() {
      seen.clear();
      lastValue = null;
      lastAt = -Infinity;
    },
    get last() {
      return lastValue === null ? null : { value: lastValue, at: lastAt };
    },
    get size() {
      return seen.size;
    },
  };
}

// 兼容旧接口：仍是按内容去重
export function createDebounce(opts = {}) {
  const d = createContentDebounce(opts);
  return (value) => {
    const r = d.accept(value);
    return r.skip ? { skip: true } : { skip: false, value };
  };
}

// 扫码会话状态机。
// scanning → (识别到码) → navigating：立刻停帧，防止同一码在跳转动画期间再触发。
// 从外部页面返回 → returned：相机停、不自动恢复；必须显式 resume()。
// 反例（只记「是否跳转过」的布尔量）在用户手动返回后仍是 true，永远扫不动。
// 反例（返回即自动恢复）：付款回来那个码还在画面里，于是又跳一次。
export const SCAN_STATES = Object.freeze(['scanning', 'navigating', 'returned', 'blocked']);

export function createScanSession({ now = () => Date.now(), windowMs = 750, maxKeys = 64 } = {}) {
  const debounce = createContentDebounce({ windowMs, now, maxKeys });
  let state = 'scanning';
  let redirects = 0;
  let suppressed = 0;
  let heldValue = null; // 若设置了，这个内容要等「够久看不见」或「看到别的内容」才解禁
  let heldFirstMissAt = null; // 从这一帧起连续看不见旧码

  const session = {
    // 每一帧识别结果走这里；value 为 null 表示这一帧没解出码。
    // 非 scanning 状态一律不看画面。
    frame(value) {
      if (state !== 'scanning') return { action: 'ignore', state };
      const t = now();
      if (heldValue !== null) {
        if (value === null) {
          // 空镜头要连续满一个窗口才算「移开了」；中间的抖动不重置
          if (heldFirstMissAt === null) heldFirstMissAt = t;
          if (t - heldFirstMissAt >= windowMs) heldValue = null;
          else return { action: 'hold', value: null, state };
        } else if (value === heldValue) {
          heldFirstMissAt = null; // 又看见旧码了，重新计时
          suppressed++;
          return { action: 'hold', value, state };
        } else {
          heldValue = null; // 换了内容，说明用户在扫新码了
        }
      }
      if (value === null) return { action: 'idle', state };
      const r = debounce.accept(value);
      if (r.skip) {
        suppressed++;
        return { action: 'dedupe', value, state };
      }
      redirects++;
      state = 'navigating';
      return { action: 'redirect', value, state };
    },
    // 离开扫码页（跳转支付、被系统打断）：停扫
    hide() {
      if (state === 'scanning') state = 'returned';
      return { state };
    },
    // 从支付页/外部页面返回：一律停在 returned，不自动开相机
    onReturn() {
      if (state === 'navigating' || state === 'scanning') state = 'returned';
      return { state, needsResume: state !== 'scanning' };
    },
    // 明确的「重新扫码」按钮：唯一能回到 scanning 的动作。
    // 上一次扫到的内容被按住：镜头里一直是它就一直不跳（付款回来那个码还在）；
    // 用户要重扫同一个码时，「移开再对准」中途有一段看不见它，
    // 空镜头累计满一个窗口（= 真的移开了）就自动解禁；换了内容立刻解禁。
    resume() {
      state = 'scanning';
      const last = debounce.last;
      heldValue = last?.value ?? null;
      heldFirstMissAt = null;
      return { state, held: heldValue };
    },
    setBlocked() {
      state = 'blocked';
      return { state };
    },
    get state() {
      return state;
    },
    get needsResume() {
      return state !== 'scanning';
    },
    get redirects() {
      return redirects;
    },
    get suppressed() {
      return suppressed;
    },
  };
  return session;
}

// 超时：长时间没识别到要提示，而不是一直黑屏
export function timeout(startedAt, now, { maxMs = 15000 } = {}) {
  const waited = now - startedAt;
  return { timedOut: waited >= maxMs, waited };
}

// 手电筒：光线不足时提示开启，但不要自动开（突然变亮很干扰）
export function suggestTorch(brightness, { threshold = 30 } = {}) {
  if (brightness === null || brightness === undefined) return { suggest: false };
  return { suggest: brightness < threshold, brightness };
}

// 权限：被永久拒绝后要给「去设置」的入口，而不是反复弹窗
export function permAction(state) {
  if (state === 'granted') return { action: 'scan' };
  if (state === 'denied_once') return { action: 'request' };
  if (state === 'denied_forever') return { action: 'open_settings' };
  return { action: 'request' };
}
