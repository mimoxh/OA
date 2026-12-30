/**
 * v5 #8 未绑定 Orca 仓库的项目：Bot 照常接手，但不派 Worker / 不提 PR（不依赖 next/*）。Bridge 3.7.2 起直接在 Orca 开话题，之后在 Orca 里谈。
 * 设负责人 / 协作人时入队一条 task.deliver_requested（目标 = Bot 所在实例，离线照常排队），载荷自带任务简报；
 * 只带话题信息的回执：话题存成 Bot 的私有会话并关联到任务（只有看得到这只 Bot 的人能看到），任务里记一条不含话题标题的活动。
 * 旧 Bridge 交回的规划回执（refinedSpecMarkdown / planMarkdown，或 replyText）仍以 Bot 身份写成任务评论，任务里记一条活动。
 * 没有 TaskOrcaRun；把 Bot 从负责人 / 协作人里移掉时，未完成的交付指令立即取消（cancelUnboundDeliveries）。
 */
import type { DbClient } from "@/lib/db";
import type { OrcaWriteTx } from "./v3/tx";
import { audit } from "@/lib/services/notify";
import { taskCode } from "@/lib/pms/task-project";
import { enqueueOrcaCommand, resolveCommandSessionHome, resolveCommandTarget } from "./commands";
import { reloadFreshUserForTx, type OrcaActor } from "./guard";
import { hasOrcaBotCapability } from "./ownership";
import { sanitizeOrcaText } from "./redact";
import { isTopicHandoffReceipt, saveTopicHandoff } from "./topic-handoff";
import { createOrcaTaskLinks } from "./v3/task-links";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import type { TaskBotTransition } from "./task-takeover-scope";

export const UNBOUND_DELIVERY_COMMAND = "task.deliver_requested";
const ACTIVE_COMMAND_STATUSES = ["QUEUED", "CLAIMED", "RUNNING"];
const BRIEF_MAX = 20_000;
const DELIVERY_MAX = 50_000;

export type UnboundDeliveryResult =
  | { status: "dispatched"; commandId: string; hostOffline: boolean; botName: string }
  | { status: "already_active"; commandId: string }
  | { status: "stale" }
  | { status: "forbidden" };

/** 项目是否没有任何 Orca 仓库绑定（未绑定 → 走评论交付） */
export async function isProjectUnbound(client: DbClient, projectId: string | null | undefined): Promise<boolean> {
  if (!projectId) return false;
  return (await client.projectOrcaBinding.count({ where: { projectId } })) === 0;
}

/**
 * 未绑定项目的接手：在调用方事务（或这里开的写事务）内用最新数据复查——操作者在职、Bot 仍挂在项目上、操作者对 Bot 有 use 能力、
 * 任务的负责人 / 协作人仍是这只 Bot——再入队交付指令。同一任务同一 Bot 已有未完成的交付指令时幂等跳过。
 */
