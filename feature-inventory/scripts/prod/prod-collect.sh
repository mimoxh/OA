#!/usr/bin/env bash
# OA 生产实例只读使用证据采集（在 NAS 宿主机上由有权限的人运行）。
# 只读：不写数据库、不改容器、不重启服务；输出全部写到 $OUT（默认 /tmp/oa-usage-<时间>）。
#   1. 数据库：每表行数、时间列最早/最晚、近 7/30/90 天新增、应用开关、审计按动作/实体（prod-usage.cjs，better-sqlite3 只读打开）
#   2. 容器：镜像、启动时间、重启次数、近 30 天日志的级别/错误签名聚合（应用本身不记录访问日志，这里只能拿到错误与启动日志）
#   3. 数据卷：附件 / 上传 / 移动包目录的文件数、体积、最近修改时间
# 用法：bash prod-collect.sh [容器名=oa-suite] [部署目录=/vol4/1000/docker/oa]
# 把 $OUT 目录打包带回开发机后：node feature-inventory/scripts/usage-import.mjs <OUT>/usage-raw.json
set -euo pipefail
CONTAINER="${1:-oa-suite}"
DEPLOY_DIR="${2:-/vol4/1000/docker/oa}"
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${OUT:-/tmp/oa-usage-$(date +%Y%m%d-%H%M%S)}"
mkdir -p "$OUT"
echo "输出目录：$OUT"

# ---- 1. 数据库（优先容器内只读打开，退回宿主机 sqlite3 -readonly）----
if docker exec "$CONTAINER" true 2>/dev/null; then
  docker exec -i "$CONTAINER" node - < "$HERE/prod-usage.cjs" > "$OUT/usage-raw.json"
elif command -v sqlite3 >/dev/null 2>&1; then
  DB="$DEPLOY_DIR/nas-data/db/oa.db"
  echo "容器不可用，改用 sqlite3 -readonly $DB（只有行数）"
  {
    echo '{"collectedAt":"'"$(date -u +%FT%TZ)"'","db":"'"$DB"'","tables":{'
    first=1
    for t in $(sqlite3 -readonly "$DB" "select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '_prisma%' order by name"); do
      n=$(sqlite3 -readonly "$DB" "select count(*) from \"$t\"")
      [ $first -eq 1 ] || echo ','
      first=0
      printf '"%s":{"rows":%s,"time":{}}' "$t" "$n"
    done
    echo '},"extras":{}}'
  } > "$OUT/usage-raw.json"
else
  echo "既没有可用容器也没有 sqlite3，跳过数据库采集" | tee "$OUT/usage-raw.SKIPPED"
fi

# ---- 2. 容器状态与日志聚合 ----
if docker inspect "$CONTAINER" >/dev/null 2>&1; then
  docker inspect --format '{{.Config.Image}} started={{.State.StartedAt}} restarts={{.RestartCount}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER" > "$OUT/container.txt"
  docker logs --since 720h "$CONTAINER" > "$OUT/.logs.tmp" 2>&1 || true
  {
    echo "== 行数"; wc -l < "$OUT/.logs.tmp"
    echo "== 按天行数"; grep -oE '^\[oa [0-9]{4}-[0-9]{2}-[0-9]{2}|^[0-9]{4}-[0-9]{2}-[0-9]{2}' "$OUT/.logs.tmp" | grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' | sort | uniq -c || true
    echo "== 级别"; grep -oiE '\b(error|warn|warning|fatal|unhandled|ECONNRESET|SQLITE_[A-Z]+)\b' "$OUT/.logs.tmp" | tr 'a-z' 'A-Z' | sort | uniq -c | sort -rn || true
    echo "== 错误签名 Top 40（数字与 id 已归一）"
    grep -iE 'error|fail|unhandled|exception' "$OUT/.logs.tmp" | sed -E 's/[0-9a-f]{8,}/<id>/g; s/[0-9]+/<n>/g' | cut -c1-200 | sort | uniq -c | sort -rn | head -40 || true
    echo "== 提到的 API 前缀（如果日志里有路径）"
    grep -oE '/api/[a-z-]+(/[a-z-]+)?' "$OUT/.logs.tmp" | sort | uniq -c | sort -rn | head -60 || true
  } > "$OUT/logs-summary.txt"
  rm -f "$OUT/.logs.tmp"
fi

# ---- 3. 数据卷体积与最近修改 ----
{
  for d in db attachments uploads mobile; do
    p="$DEPLOY_DIR/nas-data/$d"
    [ -d "$p" ] || { echo "$d: 不存在"; continue; }
    files=$(find "$p" -type f | wc -l)
    size=$(du -sh "$p" | cut -f1)
    newest=$(find "$p" -type f -printf '%TY-%Tm-%Td %TH:%TM\n' 2>/dev/null | sort | tail -1)
    echo "$d: files=$files size=$size newest=$newest"
  done
  [ -d "$DEPLOY_DIR/nas-data/attachments/docs-files" ] && echo "docs-files: $(find "$DEPLOY_DIR/nas-data/attachments/docs-files" -type f | wc -l) 个原始上传文件"
} > "$OUT/volumes.txt"

echo "完成。请把 $OUT 整个目录带回开发机。"
ls -la "$OUT"
