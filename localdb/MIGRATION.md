# localdb：SQLite 版本迁移、事务边界、耗时估计与前滚恢复

面向「App 用 SQLite 存操作记录，升级加字段/改表结构，老用户库要迁移」的场景。
本文给出三个可直接落地的交付物：

1. **一个事务边界**：每个迁移版本一个事务，DDL + 数据 + 版本号 + 迁移台账同生共死；
2. **一个耗时上界**：`T_hat = deviceScale · (F + N·(a + b·W + c·I))`，
   `T_upper = 1.2 · T_hat`，系数由真实 SQLite 标定、留出验证误差 ≤ 20%；
3. **一个恢复策略**：启动时按「失败点是否在事务内」分两路——
   事务内失败原子回滚后**同版本重跑（redo）**；事务外/旧版半成品走
   **幂等前滚修复（repair）→ 校验 → 推进版本**，绝不回退旧代码。

自检：`npm test`（仓库根目录）共 246 个用例全部通过，其中 localdb 新增 27 个；
另有真实 SQLite（better-sqlite3 11 / SQLite 3.49）端到端验证 25 项全部通过
（脚本见 `bench/e2e-real-sqlite.mjs`，需可选安装 better-sqlite3）。

---

## 1. 模块地图

| 文件 | 职责 |
| --- | --- |
| `src/cost-model.mjs` | 耗时模型、标定系数加载、上界、前台/后台决策、真机 deviceScale 探针 |
| `src/cost-calibration.json` | 真实 SQLite 标定出的系数（bench 生成，测试读取并校验） |
| `src/migrator.mjs` | 迁移引擎：版本排序、计划扫描、事务边界、journal、分类与两路恢复 |
| `src/mem-sqlite.mjs` | 内存 SQLite 语义驱动（事务快照回滚 + 关系操作），零依赖自检用 |
| `src/sqlite-driver.mjs` | 生产适配器：接 better-sqlite3 / `node:sqlite` 的同步句柄 |
| `src/op-record-migrations.mjs` | 参考迁移链 v1→v4（操作记录表：建表→加 actor+索引→tags 回填→表重建+索引） |
| `bench/calibrate_cost.py` | 真实 SQLite 耗时标定 + 留出验证（生成上面的 JSON 与结果 JSON） |
| `bench/calibration-results.json` | 标定原始测量、拟合系数、32 个留出点的误差证据 |
| `bench/e2e-real-sqlite.mjs` | 可选的真实 SQLite 端到端验证（需 better-sqlite3） |
| `test/*.test.mjs` | 引擎/模型/适配器的 node:test 用例 |

旧的 `src/localdb.mjs`（JSON 模拟 DB 与基础 upsert/事务）保持不变，其 12 个
既有测试继续通过；新引擎是 SQLite 生产路径，driver 接口与它的 `begin/commit`
思路一致但边界更严格。

---

## 2. 版本顺序：跨越多级，中间版本一个不落

迁移描述符带正整数 `version`，注册时校验唯一；引擎按版本升序处理：

```js
const plan = migrator.buildPlan(4); // 扫描当前 PRAGMA user_version，产出步骤
// 老用户停在 v1：steps = [v2 apply, v3 apply, v4 apply]
// 全新库：steps = [v1, v2, v3, v4]
migrator.migrate(4);
```

`buildPlan` 对每个 `version ≤ target` 的迁移：先用 `verify`/`expect` 指纹判断
目标状态是否已达成；已达成且版本号到位则跳过，否则分类为
`apply | redo-in-tx | repair-forward`（见第 5 节）。用户从任意旧版本跨越多级
升级时，所有 `current < v ≤ target` 的脚本按序各执行一次——链上 v2/v3/v4
不会因为「直接升到最新包」而被跳过。

---

## 3. 交付物一：事务边界（一个版本 = 一个事务）

### 3.1 边界定义

**事务边界划在「单个迁移版本」上**，而不是整条升级、也不是单条 SQL：

