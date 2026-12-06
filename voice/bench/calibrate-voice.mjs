// 端到端校准：把事故重放一遍，比较「按时长丢弃」与「按内容保留」。
// 运行：node voice/bench/calibrate-voice.mjs
//
// 要定的三个数：
// 1) 短段保留判据 —— 只按时长 vs 内容判据（置信度），能被救回多少短句；
// 2) 拼接的稳定键 —— 只按 start vs start+seq，起点重合时调换次数；
// 3) 词级时间精度 —— 量化到 10ms 后的定位误差。
//
// 并校验全程重放两次结果一致。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { vad, usable, buildTranscript, locate, sortSegments, WORD_PRECISION_MS } from '../src/voice.mjs';

const TOLERANCE = 0.2;
const HERE = dirname(fileURLToPath(import.meta.url));

export const FRAME_MS = 20;          // 识别帧步长（50 fps）
export const MIN_FRAMES = 10;        // 旧实现的长度门槛（200ms）
export const MIN_CONFIDENCE = 0.6;   // 内容判据阈值

// mulberry32：种子 PRNG，同一 seed 生成同一份通话
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const gaussian = (rand, mu, sigma) => {
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};

// 一句「同意」：几百毫秒（约 8 帧，低于 10 帧门槛），前后各有一段真实停顿。
// 停顿长短服从对数正态，中位数约 600ms；起始精度服从 ±130ms 的高斯，
// 模拟 ASR 的时间戳抖动。
export const CONSENT_WORD = '同意';

export function generateCall({ seed = 42, n = 2000 } = {}) {
  const rand = mulberry32(seed);
  const calls = [];
  for (let i = 0; i < n; i++) {
    const consentFrames = 4 + Math.floor(rand() * 6);          // 4–9 帧，远低于门槛
    const confidence = rand() < 0.72 ? 0.75 + rand() * 0.25 : rand() * 0.55;
    const leadSilence = Math.max(20, Math.round(gaussian(rand, 24, 6)));  // ≥ minSilenceFrames
    const tailSilence = Math.max(20, Math.round(gaussian(rand, 24, 6)));
    const wordJitterMs = rand() * 260 - 130;
    calls.push({ i, consentFrames, confidence, leadSilence, tailSilence, wordJitterMs });
  }
  return { seed, n, calls };
}

// 把一次通话还原成帧级的电平序列 + 识别结果。
// 同意那句前后有足够长的停顿，因此会被切成一个独立小段——这正是事故现场。
export function scriptCall(c, { contextFrames = 40 } = {}) {
  const levels = [];
  const truth = {};
  const push = (v, frames, meta) => {
    const start = levels.length;
    for (let k = 0; k < frames; k++) levels.push(v);
    if (meta) truth[meta.tag] = { start, end: levels.length };
  };
  push(0.1, contextFrames, { tag: 'before' });     // 前后文
  push(0, c.leadSilence);
  push(0.1, c.consentFrames, { tag: 'consent' });  // 同意，短句
  push(0, c.tailSilence);
  // 一声很短的咳嗽，同样低于长度门槛、置信度也低：它才是该丢的噪声。
  push(0.1, 3, { tag: 'noise' });
  push(0, 20);
  push(0.1, contextFrames, { tag: 'after' });      // 后文
  push(0, 40);

  const segs = vad(levels);
  // 给每个段配上识别结果：只有「同意」段置信度高且文本是同意，
  // 其余段是低置信度的填充词（命中门槛前它属于「待识别」）。
  for (const s of segs) {
    const isConsent = truth.consent
      && s.start >= truth.consent.start && s.end <= truth.consent.end;
    const isNoise = truth.noise
      && s.start >= truth.noise.start && s.end <= truth.noise.end;
    s.text = isConsent ? CONSENT_WORD : isNoise ? '咳' : '嗯';
    s.confidence = isConsent ? c.confidence : isNoise ? 0.2 : 0.3;
    s.words = isConsent
      ? [{ text: CONSENT_WORD, startMs: c.wordJitterMs, endMs: c.wordJitterMs + (s.end - s.start) * FRAME_MS }]
      : [{ text: s.text, startMs: 0, endMs: (s.end - s.start) * FRAME_MS }];
  }
  return { levels, segments: segs, truth };
}

