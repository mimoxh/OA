"use client";

/** 「代码与 Orca」右侧常驻的派单列：本项目未完成的任务，逐条「交给 Bot」或勾选后批量交给 Bot；已在处理的给出会话入口。 */
import { useMemo, useState } from "react";
import Link from "next/link";
import { Send } from "lucide-react";
import { HandoffDialog, type HandoffTaskItem } from "@/components/orca/chat/handoff-dialog";
import { ErrorRow, LoadingRow, Mono, OrcaLink } from "@/components/orca/workbench/parts";
import { useOrcaResource } from "@/components/orca/workbench/use-orca-resource";
import { Dot, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import type { LogicalProjectTasksDTO } from "@/lib/orca/v3/dto";
import { ITEM_BUCKET_META } from "@/lib/orca/v3/ui-shared";

/** 服务端一次最多接 5 个任务 */
const BATCH_LIMIT = 5;

type TaskRow = LogicalProjectTasksDTO["tasks"][number];
const handoffItem = (t: TaskRow): HandoffTaskItem => ({ id: t.id, code: t.code, title: t.title, projectId: t.projectId });

function BotProgress({ link, code }: { link: NonNullable<TaskRow["botLink"]>; code: string }) {
  const status = link.itemStatusKey ? (ITEM_BUCKET_META[link.itemStatusKey]?.label ?? link.itemStatusKey) : "处理中";
  return (
    <>
      <span className="inline-flex min-w-0 items-center gap-1.5 text-[12px] text-ink-2">
        <Dot color={link.itemStatusKey === "needs_you" ? "orange" : "blue"} />
        <span className="truncate">
          {link.botName ?? "Bot"} {status}
        </span>
        {link.itemNumber != null && <Mono className="shrink-0 text-[11px] text-ink-3">#{link.itemNumber}</Mono>}
      </span>
      {link.sessionHref && (
        <OrcaLink href={link.sessionHref} className="oa-btn-keycap inline-flex h-6.5 shrink-0 items-center rounded-[6px] px-2 text-[12px] font-medium text-ink" data-orca-project-task-open-chat={code}>
          打开会话
        </OrcaLink>
      )}
    </>
  );
}

export function DispatchPanel({ projectId, orcaProjectRefId }: { projectId: string; orcaProjectRefId: string | null }) {
  const res = useOrcaResource<LogicalProjectTasksDTO>(`/api/orca/projects/${encodeURIComponent(projectId)}/tasks`, { refreshMs: 20_000 });
  const [picked, setPicked] = useState<string[]>([]);
  const data = res.data;
  const pickedTasks = useMemo(() => (data?.tasks ?? []).filter((t) => picked.includes(t.id)).map(handoffItem), [data, picked]);
  const dialog = { oaProjectId: projectId, orcaProjectRefId, source: "project_view" as const, preferredBots: data?.projectBots ?? [] };

  return (
    <section data-orca-project-tasks>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-ink">派给 Bot</h2>
        {data && (
          <span className="flex items-center gap-2.5 text-[12px] text-ink-3" data-orca-project-task-counts>
            {(["TODO", "IN_PROGRESS", "REVIEW"] as const).map((s) => (
              <span key={s}>
                {TASK_STATUS[s].label} <Mono className="text-ink">{data.counts[s]}</Mono>
              </span>
            ))}
          </span>
        )}
      </div>

      {!data && (res.error ? <div className="mt-3"><ErrorRow error={res.error} onRetry={res.refresh} /></div> : <LoadingRow label="正在加载任务…" />)}
      {data && data.tasks.length === 0 && <p className="mt-3 text-[13px] text-ink-3">没有未完成的任务。在「任务」里新建后，可以在这里交给 Bot。</p>}
      {data && data.tasks.length > 0 && (
        <div className="mt-2.5 flex min-h-8 items-center justify-between gap-2" data-orca-batch-bar>
          {pickedTasks.length > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => setPicked([])}>
              清空选择
            </Button>
          ) : (
            <span className="min-w-0 text-[12px] text-ink-3">
              勾选任务可批量派发，一次最多 <Mono>{BATCH_LIMIT}</Mono> 个
            </span>
          )}
          <HandoffDialog
            {...dialog}
            tasks={pickedTasks}
            onDone={() => {
              setPicked([]);
              res.refresh();
            }}
            trigger={
              <Button size="xs" variant="primary" disabled={!pickedTasks.length} className="shrink-0" data-orca-batch-handoff>
                <Send className="size-3" />
                批量交给 Bot{pickedTasks.length > 0 && <Mono>{pickedTasks.length}</Mono>}
              </Button>
            }
          />
        </div>
      )}
      {data && data.tasks.length > 0 && (
        <ul className="mt-2 divide-y divide-line overflow-y-auto rounded-[9px] border border-line xl:max-h-[calc(100vh-260px)]">
          {data.tasks.map((t) => (
            <li key={t.id} className="oa-row-hover flex gap-2.5 px-3 py-2.5" data-orca-project-task-row={t.code}>
              <input
                type="checkbox"
                checked={picked.includes(t.id)}
                disabled={!picked.includes(t.id) && pickedTasks.length >= BATCH_LIMIT}
                onChange={(e) => setPicked((prev) => (e.target.checked ? [...prev, t.id] : prev.filter((id) => id !== t.id)))}
                aria-label={`选择任务 ${t.code}`}
                className="mt-1 size-3.5 shrink-0 accent-ink"
              />
              <div className="min-w-0 flex-1">
                <Link href={t.href} title={t.title} className="block truncate text-[13.5px] font-medium text-ink hover:underline">
                  {t.title}
                </Link>
                <div className="mt-1 flex min-w-0 items-center gap-2.5 text-[12px] text-ink-3">
                  <Mono className="shrink-0">{t.code}</Mono>
                  <StatusBadge map={TASK_STATUS} value={t.status} className="shrink-0 text-[12px]" />
                  <StatusBadge map={TASK_PRIORITY} value={t.priority as keyof typeof TASK_PRIORITY} className="shrink-0 text-[12px]" />
                  {t.assignee && <span className="truncate">{t.assignee.name}</span>}
                </div>
                <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
                  {t.botLink ? (
                    <BotProgress link={t.botLink} code={t.code} />
                  ) : (
                    <HandoffDialog
                      {...dialog}
                      tasks={[handoffItem(t)]}
                      onDone={res.refresh}
                      trigger={
                        <Button size="xs" data-orca-project-task-handoff={t.code}>
                          <Send className="size-3" />
                          交给 Bot
                        </Button>
                      }
                    />
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

    </section>
  );
}