export async function dispatchUnboundDelivery(tx: OrcaWriteTx, user: OrcaActor, t: TaskBotTransition, opts: { wakeFetch?: typeof fetch; deferWake?: (wake: () => Promise<boolean>) => void } = {}): Promise<UnboundDeliveryResult> {
  const fresh = await reloadFreshUserForTx(tx, user);
  const task = await tx.task.findUnique({
    where: { id: t.taskId },
    select: { id: true, no: true, title: true, description: true, projectId: true, project: { select: { code: true, name: true } }, assigneeId: true, collaborators: { select: { userId: true } } },
  });
  if (!task?.projectId) return { status: "stale" };
  const bot = await tx.orcaBot.findUnique({ where: { id: t.botId }, select: { id: true, name: true, orcaBotId: true, roleTag: true, virtualUserId: true } });
  if (!bot) return { status: "stale" };
  const vu = await tx.orcaBotVirtualUser.findUnique({ where: { botId: bot.id }, select: { userId: true } });
  const stillAssigned = t.role === "assignee" ? task.assigneeId === vu?.userId : task.collaborators.some((c) => c.userId === vu?.userId);
  if (!vu || !stillAssigned) return { status: "stale" };
  const mounted = await tx.projectOrcaBot.count({ where: { projectId: task.projectId, botId: bot.id } });
  if (!mounted || !(await hasOrcaBotCapability(tx, fresh, bot.id, "use"))) return { status: "forbidden" };
  const active = await tx.orcaCommand.findFirst({
    where: { taskId: task.id, commandType: UNBOUND_DELIVERY_COMMAND, status: { in: ACTIVE_COMMAND_STATUSES }, payloadJson: { contains: `"botId":"${bot.id}"` } },
    select: { id: true },
  });
  if (active) return { status: "already_active", commandId: active.id };
  const target = await resolveCommandTarget(tx, { botId: bot.id });
  const cmd = await enqueueOrcaCommand(tx, {
    nodeId: target.nodeId,
    targetInstanceId: target.instanceId,
    hostId: target.hostId,
    projectId: task.projectId,
    taskId: task.id,
    commandType: UNBOUND_DELIVERY_COMMAND,
    requestedById: fresh.id,
    payload: {
      taskId: task.id,
      botId: bot.id,
      orcaBotId: bot.orcaBotId,
      botName: bot.name,
      takeoverRole: t.role,
      taskCode: taskCode(task),
      projectCode: task.project?.code,
      projectName: task.project ? sanitizeOrcaText(task.project.name) : undefined,
      title: sanitizeOrcaText(task.title),
      brief: sanitizeOrcaText((task.description ?? "").slice(0, BRIEF_MAX)),
    },
    wakeFetch: opts.wakeFetch,
    deferWake: opts.deferWake,
  });
  await audit(tx, {
    entityType: "task",
    entityId: task.id,
    action: "updated",
    detail: t.role === "assignee" ? "Orca Bot 已接手：项目未绑定代码仓库，将转交到 Orca 话题沟通" : "Orca 协作 Bot 已接手：项目未绑定代码仓库，分担部分将转交到 Orca 话题沟通",
    userId: fresh.id,
  });
  return { status: "dispatched", commandId: cmd.id, hostOffline: Boolean((cmd as { hostOffline?: boolean }).hostOffline), botName: bot.name };
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 交付指令完成回执：转交回执关联 Orca 话题；带正文的旧回执以 Bot 身份写一条任务评论。任务活动都记一条 */
export async function applyUnboundDeliveryComplete(
  tx: DbClient,
  cmd: { id: string; taskId: string | null; payloadJson: string; requestedById: string | null; targetInstanceId?: string | null; host: { id: string; hostKey: string } | null },
  result: Record<string, unknown>,
): Promise<void> {
  if (!cmd.taskId) return;
  let payload: { botId?: unknown; takeoverRole?: unknown } = {};
  try {
    payload = JSON.parse(cmd.payloadJson) as typeof payload;
  } catch {
    return;
  }
  const botId = typeof payload.botId === "string" ? payload.botId : null;
  const bot = botId ? await tx.orcaBot.findUnique({ where: { id: botId }, select: { id: true, name: true, roleTag: true, virtualUserId: true } }) : null;
  const task = await tx.task.findUnique({ where: { id: cmd.taskId }, select: { id: true, projectId: true } });
  if (!bot || !task) return;
  const { queueTaskChanged } = await import("@/lib/im/task-cards");
  if (isTopicHandoffReceipt(result, ["refinedSpecMarkdown", "planMarkdown", "deliverableMarkdown", "replyText"])) {
    const handoff = await saveTopicHandoff(tx, await resolveCommandSessionHome(tx, cmd), bot.id, result, new Date());
    await createOrcaTaskLinks(tx, { tasks: [task], botId: bot.id, sessionId: handoff.sessionId, commandId: cmd.id, source: "task_drawer", createdById: cmd.requestedById });
    await audit(tx, { entityType: "task", entityId: task.id, action: "updated", detail: "Orca Bot 已转交到 Orca 话题（待你回复），请在 Orca 中继续沟通", userId: cmd.requestedById });
    await queueTaskChanged(tx, [task.id]);
    return;
  }
  const sections = [
    str(result.refinedSpecMarkdown) && `### 完善需求\n\n${str(result.refinedSpecMarkdown).replace(/^#+\s*完善需求\s*\n/, "")}`,
    str(result.planMarkdown),
    str(result.deliverableMarkdown),
    !str(result.planMarkdown) && !str(result.deliverableMarkdown) && str(result.replyText),
  ].filter(Boolean) as string[];
  if (!sections.length) return;
  const heading = payload.takeoverRole === "collaborator" ? "### Orca 协作交付（项目未绑定代码仓库，以评论交付）" : "### Orca 交付（项目未绑定代码仓库，以评论交付）";
  const content = sanitizeOrcaText([heading, "", ...sections].join("\n\n")).slice(0, DELIVERY_MAX);
  const vu = await ensureOrcaBotVirtualUser(tx, bot);
  await tx.comment.create({ data: { targetType: "task", targetId: task.id, authorId: vu.userId, content } });
  await audit(tx, { entityType: "task", entityId: task.id, action: "updated", detail: "Orca Bot 以评论交付了方案与成果", userId: cmd.requestedById });
  await queueTaskChanged(tx, [task.id]);
}

/** 交付指令失败回执：任务活动记一条（不含 Bot 名称） */
export async function applyUnboundDeliveryFail(tx: DbClient, cmd: { taskId: string | null; requestedById?: string | null }): Promise<void> {
  if (!cmd.taskId) return;
  await audit(tx, { entityType: "task", entityId: cmd.taskId, action: "updated", detail: "Orca Bot 转交到 Orca 失败，可重新指派后重试", userId: cmd.requestedById ?? null });
}

/** 把 Bot 从任务移出（负责人改派 / 移出协作人 / 退出项目）时取消它在该任务上未完成的评论交付指令，返回取消条数 */
export async function cancelUnboundDeliveries(tx: DbClient, taskId: string, botId: string): Promise<number> {
  const res = await tx.orcaCommand.updateMany({
    where: { taskId, commandType: UNBOUND_DELIVERY_COMMAND, status: { in: ACTIVE_COMMAND_STATUSES }, payloadJson: { contains: `"botId":"${botId}"` } },
    data: { status: "CANCELED", completedAt: new Date(), claimLeaseUntil: null, errorMessage: "Bot 已移出任务，交付已停止" },
  });
  return res.count;
}
