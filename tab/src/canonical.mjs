
// 规范化序列化：同一份键值无论书写顺序如何，序列化结果一致。
// 缓存键、页面状态都用它，保证「同一输入 → 同一个键 / 同一份快照」。
export function canonicalize(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (t === 'bigint') return `${value}n`;
  if (t === 'function' || t === 'symbol') return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const v = canonicalize(item);
      return v === undefined ? null : v;
    });
  }
  if (value instanceof Date) return value.toISOString();
  if (t === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = canonicalize(value[key]);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
  return String(value);
}

export function canonicalString(value) {
  return JSON.stringify(canonicalize(value));
}

// 深拷贝成只含可比较的普通值，避免调用方后续改动影响已保存的键/状态。
export function canonicalClone(value) {
  const c = canonicalize(value);
  if (c === undefined) return undefined;
  return JSON.parse(JSON.stringify(c));
}
