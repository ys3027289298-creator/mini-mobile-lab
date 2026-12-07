
// 震动：模式、时长、降级
export function pattern(kind) {
  const table = { tap: [10], ok: [20, 60, 20], error: [40, 80, 40, 80, 40], long: [200] };
  return table[kind] ?? [10];
}

// 时长：总时长是各段之和，间隔不计
export function total(seq) {
  return seq.filter((_, i) => i % 2 === 0).reduce((a, b) => a + b, 0);
}

// 兼容性：自定义模式需要系统版本支持，版本号由客户端读出传给服务端
export function supportsPattern(osVersion, minVersion = 26) {
  return Number(osVersion) >= minVersion;
}

// 降级：不支持的机型退成单次长震，返回空模式等于什么都不震，告警就丢了
export function fallback(supported) {
  return supported ? null : { supported: false, pattern: pattern('long') };
}

// 频率：短震动不能超过每秒若干次，超了就合并
export function throttle(events, windowMs = 1000, max = 5) {
  const out = [];
  for (const e of events) {
    const recent = out.filter((x) => e - x < windowMs);
    if (recent.length < max) out.push(e);
  }
  return out;
}

// 分池节流：高优先事件不参与节流，判据是事件的等级字段；
// 低优先事件共用自己的池子，挤不到高优先。同一输入重放结果必须一致。
export function throttleByPriority(events, { windowMs = 1000, max = 5, highLevel = 'high' } = {}) {
  const kept = [];
  const lowPool = [];
  let dropped = 0;
  for (const e of events) {
    if (e.level === highLevel) { kept.push(e); continue; }
    const recent = lowPool.filter((t) => e.t - t < windowMs);
    if (recent.length < max) { lowPool.push(e.t); kept.push(e); }
    else dropped++;
  }
  return { kept, dropped };
}

// 丢弃率：被节流丢掉的次数除以总触发次数，按事件类别分别算
export function dropRate(dropped, totalCount) {
  return totalCount === 0 ? 0 : dropped / totalCount;
}

// 振动和声音分开控制：系统静音只关声音，震动看用户自己的设置项
export function shouldVibrate(settings) {
  return settings?.vibrate === true;
}

// 计数落盘：内存计数在应用被回收后清零，等于重置配额。
// 每次震动后记账，合并几次写一次，合并窗口按写盘开销定。
export function createCounter({ store, flushEvery = 5 } = {}) {
  let count = Number(store.get('vibrate.count') ?? 0);
  let dirty = 0;
  const persist = () => { store.set('vibrate.count', count); dirty = 0; };
  return {
    bump() {
      count++; dirty++;
      if (dirty >= flushEvery) persist();
      return count;
    },
    flush() { if (dirty > 0) persist(); },
    count() { return count; },
  };
}
