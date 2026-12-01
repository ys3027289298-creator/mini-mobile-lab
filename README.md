# mini-mobile-lab

移动端方向的模块集合。`node --test`（或 `npm test`）跑全部自检。

## 左滑删除（gesture + list）

列表项左滑删除的触摸事件自行计算，相关实现：

- `gesture/src/gesture.mjs`：触摸样本序列、最后一个 move 点口径、
  `|dx|/|dy|` 比值方向仲裁、误判率曲线交叉点标定、按项高归一、确定性重放。
  标定常数：判定比值 `R*=0.904`、最小位移 `D*=19px`
  （证据见 `gesture/src/direction-calibration.json`）。
- `list/src/list.mjs`：`createSwipeDeleteList` 框架无关控制器，
  只持有 key、回调按 key 重新查找，处理拖动中刷新/移除。

常用命令：

```bash
npm test                      # 全部 247 个自检
npm run calibrate:direction   # 重新生成标定 JSON（确定性，结果可重放）
npm run replay:swipe          # 三个坑的端到端重放断言演示
```

各模块目录下有独立 `README.md` 与 `test/` 自检；`gesture/bench/` 放标定与重放脚本。
