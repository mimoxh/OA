/**
 * 版本审批单结束后的回调，由 approval-hooks.ts 登记。
 *
 * 在审批引擎的事务里执行：只改状态，不发网络请求；抛错会连同审批任务一起回滚。
 * 单独成文件：approval.ts → approval-hooks.ts → 这里，不能再引用 publish.ts（它依赖 approval.ts 与动作目录）。
 */
import "server-only";
import { createHash } from "node:crypto";
import type { ApprovalInstance } from "@/generated/prisma/client";
import { isUserSuperAdmin } from "@/lib/auth/access";
import type { DbClient, Tx } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { assertSubflowsAllowed } from "./subflow-guard";

/** 键的顺序不影响结果 */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v !== "object" || v === null) return JSON.stringify(v);
  const entries = Object.entries(v).filter(([, x]) => x !== undefined);
  return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
}

/** WorkflowVersion.contentHash */
export const definitionHash = (definition: unknown) => createHash("sha256").update(canonical(definition)).digest("hex");

const versionOf = (tx: Tx, inst: ApprovalInstance) => tx.workflowVersion.findUniqueOrThrow({ where: { id: inst.bizId! }, include: { workflow: { select: { name: true } } } });
type VersionRow = Awaited<ReturnType<typeof versionOf>>;

/** 这些审批单里真人点过同意的任务。审批流程没有步骤时引擎会直接通过，只看审批单或版本的状态分不出来 */
export const humanApprovals = (client: DbClient, instanceIds: string[]) => client.approvalTask.findMany({ where: { instanceId: { in: instanceIds }, status: "APPROVED" }, select: { approverId: true } });

export const auditVersion = (tx: Tx, v: { workflowId: string; version: number; workflow: { name: string } }, action: string, userId: string, extra = "") =>
  audit(tx, { entityType: "workflow", entityId: v.workflowId, action, detail: `「${v.workflow.name}」v${v.version}${extra}`, userId });

async function close(tx: Tx, v: VersionRow, status: "APPROVED" | "REJECTED" | "WITHDRAWN") {
  const { count } = await tx.workflowVersion.updateMany({ where: { id: v.id, status: "PENDING" }, data: { status } });
  if (!count) throw new Error("该版本的审批已经结束");
}

/** 让审批中的版本生效：审批通过与免审发布共用。要在已经写过一次、拿着写锁的事务里调用：互相引用的两个版本先后生效时，后一个看得到前一个 */
export async function activateVersion(tx: Tx, v: VersionRow, userId: string) {
  if (definitionHash(JSON.parse(v.definitionJson)) !== v.contentHash) throw new Error("版本内容与送审时不一致，不能发布");
  await close(tx, v, "APPROVED");
  await assertSubflowsAllowed(tx, v.workflowId, JSON.parse(v.definitionJson), { scope: "published", dependenciesJson: v.dependenciesJson });
  await tx.workflow.update({ where: { id: v.workflowId }, data: { publishedVersionId: v.id } });
  await auditVersion(tx, v, "workflow_version_published", userId);
}

export async function onWorkflowVersionApproved(tx: Tx, inst: ApprovalInstance, userId: string) {
  const v = await versionOf(tx, inst);
  const approved = await humanApprovals(tx, [inst.id]);
  // 审批流程没有步骤时引擎会直接通过
  if (!approved.length) throw new Error("该版本没有经过审批，不能发布。请先在「流程管理」为「工作流发布」设置审批节点");
  const selfApproved = approved.some((t) => t.approverId === v.submittedById);
  if (selfApproved && !(await isUserSuperAdmin(tx, v.submittedById))) throw new Error("提交发布的人不能审批自己的版本，请由其他审批人处理，或撤回后调整审批流程");
  if (selfApproved) await auditVersion(tx, v, "self_approved", v.submittedById);
  await activateVersion(tx, v, userId);
}

/** 驳回：草稿与当前版本都不动 */
export async function onWorkflowVersionRejected(tx: Tx, inst: ApprovalInstance, userId: string) {
  const v = await versionOf(tx, inst);
  await close(tx, v, "REJECTED");
  await auditVersion(tx, v, "workflow_version_rejected", userId);
}

export async function onWorkflowVersionWithdrawn(tx: Tx, inst: ApprovalInstance, userId: string) {
  const v = await versionOf(tx, inst);
  await close(tx, v, "WITHDRAWN");
  await auditVersion(tx, v, "workflow_version_withdrawn", userId);
}
