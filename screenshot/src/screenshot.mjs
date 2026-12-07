
// 截屏：区域裁剪、遮挡、分享、敏感
export function crop(image, region) {
  const x = Math.max(0, Math.min(region.x, image.width));
  const y = Math.max(0, Math.min(region.y, image.height));
  return {
    x, y,
    width: Math.max(0, Math.min(region.width, image.width - x)),
    height: Math.max(0, Math.min(region.height, image.height - y)),
  };
}

// 遮挡：截屏前要把敏感区域涂掉，涂的区域由业务标记定出
export function mask(area, regions) {
  const hits = (regions ?? []).filter((r) =>
    area.x < r.x + r.width && r.x < area.x + area.width &&
    area.y < r.y + r.height && r.y < area.y + area.height);
  return { needMask: hits.length > 0, hits };
}

// 分享：分享出去之前要确认，确认的内容包含是否含敏感信息
export function confirmShare(ctx) {
  return { requireConfirm: !!(ctx.hasSensitive || ctx.external), reason: ctx.hasSensitive ? 'sensitive' : ctx.external ? 'external' : null };
}

// 命名：文件名要带时间和区域，否则一堆同名文件
export function name(at, region) {
  const t = new Date(at).toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  return `Screenshot_${t}_${region.x}x${region.y}_${region.width}x${region.height}`;
}
