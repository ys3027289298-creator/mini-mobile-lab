
// 地理围栏：进出判定、滞回、停留时长、批量节流
export function inside(point, fence) {
  const dx = (point.lng - fence.lng) * Math.cos((fence.lat * Math.PI) / 180);
  const dy = point.lat - fence.lat;
  // 粗略换算：一度纬度约 111 公里
  const meters = Math.sqrt(dx * dx + dy * dy) * 111320;
  return meters <= fence.radius;
}

// 滞回：贴着边界来回走会反复触发，进出要用不同半径
export function createState({ enterRadius, exitRadius }) {
  const state = new Map();
  return {
    update(id, distance) {
      const cur = state.get(id) ?? 'out';
      if (cur === 'out' && distance <= enterRadius) { state.set(id, 'in'); return { changed: true, to: 'in' }; }
      if (cur === 'in' && distance > exitRadius) { state.set(id, 'out'); return { changed: true, to: 'out' }; }
      return { changed: false, at: cur };
    },
    get(id) { return state.get(id) ?? 'out'; },
  };
}

// 停留：进入后停留够久才算「到访」，路过不算
export function dwell(enteredAt, leftAt, { minMs = 60000 } = {}) {
  if (leftAt === null || leftAt === undefined) return { counted: false, open: true };
  const ms = leftAt - enteredAt;
  return { counted: ms >= minMs, ms };
}

// 节流：位置更新频率高，围栏计算要限速，但要保证「最后一次」不被丢
export function throttle(lastRunAt, now, { minIntervalMs = 10000 } = {}) {
  if (now - lastRunAt < minIntervalMs) return { run: false, wait: minIntervalMs - (now - lastRunAt) };
  return { run: true };
}
