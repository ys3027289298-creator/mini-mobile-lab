
// 模拟验证：两种分层方式对照 + 最小样本量推算 + 重放一致性
// 运行：node canary/sim/run-sim.mjs
import {
  stratumOf, assignStratified, randomAssign,
  summarizeGroups, minSampleProportion, minSampleMean,
} from '../src/canary.mjs';

// 确定性伪随机，保证模拟本身可重放
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 合成设备总体：长尾机型分布（最大 22%，最小机型在 5% 灰度下只有几十台）
function buildPopulation(n = 1_000_000) {
  const rand = mulberry32(20261203);
  // 机型占比，合计 100%；后两个是事故里的「只占几十台」长尾
  const models = [
    ['ModelA', 0.22], ['ModelB', 0.18], ['ModelC', 0.15], ['ModelD', 0.12],
    ['ModelE', 0.10], ['ModelF', 0.08], ['ModelG', 0.06], ['ModelH', 0.045],
    ['ModelI', 0.025], ['ModelJ', 0.015], ['ModelK', 0.004], ['ModelL', 0.001],
  ];
  const osList = [['13', 0.25], ['14', 0.45], ['15', 0.30]];
  const regions = [['CN', 0.55], ['SEA', 0.30], ['EU', 0.15]];
  const pick = (table) => {
    const r = rand(); let acc = 0;
    for (const [v, p] of table) { acc += p; if (r < acc) return v; }
    return table[table.length - 1][0];
  };
  const devices = [];
  for (let i = 0; i < n; i++) {
    devices.push({ id: `dev-${i}`, model: pick(models), os: pick(osList), region: pick(regions) });
  }
  return devices;
}

function pct(x, d = 2) { return `${(x * 100).toFixed(d)}%`; }

const devices = buildPopulation();
const EXP = 'incident-rollout-v2';
// 只折叠占比 0.4% 的 ModelK；ModelL（事故机型，0.1%≈1000 台）独立保留，精确复现场景
const rareModels = ['ModelK'];
const keyOf = (d) => stratumOf(d, { rareModels });

console.log(`设备总体: ${devices.length.toLocaleString()} 台；层定义: 机型×系统大版本×地域；长尾折叠: ${rareModels.join(',')}`);
const strata = new Map(devices.map((d) => [keyOf(d), 0]));
devices.forEach((d) => strata.set(keyOf(d), strata.get(keyOf(d)) + 1));
console.log(`层数: ${strata.size}；最小层 ${Math.min(...strata.values())} 台，最大层 ${Math.max(...strata.values())} 台\n`);

