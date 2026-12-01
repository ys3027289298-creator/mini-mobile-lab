import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLD, nextFoldLayout, createFoldableLayout,
} from '../src/foldable.mjs';

// 手动时钟 + 记录每次调度的定时器，测试里不依赖真实时间
function makeClock() {
  let t = 0;
  const timers = [];
  return {
    now: () => t,
    advance(ms) { t += ms; },
    setTimer(fn, ms) { const h = { fn, at: t + ms, live: true }; timers.push(h); return h; },
    clearTimer(h) { if (h) h.live = false; },
    // 到点且仍有效的定时器按到期顺序跑（和真实事件循环一致）
    runDue(/** 截至时间，缺省=现在 */ until = t) {
      let guard = 0;
      while (guard++ < 1000) {
        const due = timers.filter((h) => h.live && h.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        t = due.at;
        due.fn();
      }
      t = Math.max(t, until);
    },
    pending() { return timers.filter((h) => h.live); },
  };
}

function rig(opts = {}) {
  const clock = makeClock();
  const layout = createFoldableLayout({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...opts,
  });
  return { clock, layout };
}

// —— 单次判定：两套断点 ——
test('折叠态要到 600+8=608 才展开', () => {
  assert.equal(nextFoldLayout(607, 'folded'), 'folded');
  assert.equal(nextFoldLayout(608, 'folded'), 'expanded');
});
test('展开态要掉到 600-8=592 才回折叠', () => {
  assert.equal(nextFoldLayout(593, 'expanded'), 'expanded');
  assert.equal(nextFoldLayout(592, 'expanded'), 'folded');
});
test('滞回区中间值保持原状态，不来回切', () => {
  // 593..607 这 15dp 里（加上两个端点共 16dp），从哪边进来就留在哪边
  for (let w = 593; w <= 607; w++) {
    assert.equal(nextFoldLayout(w, 'folded', { hysteresisDp: 16, breakpointDp: 600 }), 'folded', `folded@${w}`);
    assert.equal(nextFoldLayout(w, 'expanded', { hysteresisDp: 16, breakpointDp: 600 }), 'expanded', `expanded@${w}`);
  }
});
test('宽度先取整到 dp 再判定，亚像素不抖', () => {
  assert.equal(nextFoldLayout(607.4, 'folded'), 'folded');
  assert.equal(nextFoldLayout(608.4, 'folded'), 'expanded');
  assert.equal(nextFoldLayout(592.6, 'expanded'), 'expanded');
  assert.equal(nextFoldLayout(591.6, 'expanded'), 'folded');
});
test('非法宽度不改状态', () => {
  assert.equal(nextFoldLayout(0, 'expanded'), 'expanded');
  assert.equal(nextFoldLayout(-5, 'folded'), 'folded');
  assert.equal(nextFoldLayout(NaN, 'expanded'), 'expanded');
});
test('未知的当前状态按折叠态处理', () => {
  assert.equal(nextFoldLayout(700, 'bogus'), 'expanded');
});

// —— 监听时机 ——
test('启动时同步量一次，首帧前就有正确状态', () => {
  const { layout } = rig({ initialState: 'folded' });
  // 启动时已是展开态（如悬停/半折后启动），不能等后续回调
  const r = layout.attach(720);
  assert.equal(r.ok, true);
  assert.equal(layout.state, 'expanded');
  assert.equal(layout.width, 720);
  // 已挂过就不重复挂
  assert.equal(layout.attach(400).reason, 'already_attached');
});
test('没挂载前的回调被拒', () => {
  const { layout } = rig();
  assert.equal(layout.onSize(700).reason, 'not_attached');
});

// —— 防抖窗口 ——
test('折叠过程中连续回调只提交一次、只切一次布局', () => {
  const { clock, layout } = rig();
  layout.attach(400, 0);
  // 折叠动画 300ms，每 50ms 一次回调，宽度单调增大
  const widths = [420, 460, 500, 545, 590, 620, 660];
  for (let i = 0; i < widths.length; i++) {
    clock.advance(50);
    layout.onSize(widths[i], clock.now());
  }
  // 最后一次回调在 t=350，防抖窗口 350ms → t=700 才提交
  assert.equal(layout.state, 'folded', '动画中不该提前重排');
  clock.runDue(699);
  assert.equal(layout.state, 'folded');
  assert.equal(layout.commits, 1, '动画期间只 commit 了启动那一次');
  clock.runDue(700);
  assert.equal(layout.state, 'expanded');
  assert.equal(layout.commits, 2);
  assert.equal(layout.switches, 1, '整段折叠只切一次');
  assert.equal(layout.width, 660);
});
test('提交时刻 = 最后一次回调 + 防抖窗口', () => {
  const { clock, layout } = rig({ initialState: 'folded' });
  layout.attach(400, 0);
  layout.onSize(700, 100);
  assert.equal(layout.dueAt, 100 + FOLD.DEBOUNCE_MS);
  clock.runDue(449);
  assert.equal(layout.state, 'folded');
  clock.runDue(450);
  assert.equal(layout.state, 'expanded');
});
test('连续不断触发时 maxWait 兜底，不会永远挂着', () => {
  const { clock, layout } = rig();
  layout.attach(400, 0);
  // 每 100ms 来一次，持续 1.5s，永远够不到「最后一次 + 350」
  let firedBy = Infinity;
  let firstCallbackAt = null;
  for (let i = 1; i <= 15; i++) {
    clock.advance(100);
    if (firstCallbackAt == null) firstCallbackAt = clock.now();
    layout.onSize(700, clock.now());
    const before = layout.state;
    clock.runDue(clock.now());
    if (before === 'folded' && layout.state === 'expanded') firedBy = Math.min(firedBy, clock.now());
  }
  // 兜底从第一次回调算起，最多等 maxWait
  assert.ok(firedBy <= firstCallbackAt + FOLD.MAX_WAIT_MS,
    `兜底必须在 ${FOLD.MAX_WAIT_MS}ms 内提交，实际 ${firedBy}`);
  assert.equal(layout.state, 'expanded');
});
test('防抖窗口由折叠动画时长定出（300ms 动画 + 沉降，落在 300~400）', () => {
  assert.ok(FOLD.DEBOUNCE_MS >= 300 && FOLD.DEBOUNCE_MS <= 400, `${FOLD.DEBOUNCE_MS}ms`);
  assert.ok(FOLD.MAX_WAIT_MS >= FOLD.DEBOUNCE_MS, 'maxWait 不能比单窗口还短');
});

// —— 滞回 ——
test('边界附近来回抖不切布局', () => {
  const { clock, layout } = rig();
  layout.attach(400, 0);
  layout.onSize(700, 10);
  clock.runDue(10 + FOLD.DEBOUNCE_MS);
  assert.equal(layout.state, 'expanded');
  // 已展开，宽度在断点附近来回测量抖动 ±8dp，全都落在滞回区里
  for (const w of [601, 599, 603, 597, 605, 596, 607]) {
    clock.advance(400);
    layout.onSize(w, clock.now());
    clock.runDue(clock.now() + FOLD.DEBOUNCE_MS);
    assert.equal(layout.state, 'expanded', `抖动到 ${w}dp 不应回折叠`);
  }
  assert.equal(layout.switches, 1, '只有启动→展开那一次');
});
test('滞回区宽度是两倍测量抖动（±8dp 抖动 → 16dp）', () => {
  assert.equal(FOLD.HYSTERESIS_DP, 16);
  assert.ok(FOLD.BREAKPOINT_DP - FOLD.HYSTERESIS_DP / 2 > 0, '低断点要为正');
});

// —— 重放一致性 ——
test('同一段折叠过程重放两次，布局切换次数与轨迹一致', () => {
  const run = () => {
    const { clock, layout } = rig();
    layout.attach(400, 0);
    // 展开：400 → 720，20 次回调
    for (let i = 1; i <= 20; i++) { clock.advance(40); layout.onSize(i < 20 ? 500 + i * 10 : 720, clock.now()); }
    clock.runDue(3000);
    // 再合上：720 → 400
    for (let i = 0; i < 20; i++) { clock.advance(40); layout.onSize(720 - i * 16, clock.now()); }
    clock.runDue(6000);
    return { switches: layout.switches, commits: layout.commits, t: layout.transitions };
  };
  const a = run(), b = run();
  assert.deepEqual(a, b);
  assert.equal(a.switches, 2); // 展开 + 合上
});
test('真实时间戳重放也一致', () => {
  const seq = [[400, 0], [500, 60], [590, 120], [640, 180], [700, 260]];
  const replay = () => {
    const { clock, layout } = rig();
    layout.attach(400, 0);
    for (const [w, at] of seq) { clock.advance(at - clock.now()); layout.onSize(w, at); }
    clock.runDue(5000);
    return [layout.switches, layout.transitions];
  };
  assert.deepEqual(replay(), replay());
});

// —— 回调乱序 / 回到前台 ——
test('乱序的旧回调直接丢弃', () => {
  const { clock, layout } = rig();
  layout.attach(400, 0);
  layout.onSize(700, 100);
  const r = layout.onSize(500, 90);
  assert.equal(r.reason, 'stale');
  clock.runDue(500);
  assert.equal(layout.state, 'expanded', '旧回调不能盖掉新宽度');
});
test('后台折叠丢了回调，回到前台补量能纠正', () => {
  const { layout } = rig();
  layout.attach(400, 0);
  assert.equal(layout.state, 'folded');
  const r = layout.onResume(800, 10);
  assert.equal(layout.state, 'expanded');
  assert.equal(r.changed, true);
});
test('回到前台宽度没实质变化就不算切换', () => {
  const { layout } = rig();
  layout.attach(700, 0);
  assert.equal(layout.state, 'expanded');
  const r = layout.onResume(704, 10);
  assert.equal(r.changed, false);
  assert.equal(layout.switches, 0);
});

// —— 清理 ——
test('destroy 后不再有挂起的定时器', () => {
  const { clock, layout } = rig();
  layout.attach(400, 0);
  layout.onSize(700, 10);
  layout.destroy();
  assert.equal(clock.pending().length, 0);
});
