/**
 * v5 #7 / #10 Bot 退出项目的级联（不依赖 next/*）：Bot 在项目里的去留跟引入人绑定——引入人离开项目、引入人的授权被收回、
 * 所有者账号停用时，Bot 自动退出该项目：它负责的任务改回「未分配」、它作为协作人的位置移除、进行中的运行停止（stopTaskBotRun），
 * 已产出的评论 / 附件 / PR 保留，每个受影响任务记一条活动，并给项目管理者发一条通知。
 * 活动、通知与 PMS 推送一律不含 Bot 的 id 与名称；Bot 专属的成员审计只有 Bot 的可见者能在审计列表看到。
 */
import type { DbClient } from "@/lib/db";
import { audit, notify } from "@/lib/services/notify";
import { queueEvent } from "@/lib/realtime/buffer";
import { emitWorkflowEvent } from "@/lib/workflow/server/events";
import { orcaBotAudienceIds } from "./ownership";
import { ORCA_PROJECT_BOTS_EVENT } from "./project-bot-members-shared";
import { stopTaskBotRun } from "./task-loop";
import { runSqliteImmediateTx } from "./v3/tx";

export type BotLeaveReason = "introducer_left" | "grant_revoked" | "owner_deactivated";

const REASON_TEXT: Record<BotLeaveReason, string> = {
  introducer_left: "引入人已离开项目",
  grant_revoked: "引入人的使用授权已被收回",
  owner_deactivated: "AI 助手的所有者账号已停用",
};

/** 一只 Bot 退出一个项目的完整级联；mount 不存在时什么都不做。返回改回未分配的任务数 */
export async function cascadeBotLeavesProject(
  client: DbClient,
  input: { projectId: string; botId: string; actorId: string | null; reason: BotLeaveReason },
): Promise<{ removed: boolean; unassigned: number }> {
  const reasonText = REASON_TEXT[input.reason];
  const outcome = await runSqliteImmediateTx(client, async (tx) => {
    const mount = await tx.projectOrcaBot.findUnique({
      where: { projectId_botId: { projectId: input.projectId, botId: input.botId } },
      select: { id: true, isPrimary: true, bot: { select: { name: true } } },
    });
    if (!mount) return null;
    const project = await tx.project.findUnique({ where: { id: input.projectId }, select: { id: true, name: true, ownerId: true, members: { where: { role: "owner" }, select: { userId: true } } } });
    const vu = await tx.orcaBotVirtualUser.findUnique({ where: { botId: input.botId }, select: { userId: true } });
    const audience = await orcaBotAudienceIds(tx, input.botId);
    const assigned = vu ? await tx.task.findMany({ where: { projectId: input.projectId, assigneeId: vu.userId }, select: { id: true } }) : [];
    const collaborating = vu ? await tx.taskCollaborator.findMany({ where: { userId: vu.userId, task: { projectId: input.projectId } }, select: { id: true, taskId: true } }) : [];
    for (const t of assigned) {
      await tx.task.update({ where: { id: t.id }, data: { assigneeId: null } });
      await emitWorkflowEvent(tx, { type: "task.assignee_changed", entityId: t.id, from: vu!.userId, to: null, actorId: input.actorId });
      await audit(tx, { entityType: "task", entityId: t.id, action: "updated", detail: `负责人改回未分配：${reasonText}，AI 助手已退出项目`, userId: input.actorId });
    }
    for (const c of collaborating) {
      await tx.taskCollaborator.delete({ where: { id: c.id } });
      await audit(tx, { entityType: "task", entityId: c.taskId, action: "updated", detail: `由 AI 协助的协作人已退出：${reasonText}`, userId: input.actorId });
    }
    await tx.projectOrcaBinding.updateMany({ where: { projectId: input.projectId, leadBotId: input.botId }, data: { leadBotId: null } });
    await tx.projectOrcaBinding.updateMany({ where: { projectId: input.projectId, autoPostMergeBotId: input.botId }, data: { autoPostMergeBotId: null } });
    await tx.projectOrcaBot.delete({ where: { id: mount.id } });
    if (mount.isPrimary) {
      const next = await tx.projectOrcaBot.findFirst({ where: { projectId: input.projectId }, orderBy: { createdAt: "asc" }, select: { id: true } });
      if (next) await tx.projectOrcaBot.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    await audit(tx, {
      entityType: "orca_project_bot_member",
      entityId: input.botId,
      action: "member_bot_removed",
      detail: `将 Bot「${mount.bot.name}」移出项目「${project?.name ?? "未知项目"}」成员（${reasonText}）`,
      userId: input.actorId,
    });
    const managers = [...new Set([project?.ownerId, ...(project?.members ?? []).map((m) => m.userId)].filter((x): x is string => !!x))];
    await notify(tx, {
      userIds: managers,
      actorId: input.actorId,
      includeActor: true,
      type: "task",
      title: `AI 助手已退出项目「${project?.name ?? "未知项目"}」`,
      body: `${reasonText}。它负责的 ${assigned.length} 个任务已改回未分配，在跑的工作已停止（已有评论、附件与 PR 保留），请重新安排。`,
      link: `/pms/projects/${input.projectId}`,
    });
    const affected = [...new Set([...assigned.map((t) => t.id), ...collaborating.map((c) => c.taskId)])];
    const { queueTaskChanged } = await import("@/lib/im/task-cards");
    if (affected.length) await queueTaskChanged(tx, affected);
    const projectPeople = new Set(managers);
    queueEvent(audience.filter((id) => projectPeople.has(id) || id === input.actorId), { type: ORCA_PROJECT_BOTS_EVENT, projectId: input.projectId, botId: input.botId, action: "removed", at: new Date().toISOString() });
    return { assigned: assigned.map((t) => t.id), collaborating: collaborating.map((c) => c.taskId) };
  });
  if (!outcome) return { removed: false, unassigned: 0 };
  const actor = input.actorId ? { id: input.actorId } : null;
  const reason = `${reasonText}，AI 助手已退出项目，研发流程已停止（已有评论、附件与 PR 保留）`;
  for (const taskId of outcome.assigned) await stopTaskBotRun(client, actor, { taskId, botId: input.botId, role: "assignee" }, { reason });
  for (const taskId of outcome.collaborating) await stopTaskBotRun(client, actor, { taskId, botId: input.botId, role: "collaborator" }, { reason });
  return { removed: true, unassigned: outcome.assigned.length };
}

/** 引入人离开项目：他拉进来的 Bot 全部退出该项目 */
export async function cascadeIntroducerLeftProject(client: DbClient, input: { projectId: string; userId: string; actorId: string | null }): Promise<void> {
  const mounts = await client.projectOrcaBot.findMany({ where: { projectId: input.projectId, createdById: input.userId }, select: { botId: true } });
  for (const m of mounts) await cascadeBotLeavesProject(client, { projectId: input.projectId, botId: m.botId, actorId: input.actorId, reason: "introducer_left" });
}

/** 引入人对 Bot 的授权被收回：他拉进各项目的这只 Bot 全部退出（所有者本人引入的不受影响） */
export async function cascadeGrantRevoked(client: DbClient, input: { botId: string; granteeUserId: string; actorId: string | null }): Promise<void> {
  const mounts = await client.projectOrcaBot.findMany({ where: { botId: input.botId, createdById: input.granteeUserId }, select: { projectId: true } });
  for (const m of mounts) await cascadeBotLeavesProject(client, { projectId: m.projectId, botId: input.botId, actorId: input.actorId, reason: "grant_revoked" });
}
