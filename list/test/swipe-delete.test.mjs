
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSwipeDeleteList,
  findItemByKey,
  removeItemByKey,
  mapSwipeOffset,
  pointFromTouchEvent,
  attachRowTouch,
  defaultKeyOf,
} from '../src/list.mjs';
import { CALIBRATED_RATIO_THRESHOLD as R } from '../../gesture/src/gesture.mjs';

// ---------- key 查找与纯函数 ----------

test('findItemByKey 按 key 重新查找，支持对象 key/id 与原始值 key', () => {
  const items = [{ key: 'a', v: 1 }, { id: 2, v: 2 }, 'raw', { key: 3, v: 3 }];
  assert.equal(findItemByKey(items, 'a').v, 1);
  assert.equal(findItemByKey(items, 2).v, 2);
  assert.equal(findItemByKey(items, 'raw'), 'raw');
  assert.equal(findItemByKey(items, 3).v, 3);
  assert.equal(findItemByKey(items, 'missing'), undefined);
  assert.equal(findItemByKey(null, 'a'), undefined);
  assert.equal(defaultKeyOf({ key: 'k' }), 'k');
  assert.equal(defaultKeyOf({ id: 7 }), 7);
  assert.equal(defaultKeyOf('x'), 'x');
});

test('removeItemByKey 返回新数组且不改原数组', () => {
  const items = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  const next = removeItemByKey(items, 'b');
  assert.deepEqual(next.map((i) => i.key), ['a', 'c']);
  assert.equal(items.length, 3);
  assert.deepEqual(removeItemByKey([], 'a'), []);
});

test('mapSwipeOffset：按钮宽度内 1:1，超出加阻尼并封顶，右滑不映射', () => {
  assert.equal(mapSwipeOffset(-40, { actionWidth: 88 }), -40);
  assert.equal(mapSwipeOffset(-88, { actionWidth: 88 }), -88);
  // 超出 32px，阻尼 0.35 => 多移 11.2
  assert.ok(Math.abs(mapSwipeOffset(-120, { actionWidth: 88, resistance: 0.35 }) - -99.2) < 1e-9);
  // 阻尼后封顶 maxOvershoot=24
  assert.equal(mapSwipeOffset(-500, { actionWidth: 88, resistance: 0.35, maxOvershoot: 24 }), -112);
  assert.equal(mapSwipeOffset(40, { actionWidth: 88 }), 0);
  assert.equal(mapSwipeOffset(0), 0);
});

test('pointFromTouchEvent 兼容 touches 与 changedTouches（抬手）事件', () => {
  assert.deepEqual(
    pointFromTouchEvent({ touches: [{ clientX: 10, clientY: 20 }], timeStamp: 123 }),
    { x: 10, y: 20, t: 123 },
  );
  // touchend 时 touches 为空数组，必须回退 changedTouches。
  assert.deepEqual(
    pointFromTouchEvent({ touches: [], changedTouches: [{ clientX: 1, clientY: 2 }], timeStamp: 5 }),
    { x: 1, y: 2, t: 5 },
  );
  assert.equal(pointFromTouchEvent(null), null);
  assert.equal(pointFromTouchEvent({}), null);
});

// ---------- 正常左滑删除 ----------

test('左滑超过触发线：onDelete 收到稳定 key 与按 key 查到的当前项', () => {
  const items = [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }];
  const deletes = [];
  const locks = [];
  const list = createSwipeDeleteList({
    items,
    actionWidth: 80,
    flingVelocity: 99, // 本用例只验证位移触发，关掉速度触发
    onDelete: (key, item, ctx) => deletes.push({ key, item, decision: ctx.decision }),
    onDirectionLock: (info) => locks.push(info),
  });

  assert.equal(list.down('a', 100, 200, 0).ok, true);
  list.move(92, 201, 12); // 位移尚小，pending
  const m1 = list.move(70, 200, 24); // dx=-30，过最小位移，横向锁
  assert.equal(m1.axis, 'horizontal');
  assert.equal(m1.dir, 'left');
  assert.equal(m1.offset, -30);
  list.move(40, 199, 40); // dx=-60，offset=-60（< actionWidth 80）
  const up = list.up(40, 199, 56); // up 点与最后 move 同点

  assert.equal(up.decision, 'delete');
  assert.equal(up.key, 'a');
  assert.deepEqual(deletes, [{ key: 'a', item: items[0], decision: 'delete' }]);
  assert.equal(list.getActiveKey(), null);
  assert.ok(locks.some((l) => l.key === 'a' && l.axis === 'horizontal' && l.dir === 'left'));
  // 行状态进入 delete-pending 并停在露出位
  assert.equal(list.getRow('a').phase, 'delete-pending');
  assert.equal(list.getRow('a').offset, -80);

  // 宿主按 key 从数据中移除并刷新，控制器随之看到新列表。
  const next = removeItemByKey(list.getItems(), 'a');
  list.setItems(next);
  assert.deepEqual(list.getItems().map((i) => i.key), ['b']);
});

