
// 相机：扫码对焦策略、分辨率档位、取景框边长、方向、权限失败降级
// 三个数都来自暗光扫码的排查结论，且都是纯函数：
// 同一段取景视频重放两次，必须给出同样的识别结果。

// 对焦：自动对焦在低光下会来回拉风箱，取景框里的码一直是虚的。
// 改为进入扫码页时对焦一次并锁定，用户点屏再重新对焦一次，之后保持锁定；
// 帧到达等事件不触发任何自动动作。
export function nextFocus(state = 'idle', event) {
  switch (event) {
    case 'enter':
      return { state: 'locked', action: 'focus_once' };
    case 'tap':
      return { state: 'locked', action: 'refocus_once' };
    default:
      return { state, action: 'none' };
  }
}

// 一段取景事件序列的重放：reduce 纯累加，重放多少次结果都一样
export function replayFocus(events) {
  return events.reduce((s, e) => nextFocus(s.state, e), { state: 'idle', action: 'none' });
}

// 分辨率：由「解码所需的最小像素数」定档，超过就是浪费——
// 分辨率越高帧率越低（最高档只有 15fps，解码要 10fps 以上才跟手），
// 降到 720p 后 30fps，识别反而更快。
// 最小像素数 = (码模块数 × 每模块最少像素)² ÷ 取景框占整帧的面积比。
// 默认 57 模块（version 10 的 QR）× 5px ÷ 25% 占比 ≈ 32.5 万像素 → 720p 档。
export function minDecodePixels({ modules = 57, pxPerModule = 5, windowShare = 0.25 } = {}) {
  const codePx = modules * pxPerModule;
  return Math.ceil((codePx * codePx) / windowShare);
}

// 取像素数不小于需求的最小档，找不到取最大档
export function pickResolution(minPixels, available) {
  const sorted = [...available].sort((a, b) => a.w * a.h - b.w * b.h);
  return sorted.find((r) => r.w * r.h >= minPixels) ?? sorted[sorted.length - 1] ?? null;
}

// 取景框：只在框内解码，裁剪后单帧解码时间降六成。
// 框的边长由「最小可识别码的像素宽度」反推：边长 ≈ 最小码像素宽 × 余量，
// 框太小扫不到，框太大背景白耗算力。
export function scanWindow({ viewW, viewH, minCodePx, margin = 1.5, frameAspect = 1 }) {
  const side = Math.round(minCodePx * margin);
  const w = Math.max(1, Math.min(viewW, side));
  const h = Math.max(1, Math.min(viewH, Math.round(w / frameAspect)));
  return { x: Math.round((viewW - w) / 2), y: Math.round((viewH - h) / 2), w, h };
}

// 曝光：反例是屏幕反光场景——自动曝光会把屏幕内容曝成一片白，
// 此时给负曝光补偿手动压暗，自动模式反而更差。
export function exposureBias(scene) {
  return scene === 'screen_glare' ? -1 : 0;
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
