// 长列表：视口内索引、滚动位置恢复、复用池、左滑删除
import {
  createTouchGesture,
  CALIBRATED_RATIO_THRESHOLD,
  CALIBRATED_MIN_DISPLACEMENT,
  CALIBRATION_ITEM_HEIGHT,
} from '../../gesture/src/gesture.mjs';

export function visibleRange({ itemHeight, viewportHeight, scrollTop, overscan = 2, total }) {
  if (!(itemHeight > 0) || total < 0) return { start: 0, end: 0 };
  const first = Math.floor(scrollTop / itemHeight);
  const count = Math.ceil(viewportHeight / itemHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, first + count + overscan);
  return { start, end: Math.max(start, end) };
}

// 滚动位置恢复：内容变短时要夹住，否则会停在空白处
export function restoreOffset(saved, { itemHeight, total }) {
  if (!(itemHeight > 0) || total <= 0) return 0;
  const max = Math.max(0, total * itemHeight - 1);
  return Math.min(max, Math.max(0, saved ?? 0));
}

// 复用池：按 key 保留实例，超出容量淘汰最久未用
export function createReusePool({ capacity = 10 } = {}) {
  const map = new Map();
  const order = [];
  return {
    get(key, factory) {
      if (map.has(key)) {
        const i = order.indexOf(key);
        if (i >= 0) order.splice(i, 1);
        order.push(key);
        return map.get(key);
      }
      if (map.size >= capacity) {
        const evict = order.shift();
        map.delete(evict);
      }
      const v = factory();
      map.set(key, v); order.push(key);
      return v;
    },
    size() { return map.size; },
    keys() { return [...order]; },
  };
}

// ----------------------------------------------------------------------------
// 左滑删除：触摸事件自己算，方向仲裁复用 gesture 模块的标定结果。
//
// 关键约束（题目第三个坑）：拖动期间列表可能刷新、正在拖的项可能被移除或换成
// 新对象引用。控制器【只持有 key，绝不持有 item 引用】；每次需要数据时都用
// findItemByKey(key, items) 重新查找，删除回调 onDelete(key, item) 的第一个参数
// 永远是稳定 key，第二个参数是当时按 key 查到的最新对象（可能为 undefined，
// 说明刷新已经把它删掉了）。宿主的删除逻辑也应按 key 过滤，做到幂等。
// ----------------------------------------------------------------------------

// 默认 key 提取：对象取 key ?? id ?? _key；原始值（字符串/数字）自身即 key。
export function defaultKeyOf(item) {
  if (item === null || item === undefined) return undefined;
  if (typeof item === 'object') return item.key ?? item.id ?? item._key;
  return item;
}

// 按 key 在当前 items 里重新查找项；找不到返回 undefined（而不是抛错/返回空引用）。
export function findItemByKey(items, key, keyOf = defaultKeyOf) {
  if (!Array.isArray(items) || key === undefined || key === null) return undefined;
  for (const item of items) {
    if (keyOf(item) === key) return item;
  }
  return undefined;
}

// 纯函数：按 key 删除并返回新数组（不修改原数组）。
export function removeItemByKey(items, key, keyOf = defaultKeyOf) {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => keyOf(item) !== key);
}

// 手指水平位移 dx（左滑为负）-> 行内容偏移（负值）。
// actionWidth 以内 1:1 跟随；超过露出宽度后加阻尼，最多再拖 maxOvershoot。
// 只映射左滑；右滑返回 0（本组件只做左滑删除）。
export function mapSwipeOffset(dx, { actionWidth = 88, resistance = 0.35, maxOvershoot = 24 } = {}) {
  if (!(actionWidth > 0)) return 0;
  const travel = -dx;
  if (!(travel > 0)) return 0;
  if (travel <= actionWidth) return -travel;
  const damped = Math.min(maxOvershoot, (travel - actionWidth) * resistance);
  return -(actionWidth + damped);
}

