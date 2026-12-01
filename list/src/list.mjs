
// 长列表：视口内索引、滚动位置恢复、复用池
export function visibleRange({ itemHeight, viewportHeight, scrollTop, overscan = 2, total }) {
  if (!(itemHeight > 0) || total < 0) return { start: 0, end: 0 };
  const first = Math.floor(scrollTop / itemHeight);
  const count = Math.ceil(viewportHeight / itemHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, first + count + overscan);
  return { start, end: Math.max(start, end) };
}

// 滚动位置恢复：内容变短时要夹住，否则会停在空白处
export function restoreOffset(saved, { itemHeight, total }) {
  if (!(itemHeight > 0) || total <= 0) return 0;
  const max = Math.max(0, total * itemHeight - 1);
  return Math.min(max, Math.max(0, saved ?? 0));
}

// 复用池：按 key 保留实例，超出容量淘汰最久未用
export function createReusePool({ capacity = 10 } = {}) {
  const map = new Map();
  const order = [];
  return {
    get(key, factory) {
      if (map.has(key)) {
        const i = order.indexOf(key);
        if (i >= 0) order.splice(i, 1);
        order.push(key);
        return map.get(key);
      }
      if (map.size >= capacity) {
        const evict = order.shift();
        map.delete(evict);
      }
      const v = factory();
      map.set(key, v); order.push(key);
      return v;
    },
    size() { return map.size; },
    keys() { return [...order]; },
  };
}
