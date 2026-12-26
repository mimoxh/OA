"use client";

/**
 * 三栏 Bot 会话右侧上下文面板（桌面端固定右栏，移动端放入抽屉）：
 * - 事项（按状态分组：待拍板 / 进行中 / 等待中 / 已完成默认折叠，可展开说明、完成标准与 PR）；
 * - 关联 OA 任务（展示任务卡片、编号、状态与取消关联按钮）；
 * - 关联项目（Orca 逻辑项目与绑定的 OA 项目）；
 * - 会话操作（共享到项目 / 导出为云文档 / 转为开发任务）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, ExternalLink, FolderKanban, Link2Off } from "lucide-react";
import { unlinkOrcaTaskLinkAction } from "@/app/(app)/orca/actions";
import type { SessionBotItemDTO, SessionDetailDTO } from "@/lib/orca/types";
import { ITEM_BUCKET_META, fmtRelative } from "@/lib/orca/v3/ui-shared";
import { Dot } from "@/components/ui/badge";
import { useAction } from "@/components/ui/use-action";
import {
  ConvertSessionToTaskDialog,
  ExportDocDialog,
  ShareSessionDialog,
} from "@/components/orca/session-reader";
import { Mono, OrcaLink, StateDot } from "@/components/orca/workbench/parts";
import type { WorkbenchOptions } from "@/components/orca/workbench/orca-workbench";
import { cn } from "@/lib/utils";

const ACTIVE_BUCKETS = [
  { key: "needs_you", label: "待拍板" },
  { key: "in_progress", label: "进行中" },
  { key: "waiting", label: "等待中" },
  { key: "planned", label: "已规划" },
] as const;

const CLOSED_BUCKET_KEYS = new Set(["done", "canceled"]);

const TASK_DOT: Record<string, "gray" | "blue" | "purple" | "green"> = {
  TODO: "gray",
  IN_PROGRESS: "blue",
  REVIEW: "purple",
  DONE: "green",
};

function ContextItemRow({
  item,
  highlighted,
  defaultExpanded,
}: {
  item: SessionBotItemDTO;
  highlighted: boolean;
  defaultExpanded: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? (defaultExpanded || highlighted);
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (highlighted) {
      rowRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [highlighted]);

  const meta = ITEM_BUCKET_META[item.statusKey] ?? { label: item.status, color: "gray" as const };

  return (
    <div
      ref={rowRef}
      className={cn("px-2.5 py-2 transition-colors duration-instant", highlighted && "bg-active")}
      data-orca-context-item={item.uid}
      data-orca-context-item-number={item.number ?? undefined}
    >
      <button
        type="button"
        onClick={() => setUserOpen(!open)}
        className="flex w-full items-start gap-2 text-left"
      >
        <StateDot color={meta.color} className="mt-1.5 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5 text-[12.5px]">
            {item.number != null && <Mono className="shrink-0 text-[11px] text-ink-3">#{item.number}</Mono>}
            <span className="min-w-0 break-words font-medium text-ink [overflow-wrap:anywhere]">{item.title}</span>
          </span>
          <span className="mt-0.5 flex items-center gap-2 text-[11px] text-ink-4">
            <span>{meta.label}</span>
            <Mono>{fmtRelative(item.updatedAt)}</Mono>
          </span>
        </span>
        {open ? <ChevronDown className="mt-0.5 size-3.5 shrink-0 text-ink-4" /> : <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-ink-4" />}
      </button>

      {open && (
        <div className="mt-2 space-y-1.5 border-t border-line pt-2 pl-4 text-[12px] text-ink-3">
          {item.description && (
            <div className="whitespace-pre-wrap break-words leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
              {item.description}
            </div>
          )}
          {item.doneMeans && (
            <div>
              <span className="text-ink-4">完成标准：</span>
              <span className="whitespace-pre-wrap break-words text-ink-2">{item.doneMeans}</span>
            </div>
          )}
          {item.waitNote && (
            <div>
              <span className="text-ink-4">等待说明：</span>
              <span className="text-ink-2">{item.waitNote}</span>
            </div>
          )}
          {item.closeNote && (
            <div>
              <span className="text-ink-4">关闭说明：</span>
              <span className="text-ink-2">{item.closeNote}</span>
            </div>
          )}
          {item.prs.length > 0 && (
            <div className="space-y-1 pt-0.5">
              {item.prs.map((pr, idx) => (
                <div key={idx} className="flex items-center gap-1.5 text-[11.5px]">
                  <span className="text-ink-4">PR</span>
                  {pr.url ? (
                    <a
                      href={pr.url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex min-w-0 items-center gap-1 truncate text-link hover:underline"
                    >
                      <Mono>{pr.number != null ? `#${pr.number}` : "查看"}</Mono>
                      {pr.title && <span className="truncate">{pr.title}</span>}
                      <ExternalLink className="size-3 shrink-0" />
                    </a>
                  ) : (
                    <Mono className="text-ink-2">{pr.number != null ? `#${pr.number}` : "—"}</Mono>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatContextPanel({
  detail,
  options,
  focusedItemNumber,
  focusedItemUid,
  onMutated,
}: {
  detail: SessionDetailDTO;
  options: WorkbenchOptions;
  focusedItemNumber: number | null;
  focusedItemUid: string | null;
  onMutated: () => void;
}) {
  const { run, pending } = useAction();
  const [showClosedItems, setShowClosedItems] = useState<boolean | null>(null);

  const items = useMemo(() => detail.items ?? [], [detail.items]);
  const activeGroups = useMemo(
    () =>
      ACTIVE_BUCKETS.map((b) => ({
        ...b,
        rows: items.filter((it) => it.statusKey === b.key),
      })).filter((g) => g.rows.length > 0),
    [items],
  );
  const closedItems = useMemo(() => items.filter((it) => CLOSED_BUCKET_KEYS.has(it.statusKey)), [items]);

  const focusedInClosed =
    (focusedItemNumber != null || focusedItemUid != null) &&
    closedItems.some(
      (it) =>
        (focusedItemUid && it.uid === focusedItemUid) ||
        (focusedItemNumber != null && it.number === focusedItemNumber),
    );
  const closedExpanded = showClosedItems ?? focusedInClosed;

  const linkedTasks = detail.linkedTasks ?? [];

  const handleUnlink = (linkId: string) => {
    void run(() => unlinkOrcaTaskLinkAction(linkId), {
      success: "已取消任务关联",
      refresh: false,
      onSuccess: () => onMutated(),
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col divide-y divide-line overflow-y-auto" data-orca-chat-context>
      {/* 1. 事项 */}
      <section className="p-3.5" data-orca-context-items>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-3">
            事项 <Mono className="ml-1 font-normal text-ink-4">{items.length}</Mono>
          </h3>
        </div>

        {items.length === 0 ? (
          <div className="text-[12px] text-ink-4">本会话暂无关联事项</div>
        ) : (
          <div className="space-y-3">
            {activeGroups.map((g) => (
              <div key={g.key}>
                <div className="mb-1 text-[11.5px] font-medium text-ink-3">
                  {g.label} <Mono className="text-ink-4">{g.rows.length}</Mono>
                </div>
                <div className="divide-y divide-line rounded-[8px] border border-line">
                  {g.rows.map((it) => {
                    const isFocus =
                      (focusedItemUid != null && it.uid === focusedItemUid) ||
                      (focusedItemNumber != null && it.number === focusedItemNumber);
                    return (
                      <ContextItemRow
                        key={it.uid}
                        item={it}
                        highlighted={isFocus}
                        defaultExpanded={isFocus || it.statusKey === "needs_you"}
                      />
                    );
                  })}
                </div>
              </div>
            ))}

            {closedItems.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowClosedItems(!closedExpanded)}
                  className="oa-row-hover inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11.5px] text-ink-3 hover:text-ink"
                >
                  {closedExpanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                  <span>
                    已完成 <Mono>{closedItems.length}</Mono>
                  </span>
                </button>
                {closedExpanded && (
                  <div className="mt-1.5 divide-y divide-line rounded-[8px] border border-line">
                    {closedItems.map((it) => {
                      const isFocus =
                        (focusedItemUid != null && it.uid === focusedItemUid) ||
                        (focusedItemNumber != null && it.number === focusedItemNumber);
                      return (
                        <ContextItemRow
                          key={it.uid}
                          item={it}
                          highlighted={isFocus}
                          defaultExpanded={isFocus}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* 2. 关联 OA 任务 */}
      <section className="p-3.5" data-orca-context-tasks>
        <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-3">
          关联任务 <Mono className="ml-1 font-normal text-ink-4">{linkedTasks.length}</Mono>
        </h3>
        {linkedTasks.length === 0 ? (
          <div className="text-[12px] text-ink-4">暂无关联 OA 任务（可在输入框键入 # 选择任务）</div>
        ) : (
          <div className="divide-y divide-line rounded-[8px] border border-line">
            {linkedTasks.map((t) => (
              <div
                key={`${t.id}-${t.linkId ?? t.source}`}
                className="oa-row-hover flex items-start gap-2 px-2.5 py-2 text-[12.5px]"
                data-orca-context-task={t.code}
              >
                <Dot color={TASK_DOT[t.status] ?? "gray"} className="mt-1.5 shrink-0" />
                <Link href={t.href} className="min-w-0 flex-1 group">
                  <div className="flex items-center gap-1.5">
                    <Mono className="text-[11px] text-ink-3">{t.code}</Mono>
                    {t.source === "text_detect" && (
                      <span className="text-[10.5px] text-ink-4">自动识别</span>
                    )}
                  </div>
                  <div className="mt-0.5 line-clamp-2 break-words text-ink group-hover:underline">
                    {t.title}
                  </div>
                </Link>
                {t.canUnlink && t.linkId && (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => handleUnlink(t.linkId!)}
                    title="取消关联"
                    aria-label={`取消关联 ${t.code}`}
                    className="oa-row-hover rounded p-1 text-ink-4 hover:text-ink"
                  >
                    <Link2Off className="size-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 3. 项目 */}
      <section className="p-3.5" data-orca-context-project>
        <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-3">项目</h3>
        {!detail.project && !detail.sharedProjectId ? (
          <div className="text-[12px] text-ink-4">未关联项目</div>
        ) : (
          <div className="space-y-1.5 text-[12.5px]">
            {detail.project && (
              <div className="space-y-1">
                <OrcaLink
                  href={`/orca?tab=projects&project=${encodeURIComponent(detail.project.orcaProjectId)}`}
                  className="inline-flex max-w-full items-center gap-1.5 font-medium text-ink hover:underline"
                >
                  <FolderKanban className="size-3.5 shrink-0 text-ink-3" />
                  <span className="truncate">{detail.project.displayName}</span>
                </OrcaLink>
                {detail.project.boundProjects.map((b) =>
                  b.restricted ? (
                    <div key={b.projectId} className="pl-5 text-[12px] text-ink-4">
                      {b.name}
                    </div>
                  ) : (
                    <div key={b.projectId} className="pl-5">
                      <Link
                        href={`/pms/projects/${b.projectId}?view=orca`}
                        className="text-[12px] text-ink-2 underline-offset-2 hover:text-ink hover:underline"
                      >
                        <Mono className="mr-1 text-[11px] text-ink-3">[{b.code}]</Mono>
                        {b.name}
                      </Link>
                    </div>
                  ),
                )}
              </div>
            )}
            {detail.sharedProjectId && (
              <div className="text-[11.5px] text-ink-3">
                已共享至：
                <Link
                  href={`/pms/projects/${detail.sharedProjectId}?view=orca`}
                  className="text-ink-2 underline-offset-2 hover:text-ink hover:underline"
                >
                  {detail.sharedProjectName ?? "OA 项目"}
                </Link>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 4. 会话操作 */}
      <section className="space-y-2 p-3.5" data-orca-context-actions>
        <h3 className="text-[12px] font-semibold uppercase tracking-wide text-ink-3">会话操作</h3>
        <div className="flex flex-col gap-1.5">
          <ShareSessionDialog
            session={detail}
            projects={options.projects}
            onChanged={() => onMutated()}
            size="xs"
            className="w-full justify-start"
          />
          {options.writableSpaces.length > 0 && (
            <ExportDocDialog
              session={detail}
              spaces={options.writableSpaces}
              size="xs"
              className="w-full justify-start"
            />
          )}
          {options.convertibleProjects.length > 0 && (
            <ConvertSessionToTaskDialog
              session={detail}
              projects={options.convertibleProjects}
              size="xs"
              variant="default"
              className="w-full justify-start"
            />
          )}
        </div>
      </section>
    </div>
  );
}
