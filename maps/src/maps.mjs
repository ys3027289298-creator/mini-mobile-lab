
// 地图：坐标纠偏、聚合、路径抽稀、可视区域筛选
// 聚合：网格法，同格的合并成一个点
export function cluster(points, cellSize) {
  if (!(cellSize > 0)) return [];
  const grid = new Map();
  for (const p of points) {
    const k = `${Math.floor(p.x / cellSize)}|${Math.floor(p.y / cellSize)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(p);
  }
  return [...grid.values()].map((g) => ({
    x: g.reduce((a, p) => a + p.x, 0) / g.length,
    y: g.reduce((a, p) => a + p.y, 0) / g.length,
    count: g.length,
  }));
}

// 抽稀：相邻太近的点丢掉，阈值由地图缩放级别定出
export function simplify(points, minDist) {
  const out = [];
  for (const p of points) {
    if (!out.length || Math.hypot(p.x - out[out.length - 1].x, p.y - out[out.length - 1].y) >= minDist) out.push(p);
  }
  return out;
}

// 可视区筛选：加一点外扩，滚动的边缘才不会突然出现
export function inView(bounds, p, padding = 0) {
  return p.x >= bounds.minX - padding && p.x <= bounds.maxX + padding
    && p.y >= bounds.minY - padding && p.y <= bounds.maxY + padding;
}

// 缩放级别：像素与米的关系，用来定抽稀阈值
export function metersPerPixel(zoom, lat) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
}
