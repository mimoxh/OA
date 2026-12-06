import Link from "next/link";
import { requireUser } from "@/lib/auth/dal";
import { TopBar, Page, EmptyState } from "@/components/ui/page";
import { TaskDetailView } from "@/components/pms/task-drawer";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { loadTaskDetail } from "../load-task-detail";

/**
 * 任务永久链接：独立任务与项目任务通用。看不到或不存在给出同一个友好提示（不泄露私密独立任务的标题）；
 * ?deliverable=<版本 id> 自动定位并在线预览对应版本的交付物。
 */
export default async function TaskPage({ params, searchParams }: PageProps<"/pms/tasks/[id]">) {
  const user = await requireUser();
  const { id } = await params;
  const sp = await searchParams;
  const detail = await loadTaskDetail(user, id);

  if (!detail) {
    return (
      <>
        <TopBar crumbs={[{ label: "PMS 项目", href: "/pms" }, { label: "任务中心", href: "/pms/tasks" }, { label: "任务" }]} mobileTitle="任务" />
        <Page>
          <div className="pt-10 max-md:pt-4">
            <EmptyState
              icon="🔒"
              title="任务不存在或你没有权限查看"
              description={
                <>
                  独立任务默认只对创建人、负责人、协作人（以及允许可见的来源会话成员）开放。可以回到{" "}
                  <Link href="/pms/tasks" className="text-accent hover:underline">
                    任务中心
                  </Link>{" "}
                  查看你参与的任务。
                </>
              }
            />
          </div>
        </Page>
      </>
    );
  }

  const { task, project } = detail;
  const deliverable = typeof sp.deliverable === "string" ? sp.deliverable : null;
  return (
    <>
      <RegisterPageContext entityType={project ? "project" : "pms_home"} entityId={project?.id} />
      <TopBar
        crumbs={[
          { label: "PMS 项目", href: "/pms" },
          project ? { label: `${project.icon} ${project.name}`, href: `/pms/projects/${project.id}` } : { label: "任务中心", href: "/pms/tasks" },
          { label: task.code },
        ]}
        mobileTitle={task.code}
      />
      <Page wide>
        <TaskDetailView key={task.id} detail={detail} currentUserId={user.id} focusDeliverableId={deliverable} />
      </Page>
    </>
  );
}
