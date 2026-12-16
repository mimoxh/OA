#!/usr/bin/env bash
# 在指定工作树里做一次干净的 next build，记录墙钟时间、构建前后负载、产物体积，追加一行 JSON 到结果文件。
# 计时受同机其他进程影响：每次都记 uptime 负载；对比时改造前后交替成对测、每组至少 3 次取中位数。
# 用法：measure-build.sh <工作树> <标签> <结果 jsonl>
set -euo pipefail
WT="$1"; LABEL="$2"; OUT="$3"
cd "$WT"
SHA=$(git rev-parse --short HEAD)
LOAD_BEFORE=$(uptime | sed -E 's/.*load averages?: //')
rm -rf .next
START=$(date +%s)
if NEXT_TELEMETRY_DISABLED=1 pnpm exec next build > "/tmp/fi-build-$LABEL.log" 2>&1; then OK=true; else OK=false; fi
END=$(date +%s)
LOAD_AFTER=$(uptime | sed -E 's/.*load averages?: //')
kb() { [ -e "$1" ] && du -sk "$1" | cut -f1 || echo 0; }
JS_BYTES=$(find .next/static -name '*.js' -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
JS_GZ=$(find .next/static -name '*.js' -type f -exec cat {} + 2>/dev/null | gzip -c | wc -c | tr -d ' ')
CSS_BYTES=$(find .next/static -name '*.css' -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
SERVER_JS=$(find .next/server -name '*.js' -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
ROUTES=$(node -e 'try{const m=require("./.next/app-path-routes-manifest.json");console.log(Object.keys(m).length)}catch{console.log(0)}')
printf '{"label":"%s","sha":"%s","ok":%s,"seconds":%d,"loadBefore":"%s","loadAfter":"%s","nextKB":%s,"staticKB":%s,"serverKB":%s,"clientJsBytes":%s,"clientJsGzipBytes":%s,"cssBytes":%s,"serverJsBytes":%s,"appRoutes":%s,"at":"%s"}\n' \
  "$LABEL" "$SHA" "$OK" $((END-START)) "$LOAD_BEFORE" "$LOAD_AFTER" "$(kb .next)" "$(kb .next/static)" "$(kb .next/server)" "$JS_BYTES" "$JS_GZ" "$CSS_BYTES" "$SERVER_JS" "$ROUTES" "$(date -u +%FT%TZ)" | tee -a "$OUT"
