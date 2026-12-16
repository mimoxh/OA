#!/usr/bin/env bash
# 核心流程验收：在一棵工作树上用 verify-oa 起隔离实例，跑 5 个自带 journey + 本目录的只读冒烟 journey，最后清理。
# 用法：acceptance.sh <工作树> <标签> <slot> <结果 jsonl>
# 每个 journey 一行 JSON：标签、journey、status、error、facts、证据目录。
set -uo pipefail
WT="$1"; LABEL="$2"; SLOT="$3"; OUT="$4"
HERE="$(cd "$(dirname "$0")" && pwd)"
V="node .agents/skills/verify-oa/scripts/oa-verify.mjs"
cd "$WT"
launch=$($V launch --slot "$SLOT" 2>/dev/null)
echo "$launch" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s||"{}");console.error("launch",j.status,j.baseUrl||"",j.error||"")})'
for j in login-workbench im-send-message oa-approval pms-create-task docs-collab-page "$HERE/journeys/pms-create-task-direct.mjs" "$HERE/journeys/simplify-smoke.mjs"; do
  $V drive "$j" --slot "$SLOT" 2>/dev/null | LABEL="$LABEL" WT="$WT" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let j;try{j=JSON.parse(s)}catch{j={status:"no-json",error:s.slice(0,300)}};const o={label:process.env.LABEL,uptime:require("os").loadavg().map(x=>x.toFixed(1)).join(" "),journey:j.journey,status:j.status,error:(j.error||"").slice(0,400),facts:j.facts||{},evidence:j.evidence?require("path").resolve(process.env.WT,j.evidence):null};console.log(JSON.stringify(o))})' >> "$OUT"
done
$V cleanup --slot "$SLOT" >/dev/null 2>&1 || echo "cleanup warning for slot $SLOT" >&2