test('没拖过触发线：回弹 reset，不触发删除', () => {
  const deletes = [];
  const list = createSwipeDeleteList({
    items: [{ key: 'a' }],
    actionWidth: 88,
    flingVelocity: 99,
    onDelete: () => deletes.push(1),
  });
  list.down('a', 100, 100, 0);
  list.move(70, 101, 20); // dx=-30
  const up = list.up(70, 101, 40);
  assert.equal(up.decision, 'reset');
  assert.equal(deletes.length, 0);
  assert.equal(list.getRow('a').offset, 0);
  assert.equal(list.getRow('a').phase, 'settling');
  assert.equal(list.settleRow('a').phase, 'idle');
});

test('快速左甩：即使位移未到触发线，速度超过阈值也触发删除（用最后 move 估速）', () => {
  const deletes = [];
  const list = createSwipeDeleteList({
    items: [{ key: 'f' }],
    actionWidth: 200, // 很宽，位移触发线 100，本手势位移不够
    deleteTriggerRatio: 0.5,
    flingVelocity: 0.5,
    onDelete: (key) => deletes.push(key),
  });
  list.down('f', 200, 300, 0);
  list.move(190, 300, 10);
  list.move(150, 301, 20);   // dx=-50
  list.move(90, 300, 26);    // 最后 move：6ms 内走 60px => 10 px/ms
  // up 坐标故意失真（采样率不足），不应影响速度/位移口径
  const up = list.up(-1000, 5000, 40);
  assert.equal(up.decision, 'delete');
  assert.deepEqual(deletes, ['f']);
  assert.ok(up.fling === true);
});

// ---------- 坑一：斜向手势与垂直滚动冲突 ----------

test('标定比值(0.904)把旧规则会判给纵向的斜滑判给横向；显式 R=1 旧规则则放行滚动', () => {
  // 构造 q 落在 (R*, 1) 之间的斜向手势：旧的 |dx|>=|dy| 判纵向，标定规则判横向。
  const q = (R + 1) / 2;
  const dy = 60;
  const dx = Math.round(dy * q);
  const start = { x: 100, y: 100 };
  const gesture = (controller) => {
    controller.down('d', start.x, start.y, 0);
    // 沿同一射线的中途点，保证方向锁在 q 不变时触发。
    const m1 = controller.move(start.x - dx * 0.5, start.y + dy * 0.5, 20);
    const m2 = controller.move(start.x - dx, start.y + dy, 40);
    const up = controller.up(start.x - dx, start.y + dy, 60);
    return { m1, m2, up };
  };

  // 默认（标定阈值）：横向左滑，行跟随；actionWidth 设大以免触发删除，专注仲裁。
  const locksDefault = [];
  const d = createSwipeDeleteList({
    items: [{ key: 'd' }], actionWidth: 400, flingVelocity: 99,
    onDirectionLock: (i) => locksDefault.push(i),
  });
  const def = gesture(d);
  assert.equal(def.m1.axis, 'horizontal');
  assert.equal(def.m1.dir, 'left');
  assert.equal(def.m2.axis, 'horizontal');
  assert.ok(Math.abs(def.m2.offset - (-dx)) < 1e-9); // 1:1 跟随
  assert.equal(def.up.decision, 'reset'); // 位移远小于触发线
  assert.ok(locksDefault.some((l) => l.axis === 'horizontal'));

  // 旧规则 R=1（等价 Math.abs(dx) >= Math.abs(dy)）：同一手势锁纵向、offset=0。
  const locksLegacy = [];
  const legacy = createSwipeDeleteList({
    items: [{ key: 'd' }], actionWidth: 400, flingVelocity: 99, ratioThreshold: 1,
    onDirectionLock: (i) => locksLegacy.push(i),
  });
  const leg = gesture(legacy);
  assert.equal(leg.m1.axis, 'vertical');
  assert.equal(leg.m2.axis, 'vertical');
  assert.equal(leg.m2.offset, 0);
  assert.equal(leg.up.decision, 'reset');
  assert.ok(locksLegacy.some((l) => l.axis === 'vertical'));
});

test('真正的垂直滚动手势锁纵向且不产生删除位移', () => {
  const deletes = [];
  const locks = [];
  const list = createSwipeDeleteList({
    items: [{ key: 'v' }],
    onDelete: () => deletes.push(1),
    onDirectionLock: (i) => locks.push(i),
  });
  list.down('v', 100, 100, 0);
  const m = list.move(101, 125, 16); // dy=25，q=0.04
  assert.equal(m.axis, 'vertical');
  assert.equal(m.phase, 'yield-scroll');
  assert.equal(m.offset, 0);
  list.move(102, 220, 40);
  const up = list.up(102, 300, 60);
  assert.equal(up.decision, 'reset');
  assert.equal(deletes.length, 0);
  assert.ok(locks.some((l) => l.axis === 'vertical' && l.dir === 'down'));
});

// ---------- 坑三：刷新/移除后按 key 重新查找，不持有引用 ----------

