/** Orca v3/v4 总览 loader（计数与待拍板队列唯一入口）。 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import {
  assertOrcaPluginEnabled,
  canApproveOrMergeOrcaTask,
  hasPmsView,
  isPmsAppEnabled,
  type OrcaActor,
} from "@/lib/orca/guard";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { accessibleOrcaProject, accessibleOaProject, canSeeOaProject, canUseBot, cleanRequired, cleanText, filterVisibleWorkers, ownsInstance, resolveV3Access, type V3Access } from "@/lib/orca/v3/access";
import { loadVisibleProjectIdentities } from "@/lib/orca/v3/project-identity";
import { arr, isActiveAgentState, readWorktreeAgent, SETTLED_WORKER_STATES } from "@/lib/orca/v3/view-helpers";
import { areSameSourceSessionRows, buildSessionRowResolver, canProjectSessionSnapshot, dropStaleInstanceRows, loadFoldedSessionSnapshotKeys, loadInstanceNodeIds, loadSessionOrcaIdVisibility, loadStaleInstanceIds, sessionSnapshotKey } from "@/lib/orca/v3/session-link";
import { isFoldedTopicState, normalizeChatState } from "@/lib/orca/v3/chat-state";
import { loadBotItemReplyStates } from "@/lib/orca/v3/bot-item-store";
import { decisionToLegacyQuestions, normalizeDecision, type DecisionSet } from "@/lib/orca/v3/decision";
import { stripInternalHostsDeep } from "@/lib/orca/remotes";
import { orcaBotChatHref, WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";
import { parsePlanQuestionsJson, type BotItemReplyStateDTO } from "@/lib/orca/types";
import { taskCode } from "@/lib/pms/task-project";
import { canSeePrivateSession, canSeeSessionProjection, privateSessionOr } from "@/lib/orca/ownership";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "@/lib/orca/visible-bot-shared";

export type OrcaAttentionBotItemDTO = {
  botId: VisibleBotId | null;
  botName: VisibleBotName | null;
  uid: string;
  number: number | null;
  version: number;
  decision: DecisionSet | null;
  replyState: BotItemReplyStateDTO | null;
  chatSessionId: string | null;
  questions: { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[];
};

/** 最近 24 小时完成：worker 与已关闭的 Bot 事项混排，各自独有的字段在另一类行上缺省 */
export type OrcaRecentDoneDTO = {
  kind: "worker" | "item";
  title: string | null;
  summary: string | null;
  dispatchId?: string;
  prUrl?: string | null;
  settledAt?: string | null;
  botId?: VisibleBotId | null;
  botName?: VisibleBotName | null;
  uid?: string;
  number?: number | null;
  at?: string;
};

export type OrcaAttentionOaTaskDTO = {
  taskId: string;
  taskCode: string;
  mode: "plan" | "bot_led";
  decision: DecisionSet | null;
  planSummary: string | null;
  canDecide: boolean;
  version: number;
  botItem?: {
    botId: VisibleBotId | null;
    botName: VisibleBotName | null;
    uid: string;
    number: number | null;
    version: number;
    replyState: BotItemReplyStateDTO | null;
    chatSessionId: string | null;
  };
};

export type OrcaAttentionItemDTO = {
  id: string;
  source: "bot_item" | "oa_task";
  kind: "needs_you" | "awaiting_approval" | "pr_ready";
  title: string;
  detail?: string;
  projectName?: string;
  href?: string;
  severity?: "action" | "warning" | "info";
  botItem?: OrcaAttentionBotItemDTO;
  oaTask?: OrcaAttentionOaTaskDTO;
  linkedTask?: { taskId: string; taskCode: string; href: string; canDecide: boolean };
  createdAt: string;
};

const NEEDS_YOU_STATUSES = ["needs_you", "needs-you", "needs-input", "needs_input"] as const;
const PENDING_RUN_STATUSES = ["AWAITING_APPROVAL", "PR_READY"] as const;

export type OrcaOverviewCountsDTO = {
  instancesOnline: number;
  instancesTotal: number;
  deadPeerLinks: number;
  projects: number;
  crossMachineProjects: number;
  bots: number;
  runningWorkers: number;
  sessions: number;
};

function summarizePlanMarkdown(raw: string | null | undefined): string | null {
  const cleaned = cleanText(raw);
  if (!cleaned) return null;
  const lines = cleaned.replace(/\r\n/g, "\n").split("\n").slice(0, 12);
  const out = lines.join("\n").trim();
  return out || null;
}

/** 至少还有一个「未移除且不在 stale 实例上」检出的逻辑项目；hostSetups 只保留这些检出。 */
async function liveSetupProjects(client: DbClient, where: Prisma.OrcaProjectWhereInput) {
  const rows = await client.orcaProject.findMany({ where, include: { hostSetups: { where: { removedAt: null }, select: { instanceId: true } } } });
  const stale = await loadStaleInstanceIds(client, rows.flatMap((p) => p.hostSetups.map((s) => s.instanceId)));
  return rows
    .map((p) => ({ ...p, hostSetups: p.hostSetups.filter((s) => !stale.has(s.instanceId)) }))
    .filter((p) => p.hostSetups.length > 0);
}

