#!/usr/bin/env node
// 配额/消息清理的定量核验脚本（无外部依赖，node quota/bench/retention-report.mjs 运行）。
// 生成一份固定种子的代表性消息语料与查看行为，算出：
//   结论一 容量上限的设定方式（可用空间比例 + 三档设备数值）
//   结论二 统计口径的范围（四个分量 + 三成索引锚点对应的修正系数 + 场景实测）
//   结论三 清理的原子性方案（标记位状态机 + 崩溃恢复自测）
// 以及两种存储架构各一次的本地占用与离线可用率、排序选择。
// 结果写入 quota/bench/retention-results.json 与 artifacts/retention-report.md。
// 任何自检失败以非零码退出，可直接放进校验脚本。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DAY_MS,
  DEFAULT_CAP_RATIO,
  INDEX_OVERHEAD_RATIO,
  caliberMultiplier,
  createMessageStore,
  deviceCapBytes,
  executeCleanup,
  messageFootprint,
  planRetention,
  recoverCleanup,
  retentionDaysForFrequency,
  viewStateFor,
} from '../src/retention.mjs';
import { evaluateStorageModes, formatBytes, rankStorageModes } from '../src/storage-modes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)); // quota/bench
const quotaDir = path.dirname(here);
const repoRoot = path.dirname(quotaDir);
const JSON_OUT = path.join(here, 'retention-results.json');
const REPORT_OUT = path.join(repoRoot, 'artifacts', 'retention-report.md');

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0); // 固定基准：2026-12-03 12:00 UTC
const SEED = 20261203;
const HORIZON_DAYS = 180;
const VIEW_COUNT = 2000;
const SCENARIO_FREQUENCY_PER_WEEK = 4; // 场景用户每周翻 4 次历史 → 30 天窗口
const WINDOW_DAYS = retentionDaysForFrequency(SCENARIO_FREQUENCY_PER_WEEK);

const DEVICES = [
  { tier: 'small', label: '32GB 小存储设备', availableBytes: 4_000_000_000 }, // 可用约 4GB
  { tier: 'mid', label: '128GB 主流设备', availableBytes: 48_000_000_000 },
  { tier: 'large', label: '256GB 大存储设备', availableBytes: 120_000_000_000 },
];
const PRIMARY_DEVICE = DEVICES[0]; // 反馈来源是小存储设备，排序决策以它为准

// ---------- 确定性随机 ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

// ---------- 生成语料 ----------
function buildCorpus() {
  const records = [];
  let seq = 0;
  for (let daysAgo = 0; daysAgo < HORIZON_DAYS; daysAgo += 1) {
    const perDay = 20 + (daysAgo % 5) * 2 + int(0, 4); // 每天 20~32 条
    for (let i = 0; i < perDay; i += 1) {
      const r = rand();
      let type;
      let bodyBytes = 0;
      let attachmentBytes = 0;
      if (r < 0.68) {
        type = 'text';
        bodyBytes = int(120, 380); // 中文消息约 40~120 字
      } else if (r < 0.88) {
        type = 'image';
        attachmentBytes = int(800_000, 1_700_000); // 压缩照片 0.8~1.7MB
      } else if (r < 0.92) {
        type = 'video';
        attachmentBytes = int(4_000_000, 12_000_000);
      } else {
        type = 'file';
        attachmentBytes = int(50_000, 550_000); // 文件/语音混合
      }
      const contentBytes = bodyBytes + attachmentBytes;
      const indexBytes = Math.round(contentBytes * (0.28 + rand() * 0.04)); // 索引约占内容三成
      const tempBytes = Math.round(attachmentBytes * (0.03 + rand() * 0.04)); // 缩略图/临时文件
      records.push({
        id: `m${String(seq).padStart(5, '0')}`,
        conversationId: `c${seq % 12}`,
        type,
        createdAt: NOW - daysAgo * DAY_MS - Math.round(rand() * DAY_MS),
        bodyBytes,
        attachmentBytes,
        indexBytes,
        tempBytes,
      });
      seq += 1;
    }
  }
  return records;
}

