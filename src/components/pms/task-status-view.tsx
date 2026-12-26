"use client";

/**
 * 项目页「任务」页签的状态筛选：桌面表格、手机列表和新建任务共用一条筛选条、同一份数量。
 * 切换只换地址栏的 ?status=，不重新取整页；本人点选的状态按「项目 × 用户」记在浏览器里。规则见 @/lib/pms/task-status-view。
 */
import { createContext, useContext, useMemo, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { LinkButton } from "@/components/ui/button";
import { FilterPillLabel, filterPillClass } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { hrefWith } from "@/components/ui/view-switch";
import { TASK_STATUS } from "@/lib/labels";
import {
  DEFAULT_TASK_STATUS_VIEW,
  isTaskStatusView,
  resolveTaskStatusView,
  TASK_STATUS_VIEWS,
  taskStatusViewStorageKey,
  type TaskStatusView,
} from "@/lib/pms/task-status-view";
import { cn } from "@/lib/utils";

type TaskStatusContext = {
  status: TaskStatusView;
  counts: Record<TaskStatusView, number>;
  /** 当前状态下一个任务都没有时的说明；看全部时没有，由各自的列表处理 */
  emptyState: ReactNode;
  /** 切到某个状态的链接属性；Ctrl / Cmd 点击照常在新标签页打开，不算换了选择 */
  linkTo: (status: TaskStatusView) => Pick<ComponentProps<typeof Link>, "href" | "prefetch" | "onNavigate">;
  /** 整页加载、还没读到上次的选择时，它在 localStorage 里的键 */
  unreadKey: string | null;
};

const Context = createContext<TaskStatusContext | null>(null);

export function useTaskStatusView(): TaskStatusContext {
  const value = useContext(Context);
  if (!value) throw new Error("useTaskStatusView 需要在 TaskStatusViewProvider 里使用");
  return value;
}

/** 读一次就够、不会自己变化的外部值 */
const noUpdates = () => () => {};

/** 上次的选择：打开页面时读一次，之后跟着本页的点击走，不受别的标签页影响；浏览器禁用存储时当作没选过 */
function savedStatusStore(key: string) {
  let value: string | null | undefined;
  return {
    get: () => {
      if (value === undefined) {
        try {
          value = localStorage.getItem(key);
        } catch {
          value = null;
        }
      }
      return value;
    },
    set: (status: TaskStatusView) => {
      value = status;
      try {
        localStorage.setItem(key, status);
      } catch {}
    },
  };
}

export function TaskStatusViewProvider({
  projectId,
  userId,
  active,
  counts,
  children,
}: {
  projectId: string;
  userId: string;
  /** 正在任务页签上；别的页签没有状态筛选，等同「全部」 */
  active: boolean;
  counts: Record<TaskStatusView, number>;
  children?: ReactNode;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const storageKey = taskStatusViewStorageKey(projectId, userId);
  const store = useMemo(() => savedStatusStore(storageKey), [storageKey]);
  const saved = useSyncExternalStore(noUpdates, store.get, () => null);
  const hydrated = useSyncExternalStore(noUpdates, () => true, () => false);
  const param = params.get("status");
  const status = active ? resolveTaskStatusView(param, saved) : "all";
  const linkTo = (to: TaskStatusView) => {
    const href = hrefWith(pathname, Object.fromEntries(params), { status: to });
    return {
      href,
      prefetch: false,
      onNavigate: (e: { preventDefault: () => void }) => {
        e.preventDefault();
        store.set(to);
        window.history.replaceState(null, "", href);
      },
    };
  };
  const emptyState = status !== "all" && counts[status] === 0 && (
    <EmptyState title={`当前没有${TASK_STATUS[status].label}的任务`} action={<LinkButton {...linkTo("all")}>查看全部</LinkButton>} />
  );
  // 地址栏给了状态，服务端渲染的就是对的，用不着等
  const unreadKey = active && !hydrated && !isTaskStatusView(param) ? storageKey : null;
  return <Context value={{ status, counts, emptyState, linkTo, unreadKey }}>{children}</Context>;
}

/**
 * 筛选条和两端的任务列表。整页加载时服务端不知道本人上次的选择，先按默认状态渲染；选过别的状态，就在首次绘制前藏起来，
 * 水合后直接显示选过的那个，不会先闪一下「进行中」。
 */
export function TaskStatusArea({ children }: { children?: ReactNode }) {
  const { unreadKey } = useTaskStatusView();
  return (
    <div data-unread={unreadKey ? "" : undefined} suppressHydrationWarning className="group/tasks data-unread:data-saved:invisible">
      {unreadKey && (
        <script>{`try{var s=localStorage.getItem(${JSON.stringify(unreadKey)});if(s&&s!=="${DEFAULT_TASK_STATUS_VIEW}")document.currentScript.parentElement.dataset.saved=""}catch(e){}`}</script>
      )}
      {children}
    </div>
  );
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
