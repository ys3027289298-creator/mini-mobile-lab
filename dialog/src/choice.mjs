// 对话框实现路线的对照与选型：
//   路线 N：系统原生对话框 —— 返回键、焦点、生命周期、无障碍由系统托管，
//           一致性成本低，但样式/交互受系统组件限制，定制自由度低；
//   路线 C：自绘遮罩层 —— 样式与交互完全自由，但返回路由、焦点陷阱、
//           状态恢复都要自己处理，裸实现的一致性成本高。
//
// 选型规则（确定性、可重放）：
//   1) 安全闸：应用了兜底措施后的「残余一致性成本」必须 <= 预算（默认 0.35）；
//      不达标的路线直接出局——如果团队接不住返回/焦点/恢复，就应该用原生。
//   2) 在达标路线中按「定制自由度」降序；平手再按残余一致性成本升序。
// 本仓库的控制器 + 双路径返回 + 持久化范围 + 焦点陷阱 + 重放把自绘路线的
// 残余成本压到预算内，因此选定自绘遮罩；评分数字是显式常量，可被 bench 复核。

export const CONSISTENCY_BUDGET = 0.35;

// 原始评分均归一到 [0,1]：成本越低越好，自由度越高越好。键与行内 id 一致。
export const STRATEGY_SCORES = Object.freeze({
  native: Object.freeze({
    id: 'native',
    label: '系统原生对话框',
    rawConsistencyCost: 0.15, // 系统托管返回/焦点/重建，踩坑面小
    customizationFreedom: 0.25, // 只能改标题/按钮/少量样式
    safeguards: Object.freeze([]),
  }),
  'custom-overlay': Object.freeze({
    id: 'custom-overlay',
    label: '自绘遮罩层',
    rawConsistencyCost: 0.85, // 一切平台行为都要自己接
    customizationFreedom: 0.95, // 布局、动效、内嵌内容完全自由
    safeguards: Object.freeze(['local-first-close', 'dual-back-paths', 'restore-scope', 'focus-management', 'deterministic-replay']),
  }),
});

// 每项兜底措施覆盖的风险与它把一致性成本往下压的绝对量（合计封顶为原始分）
export const SAFEGUARD_MITIGATION = Object.freeze({
  'local-first-close': Object.freeze({ reduction: 0.18, covers: ['异步关闭被网络阻塞', '取消按钮点了没反应'] }),
  'dual-back-paths': Object.freeze({ reduction: 0.3, covers: ['返回事件不到页面', '系统先关对话框导致页面直接退出'] }),
  'restore-scope': Object.freeze({ reduction: 0.22, covers: ['重建后对话框复活', '不再提示勾选残留'] }),
  'focus-management': Object.freeze({ reduction: 0.12, covers: ['焦点跑到遮罩后', 'Tab 顺序失控', '读屏焦点丢失'] }),
  'deterministic-replay': Object.freeze({ reduction: 0.08, covers: ['时序不确定', '同一操作两次界面不一致'] }),
});

export const DEFAULT_CUSTOM_SAFEGUARDS = Object.freeze([
  'local-first-close',
  'dual-back-paths',
  'restore-scope',
  'focus-management',
  'deterministic-replay',
]);

export function residualConsistencyCost(strategyId, { safeguards } = {}) {
  const strategy = STRATEGY_SCORES[strategyId];
  if (!strategy) throw new Error(`unknown strategy: ${strategyId}`);
  const applied = safeguards ?? strategy.safeguards ?? [];
  const mitigation = applied.reduce((sum, id) => sum + (SAFEGUARD_MITIGATION[id]?.reduction ?? 0), 0);
  return Number(Math.max(0, strategy.rawConsistencyCost - mitigation).toFixed(4));
}

// 算一次两条路线在两个维度上的分（「各算一次」），并给出安全闸判定
export function scoreStrategies({ budget = CONSISTENCY_BUDGET, safeguardsFor = null } = {}) {
  const rows = Object.values(STRATEGY_SCORES).map((s) => {
    const safeguards = safeguardsFor ? safeguardsFor(s.id) : s.safeguards;
    const residual = residualConsistencyCost(s.id, { safeguards });
    return {
      id: s.id,
      label: s.label,
      consistencyCost: s.rawConsistencyCost, // 裸一致性成本
      residualConsistencyCost: residual, // 应用兜底后的残余成本
      customizationFreedom: s.customizationFreedom,
      safeguards: [...(safeguards ?? [])],
      feasible: residual <= budget,
    };
  });
  return { budget, rows };
}

// 按规则排序选一个；所有路线都不达标时，在全部路线中按同一规则给推荐并标注 noFeasible
export function chooseDialogStrategy(options = {}) {
  const { budget = CONSISTENCY_BUDGET } = options;
  const { rows } = scoreStrategies({ ...options, budget });
  const feasible = rows.filter((r) => r.feasible);
  const pool = feasible.length ? feasible : rows;
  const ranked = [...pool].sort(
    (a, b) =>
      b.customizationFreedom - a.customizationFreedom ||
      a.residualConsistencyCost - b.residualConsistencyCost ||
      a.id.localeCompare(b.id),
  );
  return {
    chosen: ranked[0].id,
    chosenLabel: ranked[0].label,
    ranked: ranked.map((r) => r.id),
    rows,
    budget,
    feasibleCount: feasible.length,
    noFeasible: feasible.length === 0,
    rule: '一致性残余成本 <= 预算为安全闸；达标后按定制自由度降序，平手按残余成本升序',
  };
}

// ---------------- 模态 / 非模态取舍 ----------------

export const MODAL_TRADEOFF = Object.freeze({
  modal: {
    blocksUnderlying: true,
    benefit: '阻断底层误操作，用户必须先处理对话框，决策路径确定',
    risk: '若返回/焦点处理有缺口，用户会被困住（本实现保证返回键永远先关栈顶，不会 trap）',
  },
  nonModal: {
    blocksUnderlying: false,
    benefit: '灵活，用户可以边看页面边操作，适合轻量提示',
    risk: '遮罩后仍可点，容易误操作；状态与返回路径更难推理',
  },
});

// 模态选择规则：需要明确决策、含破坏性/不可逆动作、或承载「取消/确认」二选一的流程 → 模态；
// 纯信息提示且不打断当前任务 → 非模态。
export function chooseModality({ requiresDecision = false, destructive = false, blocking = false } = {}) {
  const modality = requiresDecision || destructive || blocking ? 'modal' : 'non-modal';
  const tradeoff = MODAL_TRADEOFF[modality === 'modal' ? 'modal' : 'nonModal'];
  return {
    modality,
    ...tradeoff,
    // 模态安全的前提条件：返回手势必须能关闭它（由 back-router 双路径保证）
    backDismissGuaranteed: modality === 'modal',
  };
}
