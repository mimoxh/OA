"use client";

import { useState } from "react";
import { Archive, ArchiveRestore, Pause, Play, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { setWorkflowArchivedAction, setWorkflowEnabledAction } from "@/app/(app)/studio/workflows/actions";
import type { WorkflowListItem } from "@/lib/workflow/definitions-shared";
import { WorkflowMembersDrawer } from "./workflow-members-drawer";

/** 列表每行的操作，按本人在该流程的权限显示 */
export function WorkflowRowActions({ workflow }: { workflow: Pick<WorkflowListItem, "id" | "name" | "status" | "can"> }) {
  const { run, pending } = useAction();
  const [membersOpen, setMembersOpen] = useState(false);
  const { id, name, status, can } = workflow;
  const archived = status === "archived";
  const setEnabled = (enabled: boolean) => run(() => setWorkflowEnabledAction({ workflowId: id, enabled }), { success: enabled ? "流程已启用" : "流程已停用" });
  const setArchived = (next: boolean) => run(() => setWorkflowArchivedAction({ workflowId: id, archived: next }), { success: next ? "流程已归档" : "流程已恢复" });

  return (
    <div className="flex items-center gap-0.5">
      {can.view && (
        <Dialog open={membersOpen} onOpenChange={setMembersOpen}>
          <Button variant="ghost" size="xs" onClick={() => setMembersOpen(true)}>
            <Users className="size-3.5" />
            成员
          </Button>
          <WorkflowMembersDrawer workflowId={id} name={name} canManage={can.members && !archived} />
        </Dialog>
      )}
      {can.toggle && status === "enabled" && (
        <ConfirmButton variant="ghost" size="xs" danger title={`停用「${name}」？`} description="停用后不再产生新的正式运行，可以随时重新启用。" confirmText="停用" onConfirm={() => setEnabled(false)}>
          <Pause className="size-3.5" />
          停用
        </ConfirmButton>
      )}
      {can.toggle && (status === "disabled" || status === "draft") && (
        <span title={status === "draft" ? "发布后才能启用" : undefined}>
          <Button variant="ghost" size="xs" disabled={status === "draft" || pending} onClick={() => setEnabled(true)}>
            <Play className="size-3.5" />
            启用
          </Button>
        </span>
      )}
      {can.archive &&
        (archived ? (
          <Button variant="ghost" size="xs" disabled={pending} onClick={() => setArchived(false)}>
            <ArchiveRestore className="size-3.5" />
            恢复
          </Button>
        ) : (
          <ConfirmButton variant="ghost" size="xs" title={`归档「${name}」？`} description="归档后流程停用且不能修改，可以在「已归档」里恢复。" confirmText="归档" onConfirm={() => setArchived(true)}>
            <Archive className="size-3.5" />
            归档
          </ConfirmButton>
        ))}
    </div>
  );
}
