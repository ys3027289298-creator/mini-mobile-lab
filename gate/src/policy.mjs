
// 门禁可用性：系统活跃判定 + 安全元件授权，二者同时成立才可用。
// 活跃的判定由各厂商的省电策略定出，不能拿一套通用规则套所有机型。

// 各厂商的省电策略。freezeAfterOffMs 是「息屏后多久冻结应用」的典型值；
// fgsHolds 表示常驻前台服务在该厂商策略下能否把息屏后的应用继续保持活跃；
// whitelistRequired 表示是否必须进电池白名单；seWriteRate 是该厂商机型
// 能拿到安全元件写权限的比例。文案按机型定制，不给通用步骤。
export const VENDOR_POLICIES = Object.freeze({
  xiaomi: {
    label: '小米/Redmi',
    freezeAfterOffMs: 5 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: true,
    seWriteRate: 0.78,
    supportsSector: true,
    steps: [
      '设置 → 应用设置 → 应用管理 → 找到本应用',
      '省电策略 → 选「无限制」',
      '自启动 → 打开（否则清理后台后无法拉起）',
      '最近任务里给本应用加锁，防止一键清理',
    ],
  },
  huawei: {
    label: '华为/荣耀',
    freezeAfterOffMs: 3 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: true,
    seWriteRate: 0.72,
    supportsSector: true,
    steps: [
      '设置 → 应用 → 应用启动管理 → 找到本应用',
      '关闭「自动管理」',
      '勾选「允许自启动 / 允许关联启动 / 允许后台活动」三项',
      '设置 → 电池 → 更多电池设置 → 本应用加入「受保护应用」',
    ],
  },
  oppo: {
    label: 'OPPO/一加/realme',
    freezeAfterOffMs: 4 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: true,
    seWriteRate: 0.70,
    supportsSector: true,
    steps: [
      '设置 → 电池 → 应用耗电管理 → 找到本应用',
      '允许「后台运行」与「关联启动」',
      '设置 → 应用管理 → 本应用 → 耗电保护 → 允许后台活动',
      '最近任务里下拉本应用卡片，锁定',
    ],
  },
  vivo: {
    label: 'vivo/iQOO',
    freezeAfterOffMs: 4 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: true,
    seWriteRate: 0.74,
    supportsSector: true,
    steps: [
      '设置 → 电池 → 后台耗电管理 → 找到本应用',
      '选择「允许后台高耗电」',
      '设置 → 应用与权限 → 权限管理 → 自启动 → 打开本应用',
      'i管家 → 应用管理 → 自启动管理，确认本应用为开启',
    ],
  },
  samsung: {
    label: '三星',
    freezeAfterOffMs: 8 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: true,
    seWriteRate: 0.81,
    supportsSector: true,
    steps: [
      '设置 → 电池与设备维护 → 电池 → 后台使用限制',
      '在「休眠应用」列表里移除本应用',
      '关闭「将未使用的应用置于休眠」',
      '设置 → 应用 → 本应用 → 电池 → 选「不受限制」',
    ],
  },
  stock: {
    label: '原生/类原生',
    freezeAfterOffMs: 15 * 60 * 1000,
    fgsHolds: true,
    whitelistRequired: false,
    seWriteRate: 0.86,
    supportsSector: true,
    steps: [
      '设置 → 应用 → 本应用 → 电池 → 选「不受限制」',
      '设置 → 应用 → 特殊应用权限 → 电池优化 → 本应用选「不优化」',
    ],
  },
});

export function vendorPolicy(vendor) {
  return VENDOR_POLICIES[vendor] ?? VENDOR_POLICIES.stock;
}

// 系统活跃判定式子：
//   息屏前活跃；
//   进了电池白名单的机型息屏后仍活跃；
//   未进白名单时，只有「常驻前台服务 + 厂商策略允许 FGS 保持」且仍在冻结延迟内才活跃。
// 硬前提：应用在前台或在最近使用列表里——这是没有前台服务时的老规则。
export function systemState({
  vendor = 'stock',
  screen = 'on',
  appInRecents = false,
  foregroundService = false,
  whitelisted = false,
  offForMs = 0,
} = {}) {
  const p = vendorPolicy(vendor);
  if (screen === 'on') {
    // 亮屏时应用在前台；前台服务或最近使用列表任一成立也算活跃
    return { state: 'active', reason: foregroundService ? 'foreground_service' : appInRecents ? 'in_recents' : 'foreground' };
  }
  if (whitelisted) return { state: 'active', reason: 'whitelisted' };
  if (foregroundService && p.fgsHolds) {
    if (offForMs < p.freezeAfterOffMs) return { state: 'active', reason: 'fgs_within_grace' };
    return { state: 'inactive', reason: 'frozen_after_grace' };
  }
  if (foregroundService && !p.fgsHolds) return { state: 'inactive', reason: 'fgs_not_honored' };
  return { state: 'inactive', reason: appInRecents ? 'recents_not_enough_off' : 'not_in_recents' };
}

// 可用判定式子：系统状态为活跃 且 安全元件已授权。
export function availability({ vendor, screen, appInRecents, foregroundService, whitelisted, offForMs, seAuthorized }) {
  const s = systemState({ vendor, screen, appInRecents, foregroundService, whitelisted, offForMs });
  const usable = s.state === 'active' && seAuthorized === true;
  return {
    usable,
    active: s.state === 'active',
    seAuthorized: seAuthorized === true,
    reason: !seAuthorized ? 'se_unauthorized' : s.state !== 'active' ? s.reason : 'ok',
  };
}

// 前台服务 + 常驻通知的建议：常驻通知可靠但用户嫌烦，按需唤醒干净但失败率高。
// 只对「前台服务能在厂商策略下撑住」的机型建前台服务；其余机型前台服务没意义，
// 仍要靠白名单。
export function notifyPolicy({ vendor, fgsHolds } = {}) {
  const p = vendorPolicy(vendor);
  const holds = fgsHolds ?? p.fgsHolds;
  if (!holds) return { mode: 'none', note: '该机型前台服务不被系统认可，需白名单' };
  return {
    mode: 'persistent_notification',
    note: '常驻通知保持活跃；代价是用户嫌烦',
    alternatives: {
      ondemand: { mode: 'ondemand', note: '按需唤醒，界面干净但息屏后失败率高' },
      persistent: { mode: 'persistent_notification', note: '常驻通知，可靠但用户嫌烦' },
    },
  };
}

// 白名单引导：只能在「首次开启功能」时引导。
// 刷卡失败那一刻用户已经在门口，不能在那时弹步骤。
export function shouldGuide({ trigger, firstEnable = false, swipeFailure = false } = {}) {
  if (swipeFailure) return { show: false, reason: 'at_gate_too_late' };
  if (firstEnable) return { show: true, reason: 'first_enable' };
  if (trigger === 'enable') return { show: true, reason: 'enable' };
  return { show: false, reason: 'not_enable' };
}

// 机型相关步骤：文案按厂商定制，绝不回落到通用文案。
export function whitelistSteps(vendor) {
  const known = Object.hasOwn(VENDOR_POLICIES, vendor);
  const p = vendorPolicy(vendor);
  return {
    vendor: known ? vendor : 'stock',
    label: p.label,
    required: p.whitelistRequired,
    steps: p.steps.slice(),
  };
}
