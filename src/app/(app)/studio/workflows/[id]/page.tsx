import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { FileWarning } from "lucide-react";
import { StatusBadge } from "@/components/ui/badge";
import { EmptyState, Page, TopBar } from "@/components/ui/page";
import { MobileRunEntry } from "@/components/workflow/run-panel";
import { WorkflowEditor } from "@/components/workflow/workflow-editor";
import { WorkflowReadonlyList } from "@/components/workflow/workflow-readonly-list";
import { AI_ACTION_DEFS } from "@/lib/ai/actions/catalog";
import { can, requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { WORKFLOW_STATUS } from "@/lib/workflow/definitions-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { getWorkflow } from "@/lib/workflow/server/definitions";

export const metadata: Metadata = { title: "编辑流程" };

/** 阶段 A 只能用只读动作；执行时按运行身份再次校验 */
const READ_ACTIONS = AI_ACTION_DEFS.filter((a) => a.access === "read" && a.risk === "L0").map((a) => ({ key: a.name, label: a.label, description: a.description }));

export default async function WorkflowPage({ params }: PageProps<"/studio/workflows/[id]">) {
  const user = await requirePermission("workflow:view");
  const { id } = await params;
  const workflow = await getWorkflow(db, user.id, id).catch((e: unknown) => {
    if (e instanceof WorkflowAccessError) notFound();
    throw e;
  });
  const { name, status, draft, draftRevision, canEdit } = workflow;

  return (
    <div className="flex flex-col md:h-full">
      <TopBar crumbs={[{ label: "AI 协作中心", ...(can(user, "ai:use") && { href: "/studio" }) }, { label: "AI 工作流", href: "/studio/workflows" }, { label: name }]} />
      {draft ? (
        <>
          <Page className="md:hidden">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line py-3 text-[13px] text-ink-3">
              <StatusBadge map={WORKFLOW_STATUS} value={status} />
              <span>
                草稿 <span className="font-mono">{draftRevision}</span> · 只读
              </span>
            </div>
            <WorkflowReadonlyList definition={draft} actions={READ_ACTIONS} />
            <MobileRunEntry workflowId={id} />
          </Page>
          <WorkflowEditor workflow={{ id, name, status, canManageMembers: workflow.can.members && status !== "archived" }} definition={draft} draftRevision={draftRevision} canEdit={canEdit} actions={READ_ACTIONS} />
        </>
      ) : (
        <Page className="pt-8">
          <EmptyState icon={<FileWarning />} title="这份草稿无法打开" description="它可能由更新的版本保存。请升级后再打开，草稿内容没有改动。" />
        </Page>
      )}
    </div>
  );
}