test('拖动中刷新但 key 仍在（对象换成新引用）：回调按 key 拿到新对象', () => {
  const oldItem = { key: 'a', v: 'old' };
  const newItem = { key: 'a', v: 'new' };
  let received;
  const list = createSwipeDeleteList({
    items: [oldItem],
    actionWidth: 80,
    flingVelocity: 99,
    onDelete: (key, item) => { received = { key, item }; },
  });
  list.down('a', 0, 0, 0);
  list.move(-30, 1, 20);
  list.move(-70, 2, 40); // 已过触发线 40
  list.setItems([newItem]); // 刷新：同 key、新对象
  const up = list.up(-70, 2, 60);
  assert.equal(up.decision, 'delete');
  assert.equal(received.key, 'a');
  assert.equal(received.item, newItem); // 不是按下时持有的 oldItem
  assert.equal(up.item, newItem);
});

test('拖动中刷新把正在拖的项移除：干净收尾、onItemMissing、后续事件不炸、不触发删除', () => {
  const missing = [];
  let deleteCalls = 0;
  const list = createSwipeDeleteList({
    items: [{ key: 'a' }, { key: 'b' }],
    onItemMissing: (info) => missing.push(info),
    onDelete: () => { deleteCalls += 1; },
  });
  list.down('a', 0, 0, 0);
  list.move(-30, 0, 20);
  list.move(-70, 0, 40);
  list.setItems([{ key: 'b' }]); // 刷新后 a 消失

  assert.deepEqual(missing, [{ key: 'a', phase: 'dragging', reason: 'removed-by-refresh' }]);
  assert.equal(list.getActiveKey(), null);
  assert.equal(list.getRow('a').phase, 'removed');
  assert.equal(list.getRow('a').offset, 0);
  // 收尾后的 up/move 都是安全 no-op。
  assert.equal(list.up(-70, 0, 60), null);
  assert.equal(list.move(-80, 0, 70), null);
  assert.equal(deleteCalls, 0);
});

test('删除回调里宿主按 key 过滤并 setItems，控制器与数据保持一致（幂等）', () => {
  let data = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  const list = createSwipeDeleteList({
    items: data,
    actionWidth: 60,
    flingVelocity: 99,
    onDelete: (key) => {
      data = removeItemByKey(data, key);
      list.setItems(data);
    },
  });
  list.down('c', 0, 0, 0);
  list.move(-25, 0, 10);
  list.move(-50, 0, 20); // -50 >= 60*0.5=30
  const up = list.up(-50, 0, 30);
  assert.equal(up.decision, 'delete');
  assert.deepEqual(data.map((i) => i.key), ['a', 'b']);
  assert.deepEqual(list.getItems().map((i) => i.key), ['a', 'b']);
  // 再删一个仍正常，证明没有持有已删除项的引用。
  list.down('a', 0, 0, 0);
  list.move(-40, 0, 10);
  list.up(-40, 0, 20);
  assert.deepEqual(data.map((i) => i.key), ['b']);
});

test('未按下时 up/move/cancel 安全返回', () => {
  const list = createSwipeDeleteList({ items: [{ key: 'a' }] });
  assert.equal(list.move(1, 1), null);
  assert.equal(list.up(1, 1), null);
  assert.deepEqual(list.cancel(), { cancelled: false });
  assert.equal(list.down(null, 0, 0).ok, false);
});

// ---------- DOM 适配 ----------

test('attachRowTouch 把 DOM 触摸事件接到控制器，横向移动可 preventDefault，抬手触发删除', () => {
  const handlers = {};
  let prevented = 0;
  const target = {
    addEventListener(type, fn) { handlers[type] = fn; },
    removeEventListener() {},
  };
  const deleted = [];
  const list = createSwipeDeleteList({
    items: [{ key: 'row-1' }],
    actionWidth: 80,
    flingVelocity: 99,
    onDelete: (key) => deleted.push(key),
  });
  const detach = attachRowTouch(target, list, 'row-1');
  assert.equal(typeof detach, 'function');

  handlers.touchstart({ touches: [{ clientX: 100, clientY: 200 }], timeStamp: 0 });
  handlers.touchmove({
    touches: [{ clientX: 70, clientY: 200 }], timeStamp: 20,
    preventDefault() { prevented += 1; },
  });
  handlers.touchmove({
    touches: [{ clientX: 40, clientY: 199 }], timeStamp: 40,
    preventDefault() { prevented += 1; },
  });
  // touchend：touches 为空，changedTouches 带坐标。
  handlers.touchend({
    touches: [],
    changedTouches: [{ clientX: 40, clientY: 199 }],
    timeStamp: 60,
  });
  assert.deepEqual(deleted, ['row-1']);
  assert.ok(prevented >= 1, '横向锁定后的 touchmove 应调用 preventDefault');

  // touchcancel 走 cancel 路径不报错。
  handlers.touchcancel({});
  detach();
  // 无 addEventListener 的目标安全返回空解绑。
  assert.equal(typeof attachRowTouch({}, list, 'x'), 'function');
  assert.equal(typeof attachRowTouch(null, list, 'x'), 'function');
});
