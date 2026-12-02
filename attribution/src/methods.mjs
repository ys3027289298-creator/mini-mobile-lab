// 两种归因方式的对照与选型：
//   system_source —— 直接用系统/商店提供的安装来源参数（如 Android Install Referrer、
//                    商店来源字段）。参数在则渠道是平台给的真值，准确率近乎 1；
//                    但网页→商店→安装这条链路默认不编码 referrer，iOS/部分安卓商店/
//                    第三方市场覆盖不到，覆盖率不全。
//   fingerprint  —— 延迟深度链接 + 设备指纹 + P90 时间门限 + 最后点击（engine.mjs）。
//                    覆盖所有能上报指纹的安装，但同指纹簇/巧合候选会带来错配。
//
// 每个方法各算两个指标（对同一批带潜真值的安装事件）：
//   coverage 覆盖率 = 产生归因的安装数 / 总安装数        （即题面式子「匹配成功/总安装」）
//   accuracy 准确率 = 归因渠道与潜真值一致的安装数 / 已归因数 （衡量张冠李戴）
// 另给 correctRate = 正确数 / 总安装数（端到端正确率），便于对账。

// 方法一：系统安装来源参数。只认事件上平台透传的 systemSource/systemChannel。
export function attributeBySystemSource(events) {
  const installs = [...(events.installs ?? [])].sort((a, b) =>
    a.ts !== b.ts ? a.ts - b.ts : String(a.id).localeCompare(String(b.id)),
  );
  const assignments = installs.map((install) => {
    if (install.systemSource && install.systemChannel) {
      return {
        installId: install.id,
        matched: true,
        channel: install.systemChannel,
        source: install.systemSource,
        rule: 'system_install_source',
      };
    }
    return {
      installId: install.id,
      matched: false,
      channel: null,
      rule: 'system_install_source',
      reason: install.systemSource ? 'source_present_but_channel_empty' : 'no_system_source_param',
    };
  });
  return { method: 'system_source', assignments };
}

function assignmentIndex(assignments) {
  const m = new Map();
  for (const a of assignments) m.set(a.installId, a);
  return m;
}

// 计算指标。population 控制分母：
//   'campaign'（默认）只统计带广告潜真值的投放安装（对应投放后台的 800）；
//   'all' 额外纳入自然量安装（trueChannel=null）——把自然量错记成付费渠道也算错误。
export function evaluateAttribution(assignments, installs, { population = 'campaign' } = {}) {
  const idx = assignmentIndex(assignments);
  const scoped = installs.filter((i) =>
    population === 'all' ? true : i.population !== 'organic',
  );
  let total = 0;
  let attributed = 0;
  let correct = 0;
  let wrong = 0;
  const wrongCases = [];
  const channelMatrix = {}; // assignedChannel -> {correct, wrong}
  for (const install of scoped) {
    total++;
    const a = idx.get(install.id);
    if (!a?.matched) continue;
    attributed++;
    const truth = install.trueChannel ?? null;
    const ok = a.channel === truth;
    if (ok) correct++;
    else {
      wrong++;
      wrongCases.push({ installId: install.id, assigned: a.channel, truth, clickId: a.clickId ?? null });
    }
    channelMatrix[a.channel] ??= { correct: 0, wrong: 0 };
    channelMatrix[a.channel][ok ? 'correct' : 'wrong']++;
  }
  return {
    population,
    total,
    attributed,
    correct,
    wrong,
    // 题面口径：匹配成功的安装数 / 总安装数（= 覆盖率）。
    matchRate: total ? attributed / total : 0,
    coverage: total ? attributed / total : 0,
    // 严格准确率：已归因里对的比例（误伤/张冠李戴的补）。
    accuracy: attributed ? correct / attributed : 0,
    correctRate: total ? correct / total : 0,
    wrongRateAmongAttributed: attributed ? wrong / attributed : 0,
    channelMatrix,
    wrongCases: wrongCases.slice(0, 20),
    wrongCaseCount: wrong,
  };
}

// 确定性排序选型：两项指标都在 [0,1]，按权重合成总分排序；
// 平手依次比覆盖率、准确率、方法名。另给 Pareto 支配关系与精度下限闸门
// （业务明确「误伤比漏匹配更糟」，accuracy 低于 precisionFloor 的方法不允许仅凭
// 覆盖率入选）。权重可做敏感性分析，结论要求在合理权重区间内不变。
export function compareMethods(methodResults, {
  coverageWeight = 0.5,
  accuracyWeight = 0.5,
  precisionFloor = 0.95,
} = {}) {
  const rows = methodResults.map((r) => {
    const m = r.metrics;
    const score = coverageWeight * m.coverage + accuracyWeight * m.accuracy;
    return {
      method: r.method,
      coverage: m.coverage,
      accuracy: m.accuracy,
      correctRate: m.correctRate,
      attributed: m.attributed,
      total: m.total,
      correct: m.correct,
      wrong: m.wrong,
      score,
      precisionEligible: m.accuracy >= precisionFloor,
    };
  });

  const ranked = [...rows].sort(
    (a, b) => b.score - a.score || b.coverage - a.coverage || b.accuracy - a.accuracy || a.method.localeCompare(b.method),
  );

  // Pareto：不存在另一个方法覆盖率和准确率都不低于它、且至少一项严格更高。
  const paretoFrontier = rows.filter((r) => !rows.some((o) =>
    o !== r && o.coverage >= r.coverage && o.accuracy >= r.accuracy &&
    (o.coverage > r.coverage || o.accuracy > r.accuracy),
  )).map((r) => r.method);

  // 选型：先过精度闸门；过闸者按总分；若都不过闸，按准确率优先（保守）。
  const eligible = ranked.filter((r) => r.precisionEligible);
  const winner = eligible.length > 0
    ? eligible[0].method
    : [...ranked].sort((a, b) => b.accuracy - a.accuracy || b.coverage - a.coverage)[0]?.method ?? null;

  return {
    weights: { coverage: coverageWeight, accuracy: accuracyWeight },
    precisionFloor,
    ranked,
    paretoFrontier,
    winner,
    decision: winner === 'fingerprint'
      ? '指纹匹配在精度达到下限的前提下覆盖率显著更高，选指纹延迟深链作为主归因；系统来源参数在可用时作为权威校准/覆盖补充。'
      : winner === 'system_source'
        ? '系统来源参数两项综合更优，选系统安装来源参数。'
        : '无可用方法。',
  };
}

// 权重敏感性：在一组 (wCov, wAcc) 上重复排序，返回各权重下的胜者，
// 用于证明选型结论不依赖某一组权重（「结论误差不超过两成」的稳健性佐证）。
export function weightSensitivity(methodResults, weightPairs) {
  return weightPairs.map(([coverageWeight, accuracyWeight]) => {
    const c = compareMethods(methodResults, { coverageWeight, accuracyWeight });
    return { coverageWeight, accuracyWeight, winner: c.winner, ranked: c.ranked.map((r) => r.method) };
  });
}