// 从 DOM 触摸事件里取第一个可用触点坐标（touchend 时 touches 为空，回退
// changedTouches）。传入普通对象的假事件也能测。
export function pointFromTouchEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const touch = (event.touches && event.touches[0])
    || (event.changedTouches && event.changedTouches[0])
    || event;
  if (!touch || typeof touch.clientX !== 'number' || typeof touch.clientY !== 'number') return null;
  const t = typeof event.timeStamp === 'number'
    ? event.timeStamp
    : (typeof touch.timestamp === 'number' ? touch.timestamp : 0);
  return { x: touch.clientX, y: touch.clientY, t };
}

/**
 * 创建框架无关的左滑删除控制器。坐标单位 px、时间单位 ms，由调用方把
 * touchstart/touchmove/touchend（或 Pointer/Mouse 事件）转成 (x,y,t) 喂进来。
 *
 * @param {object} opts
 * @param {Array} opts.items 当前列表数据（刷新后调用 setItems 推送新数组）
 * @param {(item:*)=>string|number} [opts.keyOf] 取 key，默认 key??id??_key
 * @param {number} [opts.itemHeight] 默认项高（标定归一用）
 * @param {(item:*,key:*)=>number} [opts.heightOf] 按项返回真实高度（高项反例）
 * @param {number} [opts.actionWidth=88] 删除按钮露出宽度 px
 * @param {number} [opts.deleteTriggerRatio=0.5] 拖过 actionWidth 的该比例即触发
 * @param {number} [opts.flingVelocity=0.55] 左甩速度阈值 px/ms
 * @param {number} [opts.ratioThreshold] 方向比值阈值，默认用标定交叉点 R*
 * @param {number} [opts.minDistance] 最小位移 px，默认用标定 D*
 * @param {(key:*,item:*|undefined,ctx:object)=>void} [opts.onDelete] 触发删除；key 稳定
 * @param {(state:object)=>void} [opts.onDragState] 行偏移/阶段变化（驱动渲染）
 * @param {(info:object)=>void} [opts.onDirectionLock] 方向锁定；横向时宿主应阻止列表滚动
 * @param {(info:object)=>void} [opts.onItemMissing] 拖动中 key 被刷新移除
 */
