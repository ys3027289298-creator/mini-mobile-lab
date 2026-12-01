
// 相机：分辨率选择、扫码取景框、方向、权限失败降级
export function pickResolution(target, available) {
  const sorted = [...available].sort((a, b) => a.w * a.h - b.w * b.h);
  // 取不小于目标的里最小的，找不到取最大
  return sorted.find((r) => r.w * r.h >= target.w * target.h) ?? sorted[sorted.length - 1] ?? null;
}

// 取景框：只在框内解码，框越小越快，但太小会扫不到
export function scanWindow({ frameAspect = 1, viewW, viewH, minSide = 0.3 }) {
  const side = Math.min(viewW, viewH) * minSide;
  const w = Math.min(viewW, Math.max(side, viewW * 0.7));
  const h = Math.min(viewH, w / frameAspect);
  return { x: Math.round((viewW - w) / 2), y: Math.round((viewH - h) / 2), w: Math.round(w), h: Math.round(h) };
}

// 方向：传感器方向与显示方向要换算，否则扫码图是躺倒的
export function mapOrientation(sensorDeg, displayDeg) {
  return ((sensorDeg - displayDeg) % 360 + 360) % 360;
}

// 权限失败：给出降级路径而不是只报错
export function degrade(reason) {
  const table = {
    denied: { action: 'open_settings', message: '需要相机权限' },
    blocked: { action: 'open_settings', message: '权限被永久拒绝，请到设置里开启' },
    busy: { action: 'wait', message: '相机被其他应用占用' },
  };
  return table[reason] ?? { action: 'none', message: '相机不可用' };
}
