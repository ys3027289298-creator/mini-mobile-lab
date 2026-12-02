
// 消息历史保留与清理
// 对应反馈里的四件事：
// 1) 容量上限按「设备可用空间」的比例设定，不再用固定字节数；
// 2) 已用容量按全口径统计：消息正文 + 附件 + 索引文件 + 临时文件（索引约占三成）；
// 3) 清理用 cleaning 标记位做原子状态机，崩溃后由 recoverCleanup 把半成品收尾；
// 4) 保留窗口由历史查看频率决定，容量驱逐按消息类型权重排序，文字优先于图片/视频。
// 规划核心 planRetention 是纯函数：同一份数据、同一个策略，保留集合与指纹逐次一致。

export const DAY_MS = 24 * 60 * 60 * 1000;

// 结论一的默认比例：设备可用空间的 10%。
// 与本目录 quota.mjs 里 createQuota 的 reserve 默认值 0.1 同一口径；比例可按设备档位覆盖。
export const DEFAULT_CAP_RATIO = 0.1;

// 题面锚点：索引占「正文+附件」的三成（叠加口径）。
export const INDEX_OVERHEAD_RATIO = 0.3;

// 类型权重：数值越大越值得保留。
// 反例场景（用户存了很多图片把文字挤掉）由这个权重在容量驱逐排序里纠正：
// 同处一个保留窗口、同样紧迫时，先删低权重的视频/图片，最后才动文字。
export const DEFAULT_TYPE_WEIGHTS = Object.freeze({
  text: 1.0, // 文字消息：历史信息密度最高，用户最想留
  voice: 0.8, // 语音：含对话内容，体积小
  file: 0.6, // 文件：可重新下载，但带上下文
  other: 0.5,
  image: 0.35, // 图片：体积大，多数可从服务端重新拉取
  video: 0.2, // 视频：单条体积最大，权重最低
});

// 查看历史消息的频率（次/周）→ 保留天数阶梯。
// 频率低的用户多留几天没有意义，窗口随频率收窄；高频用户保留更长窗口。
export const RETENTION_LADDER = Object.freeze([
  { minViewsPerWeek: 14, retentionDays: 90 }, // 几乎每天翻历史
  { minViewsPerWeek: 7, retentionDays: 60 }, // 每天都看
  { minViewsPerWeek: 3, retentionDays: 30 }, // 每周看几次（场景默认用户）
  { minViewsPerWeek: 1, retentionDays: 14 }, // 每周一两次
  { minViewsPerWeek: 0, retentionDays: 7 }, // 很少看：只留最近一周
]);

// 既没给 retentionDays 也没给频率时的兜底窗口（天）。
export const DEFAULT_RETENTION_DAYS = 30;

/**
 * 按历史查看频率求保留天数。频率按次/周计，非有限值按 0 处理。
 * @param {number} viewsPerWeek
 * @returns {number}
 */
export function retentionDaysForFrequency(viewsPerWeek) {
  const f = Number.isFinite(Number(viewsPerWeek)) ? Math.max(0, Number(viewsPerWeek)) : 0;
  const hit = RETENTION_LADDER.find((step) => f >= step.minViewsPerWeek);
  return hit ? hit.retentionDays : RETENTION_LADDER[RETENTION_LADDER.length - 1].retentionDays;
}

/**
 * 结论一：设备级容量上限。
 * capBytes = floor(availableBytes * ratio)，可选下限/上限钳制。
 * 小存储设备的 availableBytes 小，上限随之变小，不会再出现「固定值在小设备上瞬间触顶」。
 * @param {object} p
 * @param {number} p.availableBytes 设备当前可用空间（字节）
 * @param {number} [p.ratio=0.1] 占可用空间的比例，(0,1]
 * @param {number} [p.floorBytes=0] 下限
 * @param {number} [p.ceilingBytes] 上限
 * @returns {number}
 */