// ---------- 生成历史查看事件（年龄按默认分布抽样） ----------
function buildViewEvents(count) {
  const events = [];
  for (let i = 0; i < count; i += 1) {
    const r = rand();
    let ageDays;
    if (r < 0.62) ageDays = rand() * 7;
    else if (r < 0.86) ageDays = 7 + rand() * 23; // 7~30
    else if (r < 0.95) ageDays = 30 + rand() * 60; // 30~90
    else ageDays = 90 + rand() * 90; // 90~180
    events.push({ ageDays: Math.round(ageDays * 100) / 100 });
  }
  return events;
}

function countByType(records) {
  const out = {};
  for (const r of records) out[r.type] = (out[r.type] ?? 0) + 1;
  return out;
}

// ---------- 崩溃恢复自测 ----------
function crashRecoverySelfCheck() {
  const fixture = [
    { id: 'c1', type: 'text', createdAt: NOW - 10 * DAY_MS, bodyBytes: 100, indexBytes: 30 },
    { id: 'c2', type: 'image', createdAt: NOW - 40 * DAY_MS, attachmentBytes: 2000, bodyBytes: 0, indexBytes: 600 },
    { id: 'c3', type: 'video', createdAt: NOW - 50 * DAY_MS, attachmentBytes: 5000, bodyBytes: 0, indexBytes: 1500 },
  ];
  const policy = { now: NOW, retentionDays: 30, capBytes: 1_000_000_000 };
  const plan = planRetention(fixture, policy);
  const firstVictim = plan.delete[0].id; // 驱逐序第一条
  const scenarios = [];
  let recoveredTotal = 0;
  let residualMarkers = 0;
  let inconsistentActive = 0;

  for (const crashPhase of ['marked', 'attachments_deleted']) {
    const attachments = new Map([
      ['c2', { bytes: 2000 }],
      ['c3', { bytes: 5000 }],
    ]);
    const store = createMessageStore({ records: fixture, attachments });
    let crashed = false;
    try {
      executeCleanup(store, plan, {
        now: NOW,
        crashAt: (phase, id) => {
          if (phase === crashPhase && id === firstVictim) throw new Error(`simulated kill after ${phase}`);
        },
      });
    } catch {
      crashed = true;
    }
    if (!crashed) throw new Error(`崩溃注入未生效：${crashPhase}`);
    const reopened = createMessageStore(store.snapshot()); // 模拟进程重启
    const recovery = recoverCleanup(reopened, { now: NOW + 1000 });
    recoveredTotal += recovery.count;
    residualMarkers += reopened.list().filter((r) => r.cleaning === true || r.state === 'cleaning').length;
    inconsistentActive += reopened
      .list()
      .filter(
        (r) =>
          r.state === 'active' &&
          viewStateFor(r, { attachmentPresent: reopened.attachmentPresent(r.id) }).state === 'attachment_missing',
      )
      .length;
    scenarios.push({ crashPhase, firstVictim, recovered: recovery.recovered });
  }

  return {
    scenarios,
    recoveredTotal,
    residualMarkers,
    inconsistentActive,
    pass: residualMarkers === 0 && inconsistentActive === 0 && recoveredTotal >= 2,
  };
}

// ---------- 主流程 ----------
const corpus = buildCorpus();
const viewEvents = buildViewEvents(VIEW_COUNT);
const corpusFootprint = messageFootprint(corpus);
const contentBytesOnly = corpusFootprint.bodyBytes + corpusFootprint.attachmentBytes;

const deviceCaps = DEVICES.map((d) => ({
  tier: d.tier,
  label: d.label,
  availableBytes: d.availableBytes,
  capRatio: DEFAULT_CAP_RATIO,
  capBytes: deviceCapBytes({ availableBytes: d.availableBytes, ratio: DEFAULT_CAP_RATIO }),
}));

// 两种架构 × 三档设备
const architectureTables = DEVICES.map((d) => {
  const evaluation = evaluateStorageModes({
    history: corpus,
    viewEvents,
    now: NOW,
    windowDays: WINDOW_DAYS,
    availableBytes: d.availableBytes,
    capRatio: DEFAULT_CAP_RATIO,
  });
  const ranking = rankStorageModes(evaluation);
  return {
    device: d.tier,
    label: d.label,
    capBytes: evaluation.capBytes,
    modes: evaluation.modes.map((m) => ({
      id: m.id,
      name: m.name,
      recordCount: m.recordCount,
      localBytes: m.localBytes,
      localHuman: formatBytes(m.localBytes),
      capBytes: m.capBytes,
      capUtilization: m.capUtilization == null ? null : Math.round(m.capUtilization * 1000) / 10,
      fitsCap: m.fitsCap,
      offlineRate: Math.round(m.offline.rate * 1000) / 1000,
      offlinePercent: `${(m.offline.rate * 100).toFixed(1)}%`,
      offlineViews: m.offline.offline,
      totalViews: m.offline.total,
    })),
    chosen: ranking.chosen.id,
    ranked: ranking.ranked.map((m) => m.id),
    rule: ranking.rule,
  };
});

