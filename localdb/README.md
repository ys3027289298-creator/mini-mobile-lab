# localdb

本地数据库模块：版本化迁移、单版本事务边界、耗时估计与前台/后台决策、
事务内回滚重跑 / 事务外幂等前滚修复的两级恢复。

- 设计与三个交付物（事务边界 / 耗时上界 / 恢复策略）：[`MIGRATION.md`](./MIGRATION.md)
- 引擎：`src/migrator.mjs`；耗时模型：`src/cost-model.mjs`；
  内存语义驱动：`src/mem-sqlite.mjs`；生产 SQLite 适配器：`src/sqlite-driver.mjs`；
  参考迁移链 v1→v4：`src/op-record-migrations.mjs`
- 真实 SQLite 标定证据：`bench/calibrate_cost.py` →
  `src/cost-calibration.json` / `bench/calibration-results.json`

```bash
npm test                                  # 仓库根目录跑全部 node:test（含 localdb 27 个新用例）
python3 localdb/bench/calibrate_cost.py   # 重新标定耗时系数（numpy + scipy）
node localdb/bench/e2e-real-sqlite.mjs     # 可选：真实 SQLite 端到端（需 better-sqlite3）
```

旧的 `src/localdb.mjs`（JSON 模拟 DB）及其测试保持不变。
