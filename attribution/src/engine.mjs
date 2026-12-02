// 归因引擎：待匹配点击 × 首次打开安装 的确定性匹配。
//
// 规则（与 REPORT.md 中的规则条文一一对应，测试逐条锁死）：
//   R1 指纹相等：安装上报的四元组键与点击记录的指纹键完全相等（规范化见 fingerprint.mjs）。
//   R2 时间门限：gap = install.ts - click.ts 必须落在 [-clockSkewMs, thresholdMs]。
//      thresholdMs 取「正常点击→安装耗时分布」的 P90（由 stats.percentile 算出后注入）；
//      超过阈值的候选直接丢弃——超过 P90 还能撞上同指纹，多半是巧合而非同一人。
//   R3 最后一次点击归因：通过 R1+R2 的候选可能有多条（同一用户点了两个渠道，
//      或同指纹簇里的其他人），取 click.ts 最大的一条记渠道；click.ts 相同则按
//      clickId 字典序破并列。每个安装至多产生一个归因结果，绝不把多条候选「都算一次」
//      （那会重复计归因、把渠道量翻倍）。
//   R4 保守优先：没有候选就返回 unmatched（漏匹配），绝不猜一个渠道——
//      误伤（把别人的渠道算到本安装头上）比漏匹配更糟。
//
// 纯函数 attributeEvents 不读时钟、不碰随机、不依赖输入顺序：内部先按
// (ts, id) 排序，所以同一批事件重放两次、或事件以不同顺序到达，结果逐字段相同。

import { fingerprintKey } from './fingerprint.mjs';

export const ATTRIBUTION_RULES = Object.freeze({
  model: 'fingerprint_deferred_deeplink',
  matching: 'fingerprint_exact_plus_time_gate',
  timeQuantile: 0.9,
  clockSkewMs: 5_000,
  tieBreak: ['clickTs:desc', 'clickId:asc'],
  noCandidate: 'unmatched',
  multiClick: 'last_click_wins',
  precisionFirst: true,
});

function compareTsId(a, b) {
  if (a.ts !== b.ts) return a.ts - b.ts;
  return String(a.id).localeCompare(String(b.id));
}

// 给点击记录补上规范指纹键（不修改原对象）。
export function withFingerprintKey(click, opts) {
  return { ...click, fpKey: click.fpKey ?? fingerprintKey(click.fp ?? click, opts) };
}

// 单个安装的匹配。clicks 可以是原始点击（带 fp）或已带 fpKey 的记录。
export function matchInstall(install, clicks, {
  thresholdMs,
  clockSkewMs = ATTRIBUTION_RULES.clockSkewMs,
  ipPrefix = 24,
} = {}) {
  const installKey = install.fpKey ?? fingerprintKey(install.fp ?? install, { ipPrefix });
  const candidates = [];
  for (const rawClick of clicks) {
    const click = rawClick.fpKey ? rawClick : withFingerprintKey(rawClick, { ipPrefix });
    if (click.fpKey !== installKey) continue;
    const gapMs = install.ts - click.ts;
    if (gapMs < -clockSkewMs) continue; // 时钟轻微回拨容忍；点在装之后太久不算
    if (thresholdMs !== undefined && thresholdMs !== null && gapMs > thresholdMs) continue;
    candidates.push({
      clickId: click.id,
      channel: click.channel,
      clickTs: click.ts,
      gapMs,
    });
  }

  if (candidates.length === 0) {
    return {
      installId: install.id,
      matched: false,
      channel: null,
      clickId: null,
      rule: ATTRIBUTION_RULES.multiClick,
      candidateCount: 0,
      reason: 'no_candidate_after_fingerprint_and_time_gate',
    };
  }

  // R3：最后一次点击；时间相同用 clickId 稳定破并列。
  candidates.sort((a, b) => (b.clickTs - a.clickTs) || a.clickId.localeCompare(b.clickId));
  const winner = candidates[0];
  const runnerUp = candidates[1]
    ? { clickId: candidates[1].clickId, channel: candidates[1].channel, clickTs: candidates[1].clickTs, gapMs: candidates[1].gapMs }
    : null;
  return {
    installId: install.id,
    matched: true,
    channel: winner.channel,
    clickId: winner.clickId,
    clickTs: winner.clickTs,
    gapMs: Math.max(0, winner.gapMs),
    rule: ATTRIBUTION_RULES.multiClick,
    candidateCount: candidates.length,
    runnerUp,
    reason: candidates.length > 1 ? 'last_click_among_multiple_candidates' : 'single_candidate',
  };
}

