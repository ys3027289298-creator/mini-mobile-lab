
// 语音输入：录音分段、静音检测、最短时长、文本拼接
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

// 最短时长：太短的片段多半是咳嗽或噪声，不该送识别
export function usable(segment, { minFrames = 10 } = {}) {
  const len = segment.end - segment.start;
  return { ok: len >= minFrames, frames: len };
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

// 打断：说话时要停掉正在播放的提示音，否则录进去
export function shouldStopPlayback(speaking) {
  return !!speaking;
}
