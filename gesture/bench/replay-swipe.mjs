#!/usr/bin/env node
// 左滑删除三坑的端到端重放演示（确定性，无第三方依赖）：
//   node gesture/bench/replay-swipe.mjs
// 三个场景各自断言；任何一条不满足都以非零码退出。
// 它同时是题目要求的「同一手势重放两次同样判定」的可执行证据。

import assert from 'node:assert/strict';
import {
  classifyGestureEvents,
  CALIBRATED_RATIO_THRESHOLD as R,
  CALIBRATED_MIN_DISPLACEMENT as D,
} from '../src/gesture.mjs';
import { createSwipeDeleteList, removeItemByKey } from '../../list/src/list.mjs';

const line = (s) => console.log(s);
let failures = 0;
function check(name, fn) {
  try {
    fn();
    line(`  ✓ ${name}`);
  } catch (err) {
    failures += 1;
    line(`  ✗ ${name}\n    ${err.message}`);
  }
}

line('== 标定常数（gesture/bench/calibrate-direction.mjs 产出）==');
line(`  判定比值 R* = ${R}（q=|dx|/|dy|，q>=R* 判横向）`);
line(`  最小位移 D* = ${D} px`);

// 场景一：斜向手势与垂直滚动冲突。取 q 落在 (R*, 1) 之间的手势，
// 旧规则 |dx|>=|dy| 会判纵向，标定比值规则判横向；同一序列重放两次一致。
line('== 场景一：斜向手势的方向仲裁（项高归一，跨 48/240 一致）==');
const q = (R + 1) / 2;
const dy = 60;
const dx = Math.round(dy * q);
const diagonal = [
  { type: 'down', x: 100, y: 100, t: 0 },
  { type: 'move', x: 100 - dx * 0.5, y: 100 + dy * 0.5, t: 20 },
  { type: 'move', x: 100 - dx, y: 100 + dy, t: 40 },
  { type: 'up', x: 100 - dx, y: 100 + dy, t: 60 },
];
check('标定规则把 q∈(R*,1) 的斜滑判为横向左滑', () => {
  const r1 = classifyGestureEvents(diagonal, { itemHeight: 48 });
  const r2 = classifyGestureEvents(diagonal, { itemHeight: 240 });
  assert.equal(r1.axis, 'horizontal');
  assert.equal(r1.dir, 'left');
  // 判定字段跨项高/重放一致（nx/ny 是按项高归一的中间量，随 H 缩放，不参与判定差异）。
  for (const k of ['type', 'axis', 'dir', 'ratio', 'dx', 'dy']) {
    assert.equal(r1[k], r2[k], `字段 ${k} 不一致`);
  }
});
check('旧规则 R=1（等价 |dx|>=|dy|）把同一手势判为纵向', () => {
  const r = classifyGestureEvents(diagonal, { ratioThreshold: 1, minDistance: D });
  assert.equal(r.axis, 'vertical');
});

// 场景二：快速滑动时 up 抬起点严重失真，必须用最后一个 move 点。
line('== 场景二：快速滑动采样不足，终点取最后一个 move ==');
const fast = [
  { type: 'down', x: 100, y: 200, t: 0 },
  { type: 'move', x: 92, y: 201, t: 12 },
  { type: 'move', x: 80, y: 199, t: 24 },
  { type: 'move', x: 64, y: 197, t: 36 },
  { type: 'move', x: 46, y: 196, t: 48 },
  { type: 'up', x: -500, y: 900, t: 60 }, // 失真抬起点
];
check('位移按最后 move(46,196) 计算：dx=-54，而不是 up 的 -600', () => {
  const r = classifyGestureEvents(fast);
  assert.equal(r.usedLastMove, true);
  assert.equal(r.terminal.x, 46);
  assert.equal(r.dx, -54);
  assert.equal(r.axis, 'horizontal');
  assert.equal(r.dir, 'left');
});

// 场景三：滑动中列表刷新，正在拖的项被移除 / 换成新引用，按 key 重查。
line('== 场景三：刷新中途拖项，控制器只认 key ==');
check('key 仍在但对象换引用：onDelete 按 key 拿到新对象', () => {
  let received;
  const list = createSwipeDeleteList({
    items: [{ key: 'a', v: 'old' }],
    actionWidth: 80,
    flingVelocity: 99,
    onDelete: (key, item) => { received = { key, v: item?.v }; },
  });
  list.down('a', 0, 0, 0);
  list.move(-30, 1, 20);
  list.move(-70, 2, 40);
  list.setItems([{ key: 'a', v: 'new' }]);
  const up = list.up(-70, 2, 60);
  assert.equal(up.decision, 'delete');
  assert.deepEqual(received, { key: 'a', v: 'new' });
});
check('key 被刷新移除：onItemMissing 收尾，后续 up/move 安全 no-op，不触发删除', () => {
  const missing = [];
  let deleted = 0;
  const list = createSwipeDeleteList({
    items: [{ key: 'a' }, { key: 'b' }],
    onItemMissing: (i) => missing.push(i.key),
    onDelete: () => { deleted += 1; },
  });
  list.down('a', 0, 0, 0);
  list.move(-30, 0, 20);
  list.move(-70, 0, 40);
  list.setItems([{ key: 'b' }]);
  assert.deepEqual(missing, ['a']);
  assert.equal(list.getActiveKey(), null);
  assert.equal(list.up(-70, 0, 60), null);
  assert.equal(list.move(-80, 0, 70), null);
  assert.equal(deleted, 0);
});
check('宿主删除回调按 key 过滤并刷新，列表最终只剩未拖项', () => {
  let data = [{ key: 'a' }, { key: 'b' }];
  const list = createSwipeDeleteList({
    items: data,
    actionWidth: 60,
    flingVelocity: 99,
    onDelete: (key) => {
      data = removeItemByKey(data, key);
      list.setItems(data);
    },
  });
  list.down('b', 0, 0, 0);
  list.move(-25, 0, 10);
  list.move(-50, 0, 20);
  list.up(-50, 0, 30);
  assert.deepEqual(data.map((i) => i.key), ['a']);
});

line('');
if (failures > 0) {
  line(`重放演示失败：${failures} 个断言未通过`);
  process.exit(1);
}
line('全部场景通过：方向标定交叉点、最后 move 口径、key 重查均按预期工作。');
