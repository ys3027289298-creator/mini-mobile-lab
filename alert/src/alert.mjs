
// 预警：拉取与过期的竞速、位置新鲜度降级、窗口内按级别合并、通知覆盖指标
const RANK = { blue: 1, yellow: 2, orange: 3, red: 4 };

// 下一次拉取必须赶在缓存过期之前。07:12:05 写入、TTL 5 分钟，
// 下一次拉取 07:17:04 才到、缓存 07:17:05 过期——一秒之差，缓存每次都先失效
export function refreshBeforeExpiry(lastFetchAt, periodMs, ttlMs) {
  const nextFetchAt = lastFetchAt + periodMs;
  const expiresAt = lastFetchAt + ttlMs;
  const gapMs = expiresAt - nextFetchAt;
  return { nextFetchAt, expiresAt, safe: gapMs > 0, gapMs };
}

// 位置新鲜度：当前时间减采集时间，超过两小时就从精确定位降到城市级。
// 降级后覆盖范围变大、误报随之上升，这是用精度换可达，必须把降级标出来
export function locationScope(collectedAt, now, { freshMs = 2 * 3600000 } = {}) {
  const ageMs = now - collectedAt;
  if (ageMs > freshMs) return { ageMs, fresh: false, scope: 'city' };
  return { ageMs, fresh: true, scope: 'gps' };
}

// 合并窗口长度由天气系统的演变速度决定：不能超过一轮演变，
// 否则级别升高会被窗口吞掉。取演变时长的一半作为默认窗口
export function mergeWindowForEvolution(evolutionMs, { ratio = 0.5 } = {}) {
  if (evolutionMs <= 0) return 0;
  return Math.round(evolutionMs * ratio);
}

// 同一场雨会连发十几条，窗口内只发级别最高的那条。
// 注意与 push 模块的区别：普通消息合并保留最新，预警合并保留最高级别，同级保留先到的
export function createAlertMerger({ windowMs, now = () => Date.now() } = {}) {
  const groups = new Map();
  const closed = [];
  return {
    add(alert) {
      const key = alert.event;
      const t = now();
      const cur = groups.get(key);
      if (cur && t - cur.at < windowMs) {
        const incoming = RANK[alert.level] ?? 0;
        const existing = RANK[cur.alert.level] ?? 0;
        const keep = incoming > existing ? alert : cur.alert;
        groups.set(key, { alert: keep, at: t, merged: cur.merged + 1 });
        return { merged: true, kept: keep.id };
      }
      // 窗口已过：旧组封存待发，同事件的新预警另开一组
      if (cur) closed.push(cur);
      groups.set(key, { alert, at: t, merged: 0 });
      return { merged: false, kept: alert.id };
    },
    drain() {
      const out = [...closed, ...groups.values()]
        .map((e) => ({ ...e.alert, mergedCount: e.merged }));
      closed.length = 0;
      groups.clear();
      return out;
    },
    size() { return closed.length + groups.size; },
  };
}

// 覆盖指标：受影响人群里实际被通知到的比例。链路指标量不到「用户有没有收到」
export function notifyCoverage(notified, affected) {
  if (affected <= 0 || notified < 0) return -1;
  return notified / affected;
}

// 盲区检测：缓存命中率 99.7%、接口成功率 100%，通知覆盖却是 0——
// 拉取和缓存两步全绿，只说明数据在，不说明任何人被告警。拉到推这一步断了
export function pipelineBlindSpot({ cacheHitRate, apiSuccessRate, coverage },
  { minHitRate = 0.99, minSuccessRate = 1 } = {}) {
  const pipelineGreen = cacheHitRate >= minHitRate && apiSuccessRate >= minSuccessRate;
  return { blind: pipelineGreen && coverage === 0, pipelineGreen, notified: coverage > 0 };
}
