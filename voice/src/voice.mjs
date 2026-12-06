
// 语音转写：分段、保留判据、稳定拼接、词级时间戳、会话续播、访问留痕。
// 背景见 README：一次仲裁因为转写稿漏掉一句明确同意而败诉。

// ---- 分段：按前后静音切 ----
export function vad(levels, { threshold = 0.02, minSilenceFrames = 20 } = {}) {
  let speaking = false, silence = 0, start = -1;
  const segments = [];
  for (let i = 0; i < levels.length; i++) {
    const loud = levels[i] >= threshold;
    if (loud && !speaking) { speaking = true; start = i; silence = 0; }
    else if (loud && speaking) { silence = 0; }
    else if (!loud && speaking) {
      silence++;
      if (silence >= minSilenceFrames) {
        segments.push({ start, end: i - silence + 1 });
        speaking = false; silence = 0;
      }
    }
  }
  if (speaking && start >= 0) segments.push({ start, end: levels.length });
  return segments;
}

// 保留判据：按时长丢弃是错的，短不等于噪声。
// 保留 = 人工标记 ∨ 时长够 ∨ 置信度够；只有「短 ∧ 置信度低 ∧ 未标记」才丢。
// 短且还没识别过的段是「待识别」不是「丢弃」：内容判据还没产生，
// 先按噪声扔掉就永远等不到置信度——事故里那句同意正是这样没的。
export const DEFAULT_MIN_CONFIDENCE = 0.6;

export function usable(segment, {
  minFrames = 10,
  minConfidence = DEFAULT_MIN_CONFIDENCE,
  flagged = false,
} = {}) {
  const frames = segment.end - segment.start;
  if (flagged === true || segment.flagged === true) {
    return { ok: true, action: 'keep', frames, reason: 'flagged' };
  }
  if (frames >= minFrames) return { ok: true, action: 'keep', frames, reason: 'duration' };
  const confidence = segment.confidence;
  // 没识别过的短段：保留待识别，不按时间判死。
  if (confidence === undefined || confidence === null) {
    return { ok: true, action: 'recognize', frames, reason: 'needs_recognition' };
  }
  if (confidence >= minConfidence) {
    return { ok: true, action: 'keep', frames, reason: 'confidence' };
  }
  return { ok: false, action: 'drop', frames, reason: 'low_confidence' };
}

// ---- 拼接 ----
// 切段用的是前后静音中点，相邻两段的中点可能重合，于是两段 start 相同。
// 只按 start 排序时相等键的顺序由实现决定，段会被调换，语义就变了。
// 第二键用段的原始序号：先 start、后 seq，完全确定。
export function sortSegments(segments) {
  return segments
    .map((s, i) => ({ seg: s, seq: Number.isInteger(s.seq) ? s.seq : i, i }))
    .sort((a, b) => (a.seg.start - b.seg.start) || (a.seq - b.seq) || (a.i - b.i))
    .map(({ seg, seq }) => ({ ...seg, seq }));
}

// 拼接：识别结果之间有停顿的加标点，连续的直接接
export function join(parts, { gapFrames = 30, pause = '，' } = {}) {
  let out = '';
  let prevEnd = null;
  for (const p of parts) {
    if (prevEnd !== null) out += (p.start - prevEnd >= gapFrames ? pause : '');
    out += p.text;
    prevEnd = p.end;
  }
  return out;
}

// ---- 词级时间戳 ----
// 10ms 一格：人对语音起始的可辨差异约 20–30ms，10ms 已在可辨之下，
// 再细的精度人耳分不出，只增加存储；再粗则一句的开头会听出偏移。
export const WORD_PRECISION_MS = 10;

export function quantizeMs(ms, { stepMs = WORD_PRECISION_MS } = {}) {
  if (!(stepMs > 0)) return ms;
  return Math.round(ms / stepMs) * stepMs;
}

// 转写落库：每段都带音频偏移（毫秒），词的时间是相对段的偏移，这里换算成绝对偏移并量化。
// 存下来之后，文本 → 音频位置才是可逆的。
export function buildTranscript(segments, {
  frameMs = 20,
  gapFrames = 30,
  pause = '，',
  stepMs = WORD_PRECISION_MS,
} = {}) {
  const sorted = sortSegments(segments);
  const records = sorted.map((s) => {
    const segStartMs = s.start * frameMs;
    const segEndMs = s.end * frameMs;
    const words = (s.words ?? []).map((w) => {
      const startMs = quantizeMs(segStartMs + (w.startMs ?? 0), { stepMs });
      // 没给结束时间就留空，由 locate 用下一个词的起点或段尾补；
      // 用 0 补会把词的终点折回段首。
      const endRaw = w.endMs === undefined || w.endMs === null ? null : segStartMs + w.endMs;
      return {
        text: w.text,
        startMs,
        endMs: endRaw === null ? null : quantizeMs(endRaw, { stepMs }),
      };
    });
    return {
      seq: s.seq,
      text: s.text,
      confidence: s.confidence ?? null,
      audioOffsetMs: { start: segStartMs, end: segEndMs },
      words,
    };
  });
  return {
    text: join(sorted.map((s) => ({ start: s.start, end: s.end, text: s.text })), { gapFrames, pause }),
    segments: records,
    wordPrecisionMs: stepMs,
  };
}

