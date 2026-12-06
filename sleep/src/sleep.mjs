
// 睡眠：入睡判定、分期、中断、有效时长
export function sleepOnset(samples, { threshold = 0.05, stableFrames = 30 } = {}) {
  let run = 0;
  for (let i = 0; i < samples.length; i++) {
    // 连续多帧低活动才算入睡，翻身的一次静止不算
    if (samples[i] < threshold) run++;
    else run = 0;
    if (run >= stableFrames) return { at: i - stableFrames + 1, found: true };
  }
  return { at: null, found: false };
}

// 分期：按活动强度粗分，深浅只是估计，不能当医疗结论
export function stage(activity) {
  if (activity < 0.02) return "deep";
  if (activity < 0.08) return "light";
  if (activity < 0.2) return "rem";
  return "awake";
}

// 中断：中间醒来超过一定时长要切断睡眠段
export function segments(records, { awakeMs = 300000 } = {}) {
  const out = [];
  let cur = null;
  for (const r of records) {
    if (r.stage === "awake") {
      if (cur && r.end - r.start >= awakeMs) { out.push(cur); cur = null; }
      continue;
    }
    if (!cur) cur = { start: r.start, end: r.end, stages: [] };
    cur.end = r.end;
    cur.stages.push(r.stage);
  }
  if (cur) out.push(cur);
  return out;
}

// 有效时长：去掉清醒部分
export function effective(segs) {
  return segs.reduce((a, s) => a + (s.end - s.start), 0);
}
