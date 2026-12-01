#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SQLite 迁移耗时标定脚本（标准库 + numpy/scipy NNLS 拟合）。

目的：为 localdb 的耗时模型
    T_ms = deviceScale * (F_kind + N * (a_kind + b_kind*W_bytes + c_kind*I))
拟合系数，并用**未参与拟合的留出组合**验证估计误差 <= 20%。

测量边界与生产迁移引擎一致：每个场景就是一个事务
    BEGIN; <迁移 DDL/DML>; COMMIT;
的墙钟时间（每个组合在全新库上跑 REPEATS 次，取中位数）。

误差契约（与 localdb/test/cost-model.test.mjs 一致）：
  - 材料性样本 max(measured, predicted) >= MATERIAL_MS：
    相对估计的误差 |m-p| / p <= 0.20（即「估计误差两成」）；
    此时耗时上界 T_upper = 1.2 * p 恰好覆盖高侧实测 m <= 1.2p；
  - 亚噪声样本（max(实测,预测) < MATERIAL_MS，多为元数据级加列/小表）：
    绝对误差 <= NOISE_ABS_MS（计时器与调度噪声底），不参与相对误差考核。

产物：
  localdb/src/cost-calibration.json     系数（供 cost-model.mjs 运行时读取）
  localdb/bench/calibration-results.json 原始测量、拟合、留出验证结果

用法：
  python3 localdb/bench/calibrate_cost.py
  CALIB_CPU=3 python3 ...   # 可选：把进程钉到某个 CPU 核降低调度噪声
