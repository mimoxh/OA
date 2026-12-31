/** 单次运行的操作记录：重跑、处置、取消等审计日志里与它有关的部分（不依赖 next/*） */
import "server-only";
import { AUDIT_ACTION_LABELS } from "@/lib/audit-labels";
import type { DbClient } from "@/lib/db";
import type { RunAuditItem } from "../definitions-shared";
import { WorkflowAccessError, assertWorkflowRunRead, canReadRunAudits } from "./access";

const MAX_ROWS = 200;

/** 新的在前。q 按动作、说明与操作人匹配，不分大小写。审计说明里都写了运行编号，按编号找 */
export async function listRunAudits(client: DbClient, userId: string, runId: string, q: string): Promise<RunAuditItem[]> {
  const { actor, workflowId } = await assertWorkflowRunRead(client, userId, runId, "meta");
  const run = await client.workflowRun.findUniqueOrThrow({
    where: { id: runId },
    select: { versionId: true, startedById: true, runAsUserId: true, workflow: { select: { ownerId: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } } } },
  });
  if (!canReadRunAudits(actor, run.workflow, run)) throw new WorkflowAccessError(403, "payload_forbidden", "只有运行的发起人、运行身份本人与流程所有者可以查看操作记录");
  const rows = await client.auditLog.findMany({
    where: { detail: { contains: runId }, OR: [{ entityType: "workflow", entityId: workflowId }, ...(run.versionId ? [{ entityType: "workflow_version", entityId: run.versionId }] : [])] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_ROWS,
    select: { id: true, action: true, detail: true, createdAt: true, user: { select: { id: true, name: true, avatarColor: true } } },
  });
  const needle = q.trim().toLowerCase();
  return rows.map((r) => ({ ...r, action: AUDIT_ACTION_LABELS[r.action] ?? r.action })).filter((r) => [r.action, r.detail, r.user?.name].some((text) => text?.toLowerCase().includes(needle)));
}
