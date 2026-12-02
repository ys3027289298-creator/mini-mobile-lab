
// 渠道可见性、内容支持与降级：三个数都从观测里推出来，不写死魔数。
//
// 用户反馈三件事：
// 1) 点了没反应：渠道没装，列出来却唤不起来，且没有任何提示；
// 2) 传图片直接失败：渠道只收纯文本；
// 3) 界面一直停在分享中：渠道不保证回调。
//
// 第一件修法是「能展示的渠道 = 已安装 ∩ 支持当前内容类型」，不是把配置全列出来。
// 这个式子是可乘的：可展示数 = 渠道配置数 × 安装率 ×（该内容类型下的支持率）。
// 实现上逐渠道判定后计数，不把两个比率先乘再取整——单个渠道的判定是确定的，
// 计数结果与配置顺序无关，同一份配置重放两次必然得到同一份列表。
import { percentile } from './stats.mjs';

// 内容能力：图片渠道接受图片 + 文本；纯文本渠道带图片直接失败。
// 配置里 supportsImage / supportsText 缺省为 true（默认按能发），
// installed 缺省为 false：拿不准装没装就别列——列了也唤不起来，还制造「点了没反应」。
export function canCarry(target, contentType) {
  const t = target ?? {};
  if (contentType === 'text') return t.supportsText !== false;
  if (contentType === 'image') return t.supportsText !== false && t.supportsImage !== false;
  return false;
}

export function isInstalled(target) {
  return target != null && target.installed === true;
}

// 当前内容对应的类型：有图片算图片，否则纯文本。
export function contentTypeOf(payload = {}) {
  return (payload.images ?? 0) > 0 || (payload.imageBytes ?? 0) > 0 ? 'image' : 'text';
}

// 渠道过滤：已安装 × 能承载当前内容。返回顺序只由输入顺序决定。
export function filterTargets(targets, { contentType = 'text' } = {}) {
  if (!Array.isArray(targets)) return [];
  return targets.filter((t) => isInstalled(t) && canCarry(t, contentType));
}

// 可展示渠道数的式子：逐项判定后计数。
// 等价于「配置数 × 安装率 × 支持率」，但不会因为比率取整
// 与实际可展示的渠道数对不上。
export function visibleChannelCount(targets, { contentType = 'text' } = {}) {
  return filterTargets(targets, { contentType }).length;
}

// 降级链：内容越丰富体验越好、兼容越差；越简单到处能发、越没吸引力。
// 支持图片就发图片；不支持退成「文本 + 摘要页链接」；完全发不了文本才隐藏。
// 链接指摘要页（落地页），不是原始资源链接：原始链接在很多渠道里会被吞、不可点，
// 摘要页有完整标题和兜底，任何装了的渠道都能打开。
export function degradeFor(target, payload = {}) {
  const steps = [];
  const text = payload.text ?? '';
  const link = payload.summaryUrl ?? payload.link ?? '';
  const hasImage = contentTypeOf(payload) === 'image';

  if (hasImage && canCarry(target, 'image')) {
    return { kind: 'image', payload, steps };
  }
  if (hasImage) steps.push('drop_image');
  if (!canCarry(target, 'text')) {
    steps.push('unsupported');
    return { kind: 'none', payload: null, steps };
  }
  // 只有图片、又没有摘要页链接：降级后没有任何可发的内容，宁可不展示
  if (hasImage && !text && !link) {
    steps.push('empty_after_drop');
    return { kind: 'none', payload: null, steps };
  }
  if (hasImage && link) {
    steps.push('text_with_summary_link');
    return { kind: 'text+link', payload: { text, link }, steps };
  }
  if (hasImage) steps.push('text_only');
  return { kind: 'text', payload: { text }, steps };
}

// 回传超时兜底阈值：由「该渠道历史回调耗时的九十分位」定。
// 不取 P99：再长用户已经离开页面，等下去没有意义，界面却一直停在分享中；
// 不取均值：右尾分布下均值会被偶发长尾拖着走，不代表「用户愿意等多久」。
// 分位值夹到 [floor, 用户耐心上限]：历史样本太少或异常时不至于离谱。
export const DEFAULT_TIMEOUT = Object.freeze({
  quantile: 0.9,
  floorMs: 300,        // 正常回调都还没回来的下限
  maxWaitMs: 8000,     // 用户已经离开页面的耐心上限
  defaultMs: 3000,     // 无历史样本时的兜底
});

export function timeoutFor(latencies, {
  quantile = DEFAULT_TIMEOUT.quantile,
  floorMs = DEFAULT_TIMEOUT.floorMs,
  maxWaitMs = DEFAULT_TIMEOUT.maxWaitMs,
  defaultMs = DEFAULT_TIMEOUT.defaultMs,
} = {}) {
  const p = percentile(latencies, quantile);
  if (p === undefined || !Number.isFinite(p)) return defaultMs;
  return Math.min(maxWaitMs, Math.max(floorMs, Math.ceil(p)));
}

// 两种渠道选择方式的对照：一次性列出全部 vs 按频率排序并折叠低频。
// 各算一次「选择耗时」与「目标到达率」，按这两项排序选一个。
// - 选择耗时 = 扫视固定时延 + 每个可见渠道的浏览时延 + 折叠时找目标的展开时延；
// - 目标到达率 = 目标在可见集合内、分享能成功唤起的比例。
// 两项归一化后相加排序（耗时取反），平手时取耗时低的，再按名字破并列。
export function comparePresentation(options) {
  const scored = (options ?? []).map((o) => {
    const costMs = (o.scanMs ?? 0) + (o.perItemMs ?? 0) * (o.items ?? 0) + (o.expandMs ?? 0);
    return { name: o.name, costMs, reachRate: o.reachRate ?? 0, items: o.items ?? 0 };
  });
  const maxCost = Math.max(1, ...scored.map((s) => s.costMs));
  const ranked = scored
    .map((s) => ({ ...s, score: -s.costMs / maxCost + s.reachRate }))
    .sort((a, b) => b.score - a.score || a.costMs - b.costMs || a.name.localeCompare(b.name));
  return { ranked, winner: ranked[0]?.name ?? null };
}