export function createSwipeDeleteList(options = {}) {
  const cfg = {
    items: [],
    keyOf: defaultKeyOf,
    itemHeight: CALIBRATION_ITEM_HEIGHT,
    heightOf: null,
    actionWidth: 88,
    deleteTriggerRatio: 0.5,
    flingVelocity: 0.55,
    resistance: 0.35,
    maxOvershoot: 24,
    ratioThreshold: CALIBRATED_RATIO_THRESHOLD,
    minDistance: CALIBRATED_MIN_DISPLACEMENT,
    onDelete: null,
    onDragState: null,
    onDirectionLock: null,
    onItemMissing: null,
    ...options,
  };

  let currentItems = Array.isArray(cfg.items) ? cfg.items : [];
  // key -> 行渲染状态 { offset, phase, axis, dir, lockNotified }
  const rowStates = new Map();
  // 当前进行中的手势：只存 key 和无状态判定器，不存 item 引用。
  let active = null;

  function rowState(key) {
    let row = rowStates.get(key);
    if (!row) {
      row = { offset: 0, phase: 'idle', axis: null, dir: null, lockNotified: false };
      rowStates.set(key, row);
    }
    return row;
  }

  function heightFor(key) {
    const item = findItemByKey(currentItems, key, cfg.keyOf);
    if (typeof cfg.heightOf === 'function') {
      const h = cfg.heightOf(item, key);
      if (Number.isFinite(h) && h > 0) return h;
    }
    if (item && typeof item === 'object' && Number.isFinite(item.itemHeight) && item.itemHeight > 0) {
      return item.itemHeight;
    }
    return cfg.itemHeight;
  }

  function emitDrag(key, extra = {}) {
    const row = rowState(key);
    cfg.onDragState?.({
      key,
      offset: row.offset,
      phase: row.phase,
      axis: row.axis,
      dir: row.dir,
      ...extra,
    });
  }

  function abortActive(reason = 'cancel') {
    if (!active) return null;
    const key = active.key;
    active.touch.cancel();
    active = null;
    const row = rowState(key);
    row.offset = 0;
    row.phase = 'idle';
    row.axis = null;
    row.dir = null;
    row.lockNotified = false;
    emitDrag(key, { reason });
    return { key, reason };
  }

  return {
    // 列表刷新：推送最新数据。若正在拖的 key 已不在新数据里，立即干净收尾，
    // 避免后续回调拿到被移除项的空引用/旧引用。
    setItems(nextItems) {
      currentItems = Array.isArray(nextItems) ? nextItems : [];
      if (active && findItemByKey(currentItems, active.key, cfg.keyOf) === undefined) {
        const key = active.key;
        active.touch.cancel();
        active = null;
        const row = rowState(key);
        row.offset = 0;
        row.phase = 'removed';
        row.axis = null;
        row.dir = null;
        row.lockNotified = false;
        cfg.onItemMissing?.({ key, phase: 'dragging', reason: 'removed-by-refresh' });
        cfg.onDragState?.({ key, offset: 0, phase: 'removed', axis: null, dir: null });
      }
      return this;
    },

    getItems() {
      return currentItems;
    },

    // 按下某一行（key 由渲染层在绑定事件时带入，来自当前数据）。
    down(key, x, y, t = 0) {
      if (key === undefined || key === null) return { ok: false, reason: 'missing-key' };
      if (active) abortActive('replaced-by-new-down');
      const touch = createTouchGesture({
        ratioThreshold: cfg.ratioThreshold,
        minDistance: cfg.minDistance,
        itemHeight: heightFor(key),
      });
      touch.down(x, y, t);
      active = { key, touch };
      const row = rowState(key);
      row.offset = 0;
      row.phase = 'dragging';
      row.axis = 'pending';
      row.dir = null;
      row.lockNotified = false;
      return { ok: true, key };
    },

    // 移动：返回当前行状态；axis 为 'vertical' 时调用方应放行列表原生滚动，
    // axis 为 'horizontal'+'left' 时应 preventDefault 并按 offset 渲染。
    move(x, y, t = 0) {
      if (!active) return null;
      const { key, touch } = active;
      const snap = touch.move(x, y, t);
      if (!snap) return null;
      const row = rowState(key);
      row.axis = snap.axis;
      row.dir = snap.dir;

      // 方向锁一旦在判定器里生效就只通知一次（无论横/纵、左/右），宿主据此
      // 决定是否接管触摸（横向）还是放行列表滚动（纵向）。
      if (snap.locked && !row.lockNotified) {
        row.lockNotified = true;
        cfg.onDirectionLock?.({ key, axis: snap.axis, dir: snap.dir });
      }

      if (snap.axis === 'horizontal' && snap.dir === 'left') {
        // 本组件只做左滑删除：1:1 跟随（超出按钮宽度带阻尼）。
        row.offset = mapSwipeOffset(snap.dx, cfg);
        row.phase = 'dragging';
      } else if (snap.axis === 'vertical') {
        // 方向锁判给纵向：本轮手势归列表滚动，删除位移保持 0。
        row.offset = 0;
        row.phase = 'yield-scroll';
      } else if (snap.axis === 'horizontal') {
        // 横向但向右：本组件无右滑动作，不位移；方向归属仍已锁定。
        row.offset = 0;
        row.phase = 'dragging';
      } else {
        // 尚未超过最小位移闸门，方向待定，内容不动。
        row.offset = 0;
        row.phase = 'pending';
      }

      emitDrag(key, { dx: snap.dx, dy: snap.dy, ratio: snap.ratio, moveCount: snap.moveCount });
      return {
        key,
        offset: row.offset,
        phase: row.phase,
        axis: row.axis,
        dir: row.dir,
        dx: snap.dx,
        dy: snap.dy,
        ratio: snap.ratio,
      };
    },

    // 抬起：判定终点用最后一个 move 点（见 gesture 模块），并按 key 重查数据。
    up(x, y, t = 0) {
      if (!active) return null;
      const { key, touch } = active;
      const result = touch.up(x, y, t);
      active = null;
      const row = rowState(key);
      // 核心：不持有按下时的 item 引用，此刻按 key 从最新列表重新查找。
      const item = findItemByKey(currentItems, key, cfg.keyOf);

      const isLeftSwipe = result.type === 'swipe'
        && result.axis === 'horizontal'
        && result.dir === 'left';
      const endDx = Number.isFinite(result.dx) ? result.dx : 0;
      const endVx = result.velocity?.vx ?? 0;
      const triggerDistance = cfg.actionWidth * cfg.deleteTriggerRatio;
      const pastTrigger = isLeftSwipe && -endDx >= triggerDistance;
      const fling = isLeftSwipe && -endVx >= cfg.flingVelocity;

      if (isLeftSwipe && (pastTrigger || fling)) {
        row.phase = 'delete-pending';
        row.offset = -cfg.actionWidth;
        cfg.onDragState?.({ key, offset: row.offset, phase: 'delete-pending', decision: 'delete' });
        // key 一定非空；item 可能是刷新后的新对象或 undefined（已被移除）。
        cfg.onDelete?.(key, item, { decision: 'delete', pastTrigger, fling, result });
        return { key, decision: 'delete', item, result, offset: row.offset, pastTrigger, fling };
      }

      // 未达删除条件：回弹到 0（宿主可用 CSS transition 做动画，结束后调 settleRow）。
      row.phase = 'settling';
      row.offset = 0;
      row.axis = result.axis;
      row.dir = result.dir;
      cfg.onDragState?.({ key, offset: 0, phase: 'settling', decision: 'reset' });
      return { key, decision: 'reset', item, result, offset: 0 };
    },

    // 触摸被系统打断 / 宿主决定放弃本轮。
    cancel() {
      if (!active) return { cancelled: false };
      return abortActive('cancel');
    },

    // 回弹动画结束后由渲染层调用，把行状态归位 idle。
    settleRow(key) {
      const row = rowStates.get(key);
      if (row) {
        row.offset = 0;
        row.phase = 'idle';
        row.axis = null;
        row.dir = null;
        row.lockNotified = false;
      }
      return this.getRow(key);
    },

    getRow(key) {
      const row = rowStates.get(key);
      return row ? { key, ...row } : { key, offset: 0, phase: 'idle', axis: null, dir: null, lockNotified: false };
    },

    getActiveKey() {
      return active ? active.key : null;
    },
  };
}

