
// 实验分流：稳定哈希分桶
//
// 复盘里的关键事实：分流原来按设备哈希做，设备标识不是唯一键——同一个账号在
// 手机和平板上是两个 deviceId，可能被哈希到不同组；而账号标识在数据库里唯一，
// 按账号哈希才能保证“一个人永远在同一组”。
//
// 这里全部是纯函数：同样的 id + salt 重放任意次，分到的桶和组都一样，
// 不依赖 Math.random 或模块级状态。

// FNV-1a 32 位：实现短、确定性好；末尾再做一次 MurmurHash3 fmix32 雪崩，
// 让仅末位不同的连续 id 也能均匀散开（FNV 本身对短串末尾变化的混合偏弱）。
export function fnv1a32(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : Uint8Array.from(input)
  let hash = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    // 32 位乘法后取无符号
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return avalanche32(hash)
}

// fmix32 收尾：把状态的每一位都扩散到输出
function avalanche32(h) {
  let x = h >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b) >>> 0
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35) >>> 0
  x ^= x >>> 16
  return x >>> 0
}

// 返回 [0,1) 的哈希值
export function hash01(key, salt = '') {
  const h = fnv1a32(`${salt}\u0000${key}`)
  return h / 4294967296
}

// 把 key 分到 0..buckets-1 的桶号；salt 用来给不同实验/不同主键命名空间
export function bucketIndex(key, { salt = 'feedback-exp', buckets = 100 } = {}) {
  if (!(buckets > 0)) throw new RangeError('buckets 必须为正整数')
  return Math.floor(hash01(String(key), salt) * buckets)
}

// 二分分组：桶号 < treatmentBuckets 进 B（实验组/新布局），否则 A（对照组）。
// treatmentRatio 默认 0.5；返回 'A' | 'B'。
export function assignGroup(id, { salt = 'calendar-layout-v1', treatmentRatio = 0.5, buckets = 100 } = {}) {
  const ratio = Math.min(1, Math.max(0, treatmentRatio))
  const treatmentBuckets = Math.round(ratio * buckets)
  const b = bucketIndex(id, { salt, buckets })
  return b < treatmentBuckets ? 'B' : 'A'
}

// 设备主键与账号主键用不同前缀，避免同一个裸 id 在两套分流里撞桶时无法区分语义
export function deviceKey(deviceId) {
  return `device:${deviceId}`
}
export function accountKey(accountId) {
  return `account:${accountId}`
}

// 按设备分流：入参是 deviceId
export function assignByDevice(deviceId, opts = {}) {
  return assignGroup(deviceKey(deviceId), { salt: opts.salt ?? 'bucket-by-device', ...opts })
}

// 按账号分流：入参是数据库里唯一的 accountId；同一账号下所有设备继承同一组
export function assignByAccount(accountId, opts = {}) {
  return assignGroup(accountKey(accountId), { salt: opts.salt ?? 'bucket-by-account', ...opts })
}

// 一次分流的完整记录，便于报表/埋点核对
export function bucketRecord(id, opts = {}) {
  const salt = opts.salt ?? 'calendar-layout-v1'
  const buckets = opts.buckets ?? 100
  const bucket = bucketIndex(id, { salt, buckets })
  const group = bucket < Math.round((opts.treatmentRatio ?? 0.5) * buckets) ? 'B' : 'A'
  return { id: String(id), bucket, buckets, group, salt }
}