```
# 事务外（autocommit）：先写意图标记，崩溃后可在 journal 里看到 v 曾被尝试
UPSERT _migration_journal(version=v, status='attempting', attempt+1)

# 事务内（SQLite 中 DDL 与 DML 一样可事务化）：
BEGIN IMMEDIATE;
    <migration.up(ctx)>        -- 本版本全部 CREATE/ALTER/INDEX/回填/表重建
    PRAGMA user_version = v;   -- 版本号与结构变更在同一事务里原子提交
    UPSERT _migration_journal(version=v, status='applied');
COMMIT;
# 任何一步抛错 / 进程被杀 / 连接断开 -> SQLite 回滚整个事务：
#   所有 DDL、数据修改、user_version、journal 状态全部回到事务前
```

引擎在 `migrator.mjs` 的 `executeStep` 中统一包裹，迁移脚本本身不需要写
BEGIN/COMMIT；生产适配器 `sqlite-driver.mjs` 发出 `BEGIN IMMEDIATE`
（立即拿写锁，避免多连接 deferred 升级死锁），失败时 `ROLLBACK`。

### 3.2 为什么这样能消灭坑一

坑一的坏法是「版本号已经改了但表没建完」——旧脚本把 `PRAGMA user_version`
放在迁移之外、且 DDL 逐条 autocommit，中途崩溃后版本号前进、结构半成品，
下次启动引擎以为 v 已应用而跳过。把**版本号推进放进同一个事务**后：

- 事务内崩溃：SQLite 原子回滚，`user_version` 仍是 `v-1`，v 的对象一个都
  不存在（`mem-sqlite` 用快照实现了同样的语义，测试
  「Case A：事务内失败 -> 整体回滚…」在内存驱动上断言了列/索引/版本号全部
  回滚；`bench/e2e-real-sqlite.mjs` 在真实 SQLite 3.49 上用
  `ALTER ADD COLUMN + CREATE INDEX + throw` 验证了同样的回滚）；
- 提交成功：结构、数据、版本号、journal 同时可见，不存在中间态。

> 注意：SQLite 里 `VACUUM` 等极少数语句不能在事务内执行；这类收尾不要放进
> 版本事务（本方案的迁移链不使用它们；需要时在提交后幂等执行，失败由下轮
> 的 repair/重跑兜底）。

### 3.3 journal 表

`_migration_journal(version PRIMARY KEY, name, status, attempt, updated_at)`
记录 `attempting → applied`（提交后复验失败会写 `verify-failed`）。
`attempting` 标记写在事务外，是 Case A/B 分类的旁证；它本身即使残留也无害
（分类以实际 schema 探测为准）。

---

## 4. 交付物二：耗时模型与耗时上界（误差 ≤ 20%）

### 4.1 公式（题目给定的「记录数 × 单条耗时」）

操作记录迁移的耗时主要由**触碰的行数 N、平均行宽 W（字节）、本次写入/重建
的索引数 I** 决定。按迁移操作类型 `kind` 分别标定：

```
t_row(W, I) = a_kind + b_kind·W + c_kind·I          （毫秒/行，参考机）
T_hat       = deviceScale · ( F_kind + N · t_row(W, I) )
T_upper     = T_hat · (1 + margin)，margin = 0.20   # 一个耗时上界
```

`kind` 覆盖链上的四类真实操作：`instant_add`（可空加列，SQLite 仅改 schema，
O(1)）、`create_index`（扫表建索引）、`backfill`（逐行 UPDATE 回填，写放大
随表宽）、`rebuild`（SQLite 表重建：建新表→拷贝→删旧→改名→重建索引）。
一个版本含多个驱动项时 `cost` 写成数组求和（如 v2 = 加列 + 建索引）。

### 4.2 标定系数（本机真实 SQLite 3.45，tmpfs 库，钉单核，中位数）

