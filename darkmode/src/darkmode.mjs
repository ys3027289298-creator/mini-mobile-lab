
// 深色模式：跟随系统、图片替换、反色禁用、对比度
export function resolve(setting, systemDark) {
  if (setting === 'auto') return systemDark ? 'dark' : 'light';
  return setting === 'dark' ? 'dark' : 'light';
}

// 图片：位图在深色下要换一套，矢量图可以用当前文字色填充
export function assetFor(kind, mode) {
  if (mode !== 'dark') return { src: kind + '-light', recolor: false };
  if (kind === 'photo') return { src: kind + '-dark', recolor: false };
  return { src: kind + '-dark', recolor: true };
}

// 反色：整体反色会让品牌色变成补色，只能用于纯黑白场景
export function allowInvert(colors) {
  if (!colors?.length) return false;
  return colors.every((c) => {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(c));
    if (!m) return false;
    const h = m[1].length === 3 ? m[1].split('').map((x) => x + x).join('') : m[1];
    const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
    return Math.abs(r - g) <= 8 && Math.abs(g - b) <= 8;
  });
}

// 对比度：深色模式下强调色相对背景的对比度要重新算
export function contrast(a, b) {
  const lum = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (!m) return -1;
    const n = parseInt(m[1], 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => {
      const c = x / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const x = lum(a), y = lum(b);
  if (x < 0 || y < 0) return -1;
  const hi = Math.max(x, y), lo = Math.min(x, y);
  return (hi + 0.05) / (lo + 0.05);
}
