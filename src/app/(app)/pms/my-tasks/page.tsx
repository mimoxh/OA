import Link from "next/link";
import { ArrowUpRight, Plus } from "lucide-react";
import { isAppEnabled, requireUser } from "@/lib/auth/dal";
import { hasOrcaDispatch } from "@/lib/orca/guard";
import { getActiveUsers } from "@/lib/crm/queries";
import { TopBar, Page } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { NewTaskDialog, TaskCenter } from "@/components/pms/task-center";
import { TaskDrawer } from "@/components/pms/task-drawer";
import { loadTaskDetail } from "../tasks/load-task-detail";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

/**
 * 我的任务：统一任务中心的「我的任务」视图（独立任务 TSK-* 与项目任务一起，支持多版本交付物），
 * 顶栏「新建任务」默认创建不关联项目的独立任务；其余预置视图在同一张表上切换。
 */
export default async function MyTasksPage({ searchParams }: PageProps<"/pms/my-tasks">) {
  const user = await requireUser();
  const sp = await searchParams;
  const taskId = str(sp.task);
  const [detail, users, orcaEnabled] = await Promise.all([
    taskId ? loadTaskDetail(user, taskId) : null,
    getActiveUsers(),
    isAppEnabled("orca"),
  ]);
  const people = users.map((u) => ({ ...u, title: null, department: null }));
  const newTask = (
    <NewTaskDialog
      meId={user.id}
      people={people}
      orcaEnabled={orcaEnabled && hasOrcaDispatch(user)}
      trigger={
        <Button variant="primary" size="sm">
          <Plus className="size-3.5" />
          新建任务
        </Button>
      }
    />
  );

  return (
    <>
      <TopBar crumbs={[{ label: "PMS 项目", href: "/pms" }, { label: "我的任务" }]} actions={newTask} />
      <Page wide>
        <header className="flex flex-wrap items-end justify-between gap-2 pb-3.5 pt-5 max-md:pb-2.5 max-md:pt-3">
          <div className="min-w-0">
            <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.02em] text-ink max-md:text-[20px]">我的任务</h1>
            <p className="mt-1 text-[13.5px] text-ink-3 max-md:text-[13px]">指派给我的未完成任务（含独立任务），按截止日期排序</p>
          </div>
          <Link href="/pms/tasks" className="inline-flex items-center gap-1 text-[13.5px] font-medium text-ink-2 hover:text-ink">
            任务中心
            <ArrowUpRight className="size-3.5" />
          </Link>
        </header>
        <TaskCenter initialViewId={str(sp.view) || "preset_mine"} />
      </Page>
      {detail && <TaskDrawer key={detail.task.id} detail={detail} currentUserId={user.id} focusDeliverableId={str(sp.deliverable) || null} />}
    </>
  );
}