// 旧实现：短于门槛一律丢，不看内容。
function legacyKeep(segments, { minFrames = MIN_FRAMES } = {}) {
  return segments.filter((s) => s.end - s.start >= minFrames);
}

// 新实现：usable 判 keep 或 recognize 的段都保留；只有 drop 才丢。
function contentKeep(segments, { minFrames = MIN_FRAMES, minConfidence = MIN_CONFIDENCE } = {}) {
  return segments.filter((s) => {
    const r = usable(s, { minFrames, minConfidence });
    return r.action !== 'drop';
  });
}

export function run({ seed = 42, n = 2000, ratio = 0.6 } = {}) {
  const trace = generateCall({ seed, n });
  const cut = Math.floor(trace.calls.length * ratio);
  const trainRaw = trace.calls.slice(0, cut);
  const testRaw = trace.calls.slice(cut);

  const assess = (raw) => {
    let consentKeptLegacy = 0, consentLostLegacy = 0, consentKeptNew = 0;
    let dropped = 0, dropAllNoise = true, fillerKept = 0;
    for (const c of raw) {
      const { segments } = scriptCall(c);
      const hasConsent = (list) => list.some((s) => s.text === CONSENT_WORD);
      if (hasConsent(legacyKeep(segments))) consentKeptLegacy++;
      else if (hasConsent(contentKeep(segments))) consentLostLegacy++;
      if (hasConsent(contentKeep(segments))) consentKeptNew++;
      for (const s of segments) {
        if (s.text === '嗯') fillerKept++;
        if (s.text === CONSENT_WORD) continue;
        if (usable(s, { minFrames: MIN_FRAMES, minConfidence: MIN_CONFIDENCE }).action === 'drop') {
          dropped++;
          if (!(s.confidence < MIN_CONFIDENCE)) dropAllNoise = false;
        }
      }
    }
    return {
      calls: raw.length,
      consentKeptLegacy, consentLostLegacy, consentKeptNew,
      fillerKept,
      noiseDroppedCorrectly: dropped,
      allDroppedWereNoise: dropAllNoise,
    };
  };
  const train = assess(trainRaw);
  const test = assess(testRaw);
  const err = (a, b) => (a === 0 ? (b === 0 ? 0 : 1) : Math.abs(a - b) / Math.abs(a));

  // ---- 拼接：起点重合时是否调换 ----
  const orderSweep = compareOrder();

  // ---- 时间精度：量化误差 ----
  const timeCheck = checkPrecision({ seed, n: Math.min(n, 400) });

  // ---- 重放一致性 ----
  const replayA = replayHash(seed, Math.min(n, 300));
  const replayB = replayHash(seed, Math.min(n, 300));

  const lostRateLegacy = train.consentLostLegacy / train.calls;
  const lostRateNew = (train.calls - train.consentKeptNew) / train.calls;
  const testLostLegacy = test.consentLostLegacy / test.calls;
  const testLostNew = (test.calls - test.consentKeptNew) / test.calls;
  const result = {
    seed, n, ratio,
    split: { train: trainRaw.length, test: testRaw.length },
    keep: {
      rule: 'flag ∨ duration ∨ confidence(≥0.6)；只有 short ∧ low ∧ unflagged 才丢',
      minFrames: MIN_FRAMES,
      minConfidence: MIN_CONFIDENCE,
      legacy: {
        kept: train.consentKeptLegacy,
        lost: train.consentLostLegacy,
        lostRate: round(lostRateLegacy),
      },
      content: {
        kept: train.consentKeptNew,
        lost: train.calls - train.consentKeptNew,
        lostRate: round(lostRateNew),
      },
      test: {
        legacyLostRate: round(testLostLegacy),
        contentLostRate: round(testLostNew),
        legacyErr: round(err(lostRateLegacy, testLostLegacy)),
        contentErr: round(err(lostRateNew, testLostNew)),
      },
      noise: {
        droppedNoiseSegments: train.noiseDroppedCorrectly,
        allDroppedWereNoise: train.allDroppedWereNoise,
        // 内容判据会留下低置信度的填充词：这是「宁可多留」的代价，不是 bug。
        fillerKept: train.fillerKept,
      },
      savedShortSentences: train.consentKeptNew - train.consentKeptLegacy,
      toleranceOk: err(lostRateLegacy, testLostLegacy) <= TOLERANCE && err(lostRateNew, testLostNew) <= TOLERANCE,
    },
    order: orderSweep,
    precision: timeCheck,
    replayConsistent: replayA === replayB,
    ok:
      train.consentKeptNew > train.consentKeptLegacy &&
      lostRateNew < lostRateLegacy &&
      testLostNew < testLostLegacy &&
      err(lostRateLegacy, testLostLegacy) <= TOLERANCE &&
      train.allDroppedWereNoise &&
      orderSweep.startOnly.inversions > 0 &&
      orderSweep.stable.inversions === 0 &&
      timeCheck.maxErrorMs <= 10 &&
      replayA === replayB,
  };
  return result;
}

