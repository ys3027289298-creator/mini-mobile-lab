
// 画中画：进入条件、窗口约束、手势、退出
export function canEnter(ctx) {
  if (!ctx.hasVideo) return { ok: false, reason: "no_video" };
  if (!ctx.playing) return { ok: false, reason: "not_playing" };
  if (ctx.drm) return { ok: false, reason: "drm" };
  return { ok: true };
}

// 窗口：位置要限制在可视区域内，尺寸有上下限
export function place(win, area, { margin = 16, minW = 160, minH = 90 } = {}) {
  const width = Math.max(minW, Math.min(win.width, area.width - margin * 2));
  const height = Math.max(minH, Math.min(win.height, area.height - margin * 2));
  return {
    width, height,
    x: Math.max(margin, Math.min(area.width - width - margin, win.x)),
    y: Math.max(margin, Math.min(area.height - height - margin, win.y)),
  };
}

// 手势：双击放大，拖动移动，甩出去关闭
export function gesture(kind, ctx) {
  if (kind === "doubletap") return { action: "toggle_size" };
  if (kind === "drag") return { action: "move", to: { x: ctx.x, y: ctx.y } };
  if (kind === "fling") return { action: "close", reason: "fling_out" };
  return { action: "none" };
}

// 退出：从画中画回到全屏要保持播放位置
export function backFullscreen(ctx) {
  return { fullscreen: true, position: ctx.position ?? 0 };
}