// 批量归因：返回与安装一一对应的 assignments（按安装 (ts,id) 排序，与输入顺序无关）。
// 指纹键在入口对每条事件只规范化一次，避免 install×click 双层循环里重复算正则。
export function attributeEvents(events, options = {}) {
  const ipPrefix = options.ipPrefix ?? 24;
  const clicks = [...(events.clicks ?? [])]
    .sort(compareTsId)
    .map((c) => (c.fpKey ? c : withFingerprintKey(c, { ipPrefix })));
  const installs = [...(events.installs ?? [])]
    .sort(compareTsId)
    .map((i) => (i.fpKey ? i : { ...i, fpKey: fingerprintKey(i.fp ?? i, { ipPrefix }) }));
  const assignments = installs.map((install) => matchInstall(install, clicks, options));
  return {
    rules: ATTRIBUTION_RULES,
    thresholdMs: options.thresholdMs ?? null,
    installOrder: installs.map((i) => i.id),
    assignments,
  };
}

// 旧版弱匹配（事故当时的后端逻辑）：只按四元组精确键找候选，
// 没有时间门限；为避免张冠李戴采用「整个窗口内该键只有一条点击记录才归因」的
// 唯一候选策略，多条即判歧义放弃。这正是「指纹区分度不够 → 匹配不上 → 后台只记三百」
// 的机理，保留它作为对照基线，不用于生产。
export function attributeLegacyUniqueKey(events, { ipPrefix = 24 } = {}) {
  const clicks = [...(events.clicks ?? [])].sort(compareTsId);
  const installs = [...(events.installs ?? [])].sort(compareTsId);
  const byKey = new Map();
  for (const c of clicks) {
    const key = c.fpKey ?? fingerprintKey(c.fp ?? c, { ipPrefix });
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(c);
  }
  const assignments = installs.map((install) => {
    const key = install.fpKey ?? fingerprintKey(install.fp ?? install, { ipPrefix });
    const list = byKey.get(key) ?? [];
    if (list.length === 1) {
      const c = list[0];
      return {
        installId: install.id,
        matched: true,
        channel: c.channel,
        clickId: c.id,
        clickTs: c.ts,
        gapMs: install.ts - c.ts,
        rule: 'legacy_unique_key',
        candidateCount: 1,
        reason: 'unique_click_record_on_fingerprint_key',
      };
    }
    return {
      installId: install.id,
      matched: false,
      channel: null,
      clickId: null,
      rule: 'legacy_unique_key',
      candidateCount: list.length,
      reason: list.length === 0 ? 'no_click_on_key' : 'ambiguous_multiple_clicks_on_shared_key',
    };
  });
  return { rule: 'legacy_unique_key', assignments };
}

// 旧版弱匹配之二：只按指纹键找候选、不做时间门限，直接取时间最近的一条
// （题面所说「取最近一条」的朴素实现）。在共享指纹簇上，最近的同键点击往往
// 来自别的用户 → 覆盖很高但张冠李戴严重；保留它作为「弱指纹」对照基线。
export function attributeNaiveLastNoGate(events, { ipPrefix = 24 } = {}) {
  const result = attributeEvents(events, { thresholdMs: undefined, ipPrefix });
  return { rule: 'naive_last_no_time_gate', assignments: result.assignments };
}

// 生产服务形态的事件存储：按事件 id 幂等去重，同一批事件投递两次不会重复入账；
// attributeAll 始终从已入账事件重新纯算，因此重放结果必然一致。
export function createAttributionStore(options = {}) {
  const clickIds = new Set();
  const installIds = new Set();
  const clicks = [];
  const installs = [];

  function ingestClick(click) {
    if (!click?.id) throw new Error('click.id is required');
    if (clickIds.has(click.id)) return { duplicate: true, id: click.id };
    clickIds.add(click.id);
    clicks.push(click);
    return { duplicate: false, id: click.id };
  }

  function ingestInstall(install) {
    if (!install?.id) throw new Error('install.id is required');
    if (installIds.has(install.id)) return { duplicate: true, id: install.id };
    installIds.add(install.id);
    installs.push(install);
    return { duplicate: false, id: install.id };
  }

  function ingestBatch(batch = {}) {
    const clickResults = (batch.clicks ?? []).map(ingestClick);
    const installResults = (batch.installs ?? []).map(ingestInstall);
    return {
      clicks: clickResults,
      installs: installResults,
      duplicatedClicks: clickResults.filter((r) => r.duplicate).length,
      duplicatedInstalls: installResults.filter((r) => r.duplicate).length,
    };
  }

  return {
    ingestClick,
    ingestInstall,
    ingestBatch,
    attributeAll() {
      return attributeEvents({ clicks, installs }, options);
    },
    snapshot() {
      return { clicks: [...clicks], installs: [...installs] };
    },
    counts() {
      return { clicks: clicks.length, installs: installs.length };
    },
  };
}
