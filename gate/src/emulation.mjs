
// 卡模拟：一张卡的扇区、哪些扇区是系统自动生成的、能不能写入指定扇区。
// 读卡器只认特定扇区时，模拟卡里那个扇区的数据必须是门禁要的；
// 系统自动生成的那份不一定是，所以需要写入，而写入要安全元件授权。
import { canonicalString, fnv1a } from './canonical.mjs';

// 扇区：id、数据、来源（system=系统生成，user=用户/门禁指定）、是否只读。
export function createCard({ id, sectors = [], systemSectors = [] } = {}) {
  const map = new Map();
  for (const s of sectors) {
    map.set(s.id, {
      id: s.id,
      data: s.data ?? null,
      origin: s.origin ?? 'user',
      // 系统生成的扇区也可以被覆盖，但覆盖需要安全元件授权（见 canWriteSector）。
      writable: s.writable !== false,
    });
  }
  // 系统会自动生成一部分扇区；这些扇区的数据由系统给，不一定是门禁要的。
  for (const s of systemSectors) {
    if (!map.has(s.id)) {
      // 系统生成的扇区数据系统给，但为了让读卡器认，往往需要覆盖
      map.set(s.id, { id: s.id, data: s.data ?? null, origin: 'system', writable: true });
    }
  }
  return {
    id,
    sectors: map,
    get: (sid) => map.get(sid) ?? null,
    has: (sid) => map.has(sid),
    // 卡指纹：同一张卡刷两次得到同一个值，用于去重与复算
    fingerprint() { return fnv1a(canonicalString({ id, sectors: [...map.values()] })); },
  };
}

// 读卡器要求：只认特定扇区，扇区里必须有门禁要的数据。
export function readerMatch(card, { sector, expected }) {
  if (!card) return { match: false, reason: 'no_card' };
  const s = card.get(sector);
  if (!s) return { match: false, reason: 'sector_missing', sector };
  if (s.data === null || s.data === undefined) return { match: false, reason: 'sector_empty', sector };
  if (expected !== undefined && s.data !== expected) {
    return { match: false, reason: s.origin === 'system' ? 'system_generated_mismatch' : 'data_mismatch', sector, got: s.data, want: expected };
  }
  return { match: true, sector, data: s.data, origin: s.origin };
}

// 能否写入指定扇区：需要目标扇区可写 且 安全元件已授权。
// 无权限的机型只能降级成二维码——降级的判据就是这个。
export function canWriteSector({ card, sector, seAuthorized = false, seal = null } = {}) {
  if (!card) return { ok: false, reason: 'no_card' };
  const s = card.get(sector);
  if (!s) return { ok: false, reason: 'sector_missing' };
  if (!s.writable) return { ok: false, reason: s.origin === 'system' ? 'system_sector_readonly' : 'sector_readonly' };
  if (!seAuthorized) return { ok: false, reason: 'se_unauthorized' };
  if (seal && seal.sector !== sector) return { ok: false, reason: 'seal_mismatch' };
  return { ok: true, sector };
}

// 写入指定扇区：先过判据，写成功后记下来源与写入令牌。
// 令牌由「卡 + 扇区 + 数据」确定，重复写同一份数据得到同一个令牌（幂等）。
export function writeSector({ card, sector, data, seAuthorized = false, now = () => 0 } = {}) {
  const c = canWriteSector({ card, sector, seAuthorized });
  if (!c.ok) return c;
  const s = card.get(sector);
  s.data = data;
  s.origin = 'user';
  s.writtenAt = now();
  s.token = fnv1a(canonicalString({ card: card.id, sector, data }));
  return { ok: true, sector, token: s.token, writtenAt: s.writtenAt };
}

// 路由规划（纯函数，不写卡）：读卡器要的扇区里已是门禁数据 → card；
// 否则看能否写入该扇区（可写 + 安全元件授权），能 → card（需先写），不能 → qr。
// 降级的分界就是第三行：canWriteSector 为 false 才降级。
export function planRoute({ card, sector, expected, seAuthorized = false } = {}) {
  const m = readerMatch(card, { sector, expected });
  if (m.match) return { route: 'card', write: false, reason: 'already_matching' };
  const w = canWriteSector({ card, sector, seAuthorized });
  if (w.ok) return { route: 'card', write: true, reason: 'writable' };
  return { route: 'qr', write: false, reason: w.reason };
}

// 按 planRoute 执行写入。只对 route=card 且 write=true 的规划有副作用。
export function applyPlan({ card, sector, expected, seAuthorized = false, now = () => 0 } = {}) {
  const plan = planRoute({ card, sector, expected, seAuthorized });
  if (plan.route !== 'card' || !plan.write) return { ...plan, written: false };
  const w = writeSector({ card, sector, data: expected, seAuthorized, now });
  return { ...plan, written: w.ok, token: w.token, reason: w.ok ? 'written' : w.reason };
}
