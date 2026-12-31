import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page, TopBar } from "@/components/ui/page";
import { WorkflowRunPage } from "@/components/workflow/run-page";
import { requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { workflowHref, workflowRunsHref } from "@/lib/workflow/href";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { getWorkflowRun } from "@/lib/workflow/server/runs";

export const metadata: Metadata = { title: "运行详情" };

/** 流程层权限由 getWorkflowRun 判断：看不到流程的人得到 404；不是发起人时拿不到节点内容 */
export default async function WorkflowRunDetailPage({ params }: PageProps<"/workflows/[id]/runs/[runId]">) {
  const user = await requirePermission("workflow:view");
  const { id, runId } = await params;
  const run = await getWorkflowRun(db, user.id, runId).catch((e: unknown) => {
    if (e instanceof WorkflowAccessError) notFound();
    throw e;
  });
  if (run.workflowId !== id) notFound();
  return (
    <>
      <TopBar
        crumbs={[
          { label: "工作流", href: workflowHref() },
          { label: run.workflowName, ...(run.can.open && { href: workflowHref(id) }) },
          { label: "运行记录", href: workflowRunsHref(id) },
          { label: "运行详情" },
        ]}
      />
      <Page wide>
        <WorkflowRunPage key={run.id} initial={run} />
      </Page>
    </>
  );
}
