# crash

`node --test` 跑自检。

## 归因规则

- 崩溃点所在模块不算根因。栈按崩溃点在顶传入，`attributeRootCause` 自上而下取第一个非系统帧：有 app 帧取 app，没有再取 SDK 帧，都没有才归系统问题；未符号化帧按系统帧跳过。
- 符号化覆盖率由未符号化帧占比决定：占比 > 0.10（一成，阈值常量 `MAX_UNSYMBOLICATED_RATIO`，±20% 接受带）时 `trusted=false`，归因不可信。
- 机型聚集（`deviceCluster`）：先按最小样本量预筛（默认 30），再算机型错误率 / 整体错误率，比值 > 3（`CLUSTER_RATIO_THRESHOLD`，±20% 接受带）才算聚集，否则视为样本波动。
- 全部为纯函数，同一份崩溃日志重复分析得到相同根因（测试覆盖）。