由 `bench/calibrate_cost.py` 用 NNLS 拟合，写入
`src/cost-calibration.json`（可随包发布，App 直接读取）：

| kind | F (ms) | a (ms/行) | b (ms/行·字节) | c (ms/行·索引) |
| --- | ---: | ---: | ---: | ---: |
| instant_add | 0.174 | 0 | 0 | 0 |
| create_index | 0 | 0 | 5.56e-7 | 1.92e-4 |
| backfill | 0 | 4.93e-5 | 1.75e-6 | 0 |
| rebuild | 0 | 0 | 5.35e-6 | 2.69e-4 |

> rebuild 的 c 在 I=1..3 的重建索引集上拟合；参考链 v4 重建 4 个索引时按
> 线性 I 外推一格，属模型承诺区间内的小幅外推。新增迁移类型应在
> `calibrate_cost.py` 里加对应场景重新标定，而不是无限套用。

标定网格：训练 8 个场景 × N{2k,6k,15k} × 行宽{≈110,302,1070B}，
每格 11 次全新库事务取中位数；**留出验证** 32 个未参与拟合的组合
（N{4k,12k} × 宽{≈176,560B}）。契约与结果（`bench/calibration-results.json`）：

- 材料样本（`max(实测,预测) ≥ 15ms`，共 8 个）：`|实测−预测|/预测 ≤ 20%`
  全部满足，**最大误差 18.5%，中位数 10.5%**；
- 亚噪声样本（参考机上 < 15ms 的元数据/小负载）：绝对误差 ≤ 3ms 全部满足
  （这些在低端机经 deviceScale 放大后才进入秒级区间，相对误差随之变小）；
- `npm test` 中的 `JS 模型对真实 SQLite 留出测量点的估计误差 ≤ 20%` 用例
  用 JS 实现**重新计算**全部 32 点并断言，不是直接相信 Python 写出的预测值。

标定方法论上的两个坑（脚本里已处理，复跑时请注意）：

1. **不要在 WSL2 虚拟磁盘上标定**：提交时 WAL 回写/写回节流会造成秒级尖峰，
   让线性拟合失真。脚本默认把标定库建在 `/dev/shm`（tmpfs），仍是真实的
   文件型 SQLite + WAL + 事务路径，测到的是引擎处理成本；
2. **真机速度差异用一次探针吸收**：参考机是 Ryzen 9700X + RAM，低端机是
   弱核 + eMMC/UFS。App 首启时在真机上跑固定探针负载（4000 行、≈560B 宽、
   建 1 个索引，SQL 见 JSON `probe`），测得 `probeMs` 后：

   ```js
   const deviceScale = deviceScaleFromProbe(probeMs); // = probeMs / probe.referenceMs
   const { decision } = migrator.assess({ target: 4, tableStats, deviceScale });
   ```

   之后所有版本估计乘同一 scale。探针本身在低端机上通常几十~一百多 ms，
   可接受。

### 4.3 从乘积决定前台还是后台

决策只比较「耗时上界」与前台预算（默认 `FOREGROUND_BUDGET_MS = 1000`，
可配）：

```js
const { mode, estimateMs, upperMs, reason } = planExecution(costs, tableStats, { deviceScale });
// upperMs <= 1000 -> 'foreground'：启动闪屏内同步跑完
// upperMs >  1000 -> 'background'：丢后台线程/Worker + 确定性进度条
```

用题目场景算一笔账（N=5000、W≈560B、v2/v3/v4 链，系数如上）：
参考机 `T_hat ≈ 28ms`、`T_upper ≈ 34ms`（与 better-sqlite3 端到端实测
整链 52ms 同量级；差异来自适配器 JS 谓词回填的逐行 UPDATE，生产 SQL 路径是
单条 `UPDATE ... WHERE`）。低端机若探针给出 `deviceScale ≈ 60~100`：

