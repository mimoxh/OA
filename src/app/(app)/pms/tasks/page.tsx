import { Plus } from "lucide-react";
import { isAppEnabled, requireUser } from "@/lib/auth/dal";
import { hasOrcaDispatch } from "@/lib/orca/guard";
import { getActiveUsers } from "@/lib/crm/queries";
import { TopBar, Page } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { NewTaskDialog, TaskCenter } from "@/components/pms/task-center";
import { TaskDrawer } from "@/components/pms/task-drawer";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { loadTaskDetail } from "./load-task-detail";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

/** 统一任务中心：独立任务与项目任务同一张多维表格，7 个预置视图 + 个人视图；?task=<id> 打开任务抽屉 */
export default async function TasksPage({ searchParams }: PageProps<"/pms/tasks">) {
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
      <RegisterPageContext entityType="pms_home" />
      <TopBar crumbs={[{ label: "PMS 项目", href: "/pms" }, { label: "任务中心" }]} mobileTitle="任务中心" actions={newTask} />
      <Page wide>
        <header className="pb-3.5 pt-5 max-md:pb-2.5 max-md:pt-3">
          <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.02em] text-ink max-md:text-[20px]">任务中心</h1>
          <p className="mt-1 text-[13.5px] text-ink-3 max-md:text-[13px]">独立任务（<span className="font-mono">TSK-*</span>）与项目任务统一视图，支持行内编辑、多版本交付物与个人视图</p>
        </header>
        <TaskCenter initialViewId={str(sp.view) || null} />
      </Page>
      {detail && <TaskDrawer key={detail.task.id} detail={detail} currentUserId={user.id} focusDeliverableId={str(sp.deliverable) || null} />}
    </>
  );
}