const round = (x) => Math.round(x * 1000) / 1000;

// 起点重合：相邻两段的中点可能重合，制造 start 相同的段对。
// 只按 start 排序时，相等键的顺序由实现决定；这里用「按 start 排序再按数组原序」
// 的朴素写法作为反例，统计调换次数。
export function compareOrder({ cases = 500, seed = 7 } = {}) {
  const rand = mulberry32(seed);
  let invStart = 0, invStable = 0, ties = 0;
  for (let k = 0; k < cases; k++) {
    const n = 2 + Math.floor(rand() * 5);
    const segs = [];
    for (let i = 0; i < n; i++) {
      segs.push({ seq: i, start: Math.floor(rand() * 4) * 10, end: Math.floor(rand() * 4) * 10 + 20, text: String(i) });
    }
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (segs[a].start === segs[b].start) ties++;
    // 反例：只按 start，相等时依赖实现（这里取 input 顺序的反向，模拟不稳定的重排）
    const naive = [...segs].sort((x, y) => x.start - y.start || (x.seq < y.seq ? 1 : -1));
    // 正例：start 后接 seq
    const stable = sortSegments(segs);
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
      if (naive[a].start === naive[b].start && naive[a].seq > naive[b].seq) invStart++;
      if (stable[a].start === stable[b].start && stable[a].seq > stable[b].seq) invStable++;
    }
  }
  return {
    cases,
    ties,
    startOnly: { inversions: invStart },
    stable: { inversions: invStable },
  };
}

// 精度：给同一个词不同的绝对位置，量化到 10ms 后反查，
// 误差应不超过一格（5ms 取整，最大 5ms）。用绝对位置（0–200s）覆盖长通话里靠后的词。
export function checkPrecision({ seed = 42, n = 400 } = {}) {
  const rand = mulberry32(seed);
  let maxErrorMs = 0, sum = 0, counted = 0;
  for (let i = 0; i < n; i++) {
    const truth = Math.floor(rand() * 200000);        // 词的绝对位置（ms）
    const t = buildTranscript([{
      start: 100, end: 130, seq: 0, text: '同意',
      words: [{ text: '同意', startMs: truth - 100 * FRAME_MS }],
    }], { frameMs: FRAME_MS });
    const r = locate(t, '同意');
    if (!r.found) continue;
    const err = Math.abs(r.startMs - truth);
    maxErrorMs = Math.max(maxErrorMs, err);
    sum += err;
    counted++;
  }
  return { n, stepMs: WORD_PRECISION_MS, maxErrorMs: round(maxErrorMs), meanErrorMs: round(sum / counted), humanAudibleDiffMs: 20 };
}

function replayHash(seed, n) {
  const trace = generateCall({ seed, n });
  const out = [];
  for (const c of trace.calls) {
    const segs = scriptCall(c).segments;
    out.push(segs.map((s) => `${s.start}-${s.end}-${s.text}-${s.confidence}`).join('|'));
  }
  return out.join(';');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const result = run();
  const out = join(HERE, 'calibration-results.json');
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