const primaryEval = evaluateStorageModes({
  history: corpus,
  viewEvents,
  now: NOW,
  windowDays: WINDOW_DAYS,
  availableBytes: PRIMARY_DEVICE.availableBytes,
  capRatio: DEFAULT_CAP_RATIO,
});
const primaryRanking = rankStorageModes(primaryEval);

// 选定架构 B 的本地窗口，交给保留引擎做容量收口
const recentRecords = corpus.filter((r) => (NOW - r.createdAt) / DAY_MS <= WINDOW_DAYS);
const recentOldCaliberBytes = recentRecords.reduce((s, r) => s + (r.bodyBytes ?? 0) + (r.attachmentBytes ?? 0), 0);
const recentFullFootprint = messageFootprint(recentRecords);
const recentCaliberMultiplier = recentFullFootprint.totalBytes / recentOldCaliberBytes;
// 全口径下，内容累积到 cap/m 就触顶，而旧口径要到 cap：触发点相对提前 1-1/m。
const triggerEarlierFraction = 1 - 1 / recentCaliberMultiplier;
const windowPlan = planRetention(recentRecords, {
  now: NOW,
  retentionDays: WINDOW_DAYS,
  availableBytes: PRIMARY_DEVICE.availableBytes,
  capRatio: DEFAULT_CAP_RATIO,
});
const corpusById = new Map(corpus.map((r) => [r.id, r]));
const keptSet = new Set(windowPlan.keepIds);
const windowTypeCounts = countByType(recentRecords);
const keptTypeCounts = countByType(recentRecords.filter((r) => keptSet.has(r.id)));
const deletedTypeCounts = countByType(windowPlan.delete.map((d) => corpusById.get(d.id)).filter(Boolean));

// 确定性自测
const policy = { now: NOW, retentionDays: WINDOW_DAYS, availableBytes: PRIMARY_DEVICE.availableBytes };
const planA = planRetention(corpus, policy);
const planB = planRetention(corpus, policy);
const shuffled = [...corpus].reverse();
const planShuffled = planRetention(shuffled, policy);
const double1 = cleanupMessagesDeterministic(corpus, policy);
const double2 = cleanupMessagesDeterministic(corpus, policy);
const crashCheck = crashRecoverySelfCheck();

function cleanupMessagesDeterministic(records, pol) {
  // 不挂附件表的纯状态机两次运行，比较保留集合
  const p = planRetention(records, pol);
  const store = createMessageStore({ records });
  executeCleanup(store, p, { now: NOW });
  return { keepIds: p.keepIds, fingerprint: p.fingerprint, activeIds: store.list().filter((r) => r.state !== 'cleaned').map((r) => r.id).sort() };
}

const selfChecks = {
  planTwiceIdentical: JSON.stringify(planA.keepIds) === JSON.stringify(planB.keepIds) && planA.fingerprint === planB.fingerprint,
  shuffledInputSameSet: planShuffled.fingerprint === planA.fingerprint && JSON.stringify(planShuffled.keepIds) === JSON.stringify(planA.keepIds),
  doubleCleanupSameRetainedSet: JSON.stringify(double1.keepIds) === JSON.stringify(double2.keepIds) && double1.fingerprint === double2.fingerprint,
  cleanupMatchesPlan: JSON.stringify(double1.activeIds) === JSON.stringify(double1.keepIds),
  crashRecovery: crashCheck.pass,
  capFormulaExact: deviceCaps.every((d) => d.capBytes === Math.floor(d.availableBytes * DEFAULT_CAP_RATIO)),
  allPass: false,
};
selfChecks.allPass =
  selfChecks.planTwiceIdentical &&
  selfChecks.shuffledInputSameSet &&
  selfChecks.doubleCleanupSameRetainedSet &&
  selfChecks.cleanupMatchesPlan &&
  selfChecks.crashRecovery &&
  selfChecks.capFormulaExact;