export function deviceCapBytes({ availableBytes, ratio = DEFAULT_CAP_RATIO, floorBytes = 0, ceilingBytes = null } = {}) {
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    throw new Error('deviceCapBytes: availableBytes 必须是非负数字');
  }
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new Error('deviceCapBytes: ratio 必须在 (0,1] 区间');
  }
  let cap = Math.floor(availableBytes * ratio);
  if (floorBytes > 0) cap = Math.max(cap, Math.floor(floorBytes));
  if (ceilingBytes != null) cap = Math.min(cap, Math.floor(ceilingBytes));
  return cap;
}

/**
 * 单条消息的全口径占用（字节）。五个分量都计入：
 * 正文 bodyBytes、附件 attachmentBytes、索引 indexBytes、临时文件 tempBytes、行/墓碑元数据 metaBytes。
 */
export function recordFootprint(record) {
  const bodyBytes = record?.bodyBytes ?? 0;
  const attachmentBytes = record?.attachmentBytes ?? 0;
  const indexBytes = record?.indexBytes ?? 0;
  const tempBytes = record?.tempBytes ?? 0;
  const metaBytes = record?.metaBytes ?? 0;
  return {
    bodyBytes,
    attachmentBytes,
    indexBytes,
    tempBytes,
    metaBytes,
    totalBytes: bodyBytes + attachmentBytes + indexBytes + tempBytes + metaBytes,
  };
}

/**
 * 一批记录的全口径计量汇总。这是清理触发判定唯一应该使用的「已用容量」。
 */
export function messageFootprint(records = []) {
  const acc = { bodyBytes: 0, attachmentBytes: 0, indexBytes: 0, tempBytes: 0, metaBytes: 0, totalBytes: 0 };
  for (const record of records) {
    const f = recordFootprint(record);
    for (const key of Object.keys(acc)) acc[key] += f[key];
  }
  return acc;
}

/**
 * 给缺少索引/临时计量的记录补全口径，返回新数组（不改原记录）。
 * 索引按「正文+附件」的 indexRatio（默认 0.30）估算；临时文件按附件的 tempRatio 估算。
 * 已有显式分量的记录保留原值，方便用真实测量值覆盖估算。
 */
export function withCalibratedCaliber(records = [], { indexRatio = INDEX_OVERHEAD_RATIO, tempRatio = 0 } = {}) {
  return records.map((record) => {
    const contentBytes = (record.bodyBytes ?? 0) + (record.attachmentBytes ?? 0);
    return {
      ...record,
      indexBytes: record.indexBytes ?? Math.round(contentBytes * indexRatio),
      tempBytes: record.tempBytes ?? Math.round((record.attachmentBytes ?? 0) * tempRatio),
    };
  });
}

/**
 * 结论二的修正系数：旧口径只算正文+附件，漏掉索引和临时文件。
 * basis='additive'（默认，对应「索引占三成」= 在旧口径上叠加 30%）：1.30。
 * basis='share-of-total'（把「三成」理解为索引占全部写入的 30%）：1/0.7 ≈ 1.4286。
 * 两种理解相差约 10%，都在两成容差内；代码里始终按分量实数求和，不依赖这个系数。
 */
export function caliberMultiplier({ indexShare = INDEX_OVERHEAD_RATIO, basis = 'additive' } = {}) {
  if (!Number.isFinite(indexShare) || indexShare <= 0 || indexShare >= 1) {
    throw new Error('caliberMultiplier: indexShare 必须在 (0,1) 区间');
  }
  if (basis === 'additive') return 1 + indexShare;
  if (basis === 'share-of-total') return 1 / (1 - indexShare);
  throw new Error(`caliberMultiplier: 未知 basis=${basis}`);
}

function weightOf(record, weights) {
  const w = weights[record.type];
  return Number.isFinite(w) ? w : (weights.other ?? DEFAULT_TYPE_WEIGHTS.other);
}

