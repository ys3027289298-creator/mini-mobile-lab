// 重放与确定性校验：同一批安装事件跑两次，归因结果必须逐字段相同。
// stableStringify 对对象键排序，避免键插入顺序差异影响哈希；
// sha256 给出可写进报告/产物的结果指纹。

import crypto from 'node:crypto';

// 键排序的 JSON 序列化（数组保序；undefined/函数等按 JSON 规则处理）。
export function stableStringify(value) {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v)
        .sort()
        .reduce((acc, k) => {
          acc[k] = v[k];
          return acc;
        }, {});
    }
    return v;
  });
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function resultFingerprint(result) {
  return sha256Hex(stableStringify(result));
}

// 把同一个归因函数在同一事件上执行 runs 次（深拷贝输入，防止实现意外改输入），
// 比较每次结果的稳定序列化与哈希。
export function replayCheck(events, attributeFn, { runs = 2 } = {}) {
  const fingerprints = [];
  const serials = [];
  for (let i = 0; i < runs; i++) {
    const clone = structuredClone(events);
    const result = attributeFn(clone);
    const serial = stableStringify(result);
    serials.push(serial);
    fingerprints.push(sha256Hex(serial));
  }
  const identical = serials.every((s) => s === serials[0]);
  return {
    runs,
    identical,
    fingerprints,
    canonicalSha256: fingerprints[0],
  };
}