const results = {
  generatedFor: 'uidreczz28gbvYEC6gS / quota 消息保留与清理',
  now: new Date(NOW).toISOString(),
  seed: SEED,
  scenario: {
    horizonDays: HORIZON_DAYS,
    corpusMessages: corpus.length,
    viewEvents: VIEW_COUNT,
    scenarioFrequencyPerWeek: SCENARIO_FREQUENCY_PER_WEEK,
    retentionDays: WINDOW_DAYS,
    recentWindowMessages: recentRecords.length,
  },
  conclusions: {
    cap: {
      number: DEFAULT_CAP_RATIO,
      unit: '占设备可用空间的比例',
      method: 'capBytes = floor(availableBytes * ratio)，ratio 默认 0.10，可按设备档位覆盖；不再使用固定字节上限。',
      toleranceNote: '比例取值 0.10 与仓库 quota.createQuota 的 reserve 默认 0.1 同口径；按可用空间线性缩放，任何比例取值的结论都由同一公式复现。',
      devices: deviceCaps,
    },
    caliber: {
      scope: ['bodyBytes 消息正文', 'attachmentBytes 附件', 'indexBytes 索引文件', 'tempBytes 临时文件（缩略图/缓存）', 'metaBytes 行与墓碑元数据'],
      indexAnchorRatio: INDEX_OVERHEAD_RATIO,
      additiveMultiplier: caliberMultiplier({ basis: 'additive' }),
      shareOfTotalMultiplier: caliberMultiplier({ basis: 'share-of-total' }),
      corpusContentBytes: contentBytesOnly,
      corpusFullBytes: corpusFootprint.totalBytes,
      corpusMeasuredMultiplier: Math.round((corpusFootprint.totalBytes / contentBytesOnly) * 1000) / 1000,
      recentWindow: {
        oldCaliberBytes: recentOldCaliberBytes,
        fullCaliberBytes: recentFullFootprint.totalBytes,
        hiddenByIndexAndTempBytes: recentFullFootprint.totalBytes - recentOldCaliberBytes,
        measuredMultiplier: Math.round(recentCaliberMultiplier * 1000) / 1000,
        triggerEarlierFraction: Math.round(triggerEarlierFraction * 1000) / 1000,
        capBytes: windowPlan.capBytes,
        oldCaliberWouldTrigger: recentOldCaliberBytes > windowPlan.capBytes,
        fullCaliberTriggers: recentFullFootprint.totalBytes > windowPlan.capBytes,
        planRetainedBytes: windowPlan.retainedBytes,
        capacityEvictedCount: windowPlan.capacityEvictedCount,
        expiredCount: windowPlan.expiredCount,
      },
    },
    atomicity: {
      scheme: '每条清理用 cleaning 标记位做三阶段状态机：marked → attachments_deleted → finalized（正文删除并写 cleaned 墓碑、清标记）；启动时 recoverCleanup 扫描残留标记幂等收尾。',
      markerField: 'record.cleaning === true（同时 state="cleaning"）',
      userFacingState: 'cleaned 墓碑由 viewStateFor 判定为「该消息已清理」占位，不再打开空白。',
      crashSelfCheck: crashCheck,
    },
  },
  retentionPolicy: {
    frequencyLadder: [
      { minViewsPerWeek: 14, retentionDays: 90 },
      { minViewsPerWeek: 7, retentionDays: 60 },
      { minViewsPerWeek: 3, retentionDays: 30 },
      { minViewsPerWeek: 1, retentionDays: 14 },
      { minViewsPerWeek: 0, retentionDays: 7 },
    ],
    typeWeights: { text: 1.0, voice: 0.8, file: 0.6, other: 0.5, image: 0.35, video: 0.2 },
    windowPlan: {
      retentionDays: windowPlan.retentionDays,
      capBytes: windowPlan.capBytes,
      beforeBytes: windowPlan.beforeBytes,
      afterBytes: windowPlan.retainedBytes,
      capSlackBytes: windowPlan.capSlackBytes,
      expiredCount: windowPlan.expiredCount,
      capacityEvictedCount: windowPlan.capacityEvictedCount,
      keptByType: keptTypeCounts,
      windowByType: windowTypeCounts,
      deletedByType: deletedTypeCounts,
      textKept: keptTypeCounts.text ?? 0,
      textTotal: windowTypeCounts.text ?? 0,
      fingerprint: windowPlan.fingerprint,
    },
  },
  architectureComparison: architectureTables,
  primaryDecision: {
    device: PRIMARY_DEVICE.tier,
    rule: primaryRanking.rule,
    ranked: primaryRanking.ranked.map((m) => ({ id: m.id, localBytes: m.localBytes, offlineRate: m.offline.rate, fitsCap: m.fitsCap })),
    chosen: primaryRanking.chosen.id,
  },
  selfChecks,
};