export async function computeOrcaCounts(client: DbClient, now = new Date()): Promise<OrcaOverviewCountsDTO> {
  const allInstances = await client.orcaInstance.findMany({ where: { authority: "bridge" }, include: { peerLinks: true } });
  // 已删除节点 / 主机遗留的 stale 实例及其检出不计入实例数与项目数
  const staleInstanceIds = await loadStaleInstanceIds(client, allInstances.map((i) => i.id));
  const instances = allInstances.filter((i) => !staleInstanceIds.has(i.id));
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const onlineIds = new Set(instances.filter((i) => isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)).map((i) => i.id));
  const peerLinks = await client.orcaPeerLink.findMany();
  const deadPeerLinks = peerLinks.filter((l) => !l.reachable && (!l.peerInstanceId || !onlineIds.has(l.peerInstanceId))).length;
  const projects = await liveSetupProjects(client, { hostSetups: { some: { removedAt: null } } });
  const crossMachineProjects = projects.filter((p) => new Set(p.hostSetups.map((s) => s.instanceId)).size > 1).length;
  const bots = await client.orcaBot.count({ where: { instanceId: { in: allInstances.map((i) => i.id) } } });
  const runningWorkers = await client.orcaWorker.count({ where: { settledAt: null, state: { notIn: [...SETTLED_WORKER_STATES] } } });
  const sessionGroups = await client.orcaSession.groupBy({ by: ["orcaSessionId"], _count: { _all: true } });
  return {
    instancesOnline: onlineIds.size,
    instancesTotal: instances.length,
    deadPeerLinks,
    projects: projects.length,
    crossMachineProjects,
    bots,
    runningWorkers,
    sessions: sessionGroups.length,
  };
}

export async function computeOrcaCountsForMember(client: DbClient, access: Awaited<ReturnType<typeof resolveV3Access>>, now = new Date()): Promise<OrcaOverviewCountsDTO> {
  const orcaIds = [...(access.orcaProjectIds)];
  const projectIds = [...(access.projectIds)];
  const setups = await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({ where: { projectId: { in: orcaIds }, removedAt: null }, select: { projectId: true, instanceId: true } }));
  const instanceIds = [...new Set(setups.map((s) => s.instanceId))];
  const instances = await client.orcaInstance.findMany({ where: { id: { in: instanceIds }, authority: "bridge" } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const online = instances.filter((i) => isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)).length;
  const botMounts = await client.projectOrcaBot.findMany({ where: { projectId: { in: projectIds } }, select: { botId: true } });
  const workers = await client.orcaWorker.findMany({ where: { settledAt: null, state: { notIn: [...SETTLED_WORKER_STATES] } }, take: 500 });
  const visibleWorkers = await filterVisibleWorkers(client, access, workers);
  const sessions = await client.orcaSession.findMany({ where: { sharedProjectId: { in: projectIds } }, select: { orcaSessionId: true } });
  const projects = await liveSetupProjects(client, { id: { in: orcaIds }, hostSetups: { some: { removedAt: null } } });
  return {
    instancesOnline: online,
    instancesTotal: instances.length,
    deadPeerLinks: 0,
    projects: projects.length,
    crossMachineProjects: projects.filter((p) => new Set(p.hostSetups.map((s) => s.instanceId)).size > 1).length,
    bots: new Set(botMounts.map((b) => b.botId).filter((id) => access.scope.botIds.has(id))).size,
    runningWorkers: visibleWorkers.length,
    sessions: new Set(sessions.map((s) => s.orcaSessionId)).size,
  };
}


/** v5 并集计数：所有权范围（自有实例 / 可用 Bot）∪ 成员规则范围，按实体去重，绝不计入两者之外的行。 */
async function computeOrcaCountsUnion(client: DbClient, access: V3Access, now = new Date()): Promise<OrcaOverviewCountsDTO> {
  const orcaIds = [...access.orcaProjectIds];
  const projectIds = [...access.projectIds];
  // 成员规则只认现存节点上的检出：stale 实例（节点 / 主机已删除）及其检出不进入实例集合与项目计数
  const memberSetups = orcaIds.length
    ? await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({ where: { projectId: { in: orcaIds }, removedAt: null }, select: { projectId: true, instanceId: true } }))
    : [];
  const memberInstanceIds = new Set(memberSetups.map((x) => x.instanceId));
  const allInstanceIds = new Set([...access.scope.ownedInstanceIds, ...memberInstanceIds]);
  const instances = allInstanceIds.size
    ? await client.orcaInstance.findMany({ where: { id: { in: [...allInstanceIds] }, authority: "bridge" } })
    : [];
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const onlineIds = new Set(instances.filter((i) => isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)).map((i) => i.id));
  // 离线配对仅统计自有实例发出的链路
  const peerLinks = access.scope.ownedInstanceIds.size
    ? await client.orcaPeerLink.findMany({ where: { fromInstanceId: { in: [...access.scope.ownedInstanceIds] } } })
    : [];
  const deadPeerLinks = peerLinks.filter((l) => !l.reachable && (!l.peerInstanceId || !onlineIds.has(l.peerInstanceId))).length;

  // 逻辑项目：所有规则（仅自有实例上的 setup 参与跨机判定）∪ 成员规则（沿用成员口径），按项目去重
  const ownedProjects = access.ownedOrcaProjectIds.size
    ? await client.orcaProject.findMany({
        where: { id: { in: [...access.ownedOrcaProjectIds] } },
        include: { hostSetups: { where: { removedAt: null, instanceId: { in: [...access.scope.ownedInstanceIds] } }, select: { instanceId: true } } },
      })
    : [];
  const memberProjects = orcaIds.length
    ? await liveSetupProjects(client, { id: { in: orcaIds }, hostSetups: { some: { removedAt: null } } })
    : [];
  const projectIdSet = new Set<string>();
  let crossMachine = 0;
  for (const pr of ownedProjects) {
    projectIdSet.add(pr.id);
    if (new Set(pr.hostSetups.map((x) => x.instanceId)).size > 1) crossMachine++;
  }
  for (const pr of memberProjects) {
    if (projectIdSet.has(pr.id)) continue;
    projectIdSet.add(pr.id);
    if (new Set(pr.hostSetups.map((x) => x.instanceId)).size > 1) crossMachine++;
  }

  const botIdSet = new Set(access.scope.botIds);

  const workers = await client.orcaWorker.findMany({ where: { settledAt: null, state: { notIn: [...SETTLED_WORKER_STATES] } }, take: 500 });
  const visibleWorkers = await filterVisibleWorkers(client, access, workers);

  // 会话：自有主机 / 可用 Bot 的会话 ∪ 共享到成员可见项目的会话，按 orcaSessionId 去重
  const sessionWhere: Record<string, unknown>[] = privateSessionOr(access.scope) as Record<string, unknown>[];
  if (projectIds.length) sessionWhere.push({ sharedProjectId: { in: projectIds } });
  const sessionRows = sessionWhere.length
    ? await client.orcaSession.findMany({ where: { OR: sessionWhere }, select: { orcaSessionId: true } })
    : [];

  return {
    instancesOnline: onlineIds.size,
    instancesTotal: instances.length,
    deadPeerLinks,
    projects: projectIdSet.size,
    crossMachineProjects: crossMachine,
    bots: botIdSet.size,
    runningWorkers: visibleWorkers.length,
    sessions: new Set(sessionRows.map((x) => x.orcaSessionId)).size,
  };
}