function compareId(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 驱逐排序比较器（全序，末尾用 id 兜底，保证任意输入顺序下结果一致）。
 * 排序靠前 = 优先被删：
 *  1. 超出时间窗口的记录先于窗口内记录；
 *  2. 类型权重低的先删（保文字）；
 *  3. 同一权重下更旧的先删；
 *  4. 同年龄（createdAt 相同）时单条占用更大的先删，腾空间更快；
 *  5. 最后按 id 字典序，消除所有并列。
 */
function makeEvictionComparator(now, retentionDays, weights) {
  return (a, b) => {
    const aExpired = (now - a.createdAt) / DAY_MS > retentionDays ? 1 : 0;
    const bExpired = (now - b.createdAt) / DAY_MS > retentionDays ? 1 : 0;
    if (aExpired !== bExpired) return bExpired - aExpired;

    const wa = weightOf(a, weights);
    const wb = weightOf(b, weights);
    if (wa !== wb) return wa - wb;

    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;

    const sa = recordFootprint(a).totalBytes;
    const sb = recordFootprint(b).totalBytes;
    if (sa !== sb) return sb - sa;

    return compareId(a.id, b.id);
  };
}

// 稳定 FNV-1a 32 位指纹：只依赖计划的规范内容，用于「两次清理保留集合一致」的比对。
export function retentionFingerprint(plan) {
  const canonical = JSON.stringify({
    keepIds: plan.keepIds,
    deletions: plan.delete.map((d) => [d.id, d.reason]),
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 纯函数：算出一份确定性的清理计划。不触碰任何存储，可对同一快照反复调用。
 *
 * policy 字段：
 *  - now：注入当前时间（毫秒），默认 Date.now()；
 *  - retentionDays：显式保留天数；不给则用 viewFrequencyPerWeek 查阶梯；再不给用 30；
 *  - viewFrequencyPerWeek：历史查看频率（次/周）；
 *  - availableBytes / capRatio / capFloorBytes / capCeilingBytes：比例上限参数；
 *  - capBytes：直接指定上限，优先级最高；都不给则不做容量约束（只按时间窗口清）；
 *  - typeWeights：覆盖默认类型权重。
 *
 * 两阶段：先清超出时间窗口的记录（reason='expired'）；
 * 若窗口内全口径占用仍超上限，再按类型权重排序驱逐窗口内记录（reason='capacity_weighted'）直到不超。
 *
 * @returns {object} plan
 */
export function planRetention(records = [], policy = {}) {
  const now = policy.now ?? Date.now();
  const weights = { ...DEFAULT_TYPE_WEIGHTS, ...(policy.typeWeights ?? {}) };

  let retentionDays;
  if (Number.isFinite(policy.retentionDays)) retentionDays = policy.retentionDays;
  else if (policy.viewFrequencyPerWeek != null) retentionDays = retentionDaysForFrequency(policy.viewFrequencyPerWeek);
  else retentionDays = DEFAULT_RETENTION_DAYS;

  let capBytes;
  if (Number.isFinite(policy.capBytes)) capBytes = policy.capBytes;
  else if (policy.availableBytes != null) {
    capBytes = deviceCapBytes({
      availableBytes: policy.availableBytes,
      ratio: policy.capRatio ?? DEFAULT_CAP_RATIO,
      floorBytes: policy.capFloorBytes ?? 0,
      ceilingBytes: policy.capCeilingBytes ?? null,
    });
  } else capBytes = Number.POSITIVE_INFINITY;

  // 只有 active（或缺省状态）的消息参与规划；cleaning 交给恢复，cleaned 是墓碑。
  const live = records.filter((r) => r && r.id != null && (r.state === 'active' || r.state == null));

  const annotated = live.map((record) => {
    const footprint = recordFootprint(record);
    const ageDays = (now - record.createdAt) / DAY_MS;
    return {
      record,
      id: record.id,
      type: record.type ?? 'other',
      createdAt: record.createdAt,
      bytes: footprint.totalBytes,
      ageDays,
      weight: weightOf(record, weights),
      expired: ageDays > retentionDays,
    };
  });

  const comparator = makeEvictionComparator(now, retentionDays, weights);
  const toDeletion = (item, reason) => ({
    id: item.id,
    type: item.type,
    reason,
    createdAt: item.createdAt,
    ageDays: Math.round(item.ageDays * 100) / 100,
    bytes: item.bytes,
  });

  // 阶段一：时间窗口。超窗记录全部进入删除集，按统一驱逐序排列。
  const expiredItems = annotated.filter((x) => x.expired).sort(comparator);
  const deleteList = expiredItems.map((x) => toDeletion(x, 'expired'));
  const deletedIds = new Set(deleteList.map((d) => d.id));

  // 阶段二：容量约束（全口径）。只在窗口内记录里继续挑。
  const inWindow = annotated.filter((x) => !x.expired).sort(comparator);
  let windowBytes = inWindow.reduce((sum, x) => sum + x.bytes, 0);
  let freedByCapacity = 0;
  if (Number.isFinite(capBytes) && windowBytes > capBytes) {
    for (const item of inWindow) {
      const remaining = windowBytes - freedByCapacity;
      if (remaining <= capBytes) break;
      deleteList.push(toDeletion(item, 'capacity_weighted'));
      deletedIds.add(item.id);
      freedByCapacity += item.bytes;
    }
  }

  const keepIds = live
    .filter((r) => !deletedIds.has(r.id))
    .map((r) => String(r.id))
    .sort(compareId);

  const beforeBytes = annotated.reduce((sum, x) => sum + x.bytes, 0);
  const deletedBytes = deleteList.reduce((sum, d) => sum + d.bytes, 0);
  const retainedBytes = beforeBytes - deletedBytes;

  const plan = {
    now,
    retentionDays,
    capBytes: Number.isFinite(capBytes) ? capBytes : null,
    capRatio: policy.capRatio ?? (policy.availableBytes != null ? DEFAULT_CAP_RATIO : null),
    availableBytes: policy.availableBytes ?? null,
    viewFrequencyPerWeek: policy.viewFrequencyPerWeek ?? null,
    beforeBytes,
    retainedBytes,
    deletedBytes,
    capSlackBytes: Number.isFinite(capBytes) ? capBytes - retainedBytes : null,
    expiredCount: expiredItems.length,
    capacityEvictedCount: deleteList.length - expiredItems.length,
    keepIds,
    delete: deleteList,
  };
  plan.fingerprint = retentionFingerprint(plan);
  return plan;
}

/**
 * 读取路径上的消息视图状态。
 * 正常清理完成的消息是轻量墓碑 → 界面显示「该消息已清理」，而不是打开一片空白；
 * cleaning 标记残留时显示清理中；active 但附件缺失是旧两步删法留下的不一致状态。
 */
export function viewStateFor(record, { attachmentPresent = true } = {}) {
  if (!record) return { state: 'missing', openable: false, label: '消息不存在' };
  if (record.state === 'cleaned') {
    return { state: 'cleaned', openable: false, placeholder: true, label: '该消息已清理' };
  }
  if (record.cleaning === true || record.state === 'cleaning') {
    return { state: 'cleaning', openable: false, placeholder: true, label: '该消息正在清理' };
  }
  const f = recordFootprint(record);
  if (f.attachmentBytes > 0 && !attachmentPresent) {
    return { state: 'attachment_missing', openable: false, placeholder: false, label: '附件已丢失' };
  }
  return { state: 'ready', openable: true, label: '' };
}

/**
 * 消息存储的内存模型（结构对应本地数据库 + 附件目录）。
 * 真实接入时把 io.deleteAttachment 换成文件系统/原生桥删除即可，状态机不变。
 * 标记位与状态迁移都落在 records Map 里；snapshot/重新装入用来模拟进程重启后的恢复。
 */
export function createMessageStore(initial = {}) {
  const records = new Map();
  for (const record of initial.records ?? []) {
    if (record?.id != null) records.set(record.id, { ...record });
  }
  const attachments = new Map();
  for (const [key, value] of initial.attachments ?? new Map()) {
    attachments.set(key, { ...value });
  }
  const io = {
    // 默认实现：删内存附件表；真实环境注入 fs.rm / 原生删除。
    deleteAttachment(id) {
      return attachments.delete(id);
    },
    ...(initial.io ?? {}),
  };

  const store = {
    records,
    attachments,
    io,

    get(id) {
      return records.get(id) ?? null;
    },
    list() {
      return [...records.values()];
    },
    attachmentPresent(id) {
      return attachments.has(id);
    },

    // 阶段一：置「正在清理」标记位。真实实现里这里应先提交一个事务/fsync，
    // 保证进程在后续任何一步被杀，重启后都能看到这个标记。
    markCleaning(id, { at = Date.now() } = {}) {
      const record = records.get(id);
      if (!record) throw new Error(`markCleaning: 消息不存在 ${id}`);
      record.cleaning = true;
      record.state = 'cleaning';
      record.cleanupStartedAt = at;
      return record;
    },

    // 阶段三：正文删除后写轻量墓碑（不含正文与附件字节），供列表渲染「已清理」提示。
    finalizeCleaned(id, { reason = null, at = Date.now(), tombstoneBytes = 64 } = {}) {
      const old = records.get(id);
      if (!old) throw new Error(`finalizeCleaned: 消息不存在 ${id}`);
      const tombstone = {
        id: old.id,
        conversationId: old.conversationId ?? null,
        type: old.type ?? 'other',
        createdAt: old.createdAt,
        state: 'cleaned',
        cleaning: false,
        cleanedAt: at,
        cleanupReason: reason,
        metaBytes: old.metaBytes ?? tombstoneBytes,
      };
      records.set(id, tombstone);
      io.deleteAttachment(id); // 幂等：附件可能已在阶段二删掉
      return tombstone;
    },

    /**
     * 恢复扫描：所有带 cleaning 标记（或 state='cleaning'）的条目都是
     * 「清理决策已落、收尾未完成」的半成品，按同一意图把附件删净、写成墓碑。
     * 幂等：没有标记时返回空列表。
     */
    recover({ at = Date.now() } = {}) {
      const recovered = [];
      for (const record of [...records.values()]) {
        if (record.cleaning === true || record.state === 'cleaning') {
          io.deleteAttachment(record.id);
          store.finalizeCleaned(record.id, { reason: 'recovered_interrupted_cleanup', at });
          recovered.push(record.id);
        }
      }
      return { recovered, count: recovered.length };
    },

    // 导出可序列化快照，用于模拟「杀进程后重新打开存储」。
    snapshot() {
      return {
        records: [...records.values()].map((r) => ({ ...r })),
        attachments: new Map([...attachments.entries()].map(([k, v]) => [k, { ...v }])),
      };
    },
  };
  return store;
}

/**
 * 按计划执行原子清理。每条消息严格按三阶段推进：
 *   marked（置 cleaning 标记位）→ attachments_deleted（删附件）→ finalized（删正文+写墓碑、清标记）。
 * opts.crashAt(phase, id, ctx) 可在任一阶段后抛错模拟进程被杀；错误向上传播，
 * 调用方随后用 store.snapshot() 重新 createMessageStore 并调用 recoverCleanup。
 */
export function executeCleanup(store, plan, opts = {}) {
  const at = opts.now ?? Date.now();
  const crashAt = opts.crashAt ?? null;
  const result = { planned: plan.delete.length, completed: [], skipped: [], interrupted: [] };

  for (const item of plan.delete) {
    const record = store.get(item.id);
    if (!record) {
      result.skipped.push({ id: item.id, reason: 'missing' });
      continue;
    }
    if (record.state === 'cleaned') {
      result.skipped.push({ id: item.id, reason: 'already_cleaned' });
      continue;
    }

    store.markCleaning(item.id, { at });
    if (crashAt) crashAt('marked', item.id, result);

    store.io.deleteAttachment(item.id);
    if (crashAt) crashAt('attachments_deleted', item.id, result);

    store.finalizeCleaned(item.id, { reason: item.reason, at });
    if (crashAt) crashAt('finalized', item.id, result);

    result.completed.push(item.id);
  }
  return result;
}

/** 恢复入口：对一个（可能是重新打开的）存储执行半成品收尾。 */
export function recoverCleanup(store, opts = {}) {
  return store.recover(opts);
}

/**
 * 一条龙：规划 → 建存储（或用传入 store）→ 执行。
 * 便于校验脚本和上层调用；纯规划部分仍应直接用 planRetention。
 */
export function cleanupMessages(records, policy = {}, opts = {}) {
  const plan = planRetention(records, policy);
  const store = opts.store ?? createMessageStore({ records });
  const execution = executeCleanup(store, plan, opts);
  let recovery = null;
  if (opts.recoverAfter) recovery = recoverCleanup(store, opts);
  return { plan, store, execution, recovery };
}