"""
import json
import os
import platform
import sqlite3
import statistics
import sys
import tempfile
import time

import numpy as np
from scipy.optimize import nnls

HERE = os.path.dirname(os.path.abspath(__file__))
LOCALDB_DIR = os.path.dirname(HERE)
SRC_DIR = os.path.join(LOCALDB_DIR, "src")
RESULTS_PATH = os.path.join(HERE, "calibration-results.json")
CALIB_PATH = os.path.join(SRC_DIR, "cost-calibration.json")

MARGIN = 0.20
# 参考机是 WSL2 虚拟磁盘，提交时 WAL 回写/写回节流会造成秒级尖峰，
# 淹没模型结构误差。标定库放在内存文件系统（/dev/shm，tmpfs）上：
# 仍是真实的文件型 SQLite + WAL + 事务路径，只是存储在 RAM，
# 测到的是 SQLite 引擎处理成本（线性结构）；真机 CPU/闪存速度差异
# 由 deviceScale 探针在真实库上测一次后整体缩放。
TMP_BASE = os.environ.get("CALIB_TMPDIR") or (
    "/dev/shm" if os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK)
    else tempfile.gettempdir()
)
# 材料性考核只针对 max(实测,预测) >= MATERIAL_MS 的样本（该量级以上
# 计时器/调度噪声相对误差可忽略，且正是低端机放大到秒级决策区间的结构）；
# 更轻的样本只要求绝对误差 <= NOISE_ABS_MS（参考机噪声底）。
MATERIAL_MS = 15.0
NOISE_ABS_MS = 3.0
REPEATS = 11

# 与生产一致的 SQLite PRAGMA（现代移动端默认 WAL + NORMAL）。
PRAGMAS = ("PRAGMA journal_mode=WAL;", "PRAGMA synchronous=NORMAL;",
           "PRAGMA temp_store=MEMORY;", "PRAGMA busy_timeout=5000;")

# 标定网格对准题目的真实规划区间：操作记录几千条（N 到 1.5 万）、
# 典型行宽 120~1100 字节、索引 1~4 个。刻意不堆到十万行/2KB 宽——
# 那些二阶缓存/内存效应不属于 N×t_row(W,I) 线性模型的承诺区间。
WIDTHS = [64, 256, 1024]
# 拟合用 N 档位；留出验证用未参与拟合的 N（落在训练档位之间）。
TRAIN_N = [2000, 6000, 15000]
VALID_N = [4000, 12000]


def maybe_pin_cpu():
    cpu = os.environ.get("CALIB_CPU")
    if cpu is None or not hasattr(os, "sched_setaffinity"):
        return
    try:
        os.sched_setaffinity(0, {int(cpu)})
        print(f"pinned to CPU {cpu}")
    except (OSError, ValueError) as e:
        print(f"pin CPU skipped: {e}")


def connect(path):
    db = sqlite3.connect(path)
    for p in PRAGMAS:
        db.execute(p)
    return db


def build_base(db, n, pad):
    """建 op_record 基线表并灌入 n 条宽约 pad 字节的操作记录。"""
    db.execute("DROP TABLE IF EXISTS op_record")
    db.execute(
        "CREATE TABLE op_record ("
        "id INTEGER PRIMARY KEY,"
        "kind TEXT NOT NULL,"
        "title TEXT NOT NULL,"
        "detail TEXT,"
        "payload TEXT NOT NULL,"
        "created_at INTEGER NOT NULL)"
    )
    rows = [
        (i, f"kind_{i % 7}", f"title_{i}", "d" * 16, "x" * pad, 1_700_000_000 + i)
        for i in range(1, n + 1)
    ]
    db.executemany(
        "INSERT INTO op_record (id, kind, title, detail, payload, created_at) "
        "VALUES (?,?,?,?,?,?)",
        rows,
    )
    db.commit()


def avg_row_width(db):
    """实测平均行宽（字节近似：文本 LENGTH + 数值列按 8 字节 + 16 行头）。"""
    cur = db.execute(
        "SELECT AVG(COALESCE(LENGTH(kind),0) + COALESCE(LENGTH(title),0) "
        "+ COALESCE(LENGTH(detail),0) + COALESCE(LENGTH(payload),0) + 16) "
        "FROM op_record"
    )
    return round(cur.fetchone()[0], 1)


def fresh_db(n, pad):
    d = tempfile.mkdtemp(prefix="migcal_", dir=TMP_BASE)
    path = os.path.join(d, "cal.db")
    db = connect(path)
    build_base(db, n, pad)
    w = avg_row_width(db)
    return db, path, w


def measure_combo(key, i, n, pad, setup=None):
    """每个组合在 REPEATS 个全新库上各跑一次迁移事务，返回中位数耗时与 W。"""
    times = []
    w = None
    for _ in range(REPEATS):
        db, path, w = fresh_db(n, pad)
        if setup is not None:
            setup(db, n, pad)
        stmts = statements_for(key, i)
        db.execute("BEGIN")
        t0 = time.perf_counter()
        try:
            for sql in stmts:
                db.execute(sql)
            db.execute("COMMIT")
        except Exception:
            db.execute("ROLLBACK")
            db.close()
            raise
        times.append((time.perf_counter() - t0) * 1000.0)
        db.close()
        for suffix in ("", "-wal", "-shm"):
            p = path + suffix
            try:
                if os.path.exists(p):
                    os.remove(p)
            except OSError:
                pass
        try:
            os.rmdir(os.path.dirname(path))  # 删掉 mkdtemp 目录，避免 /dev/shm 堆积
        except OSError:
            pass
    return statistics.median(times), w


# ---- 各迁移 kind 的语句构造（与 localdb 参考迁移链一一对应）-------------

def setup_index_columns(db, n, pad):
    """create_index 场景的前置状态：v2/v3 已加好 actor/tags 列（不计入被测耗时）。"""
    db.execute("ALTER TABLE op_record ADD COLUMN actor TEXT")
    db.execute("ALTER TABLE op_record ADD COLUMN tags TEXT")
    db.commit()


def stmt_add_column():
    # v2 的一部分：加可空列（无非常量默认值 -> SQLite 仅改 schema，元数据级）
    return ["ALTER TABLE op_record ADD COLUMN actor TEXT"]


def stmt_create_index(i):
    cols = ["actor", "tags", "kind", "title"]
    return [
        f"CREATE INDEX idx_op_{cols[j]}_{j} ON op_record({cols[j]})"
        for j in range(i)
    ]


def stmt_backfill():
    # v3：加 tags 列并把每行回填为 '[]'（逐行写新行版本）
    return [
        "ALTER TABLE op_record ADD COLUMN tags TEXT",
        "UPDATE op_record SET tags = '[]'",
    ]


def stmt_rebuild(i):
    # v4：SQLite 表重建核心序列：建新表 -> 拷贝 -> 删旧 -> 改名 -> 重建索引
    idx_cols = [("idx_op_record_kind_created", "kind, created_at"),
                ("idx_op_record_actor", "actor"),
                ("idx_op_record_tags", "tags")]
    stmts = [
        "CREATE TABLE op_record_new ("
        "id INTEGER PRIMARY KEY,"
        "kind TEXT NOT NULL,"
        "title TEXT NOT NULL,"
        "detail TEXT,"
        "payload TEXT NOT NULL,"
        "created_at INTEGER NOT NULL,"
        "actor TEXT,"
        "tags TEXT NOT NULL DEFAULT '[]',"
        "checksum TEXT NOT NULL DEFAULT '')",
        "INSERT INTO op_record_new "
        "(id, kind, title, detail, payload, created_at, actor, tags, checksum) "
        "SELECT id, kind, title, detail, payload, created_at, NULL, '[]', '' "
        "FROM op_record",
        "DROP TABLE op_record",
        "ALTER TABLE op_record_new RENAME TO op_record",
    ]
    for name, cols in idx_cols[:i]:
        stmts.append(f"CREATE INDEX {name} ON op_record({cols})")
    return stmts


SCENARIOS = [
    # key, kind, I（写入/重建的索引数）, 测量前的库状态准备
    ("add_column", "instant_add", 0, lambda db, n, pad: None),
    ("create_index_1", "create_index", 1, setup_index_columns),
    ("create_index_2", "create_index", 2, setup_index_columns),
    ("create_index_4", "create_index", 4, setup_index_columns),
    ("backfill", "backfill", 0, lambda db, n, pad: None),
    ("rebuild_1", "rebuild", 1, lambda db, n, pad: None),
    ("rebuild_2", "rebuild", 2, lambda db, n, pad: None),
    ("rebuild_3", "rebuild", 3, lambda db, n, pad: None),
]


def statements_for(key, i):
    if key == "add_column":
        return stmt_add_column()
    if key.startswith("create_index"):
        return stmt_create_index(i)
    if key == "backfill":
        return stmt_backfill()
    if key.startswith("rebuild"):
        return stmt_rebuild(i)
    raise KeyError(key)


def fit_kind(samples):
    """拟合题设模型 T = F + N*(a + b*W + c*I)，系数全部非负（NNLS）。

    在缩放特征上做非负最小二乘以改善数值条件，再换算回 JS 公式单位：
      缩放模型 T = F + s1*(N/1e3) + s2*(N*W/1e6) + s3*(N*I/1e3)
      => a = s1/1e3, b = s2/1e6, c = s3/1e3
    非负约束避免噪声/杠杆点把斜率拟成负值而给出负耗时预测。
    """
    X = np.array([[1.0, n / 1000.0, n * w / 1_000_000.0, n * i / 1000.0]
                  for n, w, i, _y in samples], dtype=float)
    y = np.array([ms for *_x, ms in samples], dtype=float)
    coef, _residual = nnls(X, y)
    F, s1, s2, s3 = (float(v) for v in coef)
    return {
        "fixedMs": round(F, 4),
        "a": round(s1 / 1000.0, 8),
        "b": round(s2 / 1_000_000.0, 12),
        "c": round(s3 / 1000.0, 8),
    }


def predict(coeffs, n, w, i):
    return coeffs["fixedMs"] + n * (
        coeffs["a"] + coeffs["b"] * w + coeffs["c"] * i)


def contract_row(ms, pred):
    """最终契约：材料样本相对估计的误差 <= 20%（且 1.2*pred 覆盖实测高侧）；
    亚噪声样本只要求绝对误差 <= NOISE_ABS_MS。"""
    material = max(ms, pred) >= MATERIAL_MS
    rel = abs(ms - pred) / pred if pred > 0 else float("inf")
    abs_err = abs(ms - pred)
    within20 = (rel <= MARGIN) if material else (abs_err <= NOISE_ABS_MS)
    return material, round(rel, 4), round(abs_err, 3), within20


def main():
    maybe_pin_cpu()
    print(f"python {platform.python_version()}  numpy {np.__version__}  "
          f"sqlite {sqlite3.sqlite_version}")
    print(f"machine: {platform.platform()} {platform.machine()} "
          f"{platform.processor()}")

    train = []
    by_kind = {}
    for key, kind, i, setup in SCENARIOS:
        for n in TRAIN_N:
            for pad in WIDTHS:
                ms, w = measure_combo(key, i, n, pad, setup=setup)
                train.append(dict(key=key, kind=kind, N=n, W=w, I=i,
                                   ms=round(ms, 3)))
                by_kind.setdefault(kind, []).append((n, w, i, ms))
                print(f"TRAIN {key:16s} N={n:5d} W={w:7.1f} I={i} "
                      f"-> {ms:8.2f} ms")

    coeffs = {}
    for kind, samples in by_kind.items():
        if kind == "instant_add":
            f = statistics.mean(ms for *_rest, ms in samples)
            coeffs[kind] = {"fixedMs": round(f, 4), "a": 0.0, "b": 0.0, "c": 0.0}
        else:
            coeffs[kind] = fit_kind(samples)
        print(f"FIT  {kind:16s} {coeffs[kind]}")

    validation = []
    for key, kind, i, setup in SCENARIOS:
        cc = coeffs[kind]
        for n in VALID_N:
            for pad in (128, 512):  # 宽度插值档（W≈176 / 560，落在训练档之间）
                ms, w = measure_combo(key, i, n, pad, setup=setup)
                pred = predict(cc, n, w, i)
                material, rel_err, abs_err, ok = contract_row(ms, pred)
                upper = pred * (1 + MARGIN)
                validation.append({
                    "scenario": key, "kind": kind, "N": n, "W": w, "I": i,
                    "measuredMs": round(ms, 3),
                    "predictedMs": round(pred, 3),
                    "relErrorVsPred": rel_err,
                    "absErrorMs": abs_err,
                    "material": material,
                    "upperMs": round(upper, 3),
                    "withinContract": ok,
                    "coveredByUpper": ms <= upper * 1.0001,
                })
                tag = "MAT " if material else "noise"
                print(f"VALID {tag} {key:16s} N={n:5d} W={w:7.1f} I={i} "
                      f"meas={ms:8.2f} pred={pred:8.2f} rel={rel_err*100:5.1f}% "
                      f"{'OK' if ok else 'FAIL'}")

    mat = [v for v in validation if v["material"]]
    summary = {
        "margin": MARGIN,
        "metric": "|measured-predicted|/predicted",
        "materialMs": MATERIAL_MS,
        "noiseAbsMs": NOISE_ABS_MS,
        "tmpBase": TMP_BASE,
        "validationCount": len(validation),
        "materialCount": len(mat),
        "maxRelErrorMaterial": round(max((v["relErrorVsPred"] for v in mat), default=0), 4),
        "medianRelErrorMaterial": round(
            statistics.median([v["relErrorVsPred"] for v in mat]) if mat else 0, 4),
        "withinContractCount": sum(1 for v in validation if v["withinContract"]),
        "upperCoverageCount": sum(1 for v in validation if v["coveredByUpper"]),
        "allWithinContract": all(v["withinContract"] for v in validation),
        "allUpperCovered": all(v["coveredByUpper"] for v in validation),
    }
    print("SUMMARY", json.dumps(summary, ensure_ascii=False))

    probe_ms, probe_w = measure_combo(
        "create_index_1", 1, 4000, 512, setup=setup_index_columns)
    pc = coeffs["create_index"]
    probe_ref = predict(pc, 4000, probe_w, 1)

    calibration = {
        "schemaVersion": 2,
        "formula": "T_ms = deviceScale * (fixedMs + N * (a + b*W_bytes + c*I))",
        "margin": MARGIN,
        "foregroundBudgetMs": 1000,
        "contract": {"metric": "|measured-predicted|/predicted <= margin",
                      "margin": MARGIN, "materialMs": MATERIAL_MS,
                      "noiseAbsMs": NOISE_ABS_MS, "tmpBase": TMP_BASE},
        "referenceDevice": {
            "id": "wsl-ubuntu24.04-x86_64-ryzen9700x",
            "platform": platform.platform(),
            "machine": platform.machine(),
            "processor": platform.processor(),
            "python": platform.python_version(),
            "numpy": np.__version__,
            "sqlite": sqlite3.sqlite_version,
        },
        "pragmas": {"journal_mode": "WAL", "synchronous": "NORMAL",
                    "temp_store": "MEMORY"},
        "note": "系数在参考机上最小二乘拟合；真机用 probe 负载测一次得 "
                "deviceScale = probeMeasuredMs / probeReferenceMs，所有估计乘该 scale。",
        "probe": {"scenario": "create_index", "N": 4000, "W": probe_w, "I": 1,
                  "note": "真机上跑同负载（4000 行、约 560B 宽表、建 1 个索引）"
                          "测墙钟 ms，deviceScale = measured / referenceMs",
                  "referenceMs": round(probe_ref, 3),
                  "measuredOnReferenceMs": round(probe_ms, 3)},
        "kinds": coeffs,
    }

    os.makedirs(SRC_DIR, exist_ok=True)
    with open(CALIB_PATH, "w", encoding="utf-8") as f:
        json.dump(calibration, f, ensure_ascii=False, indent=2)
        f.write("\n")
    with open(RESULTS_PATH, "w", encoding="utf-8") as f:
        json.dump({"calibration": calibration, "train": train,
                   "validation": validation, "summary": summary},
                  f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"WROTE {CALIB_PATH}")
    print(f"WROTE {RESULTS_PATH}")

    if not summary["allWithinContract"]:
        print("WARNING: 留出验证未满足 20% 契约", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
