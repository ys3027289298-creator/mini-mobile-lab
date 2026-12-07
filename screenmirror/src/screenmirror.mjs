
// 投屏：设备匹配、连接状态、画质、断开
export function sameDevice(a, b) {
  return a.id === b.id && a.kind === b.kind;
}

const NEXT = { idle: ["searching"], searching: ["connecting", "idle"], connecting: ["connected", "idle"], connected: ["idle"] };
export function transition(from, to) {
  return (NEXT[from] ?? []).includes(to) ? { ok: true } : { ok: false, from, to };
}

// 画质：按实测带宽选档，选完要留一点余量，否则一抖动就掉帧
export function profile(mbps) {
  const table = [{ name: "1080p", need: 8 }, { name: "720p", need: 4 }, { name: "480p", need: 1.5 }];
  const hit = table.find((t) => mbps * 0.8 >= t.need);
  return hit ?? { name: "audio_only", need: 0 };
}

// 断开：主动断开要通知对端，被动断开要重连
export function onClose(reason) {
  if (reason === "user") return { reconnect: false, notify: true };
  return { reconnect: true, notify: false };
}