| deviceScale | T_hat | T_upper | 决策 |
| ---: | ---: | ---: | --- |
| 1（参考机） | 28ms | 34ms | 前台 |
| 20 | 565ms | 678ms | 前台（预算内） |
| 30 | 847ms | 1016ms | 后台（上界越线） |
| 60 | 1.7s | 2.0s | 后台 + 进度 |
| 100 | 2.8s | 3.4s | 后台（即题目说的「几千条好几秒」） |

`migrator.assess` 同时产出每个版本的估计与 `onProgress` 事件
（`plan/start/progress/done/failed`），后台执行时按版本和迁移内
`report(pct, message)` 刷进度；引擎本体是同步函数，平台接线把它放进
Android 后台线程 / iOS 后台队列 / Web Worker 即可（不要在主线程直接调）。

> 表统计 `tableStats` 来自一次便宜的探针查询：
> `SELECT COUNT(*), AVG(LENGTH(文本列...)+数值列字节) FROM op_record`；
> 也可用 `estimateRowWidth(columns, avgLengths)` 由 schema 粗估。

---

## 5. 交付物三：恢复策略（只前滚，不回退）

旧版本 App 代码已不在安装包里，把库退回旧 schema 没有代码能读——所以恢复
只有一个方向：**把库收敛到当前包期望的目标版本**。分类器
（`classifyStep`，纯函数且有单测）在启动扫描时对第一个未通过 `verify` 的
版本 v 判定：

| 失败点位置 | 现场特征（探测 + journal） | 分类 | 恢复动作 |
| --- | --- | --- | --- |
| **事务内**（新框架路径，含迁移函数抛错/进程被杀） | 事务已原子回滚：`user_version < v`，v 的对象/数据**无任何残留**；journal 可能留 `attempting` | `redo-in-tx`（首次则 `apply`，执行同一条 `up`） | 在新事务里**重跑 v 的完整 `up`**，版本号+journal 同事务提交，提交后复验 |
| **事务外**（旧版无事务迁移的半成品、提交后收尾失败、不可事务步骤、版本号已被旧脚本推进但校验不过） | 存在 v 的**特有残留**（半成品表/列/索引/部分回填），或 `user_version ≥ v` 但 `verify` 失败 | `repair-forward` | 调用该版本**幂等的 `repair(ctx)`** 收敛到目标形态，再在事务内推进版本与 journal，`verify` 通过后继续后续版本 |

关键实现细节：

- **残留探测必须只认本版本新增的产物**。参考链 v4 的 `trace` 只探测
  `checksum` 列与 `idx_op_record_kind_created/idx_op_record_tags` 两个新索引；
  它重建时会保留的 `idx_op_created_at`（v1）、`idx_op_actor`（v2）是继承
  对象，若把它们算成 v4 残留，正常升级路径会被误判成 repair（这个坑在测试
  中被实际抓到并修正）。描述符未提供 `trace` 时回退用 `expect` 指纹。
- **repair 必须幂等**：`CREATE TABLE IF NOT EXISTS`、
  `ADD COLUMN` 前查 `PRAGMA table_info`、`CREATE INDEX IF NOT EXISTS`、
  回填只写 `WHERE col IS NULL`。参考链四个版本都带 `repair`，v3 repair 只
  补 NULL 行、v4 repair 在缺 `checksum` 时走完整表重建、否则补索引+补回填。
- **没有 repair 的半成品**：引擎抛 `RecoveryRequiredError`（`code:
  RECOVERY_REQUIRED`），不会去跑非幂等的 `up` 把半成品搞得更糟；App 进入
  安全模式：保留现场、上报 crash 模块、引导用户导出/备份数据。
- **迁移前文件备份（数据抢救，不是回退目标）**：在开始升级前用 SQLite
  Backup API 或 `VACUUM INTO '<db>.pre-v<target>.bak'` 复制一份库文件；
  它的用途是 repair 反复失败时做行级数据导出/抢救，而不是把库恢复成旧
  schema（旧包代码不在，恢复了也无法被新 App 打开）。验证通过后可保留
  最近一份备份若干天再清理。