// 接口别名：左滑删除控制器的不同命名。
export { createSwipeDeleteList as createSwipeToDelete };
export { createSwipeDeleteList as createSwipeDeleteController };

// 把控制器绑定到一个带 addEventListener 的目标（DOM 元素或假对象）。
// touchmove 在锁定横向时 preventDefault，阻止列表原生垂直滚动抢手势；
// 返回解绑函数。非 DOM 环境下目标没有 addEventListener 时返回空函数。
export function attachRowTouch(target, controller, key) {
  if (!target || typeof target.addEventListener !== 'function' || !controller) {
    return () => {};
  }
  const onStart = (event) => {
    const p = pointFromTouchEvent(event);
    if (p) controller.down(key, p.x, p.y, p.t);
  };
  const onMove = (event) => {
    const p = pointFromTouchEvent(event);
    if (!p) return;
    const r = controller.move(p.x, p.y, p.t);
    if (r && r.axis === 'horizontal' && r.dir === 'left' && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
  };
  const onEnd = (event) => {
    const p = pointFromTouchEvent(event);
    if (p) controller.up(p.x, p.y, p.t);
  };
  const onCancel = () => controller.cancel();

  target.addEventListener('touchstart', onStart, { passive: true });
  target.addEventListener('touchmove', onMove, { passive: false });
  target.addEventListener('touchend', onEnd);
  target.addEventListener('touchcancel', onCancel);
  return () => {
    target.removeEventListener?.('touchstart', onStart);
    target.removeEventListener?.('touchmove', onMove);
    target.removeEventListener?.('touchend', onEnd);
    target.removeEventListener?.('touchcancel', onCancel);
  };
}
