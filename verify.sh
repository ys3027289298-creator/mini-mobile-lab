#!/usr/bin/env bash
# 延迟深度链接归因任务的一键验证：
#   1) 全仓 node:test 自检（含 attribution 模块 56 个新测试，全仓 344 个）
#   2) 归因基准：三种子确定性测算 + 17 项硬自检，重写 artifacts/attribution-results.json
#   3) 产物重放一致性：基准再跑一次，JSON 必须字节相同（同一批事件重放结果不变）
# 任一步失败立即退出非 0。零外部依赖，仅需 Node 18+。
set -euo pipefail
cd "$(dirname "$0")"

echo "==> [1/3] 全量单元测试 (node --test)"
node --test

echo
echo "==> [2/3] 归因基准与硬自检"
node attribution/bench/run-attribution-bench.mjs

echo
echo "==> [3/3] 产物确定性重放（两次运行 JSON 字节一致）"
TMP_COPY="$(mktemp)"
trap 'rm -f "$TMP_COPY"' EXIT
cp artifacts/attribution-results.json "$TMP_COPY"
node attribution/bench/run-attribution-bench.mjs >/dev/null
if ! diff -u "$TMP_COPY" artifacts/attribution-results.json; then
  echo "verify.sh: artifacts/attribution-results.json 两次运行不一致（确定性被破坏）"
  exit 1
fi
echo "verify.sh: 两次基准产物字节一致"

echo
echo "verify.sh: 全部通过"
