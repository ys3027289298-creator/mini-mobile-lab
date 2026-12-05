
// 新手引导：步骤推进、跳过、完成标记、版本升级后重看
export function step(steps, index, action) {
  if (action === 'skip') return { done: true, skipped: true };
  if (action === 'next') {
    if (index + 1 >= steps.length) return { done: true, skipped: false };
    return { index: index + 1, done: false };
  }
  if (action === 'back') return { index: Math.max(0, index - 1), done: false };
  return { index, done: false };
}

// 是否显示：已完成的不再显示；但大版本升级后要重看新增的部分
export function shouldShow(record, { currentVersion, majorOnly = true } = {}) {
  if (!record) return { show: true, reason: 'first_time' };
  if (record.completedVersion === currentVersion) return { show: false, reason: 'done' };
  if (majorOnly) {
    const a = String(record.completedVersion ?? '0').split('.')[0];
    const b = String(currentVersion).split('.')[0];
    if (a === b) return { show: false, reason: 'same_major' };
    return { show: true, reason: 'major_upgrade' };
  }
  return { show: true, reason: 'version_changed' };
}

// 中断恢复：用户中途退出，下次从上次的位置继续，但位置不能超过总步数
export function restore(record, total) {
  const i = record?.lastIndex ?? 0;
  return { index: Math.max(0, Math.min(i, total - 1)) };
}

// 引导与权限：引导里请求权限被拒之后，不要在同一次引导里再弹
export function permPolicy(asked, denied) {
  if (denied) return { ask: false, reason: 'denied_before' };
  if (asked) return { ask: false, reason: 'already_asked' };
  return { ask: true };
}
