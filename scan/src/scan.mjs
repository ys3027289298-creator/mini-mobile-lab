
// 扫码：内容识别、超时、手电筒、连续扫描抑制
export function parse(text) {
  const s = String(text ?? '').trim();
  if (/^https?:\/\//i.test(s)) return { type: 'url', value: s };
  if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s)) return { type: 'email', value: s };
  if (/^\d{8,}$/.test(s)) return { type: 'number', value: s };
  if (!s) return { type: 'empty', value: '' };
  return { type: 'text', value: s };
}

// 连续扫描：同一个码会在几帧内被反复识别，要去重
export function createDebounce({ windowMs = 1500, now = () => Date.now() } = {}) {
  let lastValue = null, lastAt = -Infinity;
  return (value) => {
    const t = now();
    if (value === lastValue && t - lastAt < windowMs) return { skip: true };
    lastValue = value; lastAt = t;
    return { skip: false, value };
  };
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
