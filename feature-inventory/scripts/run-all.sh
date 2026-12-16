#!/usr/bin/env bash
# 重跑整套静态盘点（不连数据库、不碰生产）。在仓库根目录或任意位置执行均可。
# 产出：feature-inventory/data/*.json|csv|md 与 feature-inventory/registry.md
# 对其他工作树做前后对比：FI_ROOT=<工作树> FI_DATA=<输出目录> bash run-all.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
node "$HERE/static-graph.mjs"
node "$HERE/inventory.mjs"
node "$HERE/git-churn.mjs"
node "$HERE/lists.mjs"
if [ -z "${FI_DATA:-}" ]; then node "$HERE/registry.mjs"; fi
