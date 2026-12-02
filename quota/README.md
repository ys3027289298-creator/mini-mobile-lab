# quota

存储配额与消息历史清理。`node --test` 跑自检；`node quota/bench/retention-report.mjs` 跑定量核验并生成 `artifacts/retention-report.md`。

## src/quota.mjs：分类配额（原有 API，行为不变）

`createQuota({ totalBytes, reserve = 0.1 })` 按类别记账、判断写入、超额回收：

- `canWrite(category, bytes)` / `write(category, bytes)`：分类上限（`setCap`）与全局可用（扣除 `reserve` 预留）双重判断，失败返回 `{ ok:false, reason:'category_full'|'global_full' }`。
- `release(category, bytes)`：释放，不返回负数。
- `reclaim(bytes, { keepTop = 1 })`：从占用最大的分类开始整类回收，直到腾出目标空间；返回 `{ freed, cleared, enough }`。
- `stats`：`{ total, reserved, usable, used }`。

## src/retention.mjs：消息历史保留与清理（本次反馈的实现）

针对「消息记录只留最近几天、更早打开空白」的完整修复，导出：

- `deviceCapBytes({ availableBytes, ratio = 0.1, floorBytes, ceilingBytes })`
  结论一：容量上限按设备**可用空间**的比例设定，`cap = floor(available × ratio)`，不再用固定字节值。
- `messageFootprint(records)` / `recordFootprint(record)` / `withCalibratedCaliber(records, { indexRatio = 0.3 })`
  结论二：已用容量按全口径求和——`bodyBytes` 正文、`attachmentBytes` 附件、`indexBytes` 索引、`tempBytes` 临时文件、`metaBytes` 元数据。索引约占内容三成时，叠加修正系数 `caliberMultiplier({ basis:'additive' }) = 1.30`（按占总量理解为 `1/0.7 ≈ 1.4286`，两口径相差约 10%）。
- `retentionDaysForFrequency(viewsPerWeek)` 与 `RETENTION_LADDER`：按历史查看频率（次/周）定保留天数，14+→90、7+→60、3+→30、1+→14、0+→7 天；也可在策略里直接传 `retentionDays`。
- `planRetention(records, policy)`：纯函数确定性清理计划。两阶段——超窗记录全部 `reason:'expired'`；窗口内全口径仍超 `capBytes` 时，按全序比较器做类型权重驱逐（`DEFAULT_TYPE_WEIGHTS`：text 1.0 > voice 0.8 > file 0.6 > other 0.5 > image 0.35 > video 0.2；同权重更旧先删、同年龄更大先删、id 字典序兜底），受害者 `reason:'capacity_weighted'`。返回 `{ keepIds, delete:[{id,reason,bytes,...}], retainedBytes, deletedBytes, fingerprint, ... }`。同一份数据与策略调用任意次、打乱输入顺序，`keepIds` 与 `fingerprint` 完全一致。
- `createMessageStore({ records, attachments, io })` + `executeCleanup(store, plan, { crashAt })`：
  结论三的原子方案。每条三阶段推进：`markCleaning`（置 `cleaning=true / state='cleaning'` 标记位，先落盘）→ `io.deleteAttachment`（删附件）→ `finalizeCleaned`（删正文、写 `state:'cleaned'` 轻量墓碑、清标记）。`crashAt(phase,id)` 可在阶段后注入杀进程。
- `recoverCleanup(store)` / `store.recover()`：重启后扫描所有 `cleaning` 标记，幂等地删净附件并转成墓碑，清掉半成品。
- `viewStateFor(record, { attachmentPresent })`：读取路径状态——`cleaned` → 「该消息已清理」占位（不再空白）；`cleaning` → 清理中；active 但附件缺失 → `attachment_missing` 缺陷态；正常 → `ready`。
- `cleanupMessages(records, policy, opts)`：规划 + 建存储 + 执行的一条龙。

## src/storage-modes.mjs：两种存储架构对照

- `evaluateStorageModes({ history, viewEvents, now, windowDays = 30, availableBytes, capRatio })`：对「全部存本地数据库」（A）和「本地只存最近一段、更早服务端拉取」（B）各算一次本地全口径占用与历史查看离线可用率。
- `rankStorageModes(evaluation)`：固定排序规则——比例上限硬约束优先；都装得下按离线率降序、占用升序；都超容按超容倍数升序。返回 `{ ranked, chosen, rule }`。
- `formatBytes(bytes)`：可读字节数。

## bench 与产物

- `quota/bench/retention-report.mjs`：固定种子生成 4666 条/180 天语料与 2000 次查看，算出三个结论的数值、三档设备上两种架构的占用/离线率与选型，并内建确定性与崩溃恢复自测；通过则退出码 0。
- `quota/bench/retention-results.json`：上述全部数字的机器可读结果。
- `artifacts/retention-report.md`：面向评审的定量报告（三个结论、策略、架构对照与复现命令）。

## 测试

- `quota/test/quota.test.mjs`：原有分类配额 10 条。
- `quota/test/retention.test.mjs`：比例上限、全口径、频率阶梯、时间/权重规划、确定性、标记位原子清理、崩溃恢复、两次清理同集合。
- `quota/test/storage-modes.test.mjs`：离线率、双架构计量、排序规则与设备档位选择。