- 每次启动都跑 `buildPlan`：上一次停在半路的库，下次启动自动按上表收敛；
  已完全到达目标版本时计划为空，`migrate` 是 no-op（有测试覆盖重复升级）。

真实 SQLite 端到端验证（`bench/e2e-real-sqlite.mjs`，25 项全过）覆盖了：
v1+5000 行重开后连跑 v2/v3/v4 数据无损；事务内 `ADD COLUMN+CREATE INDEX`
后抛错，真实 SQLite 回滚列/索引/版本号，重开后 v3 被分类 `redo-in-tx` 成功；
手工构造旧版坏库（`user_version=3`、tags 列在但 2000 行只回填 500），
启动后 v3 `repair-forward` 回填、v4 重建、最终全部不变量成立且重复升级
no-op。

---

## 6. 生产接入

```js
import Database from 'better-sqlite3';           // 或 node:sqlite 的 DatabaseSync
import { createSqliteDriver } from './localdb/src/sqlite-driver.mjs';
import { createMigrator } from './localdb/src/migrator.mjs';
import { opRecordMigrations } from './localdb/src/op-record-migrations.mjs';
import { deviceScaleFromProbe } from './localdb/src/cost-model.mjs';

const db = new Database(path);
db.pragma('journal_mode = WAL');
const driver = createSqliteDriver(db);
const migrator = createMigrator({ driver, migrations: opRecordMigrations, onProgress: ui });

// 1) 便宜统计 + 探针得 deviceScale（探针结果可缓存到本机偏好，换设备/清数据后重测）
const stats = { op_record: { rowCount: count, avgRowBytes: width } };
const { decision } = migrator.assess({ target: 4, tableStats: stats, deviceScale });

// 2) 按决策选择线程：background 时把 migrator 调用放进 Worker/后台线程，
//    进度事件经桥接回主线程刷新进度条；foreground 时在启动页同步执行。
const result = migrator.migrate(4);   // 同步；内部已按版本包事务、自动恢复
```

写新迁移的建议：

- 优先用 `ctx.exec(sql)` 写**原生 SQL 脚本**（适配器暴露 `exec`），大表回填用
  单条 `UPDATE ... WHERE` / 批量 `INSERT ... SELECT`，不要把全表捞到 JS；
  引擎仍会把整个 `up` 包在一个版本事务里。
- 每个迁移同时提供 `expect`/`verify`（目标指纹）与 `repair`（幂等收敛），
  并在 `cost` 里声明 `kind/table/indexes`（必要时给 `widthBytes/rows`），
  耗时估计才能覆盖它。
- 版本号只增不复用；一个版本一个事务；不要在迁移里做网络/UI 等非数据库动作。

运行自检与标定：

```bash
npm test                                   # 全部 246 个 node:test 用例
python3 localdb/bench/calibrate_cost.py     # 重新标定（写 src/cost-calibration.json）
CALIB_CPU=15 python3 localdb/bench/calibrate_cost.py
node localdb/bench/e2e-real-sqlite.mjs      # 可选：需在某处 npm i better-sqlite3
```

## 7. 边界与取舍

- 模型是**规划用估计**（用于前台/后台分流与进度预期），不是精确计时；20%
  承诺由「真实 SQLite 标定 + 留出验证 + 真机探针 scale + 1.2 上界」共同支撑，
  系数应随表结构/操作类型增加而扩展 kind，而不是硬套所有迁移。
- 事务边界以「版本」为单位：单版本内即使有分批回填也在同一事务（SQLite 对
  几万~几十万行的单事务完全胜任，配合 WAL）；需要流式进度时用
  `report(pct)` 回调，不需要为进度拆事务（拆了会牺牲原子性）。
- 恢复策略只前滚；备份用于数据抢救而非版本回退；repair 失败进安全模式并
  上报，不做静默丢数据。
