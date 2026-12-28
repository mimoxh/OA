import type { ReactNode } from "react";
import Link from "next/link";
import { StatusBadge } from "@/components/ui/badge";
import { formatDate } from "@/lib/format";
import { PROJECT_STATUS, TASK_STATUS } from "@/lib/labels";
import type { ContactCollab } from "@/lib/pms/contact-collab";

function Block({ title, total, shown, empty, children }: { title: string; total: number; shown: number; empty: string; children: ReactNode }) {
  return (
    <section className="mt-6 border-t border-line pt-5">
      <h3 className="flex items-baseline gap-2 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
        {title}
        <span className="font-mono text-[12px] font-normal tabular-nums text-ink-3">{total}</span>
      </h3>
      {total === 0 ? <p className="mt-2 text-[13px] text-ink-3">{empty}</p> : <ul className="-mx-2 mt-2">{children}</ul>}
      {total > shown && (
        <p className="mt-1 text-[12.5px] text-ink-3">
          只列出前 <span className="font-mono tabular-nums">{shown}</span> 项
        </p>
      )}
    </section>
  );
}

const ROW = "oa-row-hover flex min-w-0 items-center gap-2.5 rounded-[7px] px-2 py-2 text-[13.5px]";

/** 共同项目与在办任务：只读，内容已按查看者的权限过滤 */
export function CollabSections({ collab, isSelf }: { collab: ContactCollab; isSelf: boolean }) {
  return (
    <>
      <Block title={isSelf ? "我参与的项目" : "共同项目"} total={collab.projectTotal} shown={collab.projects.length} empty={isSelf ? "还没有参与项目" : "还没有一起参与的项目"}>
        {collab.projects.map((p) => (
          <li key={p.id}>
            <Link href={p.href} className={ROW} data-contact-project={p.code}>
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{p.name}</span>
              <span className="shrink-0 font-mono text-[12px] text-ink-3">{p.code}</span>
              <StatusBadge map={PROJECT_STATUS} value={p.status} className="shrink-0 text-[12px]" />
            </Link>
          </li>
        ))}
      </Block>
      <Block title="在办任务" total={collab.taskTotal} shown={collab.tasks.length} empty="没有你能看到的在办任务">
        {collab.tasks.map((t) => (
          <li key={t.id}>
            <Link href={t.href} className={ROW} data-contact-task={t.code}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ink">{t.title}</span>
                <span className="mt-0.5 flex min-w-0 items-center gap-2 text-[12px] text-ink-3">
                  <span className="shrink-0 font-mono">{t.code}</span>
                  {t.projectName && <span className="truncate">{t.projectName}</span>}
                </span>
              </span>
              {t.dueDate && <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-3">{formatDate(t.dueDate)}</span>}
              <StatusBadge map={TASK_STATUS} value={t.status} className="shrink-0 text-[12px]" />
            </Link>
          </li>
        ))}
      </Block>
    </>
  );
}
