import type { DbClient } from "@/lib/db";
import { taskAudienceIds } from "@/lib/pms/task-access";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
import { publish, type PublishItem } from "@/lib/realtime/publish";
import { loadHiddenBotIdentitiesForViewers, redactBotIdentityText } from "./bot-identity";

/**
 * 任务运行事件按接收人分桶：任务可见不等于 Bot 可见。statusText 里会带负责 Bot / 会诊 Bot 的名字
 * （「已派单给 X…」「正在等待 @X 回写…」），只有该 Bot 的所有者与 OrcaBotGrant 被授权人收到原文；
 * 其余接收人（普通项目成员、非所有者超管）收到的是换成通用占位后的文本。
 * 涉及的 Bot = 本次运行的负责 Bot + 运行事件里出现过的 Bot + 项目挂载的 Bot。
 */
export async function buildTaskRunEventBatch(
  client: DbClient,
  taskId: string,
  projectId: string,
  status: string,
  statusText: string | null,
): Promise<PublishItem[]> {
  const userIds = await taskAudienceIds(client, taskId);
  if (!userIds.length) return [];
  const base = { type: "orca.run.updated", taskId, projectId, status, at: new Date().toISOString() };
  if (!statusText) return [{ userIds, event: { ...base, statusText } }];
  const [run, mounted] = await Promise.all([
    client.taskOrcaRun.findUnique({ where: { taskId }, select: { assignedBotId: true, events: { where: { actorBotId: { not: null } }, select: { actorBotId: true }, distinct: ["actorBotId"] } } }),
    client.projectOrcaBot.findMany({ where: { projectId }, select: { botId: true } }),
  ]);
  const hiddenByViewer = await loadHiddenBotIdentitiesForViewers(client, userIds, [run?.assignedBotId, ...(run?.events ?? []).map((e) => e.actorBotId), ...mounted.map((m) => m.botId)]);
  const buckets = new Map<string, string[]>();
  for (const userId of userIds) {
    const hidden = hiddenByViewer.get(userId) ?? [];
    const text = hidden.length ? redactBotIdentityText(statusText, hidden, { strict: true }) : statusText;
    buckets.set(text, [...(buckets.get(text) ?? []), userId]);
  }
  return [...buckets].map(([text, ids]) => ({ userIds: ids, event: { ...base, statusText: text } }));
}

export async function publishTaskRunEvent(
  client: DbClient,
  taskId: string,
  projectId: string,
  status: string,
  statusText: string | null,
) {
  try {
    const batch = await buildTaskRunEventBatch(client, taskId, projectId, status, statusText);
    if (!batch.length) return;
    if (hasRealtimeBuffer()) for (const item of batch) queueEvent(item.userIds, item.event);
    else await publish(batch);
  } catch {
    // 实时推送失败不影响业务提交
  }
}