export async function loadOrcaOverview(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);
  const now = new Date();
  const counts = await computeOrcaCountsUnion(client, access, now);
  // stale 实例（nodeId / legacyHostId 悬挂在已删除节点或主机上）不进入实例列表、名称映射与在线状态
  const allBridgeInstances = await client.orcaInstance.findMany({ where: { authority: "bridge" }, orderBy: { name: "asc" } });
  const staleInstanceIds = await loadStaleInstanceIds(client, allBridgeInstances.map((i) => i.id));
  const instances = allBridgeInstances.filter((i) => !staleInstanceIds.has(i.id));
  const ownsInst = (id: string | null | undefined) => ownsInstance(access, id);
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const online = new Map(instances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)]));

  const [needsItems, oaRuns] = await Promise.all([
    client.orcaBotItem.findMany({
      where: { status: { in: [...NEEDS_YOU_STATUSES] } },
      include: { bot: true },
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
    client.taskOrcaRun.findMany({
      where: { status: { in: [...PENDING_RUN_STATUSES] } },
      include: {
        assignedBot: { select: { id: true, name: true, instanceId: true } },
        task: { select: { id: true, no: true, title: true, projectId: true, reporterId: true, assigneeId: true, project: { select: { code: true, name: true } } } },
      },
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
  ]);

  // 批量解析 Bot 事项所属的 OrcaSession.id、回复送达状态以及轻量任务关联
  const chatOrcaIds = [...new Set(needsItems.map((it) => it.chatOrcaId).filter((x): x is string => !!x))];
  const itemChatSessions = chatOrcaIds.length
    ? await client.orcaSession.findMany({
        where: { orcaSessionId: { in: chatOrcaIds } },
        select: { id: true, orcaSessionId: true, instanceId: true, hostId: true, botId: true, sharedProjectId: true },
        orderBy: [{ sessionKind: "asc" }, { lastActivityAt: "desc" }],
      })
    : [];
  const visibleItemChatSessions = itemChatSessions.filter((s) => canSeePrivateSession(access.scope, s) || (!!s.sharedProjectId && access.projectIds.has(s.sharedProjectId)));
  const chatSessionByItem = (bot: { instanceId: string | null; hostId: string } | null, chatOrcaId: string | null): string | null => {
    if (!chatOrcaId) return null;
    const exact = visibleItemChatSessions.find(
      (s) => s.orcaSessionId === chatOrcaId && ((bot?.instanceId && s.instanceId === bot.instanceId) || (bot && s.hostId === bot.hostId)),
    );
    return (exact ?? visibleItemChatSessions.find((s) => s.orcaSessionId === chatOrcaId))?.id ?? null;
  };

  // 为 BOT_LED 的 oaRuns 预加载关联的 OrcaBotItem（即便状态刚变更也能准确读取）
  const runBotItemPairs = oaRuns
    .filter((r) => r.workMode === "BOT_LED" && r.botItemUid)
    .map((r) => ({ botId: r.assignedBotId, uid: r.botItemUid! }));
  const extraItems = runBotItemPairs.length
    ? await client.orcaBotItem.findMany({
        where: { OR: runBotItemPairs.map((p) => ({ botId: p.botId, uid: p.uid })) },
        include: { bot: true },
      })
    : [];
  const itemByBotUid = new Map<string, (typeof needsItems)[number]>();
  for (const it of [...extraItems, ...needsItems]) {
    itemByBotUid.set(`${it.botId}|${it.uid}`, it);
  }

  const normalizedByKey = new Map<string, DecisionSet | null>();
  for (const [k, it] of itemByBotUid.entries()) {
    normalizedByKey.set(k, normalizeDecision(it.questionJson));
  }

  const replyStates = await loadBotItemReplyStates(
    client,
    [...itemByBotUid.values()].map((it) => ({
      botId: it.botId,
      uid: it.uid,
      eventId: normalizedByKey.get(`${it.botId}|${it.uid}`)?.eventId ?? null,
      hostOnline: it.bot?.instanceId ? online.get(it.bot.instanceId) ?? null : null,
    })),
  );

  // 轻量任务关联（OrcaTaskLink）：便于在 Bot 事项拍板卡上显示关联 OA 任务芯片，并支持成员按任务查看
  // 严格经 taskVisibleWhere(client, user) + canSeeOaProject 裁剪：独立任务（projectId: null）绝不向非参与人泄露
  const pmsOk = hasPmsView(user) && (await isPmsAppEnabled(client));
  const itemSessionIds = [...new Set(itemChatSessions.map((s) => s.id))];
  const itemUidsAll = [...new Set(needsItems.map((it) => it.uid))];
  const taskLinkOr: Record<string, unknown>[] = [];
  if (itemUidsAll.length) taskLinkOr.push({ botItemUid: { in: itemUidsAll } });
  if (itemSessionIds.length) taskLinkOr.push({ sessionId: { in: itemSessionIds } });
  const visibleTaskWhere = pmsOk && taskLinkOr.length ? await taskVisibleWhere(client, user) : null;
  const taskLinkRows = visibleTaskWhere
    ? await client.orcaTaskLink.findMany({
        where: {
          AND: [
            { OR: taskLinkOr },
            { task: { is: visibleTaskWhere } },
          ],
        },
        include: {
          task: {
            select: {
              id: true,
              no: true,
              projectId: true,
              reporterId: true,
              assigneeId: true,
              project: { select: { code: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      })
    : [];
  const taskLinkByUid = new Map<string, { taskId: string; taskCode: string; projectId: string | null; canDecide: boolean }>();
  const taskLinkBySession = new Map<string, { taskId: string; taskCode: string; projectId: string | null; canDecide: boolean }>();
  const canDecideByTaskId = new Map<string, boolean>();
  for (const l of taskLinkRows) {
    if (l.task.projectId && !canSeeOaProject(access, l.task.projectId)) continue;
    let canDecide = canDecideByTaskId.get(l.task.id);
    if (canDecide === undefined) {
      canDecide = await canApproveOrMergeOrcaTask(client, user, l.task);
      canDecideByTaskId.set(l.task.id, canDecide);
    }
    const info = { taskId: l.task.id, taskCode: taskCode(l.task), projectId: l.task.projectId, canDecide };
    if (l.botItemUid && !taskLinkByUid.has(l.botItemUid)) taskLinkByUid.set(l.botItemUid, info);
    if (l.sessionId && !taskLinkBySession.has(l.sessionId)) taskLinkBySession.set(l.sessionId, info);
  }

  const attention: OrcaAttentionItemDTO[] = [];
  const mergedBotItemKeys = new Set<string>();

  // 1) OA 任务待确认方案 / 待合并 PR（合并已关联的 BOT_LED 事项，避免重复出现两张卡）
  for (const r of oaRuns) {
    if (!accessibleOaProject(access, r.projectId)) continue;
    // orca:admin 只管理 Orca 资产：OA 任务标题 / 项目名必须再过一次该用户的 PMS 项目可见范围
    if (!canSeeOaProject(access, r.projectId)) continue;
    if (r.workMode === "BOT_LED" && r.status === "AWAITING_APPROVAL" && !canUseBot(access, r.assignedBotId)) continue;

    const canDecide = await canApproveOrMergeOrcaTask(client, user, r.task);
    const code = taskCode(r.task);
    const isBotLed = r.workMode === "BOT_LED";

    if (r.status === "AWAITING_APPROVAL") {
      if (isBotLed && r.botItemUid) {
        const key = `${r.assignedBotId}|${r.botItemUid}`;
        const linkedItem = itemByBotUid.get(key) ?? null;
        const decision = linkedItem ? normalizedByKey.get(key) ?? null : normalizeDecision(parsePlanQuestionsJson(r.questionsJson));
        const replyState = linkedItem ? replyStates.get(key) ?? null : null;
        const chatSessionId = linkedItem ? chatSessionByItem(linkedItem.bot, linkedItem.chatOrcaId) : null;
        if (linkedItem) mergedBotItemKeys.add(key);

        attention.push({
          id: `oa_task:${r.id}`,
          source: "oa_task",
          kind: "awaiting_approval",
          title: cleanRequired(r.task.title),
          detail: linkedItem ? cleanText(linkedItem.waitNote ?? linkedItem.description) ?? undefined : undefined,
          projectName: r.task.project ? cleanRequired(r.task.project.name) : undefined,
          href: `/pms/tasks/${r.taskId}`,
          severity: "action",
          oaTask: {
            taskId: r.taskId,
            taskCode: code,
            mode: "bot_led",
            decision,
            planSummary: summarizePlanMarkdown(r.planMarkdown ?? r.refinedSpecMarkdown),
            canDecide,
            version: linkedItem?.version ?? r.currentPlanVersion,
            ...(linkedItem
              ? {
                  botItem: {
                    botId: visibleBotId(access.scope, linkedItem.botId),
                    botName: visibleBotName(access.scope, linkedItem.botId, cleanRequired(linkedItem.bot?.name ?? r.assignedBot.name)),
                    uid: linkedItem.uid,
                    number: linkedItem.number,
                    version: linkedItem.version,
                    replyState,
                    chatSessionId: canUseBot(access, linkedItem.botId) ? chatSessionId : null,
                  },
                }
              : {}),
          },
          ...(linkedItem && canUseBot(access, linkedItem.botId)
            ? {
                botItem: {
                  botId: visibleBotId(access.scope, linkedItem.botId),
                  botName: visibleBotName(access.scope, linkedItem.botId, cleanRequired(linkedItem.bot?.name ?? r.assignedBot.name)),
                  uid: linkedItem.uid,
                  number: linkedItem.number,
                  version: linkedItem.version,
                  decision,
                  replyState,
                  chatSessionId,
                  questions: decisionToLegacyQuestions(decision),
                },
              }
            : {}),
          linkedTask: { taskId: r.taskId, taskCode: code, href: `/pms/tasks/${r.taskId}`, canDecide },
          createdAt: (linkedItem?.lastActivityAt ?? r.updatedAt).toISOString(),
        });
      } else {
        const planQuestions = parsePlanQuestionsJson(r.questionsJson);
        const decision = normalizeDecision(planQuestions);
        attention.push({
          id: `oa_task:${r.id}`,
          source: "oa_task",
          kind: "awaiting_approval",
          title: cleanRequired(r.task.title),
          projectName: r.task.project ? cleanRequired(r.task.project.name) : undefined,
          href: `/pms/tasks/${r.taskId}`,
          severity: "action",
          oaTask: {
            taskId: r.taskId,
            taskCode: code,
            mode: "plan",
            decision,
            planSummary: summarizePlanMarkdown(r.planMarkdown ?? r.refinedSpecMarkdown),
            canDecide,
            version: r.currentPlanVersion,
          },
          linkedTask: { taskId: r.taskId, taskCode: code, href: `/pms/tasks/${r.taskId}`, canDecide },
          createdAt: r.updatedAt.toISOString(),
        });
      }
    } else {
      // PR_READY：保持一行，主操作去任务页合并
      attention.push({
        id: `oa_task:${r.id}`,
        source: "oa_task",
        kind: "pr_ready",
        title: cleanRequired(r.task.title),
        projectName: r.task.project ? cleanRequired(r.task.project.name) : undefined,
        href: `/pms/tasks/${r.taskId}`,
        severity: "action",
        oaTask: {
          taskId: r.taskId,
          taskCode: code,
          mode: isBotLed ? "bot_led" : "plan",
          decision: null,
          planSummary: null,
          canDecide,
          version: r.currentPlanVersion,
        },
        linkedTask: { taskId: r.taskId, taskCode: code, href: `/pms/tasks/${r.taskId}`, canDecide },
        createdAt: r.updatedAt.toISOString(),
      });
    }
  }

  // 2) 独立 Bot 事项待拍板（已与可见 OA 任务合并的跳过，避免重复）：事项内容只属于可用 Bot 的所有者 / 被授权人
  for (const it of needsItems) {
    const itemBotId = visibleBotId(access.scope, it.botId);
    if (!itemBotId) continue;
    const key = `${it.botId}|${it.uid}`;
    if (mergedBotItemKeys.has(key)) continue;
    const chatSessionId = chatSessionByItem(it.bot, it.chatOrcaId);
    const lightTask = taskLinkByUid.get(it.uid) ?? (chatSessionId ? taskLinkBySession.get(chatSessionId) : undefined);
    const decision = normalizedByKey.get(key) ?? null;
    const replyState = replyStates.get(key) ?? null;
    const href = chatSessionId
      ? orcaBotChatHref(itemBotId, { session: chatSessionId, item: it.uid })
      : orcaBotChatHref(itemBotId, { item: it.uid });

    attention.push({
      id: `bot_item:${it.id}`,
      source: "bot_item",
      kind: "needs_you",
      title: cleanRequired(it.title),
      detail: cleanText(it.waitNote ?? it.description) ?? undefined,
      href,
      severity: "action",
      botItem: {
        botId: itemBotId,
        botName: visibleBotName(access.scope, it.botId, cleanRequired(it.bot?.name ?? "")),
        uid: it.uid,
        number: it.number,
        version: it.version,
        decision,
        replyState,
        chatSessionId,
        questions: decisionToLegacyQuestions(decision),
      },
      ...(lightTask ? { linkedTask: { taskId: lightTask.taskId, taskCode: lightTask.taskCode, href: `/pms/tasks/${lightTask.taskId}`, canDecide: lightTask.canDecide } } : {}),
      createdAt: (it.lastActivityAt ?? it.updatedAt).toISOString(),
    });
  }

  attention.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  const activeWorkers = await client.orcaWorker.findMany({ where: { settledAt: null, state: { notIn: [...SETTLED_WORKER_STATES] } }, orderBy: { updatedAt: "desc" }, take: 30 });
  const recentDone = await client.orcaWorker.findMany({ where: { settledAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, orderBy: { settledAt: "desc" }, take: 30 });
  const visibleActiveWorkers = await filterVisibleWorkers(client, access, activeWorkers);
  const visibleRecentDone = await filterVisibleWorkers(client, access, recentDone);
  const visibleSetups = access.orcaProjectIds.size
    ? await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({ where: { projectId: { in: [...access.orcaProjectIds] }, removedAt: null }, select: { instanceId: true } }))
    : [];
  const memberVisibleInstanceIds = new Set(visibleSetups.map((x) => x.instanceId));
  const visibleInstances = instances.filter((i) => ownsInst(i.id) || memberVisibleInstanceIds.has(i.id));
  const instanceName = new Map(instances.map((i) => [i.id, i.name]));

  const allWorkerRows = [...visibleActiveWorkers, ...visibleRecentDone];
  const wSetupIds = allWorkerRows.map((w) => w.hostSetupId).filter((x): x is string => !!x);
  const wSetups = wSetupIds.length ? await client.orcaHostSetup.findMany({ where: { id: { in: wSetupIds } }, select: { id: true, projectId: true } }) : [];
  const wSetupById = new Map(wSetups.map((x) => [x.id, x]));
  // 逻辑项目名从查看者可见的有效检出重算（手工名保留）：不带出失效检出 / 他人检出派生的名称
  const wProjectIdentities = await loadVisibleProjectIdentities(client, wSetups.map((x) => x.projectId), access.scope.ownedInstanceIds);
  const projectNameOf = (identities: typeof wProjectIdentities, projectId: string | null | undefined) => {
    const name = projectId ? identities.get(projectId)?.name : null;
    return name ? cleanRequired(name) : null;
  };
  const wtKeys = allWorkerRows.filter((w) => w.executorInstanceId && w.workspaceKey).map((w) => `${w.executorInstanceId}|${w.workspaceKey}`);
  const wtRows = wtKeys.length ? await client.orcaWorktree.findMany({ where: { removedAt: null, OR: wtKeys.map((k) => { const [instanceId, workspaceKey] = k.split("|"); return { instanceId, workspaceKey }; }) }, select: { instanceId: true, workspaceKey: true, name: true } }) : [];
  const wtName = new Map(wtRows.map((x) => [`${x.instanceId}|${x.workspaceKey}`, x.name]));
  const workerDto = (w: typeof activeWorkers[number]) => {
    const setup = w.hostSetupId ? wSetupById.get(w.hostSetupId) : null;
    const owned = ownsInst(w.executorInstanceId) || ownsInst(w.originInstanceId);
    const row = {
      dispatchId: w.dispatchId,
      title: cleanText(w.title),
      state: w.state,
      stage: w.stage,
      waitingOnHuman: w.waitingOnHuman,
      instanceName: w.executorInstanceId ? instanceName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel),
      updatedAt: w.updatedAt.toISOString(),
      agent: w.agent ?? null,
      originInstanceName: w.originInstanceId ? instanceName.get(w.originInstanceId) ?? null : null,
      executorInstanceName: w.executorInstanceId ? instanceName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel),
      crossMachine: !!(w.originInstanceId && w.executorInstanceId && w.originInstanceId !== w.executorInstanceId),
      orcaProjectId: setup?.projectId ?? null,
      projectName: projectNameOf(wProjectIdentities, setup?.projectId),
      workspaceName: w.executorInstanceId && w.workspaceKey ? wtName.get(`${w.executorInstanceId}|${w.workspaceKey}`) ?? null : null,
      activity: cleanText(w.activity),
      lastSaid: cleanText(w.lastSaid),
      startedAt: w.startedAt?.toISOString() ?? null,
    };
    return owned ? row : stripInternalHostsDeep(row);
  };

  // v4 进行中：活跃 Bot 会话与事项（仅管理员），点击直达 Bot 会话；严格排除已关闭会话（含同 orcaSessionId 已关闭行）
  const activeBotChats: {
    sessionId: string;
    botId: VisibleBotId | null;
    botName: VisibleBotName | null;
    title: string;
    state: string;
    lastSaid: string | null;
    lastActivityAt: string;
    href: string;
  }[] = [];
  const activeChatVisibility = privateSessionOr(access.scope);
  if (activeChatVisibility.length) {
    const rawActiveBotChats = await client.orcaSession.findMany({
      where: { OR: activeChatVisibility, sessionKind: "bot_chat", state: { in: ["working", "blocked"] } },
      include: { bot: { select: { id: true, name: true } }, host: { select: { nodeId: true } } },
      orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
      take: 40,
    });
    const activeOrcaIds = [...new Set(rawActiveBotChats.map((s) => s.orcaSessionId))];
    // 折叠判定只认同源副本：其它节点上同原始 id 的关闭 / 归档会话绝不折叠本节点的进行中会话
    const copies = activeOrcaIds.length
      ? await client.orcaSession.findMany({
          where: { sessionKind: "bot_chat", orcaSessionId: { in: activeOrcaIds } },
          select: { id: true, orcaSessionId: true, state: true, instanceId: true, host: { select: { nodeId: true } } },
        })
      : [];
    const chatNodeByInstance = await loadInstanceNodeIds(client, [...rawActiveBotChats, ...copies].map((r) => r.instanceId));
    const emittedBotChats: { orcaSessionId: string; instanceId: string | null; host: { nodeId: string } | null }[] = [];
    for (const s of rawActiveBotChats) {
      if (s.botId && !access.scope.botIds.has(s.botId)) continue;
      const foldedByCopy = copies.some((c) => c.id !== s.id && c.orcaSessionId === s.orcaSessionId && isFoldedTopicState(c.state) && areSameSourceSessionRows(s, c, chatNodeByInstance));
      if (isFoldedTopicState(s.state) || foldedByCopy) continue;
      if (emittedBotChats.some((emitted) => emitted.orcaSessionId === s.orcaSessionId && areSameSourceSessionRows(emitted, s, chatNodeByInstance))) continue;
      emittedBotChats.push({ orcaSessionId: s.orcaSessionId, instanceId: s.instanceId, host: s.host });
      const botId = visibleBotId(access.scope, s.botId);
      activeBotChats.push({
        sessionId: s.id,
        botId,
        botName: visibleBotName(access.scope, s.botId, s.bot ? cleanRequired(s.bot.name) : null),
        title: cleanRequired(s.title),
        state: normalizeChatState(s.state),
        lastSaid: cleanText(s.lastSaid),
        lastActivityAt: s.lastActivityAt.toISOString(),
        href: botId ? orcaBotChatHref(botId, { session: s.id }) : `/orca?tab=overview&session=${s.id}`,
      });
      if (activeBotChats.length >= 15) break;
    }
  }

  const doneDispatchIds = visibleRecentDone.map((w) => w.dispatchId);
  const doneLinks = doneDispatchIds.length ? await client.orcaBotItemLink.findMany({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: { in: doneDispatchIds } }, select: { ref: true, prJson: true } }) : [];
  const prByDispatch = new Map<string, string>();
  for (const l of doneLinks) {
    try { const pr = l.prJson ? JSON.parse(l.prJson) as { url?: unknown } : null; if (pr && typeof pr.url === "string" && pr.url) prByDispatch.set(l.ref, pr.url); } catch { /* ignore */ }
  }
  const doneRuns = doneDispatchIds.length ? await client.taskOrcaRun.findMany({ where: { remoteDispatchId: { in: doneDispatchIds }, prUrl: { not: null } }, select: { remoteDispatchId: true, prUrl: true } }) : [];
  for (const r of doneRuns) if (r.remoteDispatchId && r.prUrl && !prByDispatch.has(r.remoteDispatchId)) prByDispatch.set(r.remoteDispatchId, r.prUrl);
  const recentDoneRows: OrcaRecentDoneDTO[] = visibleRecentDone.map((w) => {
    const owned = ownsInst(w.executorInstanceId) || ownsInst(w.originInstanceId);
    const row = { ...workerDto(w), kind: "worker" as const, summary: cleanText(w.lastSaid ?? w.activity), prUrl: prByDispatch.get(w.dispatchId) ?? null, settledAt: w.settledAt?.toISOString() ?? null };
    return owned ? row : stripInternalHostsDeep(row);
  });
  if (access.scope.botIds.size) {
    const closedItems = await client.orcaBotItem.findMany({ where: { botId: { in: [...access.scope.botIds] }, closedAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, include: { bot: { select: { name: true } } }, orderBy: { closedAt: "desc" }, take: 30 });
    for (const it of closedItems) {
      const row: OrcaRecentDoneDTO = { kind: "item", botId: visibleBotId(access.scope, it.botId), botName: visibleBotName(access.scope, it.botId, cleanRequired(it.bot.name)), uid: it.uid, number: it.number, title: cleanRequired(it.title), summary: cleanText(it.closeNote), at: it.closedAt!.toISOString() };
      recentDoneRows.push(access.scope.ownedBotIds.has(it.botId) ? row : stripInternalHostsDeep(row));
    }
  }

  const memberSetupInstanceWhere = { instance: { hostSetups: { some: { projectId: { in: [...access.orcaProjectIds] }, removedAt: null } } } };
  const agentWhere = access.orcaProjectIds.size === 0
    ? { isArchived: false, removedAt: null, instanceId: { in: [...access.scope.ownedInstanceIds] } }
    : { isArchived: false, removedAt: null, OR: [{ instanceId: { in: [...access.scope.ownedInstanceIds] } }, memberSetupInstanceWhere] };
  // 分批扫描工作区（每批 200 条、最多 10 批）：候选不设 30 条上限，先做关闭 / 归档过滤再计数，
  // 避免 30 个更新的已关闭会话（残留 working 快照）把更旧的开放会话挤出 activeAgents
  const visibleActiveAgents: unknown[] = [];
  for (let batch = 0; batch < 10 && visibleActiveAgents.length < 30; batch++) {
    const agentWts = await client.orcaWorktree.findMany({ where: agentWhere, include: { instance: { select: { id: true, name: true } }, hostSetup: { select: { projectId: true } } }, orderBy: [{ lastActivityAt: "desc" }, { id: "desc" }], take: 200, skip: batch * 200 });
    if (agentWts.length === 0) break;
    const agentProjectIdentities = await loadVisibleProjectIdentities(client, agentWts.map((wt) => wt.hostSetup?.projectId), access.scope.ownedInstanceIds);
    const activeAgents: unknown[] = [];
    // 工作树 agent 快照指向他人私有 Bot 会话时整条过滤：主机 / 实例所有权与项目成员身份都不覆盖 Bot 绑定会话
    const agentVisibility = await loadSessionOrcaIdVisibility(
      client,
      agentWts.flatMap((wt) => arr(wt.agentsJson).map((a) => ({ instanceId: wt.instanceId, orcaSessionId: readWorktreeAgent(a)?.orcaSessionId }))),
      (row) => canSeeSessionProjection(access.scope, access.projectIds, row),
    );
    for (const wt of agentWts) {
      for (const a of arr(wt.agentsJson)) {
        const ao = readWorktreeAgent(a);
        if (!ao || !isActiveAgentState(ao.state)) continue;
        if (agentVisibility.staleInstanceIds.has(wt.instanceId)) continue;
        if (!canProjectSessionSnapshot(agentVisibility, { instanceId: wt.instanceId, orcaSessionId: ao.orcaSessionId }, ownsInst(wt.instanceId))) continue;
        if (!ownsInst(wt.instanceId) && !accessibleOrcaProject(access, wt.hostSetup?.projectId ?? "")) continue;
        activeAgents.push({
          workspaceKey: wt.workspaceKey, workspaceName: cleanRequired(wt.name), branch: wt.branch ?? null,
          agent: ao.agent, state: ao.state,
          tool: ownsInst(wt.instanceId) ? ao.tool : null,
          lastSaid: ownsInst(wt.instanceId) ? cleanText(ao.lastSaid) ?? null : null,
          instanceId: wt.instanceId, instanceName: cleanRequired(wt.instance.name),
          orcaProjectId: wt.hostSetup?.projectId ?? null,
          projectName: projectNameOf(agentProjectIdentities, wt.hostSetup?.projectId),
          // 先保留原始 orcaSessionId 用于关闭 / 归档过滤，过滤完成后再对非管理员脱敏置空
          orcaSessionId: ao.orcaSessionId ?? null, sessionId: null,
          updatedAt: wt.lastActivityAt?.toISOString() ?? wt.updatedAt.toISOString(),
        });
      }
    }
    const agentRows = activeAgents as { instanceId: string; orcaSessionId?: string | null; sessionId?: string | null }[];
    const resolveSessionRow = await buildSessionRowResolver(client, agentRows, (row) => canSeePrivateSession(access.scope, row) || (!!row.sharedProjectId && access.projectIds.has(row.sharedProjectId)));
    for (const a of agentRows) a.sessionId = resolveSessionRow(a.instanceId, a.orcaSessionId);
    const resolvedAgentSessionIds = [...new Set(agentRows.map((a) => a.sessionId).filter((x): x is string => !!x))];
    // 折叠态统一走 isFoldedTopicState（closed / archived / inactive，大小写与空白不敏感）
    const resolvedRows = resolvedAgentSessionIds.length
      ? await client.orcaSession.findMany({ where: { id: { in: resolvedAgentSessionIds } }, select: { id: true, state: true, hostId: true, botId: true, sharedProjectId: true } })
      : [];
    const visibleResolvedSessionIds = new Set(resolvedRows.filter((r) => canSeePrivateSession(access.scope, r) || (!!r.sharedProjectId && access.projectIds.has(r.sharedProjectId))).map((r) => r.id));
    const foldedAgentKeys = await loadFoldedSessionSnapshotKeys(client, agentRows.map((a) => ({ instanceId: a.instanceId, orcaSessionId: a.orcaSessionId ?? null })));
    const foldedAgents = new Set<unknown>(agentRows.filter((a) => !!a.orcaSessionId && foldedAgentKeys.has(sessionSnapshotKey(a.instanceId, a.orcaSessionId!))));
    for (const a of agentRows) {
      if (a.sessionId && !visibleResolvedSessionIds.has(a.sessionId)) {
        a.sessionId = null;
        a.orcaSessionId = null;
      }
    }
    // 只认快照同源副本：其它节点上同原始 id 的关闭 / 归档会话绝不折叠本节点快照
    const closedAgentSessionIds = new Set(resolvedRows.filter((r) => isFoldedTopicState(r.state)).map((r) => r.id));
    for (const a of activeAgents) {
      const row = a as { sessionId?: string | null; orcaSessionId?: string | null; state?: string | null };
      if (isFoldedTopicState(row.state)) continue;
      if (foldedAgents.has(a)) continue;
      if (row.sessionId && closedAgentSessionIds.has(row.sessionId)) continue;
      visibleActiveAgents.push(a);
      if (visibleActiveAgents.length >= 30) break;
    }
    if (agentWts.length < 200) break;
  }
  // 关闭 / 归档过滤完成之后才对非管理员脱敏：普通成员看不到 orcaSessionId 与会话行 id
  for (const a of visibleActiveAgents) {
    const row = a as { instanceId?: string; orcaSessionId?: string | null; sessionId?: string | null };
    if (!ownsInst(row.instanceId)) {
      row.orcaSessionId = null;
      row.sessionId = null;
    }
  }

  const countsOut = {
    ...counts,
    attention: attention.length,
    pendingDecisions: attention.length,
    offlinePairings: counts.deadPeerLinks,
  };

  const pendingByInstance = access.scope.ownedInstanceIds.size ? new Map((await client.orcaCommand.groupBy({ by: ["targetInstanceId"], where: { targetInstanceId: { in: [...access.scope.ownedInstanceIds] }, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, _count: { _all: true } })).map((g) => [g.targetInstanceId, g._count._all])) : new Map<string, number>();

  const dto = {
    counts: countsOut,
    attention,
    activeBotChats,
    activeWorkers: visibleActiveWorkers.map(workerDto),
    recentDone: recentDoneRows,
    activeAgents: visibleActiveAgents,
    instances: visibleInstances.map((i) => ownsInst(i.id)
      ? { id: i.id, name: cleanRequired(i.name), platform: i.platform, online: online.get(i.id) === true, lastHeartbeatAt: i.lastHeartbeatAt?.toISOString() ?? null,
          orcaVersion: i.orcaVersion ?? null, bridgeVersion: i.bridgeVersion, protocolVersion: i.protocolVersion,
          lastActivitySyncAt: i.lastActivitySyncAt?.toISOString() ?? null, lastInventoryAt: i.lastInventoryAt?.toISOString() ?? null,
          pendingCommands: pendingByInstance.get(i.id) ?? 0 }
      : stripInternalHostsDeep({ id: i.id, name: cleanRequired(i.name), online: online.get(i.id) === true })),
  };
  // 行级投影已在构造时裁剪（非自有行经 stripInternalHostsDeep 脱敏），直接返回
  return dto;
}

/**
 * 轻量同口径待拍板 / 待合并计数（供 /work 工作台指标卡复用）：
 * 与 loadOrcaOverview 保持完全一致的 BOT_LED 去重、项目可见性（canSeeOaProject）与独立任务可见性（taskVisibleWhere）口径。
 */
export async function countOrcaAttention(client: DbClient, user: OrcaActor): Promise<number> {
  await assertOrcaPluginEnabled(client);
  const access = await resolveV3Access(client, user);

  const [needsItems, oaRuns] = await Promise.all([
    client.orcaBotItem.findMany({
      where: { status: { in: [...NEEDS_YOU_STATUSES] } },
      select: { id: true, botId: true, uid: true, chatOrcaId: true, bot: { select: { instanceId: true, hostId: true } } },
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
    client.taskOrcaRun.findMany({
      where: { status: { in: [...PENDING_RUN_STATUSES] } },
      select: { id: true, projectId: true, status: true, workMode: true, assignedBotId: true, botItemUid: true },
      orderBy: { updatedAt: "desc" },
      take: 50,
    }),
  ]);

  const needsItemKeys = new Set(needsItems.map((it) => `${it.botId}|${it.uid}`));
  const mergedBotItemKeys = new Set<string>();
  let total = 0;

  for (const r of oaRuns) {
    if (!accessibleOaProject(access, r.projectId)) continue;
    if (!canSeeOaProject(access, r.projectId)) continue;
    if (r.status === "AWAITING_APPROVAL" && r.workMode === "BOT_LED" && !canUseBot(access, r.assignedBotId)) continue;
    total++;
    if (r.status === "AWAITING_APPROVAL" && r.workMode === "BOT_LED" && r.botItemUid) {
      const key = `${r.assignedBotId}|${r.botItemUid}`;
      if (needsItemKeys.has(key)) mergedBotItemKeys.add(key);
    }
  }

  for (const it of needsItems) {
    if (mergedBotItemKeys.has(`${it.botId}|${it.uid}`)) continue;
    if (canUseBot(access, it.botId)) total++;
  }
  return total;
}