for (const percent of [1, 5, 10]) {
  const setA = assignStratified(devices, percent, EXP, { rareModels });
  const setB = new Set(devices.filter((d) => randomAssign(d.id, percent, EXP)).map((d) => d.id));
  const sA = summarizeGroups(devices, setA, keyOf);
  const sB = summarizeGroups(devices, setB, keyOf);

  // 重放两次：再算一遍，比较集合是否完全相同
  const replayA = assignStratified(devices, percent, EXP, { rareModels });
  const replayB = new Set(devices.filter((d) => randomAssign(d.id, percent, EXP)).map((d) => d.id));
  const flipReplayA = devices.filter((d) => setA.has(d.id) !== replayA.has(d.id)).length;
  const flipReplayB = devices.filter((d) => setB.has(d.id) !== replayB.has(d.id)).length;

  // 扩量到下一档：新档应完全包含旧档
  let flipExpandA = 0, flipExpandB = 0;
  if (percent < 10) {
    const upA = assignStratified(devices, percent * 2, EXP, { rareModels });
    const upB = new Set(devices.filter((d) => randomAssign(d.id, percent * 2, EXP)).map((d) => d.id));
    flipExpandA = [...setA].filter((id) => !upA.has(id)).length;
    flipExpandB = [...setB].filter((id) => !upB.has(id)).length;
  }

  // 分层键变更：10% 设备系统大版本升级后重新分组，统计翻组率
  const upgraded = devices.slice(0, Math.floor(devices.length * 0.1))
    .map((d) => ({ ...d, os: d.os === '13' ? '14' : '15' }));
  const afterA = assignStratified(upgraded, percent, EXP, { rareModels });
  const flipKeyA = upgraded.filter((d) => setA.has(d.id) !== afterA.has(d.id)).length;
  const flipKeyB = upgraded.filter((d) => {
    const before = randomAssign(d.id, percent, EXP);
    const after = randomAssign(d.id, percent, EXP); // 方案 B 不看层，系统升级不影响分组
    return before !== after;
  }).length;

  console.log(`── 灰度 ${percent}%（目标取 ${(devices.length * percent / 100).toLocaleString()} 台/组）`);
  console.log(`  方案A 独立分层: 命中 ${setA.size.toLocaleString()}，层覆盖 ${sA.covered}/${sA.strata}，最小层取到 ${sA.minTaken} 台，组内占比 CV=${sA.cv.toFixed(4)}`);
  console.log(`  方案B 全局随机: 命中 ${setB.size.toLocaleString()}，层覆盖 ${sB.covered}/${sB.strata}，最小层取到 ${sB.minTaken} 台，组内占比 CV=${sB.cv.toFixed(4)}`);
  console.log(`  重放翻组: A=${flipReplayA} B=${flipReplayB}；扩量翻组: A=${flipExpandA} B=${flipExpandB}；系统升级翻组率: A=${pct(flipKeyA / upgraded.length, 3)} B=${pct(flipKeyB / upgraded.length, 3)}`);
}

// 事故机型重放：ModelL 总体仅 1000 台，5% 灰度下每层能取到多少
console.log('\n── 事故机型（ModelL，总体 0.1%≈1000 台）在 5% 灰度下的逐层取量');
const rare = devices.filter((d) => d.model === 'ModelL');
const rareSet = assignStratified(rare, 5, EXP, { rareModels });
const rareSum = summarizeGroups(rare, rareSet, keyOf);
for (const r of rareSum.rows) console.log(`  ${r.stratum}: 总体 ${r.size}，取到 ${r.taken}（随机方案下期望仅 ${(r.size * 0.05).toFixed(1)} 台，可能为 0）`);

// 最小样本量表（单侧 α=0.05，power=0.8，每组）
console.log('\n── 最小样本量（每组，单侧 α=0.05 / 功效 80%）');
const cases = [
  ['崩溃率 0.5%→1.5%（3x，事故场景）', minSampleProportion(0.005, 2)],
  ['崩溃率 1%→2%（2x）', minSampleProportion(0.01, 1)],
  ['首屏成功率 98%→96%（-2pp）', minSampleProportion(0.98, 0.0204)],
  ['首屏成功率 98%→97%（-1pp）', minSampleProportion(0.98, 0.0102)],
  ['启动失败率 1%→2%（2x）', minSampleProportion(0.01, 1)],
  ['启动耗时 σ=300ms，检出 +100ms', minSampleMean(300, 100)],
  ['启动耗时 σ=300ms，检出 +50ms', minSampleMean(300, 50)],
  ['启动耗时 σ=300ms，检出 +25ms', minSampleMean(300, 25)],
];
for (const [label, n] of cases) console.log(`  ${label}: n=${n.toLocaleString()}/组`);

// 小层在崩溃指标上的功效：ModelL 每 OS×地域 层 5% 灰度只拿到几台~几十台
console.log('\n── 小层崩溃指标可检出性（层内取 25 台时）');
const need3x = minSampleProportion(0.005, 2);
console.log(`  检出 3x 崩溃劣化需 ${need3x.toLocaleString()}/组；25 台时仅能靠前置指标（+200ms 耗时劣化需 ${minSampleMean(300, 200)}/组）或指纹聚类护栏兜底`);
