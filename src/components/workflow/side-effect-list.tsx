import { Badge } from "@/components/ui/badge";
import { RISK_COLOR, SIDE_EFFECT_KIND, type SideEffectItem } from "@/lib/workflow/publish-shared";

/** 版本里有副作用的操作，逐项一行；送审弹窗与审批详情共用 */
export function SideEffectList({ items }: { items: readonly SideEffectItem[] }) {
  return (
    <ul className="divide-y divide-line" data-side-effects={items.length}>
      {items.map((i) => (
        <li key={i.nodeId} className="py-2.5 first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="min-w-0 text-[14px] text-ink [overflow-wrap:anywhere]">{i.nodeName}</span>
            {i.risks.map((r) => (
              <Badge key={r} color={RISK_COLOR[r]}>
                <span className="font-mono">{r}</span>
              </Badge>
            ))}
          </div>
          <div className="mt-0.5 text-[13px] text-ink-2 [overflow-wrap:anywhere]">
            {SIDE_EFFECT_KIND[i.kind]} · <span className={i.kind === "action" || i.kind === "approval" || i.kind === "sql" ? undefined : "font-mono"}>{i.target}</span>
          </div>
          <div className="mt-0.5 text-[12.5px] text-ink-3">
            {i.handling}
            {i.inLoop && "；在循环内，可能执行多次"}
          </div>
        </li>
      ))}
    </ul>
  );
}