const normalizeText = (s) => String(s ?? '')
  .toLowerCase()
  .replace(/[\s，。？！、,.?!;；:："“”'‘’]/g, '');

// 反向查：从文本定位到原音里的秒数，按秒数就能截出那一段单独播放。
export function locate(transcript, query) {
  const words = transcript?.segments?.flatMap((s) => s.words ?? []) ?? [];
  const empty = {
    found: false, query: String(query ?? ''),
    startMs: null, endMs: null, startSec: null, endSec: null, words: [],
  };
  const q = normalizeText(query);
  if (!q || words.length === 0) return empty;

  const norm = words.map((w) => normalizeText(w.text));
  const joined = norm.join('');
  const at = joined.indexOf(q);
  if (at < 0) return empty;

  // 查询可能跨词：把字符区间映射回第一个与最后一个命中的词。
  let acc = 0, first = -1, last = -1;
  for (let i = 0; i < words.length; i++) {
    const next = acc + norm[i].length;
    if (norm[i].length > 0 && at < next && at + q.length > acc) {
      if (first < 0) first = i;
      last = i;
    }
    acc = next;
  }
  if (first < 0) return empty;

  const startMs = words[first].startMs;
  // 词没带结束时间时：取下一个词的起点，没有下一个词就用它所在段的段尾。
  const atSeg = transcript.segments.find((s) => (s.words ?? []).includes(words[last]));
  const endMs = words[last].endMs ?? words[last + 1]?.startMs ?? atSeg?.audioOffsetMs?.end ?? words[last].startMs;
  return {
    found: true,
    query: String(query),
    startMs, endMs,
    startSec: startMs / 1000,
    endSec: endMs / 1000,
    words: words.slice(first, last + 1).map((w) => w.text),
  };
}

// ---- 重听：播放位置存会话，不存设备 ----
// 客服会反复听同一段。位置写在会话存储（服务端）里，键里没有设备标识，
// 换台电脑进入同一个工单会话，load 到的还是上次的位置。
export function createSessionStore() {
  const m = new Map();
  return {
    get(k) { return m.get(k); },
    set(k, v) { m.set(k, v); return v; },
    delete(k) { return m.delete(k); },
    keys() { return [...m.keys()]; },
    get size() { return m.size; },
  };
}

export function createPlaybackSession({
  store = createSessionStore(),
  sessionKey = 'default',
  now = () => Date.now(),
} = {}) {
  const keyOf = (callId) => `${sessionKey}:${callId}`;
  const session = {
    load(callId) {
      const hit = store.get(keyOf(callId));
      if (!hit) return { callId, positionSec: 0, resumed: false, at: null };
      return { callId, positionSec: hit.positionSec, resumed: hit.positionSec > 0, at: hit.at };
    },
    save(callId, positionSec) {
      if (!(positionSec >= 0)) return { saved: false, reason: 'invalid_position' };
      const hit = { positionSec: Math.round(positionSec * 1000) / 1000, at: now() };
      store.set(keyOf(callId), hit);
      return { saved: true, callId, positionSec: hit.positionSec, at: hit.at };
    },
    forget(callId) { return store.delete(keyOf(callId)); },
    snapshot() {
      const prefix = `${sessionKey}:`;
      return store.keys()
        .filter((k) => k.startsWith(prefix))
        .map((k) => ({ callId: k.slice(prefix.length), ...store.get(k) }));
    },
  };
  return session;
}

// ---- 访问留痕 ----
// 录音在对象存储上，只通过服务端签名地址访问；签名地址的发放必须同时写一条访问记录。
// 保留期由合规要求给定（默认半年），按条目粒度存：谁、哪个通话、听了哪一段。
// 取舍：存细则更贵，但定位「谁听过哪一句」是可追溯的前提。
export const DEFAULT_RETENTION_DAYS = 180;

export function createAccessLog({
  retentionDays = DEFAULT_RETENTION_DAYS,
  now = () => Date.now(),
  auditSpan = true,
} = {}) {
  if (!(retentionDays > 0)) throw new RangeError('retentionDays must be > 0');
  // 条目按写入时间单调递增；审计追加写入、不改历史。
  const entries = [];
  let lastAt = -Infinity;
  const stamp = () => { lastAt = Math.max(now(), lastAt + 1); return lastAt; };

  function prune() {
    const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
    const before = entries.length;
    while (entries.length > 0 && entries[0].at < cutoff) entries.shift();
    return before - entries.length;
  }

  return {
    get retentionDays() { return retentionDays; },
    get size() { return entries.length; },
    record({ actor, callId, fromSec = 0, toSec = null, action = 'listen' } = {}) {
      if (!actor) return { logged: false, reason: 'no_actor' };
      if (!callId) return { logged: false, reason: 'no_call' };
      if (!(fromSec >= 0)) return { logged: false, reason: 'invalid_span' };
      if (toSec !== null && !(toSec >= fromSec)) return { logged: false, reason: 'invalid_span' };
      prune();
      const entry = {
        actor, callId, action, fromSec,
        toSec: auditSpan ? toSec : null,
        at: stamp(),
      };
      entries.push(entry);
      return { logged: true, entry };
    },
    list({ callId, actor } = {}) {
      return entries.filter((e) => (!callId || e.callId === callId) && (!actor || e.actor === actor));
    },
    // 谁听过、听了哪一段
    audit(callId) {
      const own = entries.filter((e) => e.callId === callId);
      return {
        callId,
        count: own.length,
        actors: [...new Set(own.map((e) => e.actor))],
        events: own.map((e) => ({ actor: e.actor, fromSec: e.fromSec, toSec: e.toSec, at: e.at, action: e.action })),
      };
    },
    prune,
  };
}

// 签名地址的唯一发放路径：先留痕，再给地址。留不下痕就不发。
export function grantAccess(log, req = {}) {
  const r = log.record({ ...req, action: 'signed-url' });
  if (!r.logged) return { granted: false, logged: false, reason: r.reason };
  return { granted: true, logged: true, entry: r.entry };
}

// 打断：说话时要停掉正在播放的提示音，否则录进去
export function shouldStopPlayback(speaking) {
  return !!speaking;
}
