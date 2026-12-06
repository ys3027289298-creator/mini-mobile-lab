
// 确定性序列化：同一张卡、同一台设备，无论字段书写顺序如何，都要落到同一个键。
// 门禁的结果必须可复算：同一张卡刷两次给出同样的判定。
export function canonicalize(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? value : String(value);
  if (Array.isArray(value)) return value.map((v) => {
    const c = canonicalize(v);
    return c === undefined ? null : c;
  });
  if (t === 'object') {
    if (value instanceof Date) return value.toISOString();
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const c = canonicalize(value[key]);
      if (c !== undefined) out[key] = c;
    }
    return out;
  }
  return String(value);
}

export function canonicalString(value) {
  return JSON.stringify(canonicalize(value));
}

// FNV-1a 32 位：不依赖加密库，输入相同则输出相同，用来生成卡标识/写入令牌。
export function fnv1a(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
