import type { DbClient } from "@/lib/db";
import { taskAudienceIds } from "@/lib/pms/task-access";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
import { publish, type PublishItem } from "@/lib/realtime/publish";
import { loadHiddenBotIdentitiesForViewers, redactBotIdentityText } from "./bot-identity";
import { orcaBotAudienceIds } from "./ownership";

/**
 * 任务运行事件只推给负责 Bot 的可见者（见 taskRunEventAudienceIds），再按接收人分桶：负责 Bot 可见不等于运行涉及的其他 Bot 可见。
 * statusText 里会带负责 Bot / 会诊 Bot 的名字（「已派单给 X…」「正在等待 @X 回写…」），只有对应 Bot 的可见者收到原文，
 * 其余接收人收到的是换成通用占位后的文本。
 * 涉及的 Bot = 本次运行的负责 Bot + 运行事件里出现过的 Bot + 项目挂载的 Bot
 * + 来源 / 规划 / 开发 / QA 会话与 Bot 主会话所属的 Bot + 任务关联行（OrcaTaskLink）的 Bot 及其会话所属的 Bot；
 * 每个 Bot 连同更名留痕里的历史名称一起脱敏。
 */
export async function taskRunEventBotIds(client: DbClient, taskId: string, projectId: string): Promise<string[]> {
  const [run, mounted, links] = await Promise.all([
    client.taskOrcaRun.findUnique({
      where: { taskId },
      select: {
        assignedBotId: true,
        sourceSessionId: true,
        planSessionId: true,
        devSessionId: true,
        qaSessionId: true,
        botChatOrcaId: true,
        events: { where: { actorBotId: { not: null } }, select: { actorBotId: true }, distinct: ["actorBotId"] },
      },
    }),
    client.projectOrcaBot.findMany({ where: { projectId }, select: { botId: true } }),
    client.orcaTaskLink.findMany({ where: { taskId }, select: { botId: true, session: { select: { botId: true } } } }),
  ]);
  const sessionIds = [run?.sourceSessionId, run?.planSessionId, run?.devSessionId, run?.qaSessionId].filter((x): x is string => !!x);
  // 脱敏集合宁多勿漏：改派后 botChatOrcaId 可能仍属于另一台机器上的前任 Bot，这里按原始 id 命中所有机器的会话
  const sessionOr = [...(sessionIds.length ? [{ id: { in: sessionIds } }] : []), ...(run?.botChatOrcaId ? [{ orcaSessionId: run.botChatOrcaId }] : [])];
  const sessions = sessionOr.length ? await client.orcaSession.findMany({ where: { OR: sessionOr, botId: { not: null } }, select: { botId: true } }) : [];
  return [
    ...new Set(
      [
        run?.assignedBotId,
        ...(run?.events ?? []).map((e) => e.actorBotId),
        ...mounted.map((m) => m.botId),
        ...sessions.map((s) => s.botId),
        ...links.flatMap((l) => [l.botId, l.session?.botId]),
      ].filter((x): x is string => !!x),
    ),
  ];
}

/**
 * 任务运行事件（Orca 侧：运行进度、接手状态、拍板）的接收人：任务可见者 ∩ 负责 Bot 的可见者（所有者 + 有权的被授权人，在职真人）。
 * 其他项目成员、超管、停用账号一律收不到；普通 PMS 任务事件不走这里，照常推给项目成员。
 */
export async function taskRunEventAudienceIds(client: DbClient, taskId: string): Promise<string[]> {
  const run = await client.taskOrcaRun.findUnique({ where: { taskId }, select: { assignedBotId: true } });
  if (!run) return [];
  const botAudience = new Set(await orcaBotAudienceIds(client, run.assignedBotId, "view"));
  return (await taskAudienceIds(client, taskId)).filter((id) => botAudience.has(id));
}

export async function buildTaskRunEventBatch(
  client: DbClient,
  taskId: string,
  projectId: string,
  status: string,
  statusText: string | null,
  opts: { privateBotId?: string | null; neutralText?: string } = {},
): Promise<PublishItem[]> {
  const userIds = await taskRunEventAudienceIds(client, taskId);
  if (!userIds.length) return [];
  const base = { type: "orca.run.updated", taskId, projectId, status, at: new Date().toISOString() };
  if (!statusText) return [{ userIds, event: { ...base, statusText } }];
  const botIds = await taskRunEventBotIds(client, taskId, projectId);
  if (opts.privateBotId) botIds.push(opts.privateBotId);
  const hiddenByViewer = await loadHiddenBotIdentitiesForViewers(client, userIds, botIds);
  const buckets = new Map<string | null, string[]>();
  for (const userId of userIds) {
    const hidden = hiddenByViewer.get(userId) ?? [];
    const text = opts.privateBotId && hidden.some((h) => h.botId === opts.privateBotId)
      ? opts.neutralText ?? null
      : hidden.length
        ? redactBotIdentityText(statusText, hidden, { strict: true })
        : statusText;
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
  opts: { privateBotId?: string | null; neutralText?: string } = {},
) {
  try {
    const batch = await buildTaskRunEventBatch(client, taskId, projectId, status, statusText, opts);
    if (!batch.length) return;
    if (hasRealtimeBuffer()) for (const item of batch) queueEvent(item.userIds, item.event);
    else await publish(batch);
  } catch {
    // 实时推送失败不影响业务提交
  }
}
