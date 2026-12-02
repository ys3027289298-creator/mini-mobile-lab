# maps

`node --test` 跑自检。

- `src/maps.mjs`：聚合、抽稀、可视区筛选
- `src/track.mjs`：配送轨迹处理。抽稀阈值取精度半径两倍（`simplifyThreshold`），按可接受最大偏差做精度过滤（宁可断线），按距离+时间算速度判异常，抽稀/滤波两种平滑按误差与点数对照选择，全程纯函数、可重放
- `src/crs.mjs`：GCJ-02 与 WGS-84 判定与转换，区分随机抖动与系统性偏移
