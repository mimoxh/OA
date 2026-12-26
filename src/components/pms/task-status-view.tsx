"use client";

/**
 * 项目页「任务」页签的状态筛选：桌面表格和手机列表共用一条筛选条、同一份数量。
 * 切换只换地址栏的 ?status=，不重新取整页；规则见 @/lib/pms/task-status-view。
 */
import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { LinkButton } from "@/components/ui/button";
import { FilterPillLabel, filterPillClass } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { hrefWith } from "@/components/ui/view-switch";
import { TASK_STATUS } from "@/lib/labels";
import { resolveTaskStatusView, TASK_STATUS_VIEWS, type TaskStatusView } from "@/lib/pms/task-status-view";
import { cn } from "@/lib/utils";

type TaskStatusContext = {
  status: TaskStatusView;
  counts: Record<TaskStatusView, number>;
  /** 当前状态下一个任务都没有时的说明；看全部时没有，由各自的列表处理 */
  emptyState: ReactNode;
  /** 切到某个状态的链接属性；Ctrl / Cmd 点击照常在新标签页打开 */
  linkTo: (status: TaskStatusView) => Pick<ComponentProps<typeof Link>, "href" | "prefetch" | "onNavigate">;
};

const Context = createContext<TaskStatusContext | null>(null);

export function useTaskStatusView(): TaskStatusContext {
  const value = useContext(Context);
  if (!value) throw new Error("useTaskStatusView 需要在 TaskStatusViewProvider 里使用");
  return value;
}

export function TaskStatusViewProvider({ counts, children }: { counts: Record<TaskStatusView, number>; children: ReactNode }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const status = resolveTaskStatusView(params.get("status"));
  const linkTo = (to: TaskStatusView) => {
    const href = hrefWith(pathname, Object.fromEntries(params), { status: to });
    return {
      href,
      prefetch: false,
      onNavigate: (e: { preventDefault: () => void }) => {
        e.preventDefault();
        window.history.replaceState(null, "", href);
      },
    };
  };
  const emptyState = status !== "all" && counts[status] === 0 && (
    <EmptyState title={`当前没有${TASK_STATUS[status].label}的任务`} action={<LinkButton {...linkTo("all")}>查看全部</LinkButton>} />
  );
  return <Context value={{ status, counts, emptyState, linkTo }}>{children}</Context>;
}

export function TaskStatusFilter() {
  const { status, counts, linkTo } = useTaskStatusView();
  return (
    <div role="group" aria-label="按状态筛选任务" className="flex min-w-0 flex-wrap items-center gap-1 max-md:flex-nowrap max-md:overflow-x-auto max-md:[scrollbar-width:none]">
      {TASK_STATUS_VIEWS.map((s) => (
        <Link
          key={s}
          {...linkTo(s)}
          data-task-status={s}
          aria-current={s === status ? "true" : undefined}
          className={cn("shrink-0 whitespace-nowrap", filterPillClass(s === status))}
        >
          <FilterPillLabel label={s === "all" ? "全部" : TASK_STATUS[s].label} count={counts[s]} active={s === status} />
        </Link>
      ))}
      {/* 正显示按状态分列的看板（它不受筛选影响） */}
      <span className="ml-2 hidden shrink-0 text-xs text-ink-3 group-has-[[data-board-col=TODO]]/tasks:inline">看板显示全部状态</span>
    </div>
  );
}