fs.writeFileSync(JSON_OUT, `${JSON.stringify(results, null, 2)}\n`, 'utf8');

// ---------- 生成 Markdown 报告（数字全部来自 results） ----------
const mb = (b) => `${(b / 1_048_576).toFixed(1)} MiB`;
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const c = results.conclusions;
const rp = results.retentionPolicy.windowPlan;

const deviceTableRows = architectureTables
  .map((t) => {
    const [a, b] = t.modes;
    return `| ${t.label} | ${formatBytes(t.capBytes)} | A 全本地：${a.localHuman}（${pct(a.offlineRate)} 离线，${a.fitsCap ? '装得下' : '超上限'}） | B 近窗+服务端：${b.localHuman}（${pct(b.offlineRate)} 离线，${b.fitsCap ? '装得下' : '超上限'}） | ${t.chosen === 'full-local-db' ? 'A' : 'B'} |`;
  })
  .join('\n');

const report = `# 消息历史保留与清理：定量结论与方案核验

基准时间 ${results.now}，固定随机种子 ${SEED}；语料 ${corpus.length} 条消息（${HORIZON_DAYS} 天），历史查看事件 ${VIEW_COUNT} 次。所有数字由 \`quota/bench/retention-report.mjs\` 一次性算出，机器可读结果在 \`quota/bench/retention-results.json\`。

## 三个结论

### 1. 容量上限：按设备可用空间的比例设定，默认比例 ${c.cap.number}

公式：\`capBytes = floor(availableBytes × ${c.cap.number})\`。固定字节上限在小存储设备上会瞬间触顶，比例上限让上限随设备可用空间线性变化；比例是命名常量 \`DEFAULT_CAP_RATIO\`，可按设备档位覆盖，也支持 floor/ceiling 钳制。

| 设备档 | 可用空间 | 比例上限（10%） |
| --- | ---: | ---: |
${c.cap.devices.map((d) => `| ${d.label} | ${formatBytes(d.availableBytes)} | ${formatBytes(d.capBytes)}（${d.capBytes} 字节） |`).join('\n')}

### 2. 统计口径：已用容量必须含索引和临时文件

口径范围是五个分量：${c.caliber.scope.join('；')}。题面给出「索引占三成」，按叠加口径（索引 = 正文+附件 的 30%）修正系数是 ${c.caliber.additiveMultiplier.toFixed(2)}；若把三成理解为索引占全部写入的 30%，系数是 ${c.caliber.shareOfTotalMultiplier.toFixed(4)}（=1/0.7），两种理解相差约 10%，在两成容差内。代码不依赖这个系数做决策，始终按各分量实数求和。

本场景语料实测：旧口径（正文+附件）合计 ${formatBytes(c.caliber.corpusContentBytes)}，全口径合计 ${formatBytes(c.caliber.corpusFullBytes)}，实测放大 ${c.caliber.corpusMeasuredMultiplier} 倍。

在决策设备（小存储，上限 ${formatBytes(c.caliber.recentWindow.capBytes)}）的最近 ${WINDOW_DAYS} 天窗口上：旧口径（正文+附件）测得 ${formatBytes(c.caliber.recentWindow.oldCaliberBytes)}，全口径 ${formatBytes(c.caliber.recentWindow.fullCaliberBytes)}，索引和临时文件漏算 ${formatBytes(c.caliber.recentWindow.hiddenByIndexAndTempBytes)}（该窗口实测放大 ${c.caliber.recentWindow.measuredMultiplier} 倍）。旧口径要等内容累积到上限才触发清理；全口径下内容只到上限的 ${pct(1 - triggerEarlierFraction)} 就触顶，触发点提前约 ${pct(triggerEarlierFraction)} 的累积量（纯按「索引三成叠加」算为 ${pct(1 - 1 / c.caliber.additiveMultiplier)}）。这就是反馈里「实际写入的东西比以为的多，清理触发得比预期早」的量化复现，也是统计口径必须含索引和临时文件的原因。

### 3. 原子性：cleaning 标记位 + 三阶段状态机 + 重启恢复

方案落在 \`quota/src/retention.mjs\`：每条清理先把标记位 \`record.cleaning=true / state='cleaning'\` 落下去，再删附件，最后删正文并写一条 \`state='cleaned'\` 的轻量墓碑、清标记。进程在任意两步之间被杀，重启后 \`recoverCleanup\` 扫描残留标记，按同一清理意图把附件删净并转成墓碑，整个过程幂等。读取路径 \`viewStateFor\` 把墓碑渲染成「该消息已清理」占位，不再打开空白；旧两步法留下的「活消息+附件缺失」被识别为 \`attachment_missing\` 缺陷态。

崩溃注入自测（分别在「置标记后」「删附件后」杀进程、快照重开、恢复）：场景 ${c.atomicity.crashSelfCheck.scenarios.length} 个，恢复半成品 ${c.atomicity.crashSelfCheck.recoveredTotal} 条，残留 cleaning 标记 ${c.atomicity.crashSelfCheck.residualMarkers} 个，残留不一致活消息 ${c.atomicity.crashSelfCheck.inconsistentActive} 条，结论：${crashCheck.pass ? '通过' : '未通过'}。

## 保留策略：频率定天数，类型定权重

保留窗口按历史查看频率（次/周）查阶梯：${results.retentionPolicy.frequencyLadder.map((s) => `${s.minViewsPerWeek}+ → ${s.retentionDays} 天`).join('；')}。场景用户每周 ${SCENARIO_FREQUENCY_PER_WEEK} 次 → 窗口 ${WINDOW_DAYS} 天。频率低的用户窗口收窄到 7 天，不再为没人看的旧消息占空间。

容量收口时的驱逐顺序是全序比较器：超窗先删 → 类型权重低先删（${Object.entries(results.retentionPolicy.typeWeights).map(([k, v]) => `${k}=${v}`).join('、')}，文字 1.0 最高、视频 0.2 最低）→ 同权重更旧先删 → 同年龄更大先删 → id 字典序兜底。反例（10 张图片 + 5 条文字、上限 1000 字节的单测夹具）里 5 条文字全部保留、7 张图片被删，见 \`quota/test/retention.test.mjs\`。

本场景最近窗口的收口结果：窗口全口径 ${formatBytes(rp.beforeBytes)} → 保留 ${formatBytes(rp.afterBytes)}（上限 ${formatBytes(rp.capBytes)}，余量 ${formatBytes(rp.capSlackBytes)}）；超窗清 ${rp.expiredCount} 条，容量权重驱逐 ${rp.capacityEvictedCount} 条；文字消息保留 ${rp.textKept}/${rp.textTotal} 条。计划指纹 \`${rp.fingerprint}\`。

确定性自测：规划两次完全一致（${selfChecks.planTwiceIdentical ? '通过' : '失败'}）；打乱输入顺序同指纹同集合（${selfChecks.shuffledInputSameSet ? '通过' : '失败'}）；同一份数据两次独立清理保留集合一致（${selfChecks.doubleCleanupSameRetainedSet ? '通过' : '失败'}）；执行后的活跃集合等于计划保留集（${selfChecks.cleanupMatchesPlan ? '通过' : '失败'}）。

## 两种存储方式对照

每种架构各算一次本地存储占用（全口径）与历史查看离线可用率（2000 次查看，年龄分布 62% 在 7 天内、24% 在 30 天内、9% 在 90 天内、5% 更久）：

| 设备档 | 比例上限 | 架构 A：全部存本地数据库 | 架构 B：本地最近一段+服务端拉取 | 该设备排序首选 |
| --- | ---: | --- | --- | --- |
${deviceTableRows}

排序规则（\`rankStorageModes\`，固定可复现）：先拿比例上限做硬约束，装不下的架构在该设备上会反复触发清理、复现反馈故障；都装得下时离线可用率高者胜，再按本地占用小者胜；都装不下时超容倍数小者胜。

以反馈来源的小存储设备为决策对象，两个架构的原生占用都超过 10% 比例上限，排序按「超容倍数小者胜」得到 ${results.primaryDecision.ranked.map((m) => `${m.id}（占用 ${formatBytes(m.localBytes)}、离线 ${pct(m.offlineRate)}、超容 ${(m.localBytes / primaryEval.capBytes).toFixed(2)} 倍）`).join(' → ')}，选择 **${primaryRanking.chosen.name}（${primaryRanking.chosen.id}）**。A 的全量占用 ${formatBytes(primaryEval.modes[0].localBytes)} 是上限 ${formatBytes(primaryEval.capBytes)} 的 ${(primaryEval.modes[0].localBytes / primaryEval.capBytes).toFixed(1)} 倍，缺口是 GB 量级，100% 离线率只有在全量都装得下时才成立，在这台设备上强行全本地只会回到反馈里的反复清理。

表格里的占用是清理前的架构原生占用。选中 B 不等于「裸存最近 30 天」直接上线：B 的裸窗口 ${formatBytes(primaryEval.modes[1].localBytes)} 是上限的 ${(primaryEval.modes[1].localBytes / primaryEval.capBytes).toFixed(2)} 倍，落地时这个窗口直接交给上面的保留引擎收口——本场景删掉 ${rp.deletedByType.video ?? 0} 条排序最靠前的视频、释放 ${formatBytes(rp.beforeBytes - rp.afterBytes)}，保留 ${formatBytes(rp.afterBytes)} 回到上限 ${formatBytes(rp.capBytes)} 以内，${rp.textKept}/${rp.textTotal} 条文字以及全部图片、文件一条未删。所以最终选型是「B 的近窗拓扑 + 比例上限 + 全口径计量 + 类型权重 + 原子清理」的组合：近窗内体验接近全本地（离线率 ${pct(primaryEval.modes[1].offline.rate)}，且被保留的都是高权重内容），窗口外的旧消息走服务端拉取并显示加载/已清理占位。大存储设备上 A 装得下且离线率 100%，排序会反过来选 A；架构可以按设备档位切换，但清理引擎、口径、原子性和权重规则对两种架构是同一套。

## 复现

\`\`\`bash
node quota/bench/retention-report.mjs   # 重新生成 JSON 与本报告，并跑全部自测
node --test                             # 仓库全部自检（含 quota/test/retention.test.mjs、storage-modes.test.mjs）
\`\`\`

新增代码：\`quota/src/retention.mjs\`（比例上限、全口径计量、频率阶梯、确定性规划、标记位原子清理与恢复）、\`quota/src/storage-modes.mjs\`（架构对照与排序）；既有 \`quota/src/quota.mjs\` 的分类配额 API 与 10 条原测试保持不变。
`;

fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
fs.writeFileSync(REPORT_OUT, report, 'utf8');

// ---------- 控制台摘要 ----------
console.log('=== quota retention report ===');
console.log(`corpus=${corpus.length} msgs, views=${VIEW_COUNT}, window=${WINDOW_DAYS}d`);
console.log(`结论1 cap ratio=${DEFAULT_CAP_RATIO}；小设备 cap=${deviceCaps[0].capBytes} (${formatBytes(deviceCaps[0].capBytes)})`);
console.log(`结论2 caliber multiplier additive=${c.caliber.additiveMultiplier.toFixed(3)} shareTotal=${c.caliber.shareOfTotalMultiplier.toFixed(3)} scenario=${c.caliber.corpusMeasuredMultiplier}`);
console.log(`结论3 crash recovery pass=${crashCheck.pass} residualMarkers=${crashCheck.residualMarkers}`);
for (const t of architectureTables) {
  console.log(`[${t.device}] chosen=${t.chosen} | A ${t.modes[0].localHuman} offline=${t.modes[0].offlinePercent} fits=${t.modes[0].fitsCap} | B ${t.modes[1].localHuman} offline=${t.modes[1].offlinePercent} fits=${t.modes[1].fitsCap}`);
}
console.log(`primary decision: ${results.primaryDecision.chosen}`);
console.log(`window plan: before=${formatBytes(rp.beforeBytes)} after=${formatBytes(rp.afterBytes)} textKept=${rp.textKept}/${rp.textTotal} fp=${rp.fingerprint}`);
console.log(`selfChecks: ${JSON.stringify(selfChecks)}`);
console.log(`wrote ${JSON_OUT}`);
console.log(`wrote ${REPORT_OUT}`);

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(results, null, 2));
}
if (!selfChecks.allPass) {
  console.error('SELF-CHECK FAILED');
  process.exit(1);
}
