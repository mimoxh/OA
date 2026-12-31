import { REVIEW_KIND, type ReviewItem } from "@/lib/workflow/publish-shared";

/** 要逐字看的内容：脚本与 SQL 全文、等待规则、锁定的子流程；送审弹窗与审批详情共用。代码不截短，过长时在框里滚动 */
export function ReviewList({ items }: { items: readonly ReviewItem[] }) {
  return (
    <ul className="divide-y divide-line" data-review-items={items.length}>
      {items.map((i) => (
        <li key={i.nodeId} className="min-w-0 py-2.5 first:pt-0 last:pb-0">
          <div className="text-[14px] text-ink [overflow-wrap:anywhere]">{i.nodeName}</div>
          <div className="mt-0.5 text-[13px] text-ink-2 [overflow-wrap:anywhere]">
            {REVIEW_KIND[i.kind]} · {i.summary}
          </div>
          {i.bindings.length > 0 && (
            <ul className="mt-1 font-mono text-[12.5px] text-ink-3">
              {i.bindings.map((b) => (
                <li key={b.key} className="[overflow-wrap:anywhere]">
                  {b.key} = {b.value}
                </li>
              ))}
            </ul>
          )}
          {i.code !== undefined && (
            <pre tabIndex={0} aria-label={`${i.nodeName}的内容`} className="mt-1.5 max-h-80 overflow-y-auto whitespace-pre-wrap border-l border-line-strong pl-3 font-mono text-[12.5px] leading-5 text-ink [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ink/35">
              {i.code}
            </pre>
          )}
        </li>
      ))}
    </ul>
  );
}
