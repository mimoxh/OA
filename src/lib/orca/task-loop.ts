/**
 * Orca Phase 2 任务自动研发全闭环服务（不依赖 next/*，供 RSC / API / Server Actions / 测试共用）。
 *
 * 状态机：
 * DRAFT -> QUEUED -> PLANNING -> AWAITING_APPROVAL -> DEVELOPING -> QA_REVIEWING -> PR_READY
 *   ├─ CHANGES_REQUESTED -> DEVELOPING -> QA_REVIEWING -> PR_READY
 *   └─ MERGING -> MERGED（同时推进 Task.status = DONE，可选触发合并后专职 Bot 接力）
 * PLANNING -> HANDED_OFF（Bridge 3.7.2 起：规划 / 改稿只在 Orca 开话题，之后在 Orca 里谈；「再发一轮」回到 QUEUED）
 * 任意活跃阶段 -> FAILED（可重试）| CANCELED（已中止）
 *
 * 权限铁律：
 * - 派单 / 专职 Bot 会诊：需插件已启用 + orca:dispatch + 任务编辑权 + 目标仓/Bot 均属于当前项目白名单；
 * - 拍板确认 / 提交方案反馈 / 打回修改 / 合并 PR / 中止流程：
 *   服务端硬锁死仅限「超级管理员 || canManageProject(user, projectId) || task.reporterId === user.id」，
 *   违者一律 403 forbidden + recordOrcaDeniedAudit；
 * - 任务富上下文拉取（/api/orca/bridge/tasks/[taskId]/context）：
 *   关联云文档正文必须以触发人/报告人真实权限调用 getDocAccess 校验 canRead，无权绝不导出标题或正文。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { splitDocLinks } from "@/lib/base/core/doc-link";
import { extractText, parseContent } from "@/lib/docs/content";
import { getDocAccess, loadDocUser } from "@/lib/docs/access";
import { docToMarkdown } from "@/lib/docs/markdown";
import { queueTaskChanged } from "@/lib/im/task-cards";
import { getTaskHref } from "@/lib/pms/links";
import { canAssignTaskAssignee, canManageTaskCollaborators } from "@/lib/pms/access";
import { canEditTask, canViewTask } from "@/lib/pms/task-access";
import { recalledAttachmentIds, resolveTaskUploadPath } from "@/lib/pms/task-attachments";
import { taskCode } from "@/lib/pms/task-project";
import { audit, notify } from "@/lib/services/notify";
import { getStorage } from "@/lib/storage";
import { emitWorkflowEvent } from "@/lib/workflow/server/events";
import {
  enqueueOrcaCommand,
  resolveCommandTarget,
  redactJsonValue,
  upsertIncrementalSession,
  resolveCommandSessionHome,
  type IncrementalSessionPayload,
} from "./commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaDispatch,
  assertOrcaPluginEnabled,
  assertOrcaTaskAccess,
  canApproveOrMergeOrcaTask,
  findOrcaTaskAccessDenial,
  hasOrcaDispatch,
  hasOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  reloadFreshUserForTx,
  type OrcaActor,
} from "./guard";
import { assertOrcaItemBotAccess, hasOrcaBotCapability, canSeeSessionProjection, loadOwnershipScope } from "./ownership";
import { HIDDEN_VISIBLE_BOT_ID, HIDDEN_VISIBLE_BOT_NAME, visibleBotId, visibleBotName } from "./visible-bot-shared";
import { TASK_ASSIGNEE_AUDIT, loadHiddenBotIdentities, loadHiddenBotsById, redactBotIdentityDeep, redactBotIdentityText } from "./bot-identity";
import {
  assertSafeGitBranchName,
  isSafeGitBranchName,
  isSafeOrcaIdentifier,
  isSafePrNumber,
  sanitizeOrcaJsonValue,
  sanitizeOrcaOptional,
  sanitizeOrcaText,
} from "./redact";
import { memberSafeWebUrl, safeExternalWebUrl, stripInternalHostsDeep } from "./remotes";
import {
  looksLikeHostPath,
  normalizeBotRoleTag,
  normalizeExecutionMode,
  normalizeMergeStrategy,
  normalizeRunStatus,
  ORCA_EXECUTION_MODES,
  ORCA_MERGE_STRATEGIES,
  parseCommitsJson,
  parsePlanAnswersJson,
  parsePlanQuestionsJson,
  parseRemotesJson,
  safeJsonObject,
  sanitizeWorktreeId,
  type OrcaCommit,
  type OrcaExecutionMode,
  type OrcaMergeStrategy,
  type OrcaPlanAnswersRecord,
  type OrcaPlanQuestion,
  type OrcaRunStatus,
  type TaskOrcaEventDTO,
  type TaskOrcaPlanRevisionDTO,
  type TaskOrcaRunDTO,
  ORCA_HANDED_OFF_TEXT,
} from "./types";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { publishTaskRunEvent } from "./task-run-events";
import { taskCompleteReceiptWritesSession, taskRunProgressWrites, taskRunReceiptScope, type TaskRunProgressField } from "./run-write-policy";
import { loadBotItemReplyStates } from "./v3/bot-item-store";
import {
  BOT_LED_HANDOFF_EVENT_TITLE,
  BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX,
  BOT_LED_PRIVATE_ERROR_TEXT,
  BOT_LED_PRIVATE_EVENT_TEXT,
  botItemQuestions,
  enqueueBotItemReply,
} from "./v3/bot-led";
import { orcaRunWrites, runSqliteImmediateTx, type OrcaWriteTx } from "./v3/tx";
import {
  assertRunRoundUnchanged,
  botItemHistoryKey,
  botLedRoundMarker,
  isRoundBoundTaskCommand,
  requiresRoundTokenMatch,
  runRoundConflictError,
  loadRoundStartedAt,
  runRoundLockWhere,
} from "./v3/round";
import { decisionToLegacyQuestions, normalizeDecision } from "./v3/decision";
import { isInstanceOnline } from "./v3/instance-online";
import { arr, itemStatusKey, readWorktreeAgent } from "./v3/view-helpers";
import { resolveDispatchHostSetup } from "./v3/dispatch-host";
import { isTopicHandoffReceipt, readStoredTopicHandoff, saveTopicHandoff, TOPIC_HANDOFF_EVENT_TITLE, visibleTopicHandoff } from "./topic-handoff";
import { applyUnboundDeliveryComplete, applyUnboundDeliveryFail, cancelUnboundDeliveries, UNBOUND_DELIVERY_COMMAND } from "./unbound-delivery";
import { canProjectSessionSnapshot, canViewerAccessSessionRow, isInstanceTombstone, loadFailClosedHiddenWorkerDispatchIds, loadHiddenSessionWorkerDispatchIds, loadSessionOrcaIdVisibility, loadStaleInstanceIds, loadVisibleSessionRowIds } from "./v3/session-link";
import { resolveV3Access } from "./v3/access";
import { includingRemovedOrcaRows } from "./v3/removed-rows";
import { WORKER_ITEM_LINK_KINDS } from "./v3/ui-shared";
import { classifyRunItemEvents, DISPATCH_CONFIG_EVENT_TITLE_PREFIX, DISPATCH_NOW_EVENT_TITLE_PREFIX } from "./run-event-privacy";

const MAX_DOC_CONTENT_CHARS = 20_000;
/** 开发完成回报里的 PR 链接超过这么长视为没有（与「不合法即忽略」同一规则） */
const MAX_RECEIPT_PR_URL_CHARS = 500;
export const ACTIVE_RUN_STATUSES = new Set<OrcaRunStatus>([
  "QUEUED",
  "PLANNING",
  "AWAITING_APPROVAL",
  "DEVELOPING",
  "QA_REVIEWING",
  "CHANGES_REQUESTED",
  "MERGING",
]);


async function resolveProjectActorUserNames(client: DbClient, userIds: readonly (string | null | undefined)[]) {
  const unique = [...new Set(userIds.filter((x): x is string => !!x))];
  if (!unique.length) return new Map<string, string>();
  const rows = await client.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(rows.map((u) => [u.id, u.name]));
}

/** 读取任务的 Orca 自动研发状态与完整事件/方案历史（插件关闭或无访问权限时返回 null） */
export async function getTaskOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
): Promise<TaskOrcaRunDTO | null> {
  if (!(await isOrcaPluginEnabled(client))) return null;
  if (!(await isPmsAppEnabled(client))) return null;
  if (!hasOrcaView(user) || !hasPmsView(user)) return null;
  if (!(await canViewTask(client, user, taskId))) return null;

  const task = await client.task.findUnique({
    where: { id: taskId },
    select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
  });
  if (!task || !task.projectId) return null;

  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      targetRepo: {
        select: {
          id: true,
          displayName: true,
          remotesJson: true,
          hostId: true,
          host: { select: { name: true, online: true } },
        },
      },
      assignedBot: {
        select: {
          id: true,
          name: true,
          roleTag: true,
          specialty: true,
          virtualUser: { select: { userId: true } },
        },
      },
      sourceSession: { select: { id: true, title: true, sharedProjectId: true, hostId: true, botId: true } },
      events: { orderBy: { createdAt: "asc" }, take: 120 },
    },
  });
  if (!run) return null;

  // 事项内容跟随「事件写入时所属 Bot」的访问权，而不是当前运行模式 / 当前负责 Bot；无法可靠归属的历史事件一律按不可见处理。
  const ownership = await loadOwnershipScope(client, user);
  const eventPrivacy = classifyRunItemEvents(
    { workMode: run.workMode, assignedBotId: run.assignedBotId },
    run.events.map((e) => ({ kind: e.kind, title: e.title, payloadJson: e.payloadJson, actorBotId: e.actorBotId, actorUserId: e.actorUserId })),
  );
  const itemBotHidden = run.workMode === "BOT_LED" && !ownership.botIds.has(run.assignedBotId);
  const sessionViewer = {
    userId: user.id,
    sharedProjectIds: (await resolveV3Access(client, user)).projectIds,
  };
  const runCheckpoint = safeJsonObject(run.checkpointJson) as Record<string, unknown> | null;
  const runHandoff = run.status === "HANDED_OFF" ? readStoredTopicHandoff(runCheckpoint?.handoff) : null;
  const visibleSessionIds = await loadVisibleSessionRowIds(
    client,
    [runHandoff?.sessionId ?? null, run.planSessionId, run.devSessionId, run.qaSessionId, run.sourceSessionId, ...run.events.map((e) => e.relatedSessionId)],
    sessionViewer,
  );

  const [canApproveOrMerge, canEdit, pendingCommandCount, actorNames] = await Promise.all([
    canApproveOrMergeOrcaTask(client, user, task),
    canEditTask(client, user, task),
    client.orcaCommand.count({
      where: { taskId, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
    }),
    resolveProjectActorUserNames(
      client,
      run.events.map((e) => e.actorUserId),
    ),
  ]);

  const remotes = parseRemotesJson(run.targetRepo.remotesJson);
  const events: TaskOrcaEventDTO[] = run.events.map((e, index) => {
    const payload = safeJsonObject(e.payloadJson) ? (sanitizeOrcaJsonValue(safeJsonObject(e.payloadJson)) as Record<string, unknown>) : null;
    const privacy = eventPrivacy[index];
    const privateItemEvent = privacy.itemEvent && (!privacy.botId || !ownership.botIds.has(privacy.botId));
    const handoffNote = e.kind === "status_note" && e.title === BOT_LED_HANDOFF_EVENT_TITLE;
    const itemSyncNote = e.kind === "status_note" && e.title.startsWith(BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX);
    const neutralizeContent = privateItemEvent && (handoffNote || itemSyncNote);
    const neutralizeDecision = privateItemEvent && privacy.decision;
    const storedHandoff = readStoredTopicHandoff(payload?.topicHandoff);
    const handoff = visibleTopicHandoff(ownership, visibleSessionIds, storedHandoff);
    return {
      id: e.id,
      kind: e.kind,
      planVersion: e.planVersion,
      title: handoff?.topicTitle && e.title === TOPIC_HANDOFF_EVENT_TITLE ? `已转交 Orca 话题「${handoff.topicTitle}」，请在 Orca 中继续沟通` : sanitizeOrcaText(e.title),
      bodyMarkdown: neutralizeContent ? null : neutralizeDecision ? BOT_LED_PRIVATE_EVENT_TEXT : sanitizeOrcaOptional(e.bodyMarkdown),
      // 转交事件的 payload 里有话题标题与会话 id，一律只经 handoff 字段给出
      payload: neutralizeContent || neutralizeDecision || storedHandoff ? null : payload,
      actorUserId: e.actorUserId,
      actorUserName: e.actorUserId ? (actorNames.get(e.actorUserId) ?? null) : null,
      actorBotId: visibleBotId(ownership, e.actorBotId),
      // 看不到的（或已无法归属的）Bot 仍保留「有一只 Bot 做了这件事」，只给通用占位名
      actorBotName: visibleBotName(ownership, e.actorBotId, e.actorBotName) ?? (e.actorBotId || e.actorBotName ? HIDDEN_VISIBLE_BOT_NAME : null),
      relatedSessionId: e.relatedSessionId && visibleSessionIds.has(e.relatedSessionId) ? e.relatedSessionId : null,
      handoff,
      createdAt: e.createdAt.toISOString(),
    };
  });

  const planRevisions: TaskOrcaPlanRevisionDTO[] = events
    .filter((e) => e.kind === "plan_revision" && e.planVersion != null)
    .map((e) => {
      const p = e.payload ?? {};
      return {
        version: e.planVersion!,
        title: e.title,
        refinedSpecMarkdown: typeof p.refinedSpecMarkdown === "string" ? sanitizeOrcaText(p.refinedSpecMarkdown) : null,
        planMarkdown: typeof p.planMarkdown === "string" ? sanitizeOrcaText(p.planMarkdown) : e.bodyMarkdown,
        questions: parsePlanQuestionsJson(typeof p.questionsJson === "string" ? p.questionsJson : JSON.stringify(p.questions ?? [])),
        createdAt: e.createdAt,
        actorBotName: e.actorBotName,
        relatedSessionId: e.relatedSessionId,
      };
    });

  const consultations = events.filter((e) => e.kind === "bot_consult");

  // E11：执行现场 / BOT_LED / 恢复信号（不含任何主机路径）
  let workerRow = run.remoteDispatchId
    ? await client.orcaWorker.findUnique({ where: { dispatchId: run.remoteDispatchId } })
    : null;
  if (workerRow) {
    const hiddenWorkerDispatchIds = await loadHiddenSessionWorkerDispatchIds(
      client,
      [workerRow],
      (row) => canSeeSessionProjection(ownership, sessionViewer.sharedProjectIds, row),
      (w) => [w.executorInstanceId, w.originInstanceId].some((id) => !!id && ownership.ownedInstanceIds.has(id)),
    );
    if (hiddenWorkerDispatchIds.has(workerRow.dispatchId)) workerRow = null;
  }
  // 执行现场主机：优先 worker 上报的 executor；worker 行尚未产生时回退到 run.targetInstanceId（派发时已选定的权威主机）
  const execEffectiveInstId = workerRow?.executorInstanceId ?? run.targetInstanceId ?? null;
  const execInstanceIds = [...new Set([workerRow?.executorInstanceId, workerRow?.originInstanceId, run.targetInstanceId].filter((x): x is string => !!x))];
  const execInstances = execInstanceIds.length ? await client.orcaInstance.findMany({ where: { id: { in: execInstanceIds } }, select: { id: true, name: true, nodeId: true, lastHeartbeatAt: true, runtimeId: true, runtimeChangedAt: true, protocolVersion: true, authority: true } }) : [];
  // stale 实例（节点 / 主机已删除）的名称不进任务运行 DTO
  const staleExecInstanceIds = await loadStaleInstanceIds(client, execInstanceIds);
  const execInstName = new Map(execInstances.filter((i) => !staleExecInstanceIds.has(i.id)).map((i) => [i.id, i.name]));
  const execNodes = execInstanceIds.length ? await client.orcaBridgeNode.findMany({ where: { id: { in: execInstances.map((i) => i.nodeId).filter((x): x is string => !!x) } } }) : [];
  const execNodeById = new Map(execNodes.map((n) => [n.id, n]));
  const execOnline = new Map(execInstances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? execNodeById.get(i.nodeId) ?? null : null)]));
  const execWorktree = workerRow?.executorInstanceId && workerRow?.workspaceKey
    ? await client.orcaWorktree.findFirst({ where: { instanceId: workerRow.executorInstanceId, workspaceKey: workerRow.workspaceKey, removedAt: null }, select: { name: true, branch: true } })
    : null;

  let botLed: TaskOrcaRunDTO["botLed"] = null;
  let botLedItemQuestions: OrcaPlanQuestion[] | null = null;
  if (run.workMode === "BOT_LED" && run.botItemUid) {
    // 事项属于它自己的 Bot：任务可见不等于 Bot 可见。无权查看者拿不到事项本体（uid / 标题 / 状态 / 拍板原文一律不出 DTO），
    // 只保留 worker 运行态（标题也抹除）；questions 置空数组，绝不回退到 run 上持久化的旧问题
    const itemBotVisible = !itemBotHidden;
    const item = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: run.assignedBotId, uid: run.botItemUid } }, include: { links: { where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] } }, orderBy: { position: "asc" } } } });
    if (item) {
      const wRefs = item.links.map((l) => l.ref);
      const wRowsAll = wRefs.length ? await client.orcaWorker.findMany({ where: { dispatchId: { in: wRefs } } }) : [];
      // Fail-closed：orcaSessionId 为空、会话未入库、挂在无权 Bot 会话上，或挂在他人节点未共享的无 Bot 会话上的 Worker 整条隐藏
      // （dispatchId / 标题 / 状态一律不进 DTO）；会话存在性与权限由同一次查询判定，不留并发同步窗口。
      // 项目共享只认当前用户确有访问权的全部可见项目（pms:view 与 PMS 启用已在入口校验）
      const hiddenItemWorkerIds = await loadFailClosedHiddenWorkerDispatchIds(client, wRowsAll, sessionViewer);
      const wRows = wRowsAll.filter((w) => !hiddenItemWorkerIds.has(w.dispatchId));
      const wInstIds = [...new Set(wRows.flatMap((w) => [w.executorInstanceId, w.originInstanceId]).filter((x): x is string => !!x))];
      const wInsts = wInstIds.length ? await client.orcaInstance.findMany({ where: { id: { in: wInstIds } }, select: { id: true, name: true } }) : [];
      const staleWInstIds = await loadStaleInstanceIds(client, wInstIds);
      const wInstName = new Map(wInsts.filter((i) => !staleWInstIds.has(i.id)).map((i) => [i.id, i.name]));
      const workers = wRows.map((w) => ({
        dispatchId: w.dispatchId, title: itemBotVisible ? sanitizeOrcaOptional(w.title) : null, state: w.state, agent: w.agent ?? null,
        executorInstanceName: w.executorInstanceId ? wInstName.get(w.executorInstanceId) ?? null : null,
        crossMachine: !!(w.originInstanceId && w.executorInstanceId && w.originInstanceId !== w.executorInstanceId),
        startedAt: w.startedAt?.toISOString() ?? null, settledAt: w.settledAt?.toISOString() ?? null,
      }));
      if (itemBotVisible) {
        const decision = normalizeDecision(item.questionJson);
        const replyStates = await loadBotItemReplyStates(client, [
          { botId: run.assignedBotId, uid: item.uid, eventId: decision?.eventId ?? null, hostOnline: execEffectiveInstId ? execOnline.get(execEffectiveInstId) ?? null : null },
        ]);
        botLedItemQuestions = botItemQuestions(item);
        botLed = {
          bot: { id: visibleBotId(ownership, run.assignedBot.id) ?? HIDDEN_VISIBLE_BOT_ID, name: visibleBotName(ownership, run.assignedBot.id, sanitizeOrcaText(run.assignedBot.name)) ?? HIDDEN_VISIBLE_BOT_NAME },
          item: {
            uid: item.uid, number: item.number, title: sanitizeOrcaText(item.title), status: item.status,
            statusKey: itemStatusKey(item.status), version: item.version,
            decision,
            replyState: replyStates.get(`${run.assignedBotId}|${item.uid}`) ?? null,
            questions: decisionToLegacyQuestions(decision),
          },
          workers,
        };
      } else {
        botLedItemQuestions = [];
        botLed = {
          bot: { id: visibleBotId(ownership, run.assignedBot.id) ?? HIDDEN_VISIBLE_BOT_ID, name: visibleBotName(ownership, run.assignedBot.id, sanitizeOrcaText(run.assignedBot.name)) ?? HIDDEN_VISIBLE_BOT_NAME },
          item: null,
          workers,
        };
      }
    }
  }

  const checkpoint = runCheckpoint;
  const cpStep = typeof checkpoint?.failedStep === "string" ? checkpoint.failedStep : null;
  // failedStep 仅来自桥端/服务端落库的 checkpoint（无 checkpoint 时诚实为 null，不做关键词臆测）
  const failedStep: "push" | "pr" | "merge" | "cleanup" | null =
    cpStep && ["push", "pr", "merge", "cleanup"].includes(cpStep) ? cpStep as "push" | "pr" | "merge" | "cleanup" : null;
  // execution.currentTool：只取 Worker 自身 orcaSessionId 的同源 agent；无标识或其它会话快照对任何查看者都不可用
  let currentTool: string | null = null;
  if (workerRow?.executorInstanceId && workerRow.workspaceKey && workerRow.orcaSessionId) {
    const wtFull = await client.orcaWorktree.findFirst({ where: { instanceId: workerRow.executorInstanceId, workspaceKey: workerRow.workspaceKey, removedAt: null }, select: { agentsJson: true } });
    if (wtFull?.agentsJson) {
      const matching = arr(wtFull.agentsJson).map(readWorktreeAgent).filter((a): a is NonNullable<ReturnType<typeof readWorktreeAgent>> => !!a && a.orcaSessionId === workerRow.orcaSessionId);
      if (matching.length) {
        const snapshotVisibility = await loadSessionOrcaIdVisibility(
          client,
          [{ instanceId: workerRow.executorInstanceId, orcaSessionId: workerRow.orcaSessionId }],
          (row) => canSeeSessionProjection(ownership, sessionViewer.sharedProjectIds, row),
        );
        const canProject = canProjectSessionSnapshot(
          snapshotVisibility,
          { instanceId: workerRow.executorInstanceId, orcaSessionId: workerRow.orcaSessionId },
          ownership.ownedInstanceIds.has(workerRow.executorInstanceId),
        );
        if (canProject) {
          const active = matching.find((a) => ["working", "running"].includes(String(a.state ?? "").toLowerCase())) ?? matching[0];
          currentTool = active.tool;
        }
      }
    }
  }


  const canDispatch = canEdit && hasOrcaDispatch(user);
  // 来源会话与会话详情走同一 ACL：仅当会话行对当前用户可见时才输出标题与入口
  const sourceSessionVisible = !!run.sourceSessionId && visibleSessionIds.has(run.sourceSessionId);
  // 来源会话经项目共享可见，但其所属私有 Bot 未必可见：标题按该 Bot 的全部名称（当前名 + 更名留痕里的历史名称）脱敏
  const sourceBotHidden = sourceSessionVisible && run.sourceSession?.botId ? (await loadHiddenBotsById(client, user, [run.sourceSession.botId])).get(run.sourceSession.botId) : undefined;
  const rawSourceTitle = sanitizeOrcaOptional(run.sourceSession?.title ?? null);
  const sourceSessionTitle = rawSourceTitle && sourceBotHidden ? redactBotIdentityText(rawSourceTitle, [sourceBotHidden], { strict: true }) : rawSourceTitle;

  const isAdminViewer = ownership.ownedHostIds.has(run.targetRepo.hostId);
  const dto: TaskOrcaRunDTO = {
    id: run.id,
    workMode: run.workMode ?? null,
    execution: {
      instanceName: execEffectiveInstId ? execInstName.get(execEffectiveInstId) ?? null : null,
      instanceOnline: execEffectiveInstId ? execOnline.get(execEffectiveInstId) ?? null : null,
      workspaceName: execWorktree?.name ?? null,
      branch: workerRow ? execWorktree?.branch ?? run.workBranch ?? null : run.workBranch ?? null,
      agent: workerRow?.agent ?? null,
      startedAt: workerRow?.startedAt?.toISOString() ?? null,
      currentTool,
      lastSaid: sanitizeOrcaOptional(workerRow?.lastSaid ?? null),
      hostReason: typeof checkpoint?.hostReason === "string" ? checkpoint.hostReason : null,
    },
    pushRemoteName: run.pushRemoteName ?? null,
    botLed,
    recovery: {
      failedStep,
      canRetryStep: ["FAILED", "CANCELED"].includes(run.status),
      canCleanupWorktree: !run.worktreeCleaned && !!run.remoteWorktreeRef && ["FAILED", "CANCELED", "MERGED"].includes(run.status),
    },
    taskId: run.taskId,
    projectId: run.projectId,
    targetRepoId: run.targetRepoId,
    assignedBotId: visibleBotId(ownership, run.assignedBotId) ?? HIDDEN_VISIBLE_BOT_ID,
    baseBranch: run.baseBranch,
    workBranch: run.workBranch,
    executionMode: normalizeExecutionMode(run.executionMode),
    acceptanceNotes: sanitizeOrcaOptional(run.acceptanceNotes),
    includeDocsAndAttachments: run.includeDocsAndAttachments,
    sourceSessionId: sourceSessionVisible ? run.sourceSessionId : null,
    sourceSessionTitle: sourceSessionVisible ? sourceSessionTitle : null,
    status: normalizeRunStatus(run.status),
    statusText: sanitizeOrcaOptional(run.statusText),
    statusUpdatedAt: run.statusUpdatedAt?.toISOString() ?? null,
    handoff: visibleTopicHandoff(ownership, visibleSessionIds, runHandoff),
    currentPlanVersion: run.currentPlanVersion,
    refinedSpecMarkdown: sanitizeOrcaOptional(run.refinedSpecMarkdown),
    planMarkdown: sanitizeOrcaOptional(run.planMarkdown),
    // BOT_LED 任务始终直接从 OrcaBotItem.questionJson 归一问题，绝不信任已持久化的旧错误形状 questionsJson
    questions: itemBotHidden ? [] : botLedItemQuestions !== null ? sanitizeQuestions(botLedItemQuestions) : sanitizeQuestions(parsePlanQuestionsJson(run.questionsJson)),
    // 读取端双保险：无权查看事项 Bot 时不给回答；回答必须属于本轮（最近一次派单之后提交），上一轮残留绝不透出
    answers: itemBotHidden ? null : await loadCurrentRoundAnswers(client, run),
    commits: parseCommitsJson(run.commitShasJson).map((c) => ({
      ...c,
      message: sanitizeOrcaText(c.message),
      author: sanitizeOrcaOptional(c.author),
    })),
    prNumber: run.prNumber,
    prUrl: safeExternalWebUrl(run.prUrl),
    prState: run.prState,
    testSummary: sanitizeOrcaOptional(run.testSummary),
    qaVerdict: run.qaVerdict,
    qaSummary: sanitizeOrcaOptional(run.qaSummary),
    mergeStrategy: run.mergeStrategy ? normalizeMergeStrategy(run.mergeStrategy) : null,
    mergeCommitSha: run.mergeCommitSha,
    worktreeCleaned: run.worktreeCleaned,
    lastError: itemBotHidden && run.lastError ? BOT_LED_PRIVATE_ERROR_TEXT : sanitizeOrcaOptional(run.lastError),
    planSessionId: run.planSessionId && visibleSessionIds.has(run.planSessionId) ? run.planSessionId : null,
    devSessionId: run.devSessionId && visibleSessionIds.has(run.devSessionId) ? run.devSessionId : null,
    qaSessionId: run.qaSessionId && visibleSessionIds.has(run.qaSessionId) ? run.qaSessionId : null,
    targetRepo: {
      id: run.targetRepo.id,
      displayName: run.targetRepo.displayName,
      hostName: run.targetRepo.host.name,
      hostOnline: run.targetRepo.host.online,
      // 非 orca:admin 绝不拿到内网仓库地址（RFC1918 / .local）；有公网远端时给公网地址，否则为 null
      webUrl: isAdminViewer
        ? remotes.find((r) => r.webUrl)?.webUrl ?? null
        : remotes.map((r) => memberSafeWebUrl(r.webUrl)).find((u): u is string => !!u) ?? null,
    },
    assignedBot: {
      id: visibleBotId(ownership, run.assignedBot.id) ?? HIDDEN_VISIBLE_BOT_ID,
      name: visibleBotName(ownership, run.assignedBot.id, run.assignedBot.name) ?? HIDDEN_VISIBLE_BOT_NAME,
      roleTag: normalizeBotRoleTag(run.assignedBot.roleTag),
      specialty: run.assignedBot.specialty,
      virtualUserId: run.assignedBot.virtualUser?.userId ?? null,
    },
    planRevisions,
    consultations,
    events,
    pendingCommandCount,
    canApproveOrMerge,
    canDispatch,
    canConsult: canDispatch && run.status !== "CANCELED",
    updatedAt: run.updatedAt.toISOString(),
    createdAt: run.createdAt.toISOString(),
  };
  // 私有 Bot 身份脱敏：任务可见不等于 Bot 可见。无权查看者（含超管 / 项目管理者）保留运行态、方案、分支 / PR 与拍板能力，
  // 但拿不到负责 Bot、会诊 Bot 及事件里出现的 Bot id / 名称 / 虚拟用户 id；会话 id 一律按各会话自身 ACL 判定。
  // 结构化的 id / 名称字段在上面装配时已由 visibleBotId / visibleBotName 换成占位，这里处理其余画像字段与自由文本里的名字。
  const hiddenBots = await loadHiddenBotIdentities(client, user, {
    // 只收与本次运行实际关联的 Bot（负责 Bot、事件 / 会诊里的 Bot），不拿项目其它挂载 Bot 的名字去改写方案正文
    botIds: [run.assignedBotId, ...run.events.flatMap((e) => {
      const payload = safeJsonObject(e.payloadJson) as Record<string, unknown> | null;
      return [e.actorBotId, typeof payload?.itemBotId === "string" ? payload.itemBotId : null];
    })],
  });
  const hiddenBotIds = new Set(hiddenBots.map((h) => h.botId));
  let safeDto = dto;
  if (hiddenBots.length) {
    const assignedHidden = hiddenBotIds.has(run.assignedBotId);
    safeDto = redactBotIdentityDeep(
      {
        ...dto,
        ...(assignedHidden
          ? {
              assignedBot: { ...dto.assignedBot, roleTag: normalizeBotRoleTag(null), specialty: null, virtualUserId: null },
              recovery: dto.recovery ? { ...dto.recovery, canRetryStep: false } : dto.recovery,
            }
          : {}),
      },
      hiddenBots,
    );
  }
  // 纵深防御：成员侧整份任务研发 DTO（含方案 / 事件正文 / PR 链接）不输出任何内网 host / IP URL
  return isAdminViewer ? safeDto : stripInternalHostsDeep(safeDto);
}

// ── 1. 派单给 Orca 专职 Bot（创建 / 启动自动研发闭环） ──

export const ORCA_ACCEPTANCE_NOTES_MAX = 4000;

const dispatchTaskSchema = z.object({
  taskId: z.string().min(1),
  targetRepoId: z.string().min(1).optional(),
  assignedBotId: z.string().min(1).optional(),
  hostSetupId: z.string().min(1).optional(),
  pushRemoteName: z.string().trim().max(120).optional(),
  workMode: z.enum(["WORKER_DIRECT", "BOT_LED"]).optional(),
  baseBranch: z.string().trim().max(120).optional(),
  executionMode: z.enum(ORCA_EXECUTION_MODES).optional(),
  acceptanceNotes: z.string().trim().max(ORCA_ACCEPTANCE_NOTES_MAX).nullish(),
  includeDocsAndAttachments: z.boolean().optional().default(true),
  sourceSessionId: z.string().min(1).nullish(),
  /** false 表示仅保存 DRAFT 配置，不立即入队触发 */
  startNow: z.boolean().optional().default(true),
  /** 已 MERGED 的任务仅限项目管理员/创建人显式开启新一轮时可传 true */
  allowRestartAfterMerged: z.boolean().optional().default(false),
});

export const PROTECTED_RUN_STATUSES = new Set<OrcaRunStatus>([
  "QUEUED",
  "PLANNING",
  "AWAITING_APPROVAL",
  "DEVELOPING",
  "QA_REVIEWING",
  "PR_READY",
  "CHANGES_REQUESTED",
  "MERGING",
  "MERGED",
]);

/** 新一轮派单时必须清空的上一轮执行产物（PR / QA / 提交 / 远端句柄 / 研发会话 / Bot 工作项句柄）。 */
const FRESH_ROUND_ARTIFACT_RESET = {
  workBranch: null,
  commitShasJson: "[]",
  prNumber: null,
  prUrl: null,
  prState: null,
  testSummary: null,
  qaVerdict: null,
  qaSummary: null,
  qaRound: 0,
  mergeStrategy: null,
  mergeCommitSha: null,
  worktreeCleaned: false,
  planSessionId: null,
  devSessionId: null,
  qaSessionId: null,
  remoteDispatchId: null,
  remoteWorktreeRef: null,
  botItemUid: null,
  botItemNumber: null,
  botChatOrcaId: null,
  lastError: null,
} as const;

const {
  planSessionId: _freshPlanSessionId,
  botItemUid: _freshBotItemUid,
  botItemNumber: _freshBotItemNumber,
  botChatOrcaId: _freshBotChatOrcaId,
  ...DEVELOP_ROUND_ARTIFACT_RESET
} = FRESH_ROUND_ARTIFACT_RESET;
void _freshPlanSessionId;
void _freshBotItemUid;
void _freshBotItemNumber;
void _freshBotChatOrcaId;

/**
 * 重派开启新一轮时必须清空的跨轮交互字段：上一轮（可能属于另一个 Bot / 另一种工作模式）的提问、
 * 拍板回答与拍板人一律不带进新一轮；事项关联（botItemUid / botItemNumber / botChatOrcaId）已在 FRESH_ROUND_ARTIFACT_RESET 中清空。
 */
const FRESH_ROUND_INTERACTION_RESET = {
  questionsJson: "[]",
  answersJson: null,
  approvedAt: null,
  approvedById: null,
} as const;

/**
 * 读取端兜底：只认本轮（最近一次派单之后）提交的拍板回答。
 * 早于本轮起点、或在已有轮次起点时无法判定提交时间的回答，一律视为上一轮残留，绝不透出 / 复用 / 下发。
 */
export function currentRoundAnswers(raw: string | null | undefined, roundStartedAt: Date | null): OrcaPlanAnswersRecord | null {
  const parsed = parsePlanAnswersJson(raw);
  if (!parsed || !roundStartedAt) return parsed;
  const submittedAt = parsed.submittedAt ? Date.parse(parsed.submittedAt) : NaN;
  return Number.isFinite(submittedAt) && submittedAt >= roundStartedAt.getTime() ? parsed : null;
}

async function loadCurrentRoundAnswers(client: DbClient, run: { id: string; answersJson: string | null }): Promise<OrcaPlanAnswersRecord | null> {
  if (!run.answersJson) return null;
  return currentRoundAnswers(run.answersJson, await loadRoundStartedAt(client, run.id));
}

function checkpointRoundToken(checkpoint: Record<string, unknown> | null | undefined): string | null {
  return typeof checkpoint?.roundToken === "string" ? checkpoint.roundToken : null;
}

/** 旧轮次回执判定：交接 / 合并 / 清理 / 会诊 / 停止回执在运行已有 roundToken 时必须携带同一 token；其余指令仅在双方都有 token 且不一致时视为旧轮次。停止指令不放进 requiresRoundTokenMatch：认领逻辑仍须兼容无 token 的 legacy 停止指令。 */
export function isStaleRoundCommand(cmd: { commandType: string; payloadJson?: string | null }, run: { checkpointJson: string | null }): boolean {
  const runToken = checkpointRoundToken(safeJsonObject(run.checkpointJson));
  const payload = safeJsonObject(cmd.payloadJson);
  const cmdToken = typeof payload?.roundToken === "string" ? payload.roundToken : null;
  if (cmd.commandType === "task.bot_led_handoff") return runToken ? cmdToken !== runToken : !!cmdToken;
  if (requiresRoundTokenMatch(cmd.commandType) || cmd.commandType === "task.cancel_requested") return !!runToken && cmdToken !== runToken;
  return !!runToken && !!cmdToken && cmdToken !== runToken;
}

/** 已中止 / 已合并的运行是不可回退终态：轮次指令的进度、完成、失败回执一律不再写回，绝不复活。 */
export function isRunClosedForRoundReceipt(cmd: { commandType: string }, run: { status: string }): boolean {
  if (isRoundBoundTaskCommand(cmd.commandType)) return run.status === "CANCELED" || run.status === "MERGED";
  // 会诊不属于轮次指令（已合并后仍可接力），但已中止运行上的会诊回执同样不再写回
  return cmd.commandType === "task.bot_consult" && run.status === "CANCELED";
}

/** 回执必须作废：指令属于旧轮次，或运行已进入不可回退终态。调用方须在写锁事务内读取 run 后判定。 */
export function isRejectedRoundReceipt(
  cmd: { commandType: string; payloadJson?: string | null },
  run: { status: string; checkpointJson: string | null },
): boolean {
  return isStaleRoundCommand(cmd, run) || isRunClosedForRoundReceipt(cmd, run);
}

const RECEIPT_TX_OPTIONS = { timeout: 30_000, maxWait: 5_000 };

/** roundToken 由服务端独占：取 cmd.payload.roundToken ?? 现有 run checkpoint.roundToken，Bridge 上报的值一律不采信。 */
export function withAuthoritativeRoundToken(
  checkpoint: Record<string, unknown>,
  cmdPayloadJson: string | null | undefined,
  runCheckpointJson: string | null | undefined,
): Record<string, unknown> {
  const payload = safeJsonObject(cmdPayloadJson);
  const token = typeof payload?.roundToken === "string"
    ? payload.roundToken
    : checkpointRoundToken(safeJsonObject(runCheckpointJson));
  const next = { ...checkpoint };
  if (token) next.roundToken = token;
  else delete next.roundToken;
  return next;
}

async function activeRoundToken(client: DbClient, taskId: string): Promise<string | null> {
  const commands = await client.orcaCommand.findMany({
    where: { taskId, commandType: { in: ["task.direct_develop", "task.develop_approved"] } },
    orderBy: { createdAt: "desc" },
    take: 50,
    select: { commandType: true, payloadJson: true },
  });
  for (const command of commands) {
    const payload = safeJsonObject(command.payloadJson) as Record<string, unknown> | null;
    if (!payload) continue;
    if (command.commandType === "task.develop_approved" && payload.resumeFinalize === true) continue;
    return typeof payload.roundToken === "string" ? payload.roundToken : null;
  }
  return null;
}

function assertCheckpointCurrentRound(checkpoint: Record<string, unknown> | null | undefined, active: string | null): void {
  if (checkpointRoundToken(checkpoint) !== active) {
    throw new OrcaPluginError(409, "stale_checkpoint", "检查点不属于当前研发轮次，请重新发起重试");
  }
}

export type DispatchTaskToOrcaInput = z.input<typeof dispatchTaskSchema>;

/**
 * 派单 / 会诊写锁事务内的入口基础权限复查，必须传入 reloadFreshUserForTx 重新加载的用户。
 * 与写锁前的入口守卫（插件开关 + orca:dispatch + assertOrcaTaskAccess）逐项同义：
 * 插件启用 → orca:dispatch → PMS 应用启用 → pms:view + Orca 任务权限 → 任务在其项目数据范围内可见。
 * 事务内写的拒绝审计会随回滚丢失，拒绝时把审计文案交给 onDenied，由调用方在事务回滚后补写。
 */
async function assertDispatchEntryInTx(
  tx: DbClient,
  freshUser: OrcaActor,
  taskId: string,
  actionName: string,
  onDenied: (auditDetail: string) => void,
): Promise<void> {
  await assertOrcaPluginEnabled(tx);
  if (!hasOrcaDispatch(freshUser)) {
    onDenied(`越权访问被拦截：缺少 orca:dispatch（${actionName}）`);
    throw new OrcaPluginError(403, "forbidden", "没有调用与派单 Orca 研发 Bot 的权限（需要 orca:dispatch）");
  }
  const denial = await findOrcaTaskAccessDenial(tx, freshUser, taskId, actionName);
  if (denial) {
    onDenied(denial.auditDetail);
    throw denial.error;
  }
}


type TakeoverExpect = { botId: string; virtualUserId: string; role: "assignee" | "collaborator"; assignmentVersion: string | null };

function takeoverStaleError(): OrcaPluginError {
  return new OrcaPluginError(409, "takeover_stale", "任务负责人或协作人已变更，已放弃过期的自动接手");
}

async function assertTakeoverStateCurrent(client: DbClient, taskId: string, expect: TakeoverExpect): Promise<void> {
  if (expect.role === "assignee") {
    const [task, auditRow] = await Promise.all([
      client.task.findUnique({ where: { id: taskId }, select: { assigneeId: true } }),
      client.auditLog.findFirst({
        where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: taskId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true },
      }),
    ]);
    if (task?.assigneeId !== expect.virtualUserId || (auditRow?.id ?? null) !== expect.assignmentVersion) throw takeoverStaleError();
    return;
  }
  const count = await client.taskCollaborator.count({ where: { taskId, userId: expect.virtualUserId } });
  if (!count) throw takeoverStaleError();
}

async function assertTakeoverExpectCurrent(client: DbClient, taskId: string, botId: string, expect: TakeoverExpect): Promise<void> {
  if (botId !== expect.botId) throw takeoverStaleError();
  await assertTakeoverStateCurrent(client, taskId, expect);
}

/** Bot 所在实例此刻是否在线可投递：实例缺失、墓碑 / 失管（无 nodeId）、节点停用或心跳过期一律视为离线 */
/**
 * v5 #8 接手状态上限：协作人 Bot 的运行从不改任务状态；负责人 Bot 的运行最多推进到「进行中」「待验收」，
 * 「完成」必须由所有者、被授权人或项目管理者确认（PR 合并回执也只到待验收）。非接手运行（人工派单）保持原有推进规则。
 */
export function takeoverTaskStatusTarget(takeoverRole: string | null | undefined, next: "IN_PROGRESS" | "REVIEW" | "DONE"): "IN_PROGRESS" | "REVIEW" | "DONE" | null {
  if (takeoverRole === "collaborator") return null;
  if (takeoverRole === "assignee" && next === "DONE") return "REVIEW";
  return next;
}

/** Bot 所在实例可投递（受管、节点启用、未移除）；离线（心跳过期）也算可投递：指令排队，节点上线后领取 */
async function isBotInstanceAddressable(client: DbClient, instanceId: string | null | undefined): Promise<boolean> {
  if (!instanceId) return false;
  const instance = await client.orcaInstance.findUnique({ where: { id: instanceId } });
  if (!instance?.nodeId || isInstanceTombstone(instance) || instance.authority !== "bridge") return false;
  const node = await client.orcaBridgeNode.findUnique({ where: { id: instance.nodeId } });
  return !!node?.enabled;
}

export async function dispatchTaskToOrca(
  client: DbClient,
  user: OrcaActor,
  rawInput: DispatchTaskToOrcaInput,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void>; deferWake?: (wake: () => Promise<boolean>) => void; takeoverRole?: "assignee" | "collaborator"; takeoverExpect?: TakeoverExpect; requireBotHost?: boolean } = {},
): Promise<{
  runId: string;
  commandId: string | null;
  status: OrcaRunStatus;
  virtualUserId: string;
  hostOffline?: boolean;
  executionMode: OrcaExecutionMode;
  workMode: "WORKER_DIRECT" | "BOT_LED";
  /** 实际交接目标 Bot（BOT_LED 为主责 Bot）在写锁内的最新名称：操作人对它的访问权已在写锁内复查通过；查不到为 null */
  targetBotName: string | null;
}> {
  const takeoverRole = opts.takeoverRole ?? null;
  await assertOrcaPluginEnabled(client);
  await assertOrcaDispatch(client, user, `dispatch_task:${rawInput.taskId}`);

  const parsed = dispatchTaskSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "派单参数不正确");
  }
  const v = parsed.data;
  await assertOrcaTaskAccess(client, user, v.taskId, `dispatch_task:${v.taskId}`);

  const task = await client.task.findUnique({
    where: { id: v.taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  if (opts.takeoverExpect) {
    if (v.assignedBotId !== opts.takeoverExpect.botId) throw takeoverStaleError();
    await assertTakeoverStateCurrent(client, task.id, opts.takeoverExpect);
  }
  if (!(await canEditTask(client, user, task))) {
    throw new OrcaPluginError(403, "forbidden", "没有编辑该任务的权限，无法派单给 Orca");
  }
  if (!task.projectId || !task.project) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, "越权拦截：尝试将无项目独立任务派单给 Orca");
    throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务无法指派给 Orca，请先将任务归入已绑定 Orca 的开发项目");
  }
  // 校验目标仓库必须在当前项目的 ProjectOrcaBinding 白名单内（防篡改参数跨项目偷调仓库）
  const bindings = await client.projectOrcaBinding.findMany({
    where: { projectId: task.projectId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    include: {
      repo: {
        include: {
          host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
        },
      },
    },
  });
  if (bindings.length === 0) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.projectId, "越权拦截：尝试向未绑定 Orca 的项目派单");
    throw new OrcaPluginError(403, "project_not_bound", "当前项目尚未绑定 Orca 代码仓库，请联系管理员在项目「代码与 Orca」中绑定");
  }

  const chosenBinding = v.targetRepoId ? bindings.find((b) => b.repoId === v.targetRepoId) : bindings[0];
  if (!chosenBinding) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：目标仓库 ${v.targetRepoId} 不在项目 ${task.projectId} 的 Orca 绑定白名单内`,
    );
    throw new OrcaPluginError(403, "repo_not_bound", "所选代码仓库不属于当前项目的 Orca 绑定白名单，已拦截跨项目调用");
  }

  // 校验目标专职 Bot 必须在当前项目的 ProjectOrcaBot 白名单内
  const projectBots = await client.projectOrcaBot.findMany({
    where: { projectId: task.projectId },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    include: {
      bot: {
        include: {
          host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
        },
      },
    },
  });
  const ownership = await loadOwnershipScope(client, user);
  const usableProjectBots = projectBots.filter((pb) => ownership.botIds.has(pb.botId));
  if (projectBots.length === 0) {
    throw new OrcaPluginError(400, "no_project_bot", "当前项目尚未装配 Orca 专职 Bot，请先在项目「代码与 Orca」中装配 Bot 团队");
  }
  if (!v.assignedBotId && usableProjectBots.length === 0) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, "越权拦截：项目已挂载的 Orca Bot 均无权使用，尝试默认派单");
    throw new OrcaPluginError(400, "no_project_bot", "当前项目尚未装配 Orca 专职 Bot，请先在项目「代码与 Orca」中装配 Bot 团队");
  }
  const chosenProjectBot = v.assignedBotId ? usableProjectBots.find((pb) => pb.botId === v.assignedBotId) : usableProjectBots[0];
  if (!chosenProjectBot) {
    const mounted = projectBots.some((pb) => pb.botId === v.assignedBotId);
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      mounted
        ? `越权拦截：尝试向无权使用的 Orca Bot ${v.assignedBotId} 派单`
        : `越权拦截：专职 Bot ${v.assignedBotId} 未挂载到项目 ${task.projectId}`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", "所选 Orca 专职 Bot 未挂载到当前项目，已拦截跨项目调用");
  }

  const repo = chosenBinding.repo;
  const rawBaseBranch = v.baseBranch?.trim() || chosenBinding.targetBranch || repo.defaultBranch || repo.currentBranch || "main";
  let baseBranch: string;
  try {
    baseBranch = assertSafeGitBranchName(rawBaseBranch, "基线分支");
  } catch (e) {
    throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "基线分支名不合法");
  }
  const executionMode: OrcaExecutionMode = v.executionMode ?? normalizeExecutionMode(chosenBinding.defaultExecutionMode);
  const workMode = v.workMode ?? chosenBinding.defaultWorkMode ?? "WORKER_DIRECT";
  const leadBot = chosenBinding.leadBotId ? usableProjectBots.find((pb) => pb.botId === chosenBinding.leadBotId)?.bot : null;
  if (workMode === "BOT_LED" && chosenBinding.leadBotId && !leadBot) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：BOT_LED lead Bot ${chosenBinding.leadBotId} 无权使用，尝试派单`);
  }
  if (workMode === "BOT_LED" && (!leadBot || normalizeBotRoleTag(leadBot.roleTag) !== "coordinator")) {
    throw new OrcaPluginError(400, "lead_bot_required", "BOT_LED 模式要求项目绑定一位 coordinator 角色的 lead Bot");
  }
  const bot = workMode === "BOT_LED" && leadBot ? leadBot : chosenProjectBot.bot;
  if (opts.takeoverExpect) await assertTakeoverExpectCurrent(client, task.id, chosenProjectBot.botId, opts.takeoverExpect);
  // 自动接手的首轮规划交给 Bot 本人，指令按检出所在机器投递，所以检出必须与 Bot 同机；手动派单、直接开发与 BOT_LED 保持原选机规则
  const requireBotHost = (!!takeoverRole || opts.requireBotHost) && executionMode === "PLAN_FIRST" && workMode !== "BOT_LED"
    ? { instanceId: bot.instanceId, legacyHostId: bot.host.id }
    : undefined;
  await resolveDispatchHostSetup(client, {
    binding: chosenBinding,
    legacyRepoId: repo.id,
    botInstanceId: bot.instanceId,
    requestedHostSetupId: v.hostSetupId ?? null,
    requestedPushRemoteName: v.pushRemoteName ?? null,
    baseBranch,
    allowOffline: !!takeoverRole,
    requireBotHost,
  });
  const acceptanceNotes = sanitizeOrcaOptional(v.acceptanceNotes?.trim() || null);

  // Blocker 3 防线 A：严禁通过普通 dispatch 静默覆写待拍板/活跃/已合并的 TaskOrcaRun
  const existingRun = await client.taskOrcaRun.findUnique({
    where: { taskId: task.id },
    select: { id: true, status: true, workMode: true, assignedBotId: true, botItemUid: true },
  });
  if (existingRun) {
    const curStatus = normalizeRunStatus(existingRun.status);
    if (PROTECTED_RUN_STATUSES.has(curStatus)) {
      if (curStatus === "MERGED" && v.allowRestartAfterMerged) {
        await assertCanApproveOrMergeOrcaTask(client, user, task, "restart_merged_run");
      } else {
        await recordOrcaDeniedAudit(
          client,
          user,
          "orca_task_run",
          task.id,
          `拦截重复/越权覆写处于 ${curStatus} 状态的 TaskOrcaRun（请先由负责人中止或走审批流程）`,
        );
        throw new OrcaPluginError(
          409,
          "run_already_active",
          `当前任务研发流程处于「${curStatus}」状态，不可通过派单覆写；如需重跑请先由项目管理员或任务创建人中止`,
        );
      }
    }
  }

  // Blocker 3 防线 B：DIRECT_DEVELOP 跳过人工方案审批等价于提前拍板，仅限项目管理员或任务创建人
  if (executionMode === "DIRECT_DEVELOP") {
    await assertCanApproveOrMergeOrcaTask(client, user, task, "direct_develop");
  }

  // 来源会话统一走会话详情 ACL：不存在与无权访问同形 404，不泄露会话存在性
  let validSourceSessionId: string | null = null;
  if (v.sourceSessionId) {
    const sourceViewer = { userId: user.id, sharedProjectIds: new Set([task.projectId]) };
    if (!(await canViewerAccessSessionRow(client, v.sourceSessionId, sourceViewer))) {
      await recordOrcaDeniedAudit(client, user, "orca_session", v.sourceSessionId.slice(0, 64), "越权拦截：来源会话不存在或无权访问，已拒绝绑定为任务来源会话");
      throw new OrcaPluginError(404, "not_found", "指定的来源 Orca 会话不存在或无权访问");
    }
    validSourceSessionId = v.sourceSessionId;
  }

  // 虚拟执行者只在写锁内全部鉴权通过之后才懒创建 / 同步；写锁外只读已有绑定做快速失败，被拒绝的派单不留下任何虚拟用户写入
  const existingVirtualUser = await client.orcaBotVirtualUser.findUnique({ where: { botId: bot.id }, select: { userId: true } });
  if (takeoverRole === "collaborator") {
    if (!(await canManageTaskCollaborators(user, task, client))) {
      await recordOrcaDeniedAudit(client, user, "task", task.id, `越权拦截：无权管理协作人者尝试经 Orca 派单让协作 Bot 接手（taskId: ${task.id}）`);
      throw new OrcaPluginError(403, "forbidden", "仅任务负责人或项目管理者可管理协作者");
    }
  } else if (!(await canAssignTaskAssignee(user, task.projectId, client)) && (!existingVirtualUser || task.assigneeId !== existingVirtualUser.userId)) {
    await recordOrcaDeniedAudit(client, user, "task", task.id, `越权拦截：非项目管理者尝试经 Orca 派单变更任务负责人（taskId: ${task.id}）`);
    throw new OrcaPluginError(403, "forbidden", "仅项目管理者可安排任务负责人");
  }
  const roundToken = randomUUID();
  const now = new Date();
  const nextStatus: OrcaRunStatus = v.startNow ? "QUEUED" : "DRAFT";
  const statusText = v.startNow
    ? executionMode === "PLAN_FIRST"
      ? `已派单给 ${bot.name}，排队等待转交到 Orca 话题…`
      : `已派单给 ${bot.name}（免确认直通模式），排队等待拉起开发 Worker…`
    : "已配置 Orca 研发参数，等待手动触发";

  // 写锁外的校验只是快速失败：操作者的全部入口权限（orca:dispatch、pms:view、PMS 启用、任务可见）、任务派单权与所选 Bot
  // （含 BOT_LED lead Bot）的访问权必须在写锁事务内用最新数据复查，进入写锁前已被撤权 / 降级 / 停用的派单一律 403，
  // 0 写入运行、0 入队指令、0 虚拟执行者写入（仅事务外补写拒绝审计）
  const needsApprovalRight = executionMode === "DIRECT_DEVELOP"
    || (!!existingRun && normalizeRunStatus(existingRun.status) === "MERGED" && !!v.allowRestartAfterMerged);
  const dispatchBotIds = [...new Set([chosenProjectBot.botId, bot.id])];
  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  let deniedAudit: string | null = null;
  const denyInTx = (auditDetail: string, code: string, message: string, status = 403) => {
    deniedAudit = auditDetail;
    return new OrcaPluginError(status, code, message);
  };
  const { saved: run, queuedCommandId: commandId, queuedHostOffline, virtualUserId, targetBotName } = await runSqliteImmediateTx(client, async (tx) => {
    const freshUser = await reloadFreshUserForTx(tx, user);
    await assertDispatchEntryInTx(tx, freshUser, task.id, `dispatch_task:${task.id}`, (detail) => { deniedAudit = detail; });
    const freshTask = await tx.task.findUnique({ where: { id: task.id } });
    if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
    if (opts.takeoverExpect) await assertTakeoverExpectCurrent(tx, task.id, chosenProjectBot.botId, opts.takeoverExpect);
    if (freshTask.projectId !== task.projectId) {
      deniedAudit = "并发冲突拦截：派单提交前任务已被移到其它项目，已拒绝派单（run_changed）";
      throw runRoundConflictError();
    }
    if (!(await canEditTask(tx, freshUser, freshTask))) {
      throw denyInTx(`越权拦截：派单提交前已失去任务编辑权限（taskId: ${task.id}）`, "forbidden", "没有编辑该任务的权限，无法派单给 Orca");
    }
    if (needsApprovalRight && !(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
      throw denyInTx(
        `越权拦截：非项目管理员且非任务创建人尝试执行 ${executionMode === "DIRECT_DEVELOP" ? "direct_develop" : "restart_merged_run"}（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`,
        "forbidden",
        APPROVAL_DENIED_TEXT,
      );
    }
    const freshVirtualUser = await tx.orcaBotVirtualUser.findUnique({ where: { botId: bot.id }, select: { userId: true } });
    if (takeoverRole === "collaborator") {
      const stillCollaborator = freshVirtualUser
        ? (await tx.taskCollaborator.count({ where: { taskId: task.id, userId: freshVirtualUser.userId } })) > 0
        : false;
      if (!(await canManageTaskCollaborators(freshUser, freshTask, tx)) || !stillCollaborator) {
        throw denyInTx("越权拦截：协作 Bot 接手提交前已不再是任务协作人或操作人无权管理协作人", "forbidden", "该 Bot 已不再是任务协作人，无法接手");
      }
    } else if (!(await canAssignTaskAssignee(freshUser, task.projectId!, tx)) && (!freshVirtualUser || freshTask.assigneeId !== freshVirtualUser.userId)) {
      throw denyInTx(`越权拦截：非项目管理者尝试经 Orca 派单变更任务负责人（taskId: ${task.id}）`, "forbidden", "仅项目管理者可安排任务负责人");
    }
    for (const botId of dispatchBotIds) {
      const mounted = await tx.projectOrcaBot.count({ where: { projectId: task.projectId!, botId } });
      if (!mounted || !(await hasOrcaBotCapability(tx, freshUser, botId, "use"))) {
        throw denyInTx(
          mounted
            ? `越权拦截：派单提交前已失去 Orca Bot ${botId} 的使用权（所有者 / 授权已变更）`
            : `越权拦截：专职 Bot ${botId} 已不再挂载到项目 ${task.projectId}`,
          "bot_not_mounted",
          "所选 Orca 专职 Bot 未挂载到当前项目，已拦截跨项目调用",
        );
      }
    }
    // 实际交接目标（BOT_LED 为主责 Bot，否则为所选 Bot）对操作人可见：上面已在写锁内用最新数据复查过它的挂载与访问权（不可见早已 403）。
    // 接手提示按写锁内的最新名称带回；查不到时为 null（前端显示中性占位，绝不回退为表单所选 Bot 的名称）
    const targetBotName = (await tx.orcaBot.findUnique({ where: { id: bot.id }, select: { name: true } }))?.name ?? null;
    const freshBindings = await tx.projectOrcaBinding.findMany({
      where: { projectId: task.projectId! },
      select: { id: true, repoId: true, updatedAt: true },
    });
    if (!freshBindings.length) {
      throw denyInTx("越权拦截：派单提交前项目已解除全部 Orca 仓库绑定", "project_not_bound", "当前项目尚未绑定 Orca 代码仓库，请联系管理员在项目「代码与 Orca」中绑定");
    }
    const freshBinding = freshBindings.find((b) => b.repoId === repo.id);
    if (!freshBinding) {
      throw denyInTx(`越权拦截：派单提交前仓库 ${repo.id} 已不在项目 ${task.projectId} 的 Orca 绑定白名单内`, "repo_not_bound", "所选代码仓库不属于当前项目的 Orca 绑定白名单，已拦截跨项目调用");
    }
    if (freshBinding.id !== chosenBinding.id || freshBinding.updatedAt.getTime() !== chosenBinding.updatedAt.getTime()) {
      deniedAudit = `并发冲突拦截：派单提交前仓库 ${repo.id} 的项目绑定已被删除重建或变更，已拒绝派单（run_changed）`;
      throw runRoundConflictError();
    }
    let freshHost;
    try {
      freshHost = await resolveDispatchHostSetup(tx, {
        binding: chosenBinding,
        legacyRepoId: repo.id,
        botInstanceId: bot.instanceId,
        requestedHostSetupId: v.hostSetupId ?? null,
        requestedPushRemoteName: v.pushRemoteName ?? null,
        baseBranch,
        allowOffline: !!takeoverRole,
        requireBotHost,
      });
    } catch (error) {
      if (error instanceof OrcaPluginError) deniedAudit = `越权拦截：派单提交前目标检出已失效（${error.code}）`;
      throw error;
    }
    const freshPushRemoteName = freshHost.pushRemoteName ?? chosenBinding.pushRemoteName ?? null;
    if (validSourceSessionId && !(await canViewerAccessSessionRow(tx, validSourceSessionId, { userId: freshUser.id, sharedProjectIds: new Set([task.projectId!]) }))) {
      throw denyInTx("越权拦截：来源会话不存在或无权访问，已拒绝绑定为任务来源会话", "not_found", "指定的来源 Orca 会话不存在或无权访问", 404);
    }
    const freshExistingRun = await tx.taskOrcaRun.findUnique({
      where: { taskId: task.id },
      select: { id: true, status: true, workMode: true, assignedBotId: true, botItemUid: true },
    });
    if ((!existingRun && freshExistingRun) || (existingRun && (!freshExistingRun || freshExistingRun.status !== existingRun.status))) {
      throw runRoundConflictError();
    }
    // 自动接手：BOT_LED 的首条交接指令投递到主责 Bot 所在实例（而非检出所在实例）。该实例离线时照常排队（v5 #9，节点上线后领取）；
    // 已失管、节点停用或无法解析时按无就绪主机环境性跳过——0 run、0 交接指令；手动派单仍按既有语义排队
    if (takeoverRole && workMode === "BOT_LED" && !(await isBotInstanceAddressable(tx, bot.instanceId))) {
      throw new OrcaPluginError(409, "lead_bot_host_offline", "主责 Bot 所在主机已失管或节点已停用，Bot 暂未自动接手");
    }
    // 权限、Bot 授权与轮次复查全部通过之后才懒创建 / 同步虚拟执行者：此前任何拒绝都不产生虚拟用户或绑定写入
    const virtualUser = await ensureOrcaBotVirtualUser(tx, bot);
    const roundEventPayload = {
      roundStart: true,
      workMode,
      ...(freshExistingRun?.workMode === "BOT_LED" && freshExistingRun.botItemUid
        ? { prevItemKey: botItemHistoryKey(freshExistingRun.assignedBotId, freshExistingRun.botItemUid) }
        : {}),
    };
    const saved = await orcaRunWrites(tx).upsert({
      where: { taskId: task.id },
      create: {
        taskId: task.id,
        projectId: task.projectId!,
        targetRepoId: repo.id,
        assignedBotId: bot.id,
        baseBranch,
        workMode,
        orcaProjectRefId: freshHost.setup.projectId,
        targetHostSetupId: freshHost.setup.id,
        targetInstanceId: freshHost.setup.instanceId,
        pushRemoteName: freshPushRemoteName,
        executionMode,
        acceptanceNotes,
        includeDocsAndAttachments: v.includeDocsAndAttachments,
        sourceSessionId: validSourceSessionId,
        status: nextStatus,
        statusText,
        statusUpdatedAt: now,
        triggeredById: user.id,
        takeoverRole,
        checkpointJson: JSON.stringify({ roundToken, hostReason: freshHost.selection.reasonLabel }),
      },
      update: {
        projectId: task.projectId!,
        targetRepoId: repo.id,
        assignedBotId: bot.id,
        baseBranch,
        workMode,
        orcaProjectRefId: freshHost.setup.projectId,
        targetHostSetupId: freshHost.setup.id,
        targetInstanceId: freshHost.setup.instanceId,
        pushRemoteName: freshPushRemoteName,
        executionMode,
        acceptanceNotes,
        includeDocsAndAttachments: v.includeDocsAndAttachments,
        ...(validSourceSessionId ? { sourceSessionId: validSourceSessionId } : {}),
        status: nextStatus,
        statusText,
        statusUpdatedAt: now,
        triggeredById: user.id,
        takeoverRole,
        // 全新一轮派单：上一轮（失败 / 中止 / 已合并）的执行产物与检查点一律清空，绝不带进新一轮
        ...FRESH_ROUND_ARTIFACT_RESET,
        ...FRESH_ROUND_INTERACTION_RESET,
        checkpointJson: JSON.stringify({ roundToken, hostReason: freshHost.selection.reasonLabel }),
      },
    });

    // 重新派单开启新一轮：上一轮遗留的待执行指令一律作废（cancel_requested 无轮次状态、用于停止旧远端 Worker，保留）
    if (freshExistingRun) {
      await tx.orcaCommand.updateMany({
        where: { taskId: task.id, status: "QUEUED", commandType: { not: "task.cancel_requested" } },
        data: { status: "CANCELED", completedAt: now, claimLeaseUntil: null, errorMessage: "任务已重新派单，上一轮遗留指令已取消" },
      });
    }

    // 同步任务负责人为受控虚拟执行者（协作 Bot 接手不改写负责人：人类负责人保留）
    if (takeoverRole !== "collaborator" && freshTask.assigneeId !== virtualUser.userId) {
      await tx.task.update({
        where: { id: task.id },
        data: { assigneeId: virtualUser.userId },
      });
      await emitWorkflowEvent(tx, { type: "task.assignee_changed", entityId: task.id, from: freshTask.assigneeId, to: virtualUser.userId, actorId: user.id });
    }

    await tx.taskOrcaEvent.create({
      data: {
        runId: saved.id,
        kind: "status_note",
        title: v.startNow
          ? `${DISPATCH_NOW_EVENT_TITLE_PREFIX}${bot.name}」（${executionMode === "PLAN_FIRST" ? "转交 Orca 话题" : "直接开发提 PR"}）`
          : `${DISPATCH_CONFIG_EVENT_TITLE_PREFIX}（待触发）`,
        bodyMarkdown: `目标仓库：\`${repo.displayName}\` · 基线分支：\`${baseBranch}\`${acceptanceNotes ? `\n\n**补充验收要求**：${acceptanceNotes}` : ""}`,
        payloadJson: JSON.stringify(roundEventPayload),
        actorUserId: user.id,
        actorBotId: bot.id,
        actorBotName: bot.name,
      },
    });
    // 首轮指令与运行状态同一事务入队：并发中止 / 重派要么整体先于本次派单，要么整体在其之后，不会留下无主的旧轮次指令
    let queuedCommandId: string | null = null;
    let queuedHostOffline = false;
    if (v.startNow) {
      const commandType = workMode === "BOT_LED" ? "task.bot_led_handoff" : executionMode === "PLAN_FIRST" ? "task.plan_requested" : "task.direct_develop";
      // 首次派单路由：WORKER_DIRECT 的 nodeId / targetInstanceId / hostId / orcaRepoId 全部来自实际选定的执行 Setup 所在实例，
      // 绝不取绑定默认仓所在机（否则执行机 claim 到另一台机器名，研发会话也会落到错机的 hostKey 下）。
      const execInstance = workMode !== "BOT_LED" && freshHost.setup.instanceId
        ? await tx.orcaInstance.findUnique({ where: { id: freshHost.setup.instanceId }, select: { id: true, nodeId: true, legacyHostId: true } })
        : null;
      const route = workMode === "BOT_LED"
        ? { nodeId: bot.host.nodeId, hostId: bot.host.id as string | null, targetInstanceId: bot.instanceId }
        : execInstance
          ? { nodeId: execInstance.nodeId ?? repo.host.nodeId, hostId: execInstance.legacyHostId, targetInstanceId: execInstance.id as string | null }
          : { nodeId: repo.host.nodeId, hostId: repo.host.id as string | null, targetInstanceId: null as string | null };
      const cmd = await enqueueOrcaCommand(tx, {
        nodeId: route.nodeId,
        targetInstanceId: route.targetInstanceId ?? (await resolveCommandTarget(tx, { repoId: repo.id })).instanceId,
        hostId: route.hostId,
        projectId: task.projectId,
        taskId: task.id,
        commandType,
        payload: {
          roundToken,
          runId: saved.id,
          taskId: task.id,
          taskCode: taskCode(task),
          projectId: task.projectId,
          targetRepoId: repo.id,
          orcaRepoId: freshHost.setup.orcaRepoId,
          repoDisplayName: repo.displayName,
          hostSetupId: freshHost.setup.id,
          hostName: freshHost.options.find((o) => o.setupId === freshHost.setup.id)?.instanceName,
          workMode,
          baseBranch,
          assignedBotId: bot.id,
          orcaBotId: bot.orcaBotId,
          botName: bot.name,
          botAgent: bot.agent,
          executionMode,
          enableQaReview: chosenBinding.enableQaReview,
          pushRemoteName: freshPushRemoteName ?? undefined,
          qaAgent: chosenBinding.qaAgent ?? undefined,
          qaModel: chosenBinding.qaModel ?? undefined,
          subject: workMode === "BOT_LED" ? `OA-TASK: ${taskCode(task)} (${task.id}) [${botLedRoundMarker(roundToken)}]` : undefined,
          body: workMode === "BOT_LED" ? `OA-TASK: ${taskCode(task)} (${task.id}) [${botLedRoundMarker(roundToken)}]\n\n${sanitizeOrcaText(task.title)}` : undefined,
          includeDocsAndAttachments: v.includeDocsAndAttachments,
          acceptanceNotes,
          sourceSessionId: saved.sourceSessionId,
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (t) => wakes.push(t),
      });
      queuedCommandId = cmd.id;
      queuedHostOffline = (cmd as { hostOffline?: boolean }).hostOffline === true;
    }
    return { saved, queuedCommandId, queuedHostOffline, virtualUserId: virtualUser.userId, targetBotName };
  }, RECEIPT_TX_OPTIONS).catch(async (err) => {
    if (deniedAudit) await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, deniedAudit);
    throw err;
  });
  for (const wake of wakes) {
    if (opts.deferWake) opts.deferWake(wake);
    else void wake();
  }

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "dispatch",
    detail: `将任务 ${taskCode(task)} 派单给 Orca Bot「${bot.name}」（仓库 ${repo.displayName} @ ${baseBranch}，模式 ${executionMode}）`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);
  await publishTaskRunEvent(client, task.id, task.projectId, nextStatus, statusText);

  return {
    runId: run.id,
    commandId,
    status: nextStatus,
    virtualUserId,
    hostOffline: queuedHostOffline,
    executionMode,
    workMode: workMode === "BOT_LED" ? "BOT_LED" : "WORKER_DIRECT",
    targetBotName,
  };
}

/**
 * 任务创建或状态流转至 TODO 时，若负责人为 Orca 虚拟 Bot 且项目绑定了 triggerStatus = "ON_TODO"，
 * 自动触发一轮 Orca 规划/开发派单。
 */
export async function maybeAutoTriggerOrcaForTask(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: {
    targetRepoId?: string;
    baseBranch?: string;
    executionMode?: OrcaExecutionMode;
    acceptanceNotes?: string | null;
    forceStart?: boolean;
  } = {},
): Promise<boolean> {
  if (!(await isOrcaPluginEnabled(client))) return false;
  if (!hasOrcaDispatch(user)) return false;

  const task = await client.task.findUnique({
    where: { id: taskId },
    include: {
      assignee: { select: { id: true, isBot: true, orcaVirtualBot: { select: { botId: true } } } },
      orcaRun: { select: { id: true, status: true } },
    },
  });
  if (!task || !task.projectId || !task.assignee?.isBot || !task.assignee.orcaVirtualBot) return false;
  if (task.orcaRun && ACTIVE_RUN_STATUSES.has(normalizeRunStatus(task.orcaRun.status))) return false;

  const binding = await client.projectOrcaBinding.findFirst({
    where: {
      projectId: task.projectId,
      ...(opts.targetRepoId ? { repoId: opts.targetRepoId } : {}),
    },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
  });
  if (!binding) return false;
  // 已转交到 Orca 话题的任务只由「再发一轮」重开：否则拖动状态就会再开一个话题，或把转交记录冲掉
  if (!opts.forceStart && task.orcaRun?.status === "HANDED_OFF") return false;

  const shouldStart =
    opts.forceStart === true || (binding.triggerStatus === "ON_TODO" && task.status === "TODO");

  await dispatchTaskToOrca(client, user, {
    taskId: task.id,
    targetRepoId: binding.repoId,
    assignedBotId: task.assignee.orcaVirtualBot.botId,
    baseBranch: opts.baseBranch || binding.targetBranch || undefined,
    executionMode: opts.executionMode ?? normalizeExecutionMode(binding.defaultExecutionMode),
    acceptanceNotes: opts.acceptanceNotes ?? undefined,
    startNow: shouldStart,
  }, { requireBotHost: true });
  return shouldStart;
}

// ── 2. 方案反馈与拍板确认（硬锁死：仅项目管理员/超管 + 任务创建人） ──

const planAnswerSchema = z.object({
  questionId: z.string().min(1).max(64),
  selected: z.array(z.string().max(240)).max(20).default([]),
  note: z.string().trim().max(2000).nullish(),
});

const planActionSchema = z.object({
  answers: z.array(planAnswerSchema).max(30).default([]),
  extraFeedback: z.string().trim().max(4000).nullish(),
});

export type PlanDecisionInput = z.input<typeof planActionSchema>;

async function loadTaskAndRunForApproval(client: DbClient, user: OrcaActor, taskId: string, actionName: string) {
  await assertOrcaPluginEnabled(client);
  const task = await client.task.findUnique({
    where: { id: taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  await assertCanApproveOrMergeOrcaTask(client, user, task, actionName);

  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      targetRepo: { include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } } },
      assignedBot: { select: { id: true, orcaBotId: true, name: true, agent: true } },
    },
  });
  if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");

  const binding = await client.projectOrcaBinding.findUnique({
    where: { projectId_repoId: { projectId: run.projectId, repoId: run.targetRepoId } },
  });
  return { task, run, binding };
}

type ApprovalRun = Awaited<ReturnType<typeof loadTaskAndRunForApproval>>["run"];
type ApprovalTask = Awaited<ReturnType<typeof loadTaskAndRunForApproval>>["task"];
type FreshApprovalTask = { id: string; projectId: string | null; reporterId: string; assigneeId: string | null; status: string };

const APPROVAL_DENIED_TEXT = "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作";

/**
 * 「改运行状态 + 入队指令」的统一写入口：在同一个写锁事务内复查操作者权限、任务审批权与运行轮次快照，
 * 之后由 fn 做条件更新（runRoundLockWhere）、写事件并入队携带当轮 roundToken 的指令。
 * 并发的中止 / 重派 / 状态变化一律 409，且 0 指令入队。
 */
async function runGuardedRunWrite<R>(
  client: DbClient,
  user: OrcaActor,
  task: ApprovalTask,
  run: ApprovalRun,
  actionName: string,
  fn: (tx: OrcaWriteTx, fresh: { user: OrcaActor; task: FreshApprovalTask }) => Promise<R>,
  opts: { beforeCommit?: () => Promise<void>; requireBotAccess?: boolean } = {},
): Promise<R> {
  await opts.beforeCommit?.();
  const denied = { task: false, bot: false };
  try {
    return await runSqliteImmediateTx(client, async (tx) => {
      const freshUser = await reloadFreshUserForTx(tx, user);
      const freshTask = await tx.task.findUnique({
        where: { id: task.id },
        select: { id: true, projectId: true, reporterId: true, assigneeId: true, status: true },
      });
      if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
      if (!(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
        denied.task = true;
        throw new OrcaPluginError(403, "forbidden", APPROVAL_DENIED_TEXT);
      }
      const freshRun = await tx.taskOrcaRun.findUnique({
        where: { id: run.id },
        select: { id: true, workMode: true, assignedBotId: true, status: true, updatedAt: true, checkpointJson: true },
      });
      assertRunRoundUnchanged(run, freshRun);
      if (opts.requireBotAccess && !(await hasOrcaBotCapability(tx, freshUser, run.assignedBotId, "use"))) {
        denied.bot = true;
        throw new OrcaPluginError(403, "forbidden", "你无权使用该任务的负责 Bot，无法重试或恢复研发流程");
      }
      return fn(tx, { user: freshUser, task: freshTask });
    }, RECEIPT_TX_OPTIONS);
  } catch (err) {
    if (err instanceof OrcaPluginError && denied.task) {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：非项目管理员且非任务创建人尝试执行 ${actionName}（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`);
    } else if (err instanceof OrcaPluginError && denied.bot) {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：无权使用该任务的负责 Orca Bot（${actionName}）`);
    }
    throw err;
  }
}

/** 在写锁事务内按轮次快照条件更新 run；并发变更（中止 / 重派 / 状态变化）时抛 409。 */
async function claimRunRound(tx: OrcaWriteTx, run: ApprovalRun, data: Parameters<DbClient["taskOrcaRun"]["updateMany"]>[0]["data"]) {
  const claimed = await orcaRunWrites(tx).updateMany({ where: runRoundLockWhere(run), data });
  if (claimed.count !== 1) throw runRoundConflictError();
}

/** 当轮 roundToken：以运行 checkpoint 为准；历史运行缺 token 时回退到本轮开发指令上的 token。 */
async function currentRunRoundToken(client: DbClient, run: { taskId: string; checkpointJson: string | null }): Promise<string | undefined> {
  return checkpointRoundToken(safeJsonObject(run.checkpointJson)) ?? (await activeRoundToken(client, run.taskId)) ?? undefined;
}

type RunCommandRouteInput = {
  targetHostSetupId: string | null;
  targetInstanceId: string | null;
  targetRepoId: string;
  pushRemoteName: string | null;
  workMode: string;
  targetRepo: {
    id: string;
    orcaRepoId: string;
    displayName: string;
    host?: { id: string; nodeId: string } | null;
  };
};

async function resolveRunCommandTarget(
  client: DbClient,
  run: RunCommandRouteInput,
  binding?: { pushRemoteName?: string | null } | null,
  opts: { allowRemovedSetup?: boolean } = {},
) {
  if (run.targetHostSetupId) {
    // 已移除与不存在要分开：取消 / 清理（allowRemovedSetup）仍送到原机器，其余指令报 host_setup_removed
    const setup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: run.targetHostSetupId }), include: { instance: true } });
    if ((!setup || setup.removedAt) && opts.allowRemovedSetup && run.targetInstanceId) {
      const instance = await client.orcaInstance.findUnique({ where: { id: run.targetInstanceId } });
      if (instance?.nodeId) {
        return {
          nodeId: instance.nodeId,
          targetInstanceId: instance.id,
          hostId: instance.legacyHostId,
          orcaRepoId: setup?.orcaRepoId ?? run.targetRepo.orcaRepoId,
          repoDisplayName: setup?.displayName ?? run.targetRepo.displayName,
          hostSetupId: setup?.id ?? null,
          pushRemoteName: run.pushRemoteName,
        };
      }
    }
    if (!setup) throw new OrcaPluginError(409, "host_setup_missing", "任务运行绑定的执行主机检出已不存在，无法安全路由后续指令");
    if (setup.removedAt) throw new OrcaPluginError(409, "host_setup_removed", "任务运行绑定的执行主机检出已被移除，后续指令已拒绝入队；请重新派单选择可用宿主机");
    if (!setup.instance.nodeId) throw new OrcaPluginError(409, "host_unmanaged", "目标主机仅是远端环境视图，尚未配对受管 Bridge，无法派发指令");
    return {
      nodeId: setup.instance.nodeId,
      targetInstanceId: setup.instance.id,
      hostId: setup.instance.legacyHostId,
      orcaRepoId: setup.orcaRepoId,
      repoDisplayName: setup.displayName,
      hostSetupId: setup.id,
      pushRemoteName: run.pushRemoteName,
    };
  }
  const legacyTarget = await resolveCommandTarget(client, { repoId: run.targetRepoId });
  return {
    nodeId: run.targetRepo.host?.nodeId ?? "",
    targetInstanceId: legacyTarget.instanceId,
    hostId: run.targetRepo.host?.id ?? null,
    orcaRepoId: run.targetRepo.orcaRepoId,
    repoDisplayName: run.targetRepo.displayName,
    hostSetupId: null,
    pushRemoteName: run.pushRemoteName ?? binding?.pushRemoteName ?? null,
  };
}

function runExecutionPayloadFields(run: { targetRepoId: string; workMode: string }, target: Awaited<ReturnType<typeof resolveRunCommandTarget>>) {
  return {
    targetRepoId: run.targetRepoId,
    orcaRepoId: target.orcaRepoId,
    repoDisplayName: target.repoDisplayName,
    workMode: run.workMode,
    ...(target.hostSetupId ? { hostSetupId: target.hostSetupId } : {}),
    ...(target.pushRemoteName ? { pushRemoteName: target.pushRemoteName } : {}),
  };
}

function formatAnswersMarkdown(questions: OrcaPlanQuestion[], answers: z.output<typeof planActionSchema>): string {
  const lines: string[] = [];
  const qById = new Map(questions.map((q) => [q.id, q.question]));
  for (const a of answers.answers) {
    const qText = qById.get(a.questionId) ?? a.questionId;
    const picked = a.selected.length ? a.selected.join("、") : "（未勾选选项）";
    lines.push(`- **${qText}**：${picked}${a.note ? `（补充：${a.note}）` : ""}`);
  }
  if (answers.extraFeedback) {
    lines.push("");
    lines.push(`**补充意见**：${answers.extraFeedback}`);
  }
  return lines.join("\n").trim();
}

/** 仅提交回答/修改意见，让 Bot 更新需求规格与实施方案（产出 v2/v3…） */
export async function submitPlanFeedback(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: PlanDecisionInput,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "feedbackPlan");
  // BOT_LED 的反馈最终写入事项所属 Bot：任务拍板权不代表 Bot 访问权，在任何写入 / 校验之前统一拦截
  if (run.workMode === "BOT_LED") await assertOrcaItemBotAccess(client, user, run.assignedBotId, "task_plan_feedback");
  if (!["AWAITING_APPROVAL", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法提交方案修订意见`);
  }

  const parsed = planActionSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "反馈参数不正确");
  const cleanAnswers = {
    answers: parsed.data.answers.map((a) => ({
      questionId: a.questionId,
      selected: a.selected.map((s) => sanitizeOrcaText(s)),
      note: sanitizeOrcaOptional(a.note ?? null),
    })),
    extraFeedback: sanitizeOrcaOptional(parsed.data.extraFeedback ?? null),
    submittedById: user.id,
    submittedByName: user.name ?? "负责人",
    submittedAt: new Date().toISOString(),
  };

  const questions = parsePlanQuestionsJson(run.questionsJson);
  const bodyMd = formatAnswersMarkdown(questions, parsed.data) || "请按当前上下文进一步完善方案";
  const now = new Date();
  const statusText = `已提交第 v${Math.max(1, run.currentPlanVersion)} 版方案修订意见，等待 ${run.assignedBot.name} 更新规划…`;
  const data = {
    answersJson: JSON.stringify(cleanAnswers),
    status: "QUEUED",
    statusText,
    statusUpdatedAt: now,
    lastError: null,
  };

  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  const denied = { task: false, bot: false };
  let commandId: string;
  try {
    commandId = await runSqliteImmediateTx(client, async (tx) => {
      const freshUser = await reloadFreshUserForTx(tx, user);
      const freshTask = await tx.task.findUnique({
        where: { id: task.id },
        select: { id: true, projectId: true, reporterId: true, assigneeId: true, status: true },
      });
      if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
      if (!(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
        denied.task = true;
        throw new OrcaPluginError(403, "forbidden", "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作");
      }
      const freshRun = await tx.taskOrcaRun.findUnique({
        where: { id: run.id },
        select: { id: true, workMode: true, assignedBotId: true, status: true, updatedAt: true, checkpointJson: true },
      });
      assertRunRoundUnchanged(run, freshRun);
      if (run.workMode === "BOT_LED" && !(await hasOrcaBotCapability(tx, freshUser, run.assignedBotId, "use"))) {
        denied.bot = true;
        throw new OrcaPluginError(403, "forbidden", "无权访问该事项所属的 Bot，不能在任务里拍板");
      }
      const claimed = await orcaRunWrites(tx).updateMany({ where: runRoundLockWhere(run), data });
      if (claimed.count !== 1) throw runRoundConflictError();
      await tx.taskOrcaEvent.create({
        data: {
          runId: run.id,
          kind: "plan_feedback",
          planVersion: run.currentPlanVersion || 1,
          title: `负责人提交方案反馈（针对 v${Math.max(1, run.currentPlanVersion)}）`,
          bodyMarkdown: sanitizeOrcaText(bodyMd),
          payloadJson: JSON.stringify(run.workMode === "BOT_LED" ? { ...cleanAnswers, itemBotId: run.assignedBotId, hasPrivateItemDetail: true } : cleanAnswers),
          actorUserId: user.id,
        },
      });
      if (run.workMode === "BOT_LED") {
        const reply = await enqueueBotItemReply(tx, {
          runId: run.id,
          userId: user.id,
          decision: "feedback",
          text: bodyMd,
          submittedBy: user.name ?? "负责人",
          authorizedBotId: run.assignedBotId,
          wakeFetch: opts.wakeFetch,
          deferWake: (task) => wakes.push(task),
        });
        return reply.commandId;
      }
      const commandTarget = await resolveRunCommandTarget(tx, run, binding);
      const cmd = await enqueueOrcaCommand(tx, {
        nodeId: commandTarget.nodeId,
        targetInstanceId: commandTarget.targetInstanceId,
        hostId: commandTarget.hostId,
        projectId: run.projectId,
        taskId: task.id,
        commandType: "task.plan_feedback",
        payload: {
          ...(checkpointRoundToken(safeJsonObject(run.checkpointJson)) ? { roundToken: checkpointRoundToken(safeJsonObject(run.checkpointJson)) } : {}),
          runId: run.id,
          taskId: task.id,
          taskCode: taskCode(task),
          projectId: run.projectId,
          ...runExecutionPayloadFields(run, commandTarget),
          baseBranch: run.baseBranch,
          assignedBotId: run.assignedBotId,
          orcaBotId: run.assignedBot.orcaBotId,
          botName: run.assignedBot.name,
          botAgent: run.assignedBot.agent,
          currentPlanVersion: run.currentPlanVersion,
          planSessionId: run.planSessionId,
          answers: cleanAnswers,
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (task) => wakes.push(task),
      });
      return cmd.id;
    });
  } catch (err) {
    if (err instanceof OrcaPluginError && denied.task) {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：非项目管理员且非任务创建人尝试执行 feedbackPlan（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`);
    } else if (err instanceof OrcaPluginError && denied.bot) {
      await recordOrcaDeniedAudit(client, user, "orca_bot", run.assignedBotId, `越权拦截：提交方案反馈时 Bot 授权已失效（taskId: ${task.id}）`);
    }
    throw err;
  }
  for (const wake of wakes) void wake();
  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "feedback_plan",
    detail: run.workMode === "BOT_LED"
      ? `提交任务 ${taskCode(task)} BOT_LED 工作项反馈意见`
      : `提交任务 ${taskCode(task)} 方案修订意见，请求「${run.assignedBot.name}」更新规划`,
    userId: user.id,
  });
  if (run.workMode !== "BOT_LED") {
    await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", statusText);
  }
  return { commandId, status: "QUEUED" };
}

/** 确认方案并拍板派发隔离 Worktree Worker 开始开发（含独立 QA 挑刺开关） */
export async function approvePlanAndDevelop(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: PlanDecisionInput = {},
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void>; requireBotAccess?: boolean } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "approvePlan");
  // BOT_LED 的拍板最终写入事项所属 Bot：任务拍板权不代表 Bot 访问权，在任何写入 / 校验之前统一拦截
  if (run.workMode === "BOT_LED") await assertOrcaItemBotAccess(client, user, run.assignedBotId, "task_plan_approve");
  if (!["AWAITING_APPROVAL", "DRAFT", "FAILED", "CANCELED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法执行方案拍板`);
  }

  const parsed = planActionSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "拍板参数不正确");

  const hasNewAnswers = parsed.data.answers.length > 0 || !!parsed.data.extraFeedback;
  const cleanAnswers = hasNewAnswers
    ? {
        answers: parsed.data.answers.map((a) => ({
          questionId: a.questionId,
          selected: a.selected.map((s) => sanitizeOrcaText(s)),
          note: sanitizeOrcaOptional(a.note ?? null),
        })),
        extraFeedback: sanitizeOrcaOptional(parsed.data.extraFeedback ?? null),
        submittedById: user.id,
        submittedByName: user.name ?? "负责人",
        submittedAt: new Date().toISOString(),
      }
    : await loadCurrentRoundAnswers(client, run);

  const questions = parsePlanQuestionsJson(run.questionsJson);
  const bodyMd = hasNewAnswers ? formatAnswersMarkdown(questions, parsed.data) : "已确认当前需求规格与实施方案，批准启动编码开发。";
  const now = new Date();
  const enableQaReview = binding?.enableQaReview ?? true;
  const statusText = `方案 v${Math.max(1, run.currentPlanVersion)} 已拍板确认，正在派发隔离 Worktree 开发 Worker…`;
  const freshRound = run.status !== "AWAITING_APPROVAL";
  const oldCheckpoint = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
  const roundToken = checkpointRoundToken(oldCheckpoint) && !freshRound ? checkpointRoundToken(oldCheckpoint)! : randomUUID();
  const nextCheckpoint = freshRound
    ? {
        roundToken,
        ...(typeof oldCheckpoint.hostReason === "string" ? { hostReason: oldCheckpoint.hostReason } : {}),
      }
    : { ...oldCheckpoint, roundToken };
  const data = {
    ...(freshRound ? DEVELOP_ROUND_ARTIFACT_RESET : {}),
    checkpointJson: JSON.stringify(nextCheckpoint),
    ...(cleanAnswers ? { answersJson: JSON.stringify(cleanAnswers) } : {}),
    status: "QUEUED",
    statusText,
    statusUpdatedAt: now,
    ...(freshRound && run.approvedAt ? {} : { approvedById: user.id, approvedAt: now }),
    lastError: null,
  };

  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  const denied = { task: false, bot: false };
  let commandId: string;
  try {
    commandId = await runSqliteImmediateTx(client, async (tx) => {
      const freshUser = await reloadFreshUserForTx(tx, user);
      const freshTask = await tx.task.findUnique({
        where: { id: task.id },
        select: { id: true, projectId: true, reporterId: true, assigneeId: true, status: true },
      });
      if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
      if (!(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
        denied.task = true;
        throw new OrcaPluginError(403, "forbidden", "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作");
      }
      const freshRun = await tx.taskOrcaRun.findUnique({
        where: { id: run.id },
        select: { id: true, workMode: true, assignedBotId: true, status: true, updatedAt: true, checkpointJson: true },
      });
      assertRunRoundUnchanged(run, freshRun);
      if ((run.workMode === "BOT_LED" || opts.requireBotAccess) && !(await hasOrcaBotCapability(tx, freshUser, run.assignedBotId, "use"))) {
        denied.bot = true;
        throw new OrcaPluginError(
          403,
          "forbidden",
          run.workMode === "BOT_LED" ? "无权访问该事项所属的 Bot，不能在任务里拍板" : "你无权使用该任务的负责 Bot，无法重试或恢复研发流程",
        );
      }
      const claimed = await orcaRunWrites(tx).updateMany({ where: runRoundLockWhere(run), data });
      if (claimed.count !== 1) throw runRoundConflictError();
      if (freshTask.status === "TODO" && takeoverTaskStatusTarget(run.takeoverRole, "IN_PROGRESS")) {
        await tx.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS" } });
        await emitWorkflowEvent(tx, { type: "task.status_changed", entityId: task.id, from: freshTask.status, to: "IN_PROGRESS", actorId: user.id });
      }
      await tx.taskOrcaEvent.create({
        data: {
          runId: run.id,
          kind: "plan_approved",
          planVersion: run.currentPlanVersion || 1,
          title: `已拍板确认方案 v${Math.max(1, run.currentPlanVersion)}，派发 Worker 开发`,
          bodyMarkdown: sanitizeOrcaText(bodyMd),
          payloadJson: run.workMode === "BOT_LED"
            ? JSON.stringify(cleanAnswers ? { ...cleanAnswers, itemBotId: run.assignedBotId, hasPrivateItemDetail: true } : { itemBotId: run.assignedBotId, hasPrivateItemDetail: true })
            : cleanAnswers ? JSON.stringify(cleanAnswers) : null,
          actorUserId: user.id,
        },
      });
      if (run.workMode === "BOT_LED") {
        const reply = await enqueueBotItemReply(tx, {
          runId: run.id,
          userId: user.id,
          decision: "approve",
          text: bodyMd,
          submittedBy: user.name ?? "负责人",
          authorizedBotId: run.assignedBotId,
          wakeFetch: opts.wakeFetch,
          deferWake: (task) => wakes.push(task),
        });
        return reply.commandId;
      }
      const commandTarget = await resolveRunCommandTarget(tx, run, binding);
      const cmd = await enqueueOrcaCommand(tx, {
        nodeId: commandTarget.nodeId,
        targetInstanceId: commandTarget.targetInstanceId,
        hostId: commandTarget.hostId,
        projectId: run.projectId,
        taskId: task.id,
        commandType: "task.develop_approved",
        payload: {
          roundToken,
          runId: run.id,
          taskId: task.id,
          taskCode: taskCode(task),
          projectId: run.projectId,
          ...runExecutionPayloadFields(run, commandTarget),
          baseBranch: run.baseBranch,
          workBranch: freshRound ? null : run.workBranch,
          assignedBotId: run.assignedBotId,
          orcaBotId: run.assignedBot.orcaBotId,
          botName: run.assignedBot.name,
          botAgent: run.assignedBot.agent,
          enableQaReview,
          qaAgent: binding?.qaAgent ?? undefined,
          qaModel: binding?.qaModel ?? undefined,
          currentPlanVersion: run.currentPlanVersion,
          answers: cleanAnswers,
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (task) => wakes.push(task),
      });
      return cmd.id;
    });
  } catch (err) {
    if (err instanceof OrcaPluginError && denied.task) {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：非项目管理员且非任务创建人尝试执行 approvePlan（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`);
    } else if (err instanceof OrcaPluginError && denied.bot) {
      await recordOrcaDeniedAudit(client, user, "orca_bot", run.assignedBotId, `越权拦截：拍板确认时 Bot 授权已失效（taskId: ${task.id}）`);
    }
    throw err;
  }
  for (const wake of wakes) void wake();
  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "approve_plan",
    detail: run.workMode === "BOT_LED"
      ? `拍板确认任务 ${taskCode(task)} BOT_LED 工作项决策`
      : `拍板确认任务 ${taskCode(task)} 方案 v${Math.max(1, run.currentPlanVersion)}，派发 Worker 开始开发（独立 QA：${enableQaReview ? "开启" : "关闭"}）`,
    userId: user.id,
  });
  await queueTaskChanged(client, [task.id]);
  if (run.workMode !== "BOT_LED") {
    await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", statusText);
  }
  return { commandId, status: "QUEUED" };
}

// ── 3. 多 Bot 专项会诊 / 接力 ──

const consultBotSchema = z.object({
  botId: z.string().min(1, "请选择专职 Bot"),
  prompt: z.string().trim().min(1, "请输入会诊诉求或指令").max(3000, "会诊指令不能超过 3000 字"),
});

export async function requestBotConsult(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof consultBotSchema>,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string; runId: string }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaDispatch(client, user, `bot_consult:${taskId}`);

  const parsed = consultBotSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "会诊参数不正确");
  await assertOrcaTaskAccess(client, user, taskId, `bot_consult:${taskId}`);

  const task = await client.task.findUnique({
    where: { id: taskId },
    include: { project: { select: { id: true, code: true, name: true } } },
  });
  if (!task || !(await canViewTask(client, user, task.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  if (!(await canEditTask(client, user, task))) {
    throw new OrcaPluginError(403, "forbidden", "没有编辑该任务的权限，无法呼叫专职 Bot 会诊");
  }
  if (!task.projectId) {
    throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务不支持专职 Bot 会诊，请先归入已绑定开发项目");
  }

  // 严格校验被呼叫的 Bot 必须属于当前项目的 ProjectOrcaBot 白名单
  const consultBotId = parsed.data.botId;
  const preProjectBot = await client.projectOrcaBot.findUnique({
    where: { projectId_botId: { projectId: task.projectId, botId: consultBotId } },
    select: { id: true },
  });
  if (!preProjectBot) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：尝试呼叫未挂载到项目 ${task.projectId} 的专职 Bot（${consultBotId}）会诊`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", "所选专职 Bot 未挂载到当前项目，已拦截跨项目调用");
  }
  if (!(await hasOrcaBotCapability(client, user, consultBotId, "use"))) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：尝试呼叫无权使用的专职 Bot（${consultBotId}）会诊`,
    );
    throw new OrcaPluginError(403, "bot_not_mounted", "所选专职 Bot 未挂载到当前项目，已拦截跨项目调用");
  }

  const cleanPrompt = sanitizeOrcaText(parsed.data.prompt);
  // 以上只是快速失败。入口权限（orca:dispatch、pms:view、PMS 启用、任务可见）复查、Bot 访问权复查、运行读取 / 首次 DRAFT 创建、会诊事件与会诊指令入队全部在同一个写锁事务内完成：
  // 并发中止要么整体先于会诊（409，0 指令入队），要么整体在其之后；入队失败或撤权时首次创建的 DRAFT 一并回滚
  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  let deniedAudit: string | null = null;
  const denyInTx = (auditDetail: string, code: string, message: string) => {
    deniedAudit = auditDetail;
    return new OrcaPluginError(403, code, message);
  };
  const { cmd, run, botName } = await runSqliteImmediateTx(client, async (tx) => {
    const freshUser = await reloadFreshUserForTx(tx, user);
    await assertDispatchEntryInTx(tx, freshUser, task.id, `bot_consult:${taskId}`, (detail) => { deniedAudit = detail; });
    const freshTask = await tx.task.findUnique({ where: { id: task.id } });
    if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
    if (!(await canEditTask(tx, freshUser, freshTask))) {
      throw denyInTx(`越权拦截：会诊提交前已失去任务编辑权限（taskId: ${task.id}）`, "forbidden", "没有编辑该任务的权限，无法呼叫专职 Bot 会诊");
    }
    const projectId = freshTask.projectId;
    if (!projectId) {
      throw new OrcaPluginError(400, "standalone_not_allowed", "独立任务不支持专职 Bot 会诊，请先归入已绑定开发项目");
    }
    const projectBot = await tx.projectOrcaBot.findUnique({
      where: { projectId_botId: { projectId, botId: consultBotId } },
      include: {
        bot: {
          include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } },
        },
      },
    });
    if (!projectBot) {
      throw denyInTx(`越权拦截：尝试呼叫未挂载到项目 ${projectId} 的专职 Bot（${consultBotId}）会诊`, "bot_not_mounted", "所选专职 Bot 未挂载到当前项目，已拦截跨项目调用");
    }
    if (!(await hasOrcaBotCapability(tx, freshUser, consultBotId, "use"))) {
      throw denyInTx(`越权拦截：尝试呼叫无权使用的专职 Bot（${consultBotId}）会诊`, "bot_not_mounted", "所选专职 Bot 未挂载到当前项目，已拦截跨项目调用");
    }

    const runInclude = { targetRepo: { select: { id: true, orcaRepoId: true, displayName: true } } } as const;
    let consultRun = await tx.taskOrcaRun.findUnique({ where: { taskId: task.id }, include: runInclude });
    // 已中止的运行不再接受会诊：并发中止先提交时在此 409，0 指令入队
    if (consultRun?.status === "CANCELED") throw runRoundConflictError();
    if (!consultRun) {
      const primaryBinding = await tx.projectOrcaBinding.findFirst({
        where: { projectId },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        include: { repo: { select: { id: true, orcaRepoId: true, displayName: true, defaultBranch: true, currentBranch: true } } },
      });
      if (!primaryBinding) throw new OrcaPluginError(403, "project_not_bound", "该项目尚未绑定 Orca 代码仓库");
      consultRun = await orcaRunWrites(tx).create({
        data: {
          taskId: task.id,
          projectId,
          targetRepoId: primaryBinding.repo.id,
          assignedBotId: projectBot.bot.id,
          baseBranch: primaryBinding.targetBranch || primaryBinding.repo.defaultBranch || primaryBinding.repo.currentBranch || "main",
          executionMode: normalizeExecutionMode(primaryBinding.defaultExecutionMode),
          status: "DRAFT",
          statusText: `已呼叫 @${projectBot.bot.name} 进行专项会诊…`,
          statusUpdatedAt: new Date(),
          triggeredById: user.id,
          checkpointJson: JSON.stringify({ roundToken: randomUUID() }),
        },
        include: runInclude,
      });
    }
    const roundToken = await currentRunRoundToken(tx, consultRun);

    await tx.taskOrcaEvent.create({
      data: {
        runId: consultRun.id,
        kind: "status_note",
        title: `已发起专职 Bot 专项会诊：@${projectBot.bot.name}`,
        bodyMarkdown: cleanPrompt,
        actorUserId: user.id,
        actorBotId: projectBot.bot.id,
        actorBotName: projectBot.bot.name,
      },
    });

    const commandTarget = await resolveRunCommandTarget(tx, consultRun, null);
    const queued = await enqueueOrcaCommand(tx, {
      nodeId: projectBot.bot.host.nodeId,
      targetInstanceId: (await resolveCommandTarget(tx, { botId: projectBot.bot.id })).instanceId,
      hostId: projectBot.bot.host.id,
      projectId,
      taskId: task.id,
      commandType: "task.bot_consult",
      payload: {
        ...(roundToken ? { roundToken } : {}),
        runId: consultRun.id,
        taskId: task.id,
        taskCode: taskCode(task),
        projectId,
        ...runExecutionPayloadFields(consultRun, commandTarget),
        baseBranch: consultRun.baseBranch,
        workBranch: consultRun.workBranch,
        prUrl: consultRun.prUrl,
        prNumber: consultRun.prNumber,
        consultBotId: projectBot.bot.id,
        orcaBotId: projectBot.bot.orcaBotId,
        botName: projectBot.bot.name,
        botRoleTag: normalizeBotRoleTag(projectBot.bot.roleTag),
        botAgent: projectBot.bot.agent,
        prompt: cleanPrompt,
        triggerKind: "manual_consult",
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
      deferWake: (t) => wakes.push(t),
    });
    return { cmd: queued, run: consultRun, botName: projectBot.bot.name };
  }, RECEIPT_TX_OPTIONS).catch(async (err) => {
    if (deniedAudit) await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, deniedAudit);
    throw err;
  });
  for (const wake of wakes) void wake();

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "bot_consult",
    detail: `在任务 ${taskCode(task)} 呼叫专职 Bot「${botName}」开展专项会诊`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, run.status, `正在等待 @${botName} 回写专项会诊报告…`);
  return { commandId: cmd.id, runId: run.id };
}


// ── 4.1 QA NEEDS_REVIEW 人工复核 ──

const qaReviewSchema = z.object({
  decision: z.enum(["PASS", "BLOCK"]),
  note: z.string().trim().max(4000).optional(),
});

export async function reviewQaNeedsReview(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof qaReviewSchema>,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string | null; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "qaReview");
  if (run.status !== "QA_REVIEWING" || run.qaVerdict !== "NEEDS_REVIEW") {
    throw new OrcaPluginError(409, "invalid_state", "当前运行不处于 QA 人工复核状态");
  }
  const parsed = qaReviewSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", "复核决定必须为 PASS 或 BLOCK");
  const activeToken = await activeRoundToken(client, taskId);
  assertCheckpointCurrentRound((safeJsonObject(run.checkpointJson) ?? null) as Record<string, unknown> | null, activeToken);
  const note = sanitizeOrcaOptional(parsed.data.note ?? null);
  const now = new Date();

  if (parsed.data.decision === "PASS") {
    const storedCheckpoint = safeJsonObject(run.checkpointJson) as Record<string, unknown> | null;
    const checkpointWorkBranch = typeof storedCheckpoint?.workBranch === "string" ? storedCheckpoint.workBranch : run.workBranch;
    const checkpointWorktree = typeof storedCheckpoint?.remoteWorktreeRef === "string" ? storedCheckpoint.remoteWorktreeRef : run.remoteWorktreeRef;
    if (!storedCheckpoint || !checkpointWorkBranch || !checkpointWorktree) {
      throw new OrcaPluginError(409, "checkpoint_missing", "缺少可续跑收尾流程的 checkpoint，无法安全放行 QA 人工复核");
    }
    const checkpoint = { ...storedCheckpoint, step: "awaiting_qa_human", qaHumanVerdict: "PASS" };
    const wakes: (() => Promise<boolean>)[] = [];
    const cmd = await runGuardedRunWrite(client, user, task, run, "qaReview", async (tx) => {
      await claimRunRound(tx, run, { qaVerdict: "PASS", qaSummary: note ?? run.qaSummary, status: "QUEUED", statusText: "QA 人工复核通过，继续推送分支并创建/更新 PR…", statusUpdatedAt: now, lastError: null });
      const commandTarget = await resolveRunCommandTarget(tx, run, binding);
      const queued = await enqueueOrcaCommand(tx, {
        nodeId: commandTarget.nodeId,
        targetInstanceId: commandTarget.targetInstanceId,
        hostId: commandTarget.hostId,
        projectId: run.projectId,
        taskId: task.id,
        commandType: "task.develop_approved",
        payload: {
          roundToken: checkpointRoundToken(checkpoint),
          runId: run.id,
          taskId: task.id,
          taskCode: taskCode(task),
          projectId: run.projectId,
          ...runExecutionPayloadFields(run, commandTarget),
          baseBranch: run.baseBranch,
          workBranch: run.workBranch,
          resumeFinalize: true,
          checkpoint,
          assignedBotId: run.assignedBotId,
          orcaBotId: run.assignedBot.orcaBotId,
          botName: run.assignedBot.name,
          botAgent: run.assignedBot.agent,
          enableQaReview: binding?.enableQaReview ?? true,
          qaAgent: binding?.qaAgent ?? undefined,
          qaModel: binding?.qaModel ?? undefined,
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (t) => wakes.push(t),
      });
      await tx.orcaCommand.update({ where: { id: queued.id }, data: { checkpointJson: JSON.stringify(redactJsonValue(checkpoint)), phase: "FINALIZE" } });
      await tx.taskOrcaEvent.create({ data: { runId: run.id, kind: "qa_review", title: "QA 人工复核通过", bodyMarkdown: note, actorUserId: user.id } });
      return queued;
    }, opts);
    for (const wake of wakes) void wake();
    await audit(client, { entityType: "orca_task_run", entityId: task.id, action: "qa_review_pass", detail: `人工复核任务 ${taskCode(task)} QA 结论为 PASS，继续推送/PR`, userId: user.id });
    await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", "QA 人工复核通过，继续推送分支并创建/更新 PR…");
    return { commandId: cmd.id, status: "QUEUED" };
  }

  const feedback = note ? `QA 人工复核未通过：${note}` : "QA 人工复核未通过，请修复 QA 报告中的问题。";
  const wakes: (() => Promise<boolean>)[] = [];
  const cmd = await runGuardedRunWrite(client, user, task, run, "qaReview", async (tx) => {
    await claimRunRound(tx, run, { status: "CHANGES_REQUESTED", statusText: "QA 人工复核未通过，已打回增量修改", statusUpdatedAt: now, qaVerdict: null, qaSummary: null, lastError: null });
    const commandTarget = await resolveRunCommandTarget(tx, run, binding);
    const checkpoint = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
    const roundToken = activeToken ?? checkpointRoundToken(checkpoint) ?? undefined;
    const queued = await enqueueOrcaCommand(tx, {
      nodeId: commandTarget.nodeId,
      targetInstanceId: commandTarget.targetInstanceId,
      hostId: commandTarget.hostId,
      projectId: run.projectId,
      taskId: task.id,
      commandType: "task.changes_requested",
      payload: {
        ...(roundToken ? { roundToken } : {}),
        runId: run.id,
        taskId: task.id,
        taskCode: taskCode(task),
        projectId: run.projectId,
        ...runExecutionPayloadFields(run, commandTarget),
        baseBranch: run.baseBranch,
        workBranch: run.workBranch,
        prNumber: run.prNumber,
        prUrl: run.prUrl,
        remoteDispatchId: run.remoteDispatchId,
        remoteWorktreeRef: run.remoteWorktreeRef,
        feedback,
        answers: await loadCurrentRoundAnswers(tx, run),
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
      deferWake: (t) => wakes.push(t),
    });
    await tx.taskOrcaEvent.create({ data: { runId: run.id, kind: "qa_review", title: "QA 人工复核未通过，打回修改", bodyMarkdown: feedback, actorUserId: user.id } });
    return queued;
  }, opts);
  for (const wake of wakes) void wake();
  await audit(client, { entityType: "orca_task_run", entityId: task.id, action: "qa_review_block", detail: `人工复核任务 ${taskCode(task)} QA 结论为 BLOCK，打回修改`, userId: user.id });
  await publishTaskRunEvent(client, task.id, run.projectId, "CHANGES_REQUESTED", "QA 人工复核未通过，已打回增量修改");
  return { commandId: cmd.id, status: "CHANGES_REQUESTED" };
}

// ── 4. PR 打回修改 / 委托合并 + 自动清理 Worktree / 中止 / 重试 ──

const requestChangesSchema = z.object({
  feedback: z.string().trim().min(1, "请填写具体的修改要求").max(4000, "修改意见不能超过 4000 字"),
});

export async function requestChangesOnPr(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof requestChangesSchema>,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string; status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "requestChangesPr");
  if (!["PR_READY", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，无法打回 PR 修改`);
  }

  const parsed = requestChangesSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "请填写修改要求");
  const cleanFeedback = sanitizeOrcaText(parsed.data.feedback);
  const now = new Date();
  const statusText = "已打回修改，正在唤醒原开发 Worktree 增量更新 PR…";

  const wakes: (() => Promise<boolean>)[] = [];
  const cmd = await runGuardedRunWrite(client, user, task, run, "requestChangesPr", async (tx, fresh) => {
    await claimRunRound(tx, run, {
      status: "CHANGES_REQUESTED",
      statusText,
      statusUpdatedAt: now,
      qaVerdict: null,
      qaSummary: null,
      lastError: null,
    });

    if ((fresh.task.status === "REVIEW" || fresh.task.status === "DONE") && takeoverTaskStatusTarget(run.takeoverRole, "IN_PROGRESS")) {
      await tx.task.update({ where: { id: task.id }, data: { status: "IN_PROGRESS", completedAt: null } });
      await emitWorkflowEvent(tx, { type: "task.status_changed", entityId: task.id, from: fresh.task.status, to: "IN_PROGRESS", actorId: user.id });
    }

    await tx.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "changes_requested",
        title: `打回 PR 修改${run.prNumber ? `（PR #${run.prNumber}）` : ""}`,
        bodyMarkdown: cleanFeedback,
        actorUserId: user.id,
      },
    });

    await tx.comment.create({
      data: {
        targetType: "task",
        targetId: task.id,
        authorId: user.id,
        content: `**[Orca PR 打回修改]**\n\n${cleanFeedback}`,
      },
    });

    const commandTarget = await resolveRunCommandTarget(tx, run, binding);
    const roundToken = await currentRunRoundToken(tx, run);
    return enqueueOrcaCommand(tx, {
      nodeId: commandTarget.nodeId,
      targetInstanceId: commandTarget.targetInstanceId,
      hostId: commandTarget.hostId,
      projectId: run.projectId,
      taskId: task.id,
      commandType: "task.changes_requested",
      payload: {
        ...(roundToken ? { roundToken } : {}),
        runId: run.id,
        taskId: task.id,
        taskCode: taskCode(task),
        projectId: run.projectId,
        ...runExecutionPayloadFields(run, commandTarget),
        baseBranch: run.baseBranch,
        workBranch: run.workBranch,
        prNumber: run.prNumber,
        prUrl: run.prUrl,
        remoteDispatchId: run.remoteDispatchId,
        remoteWorktreeRef: run.remoteWorktreeRef,
        assignedBotId: run.assignedBotId,
        orcaBotId: run.assignedBot.orcaBotId,
        botName: run.assignedBot.name,
        botAgent: run.assignedBot.agent,
        enableQaReview: binding?.enableQaReview ?? true,
        qaAgent: binding?.qaAgent ?? undefined,
        qaModel: binding?.qaModel ?? undefined,
        feedback: cleanFeedback,
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
      deferWake: (t) => wakes.push(t),
    });
  }, opts);
  for (const wake of wakes) void wake();

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "request_changes_pr",
    detail: `打回任务 ${taskCode(task)} 的 PR 修改并唤醒原工作区增量更新`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);
  await publishTaskRunEvent(client, task.id, run.projectId, "CHANGES_REQUESTED", statusText);
  return { commandId: cmd.id, status: "CHANGES_REQUESTED" };
}

const mergePrSchema = z.object({
  strategy: z.enum(ORCA_MERGE_STRATEGIES).default("squash"),
});

export async function requestMergePr(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  rawInput: z.input<typeof mergePrSchema> = {},
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string; status: OrcaRunStatus; strategy: OrcaMergeStrategy }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "requestMergePr");
  if (!["PR_READY", "FAILED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", `当前状态为 ${run.status}，需 PR 就绪后才能委托合并`);
  }
  if (!run.workBranch && !run.prUrl && !run.prNumber) {
    throw new OrcaPluginError(400, "missing_pr", "尚未回写特性分支或 PR 信息，无法执行合并");
  }

  const parsed = mergePrSchema.safeParse(rawInput);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", "合并策略不合法");
  const strategy = parsed.data.strategy;
  const now = new Date();
  const statusText = `已委托 Orca 执行 ${strategy} 合并并自动清理本地临时 Worktree…`;

  const wakes: (() => Promise<boolean>)[] = [];
  const cmd = await runGuardedRunWrite(client, user, task, run, "requestMergePr", async (tx) => {
    await claimRunRound(tx, run, {
      status: "MERGING",
      mergeStrategy: strategy,
      statusText,
      statusUpdatedAt: now,
      lastError: null,
    });

    await tx.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "merge_requested",
        title: `委托 Orca 合并 PR${run.prNumber ? ` #${run.prNumber}` : ""}（${strategy}）并回收 Worktree`,
        actorUserId: user.id,
      },
    });

    const commandTarget = await resolveRunCommandTarget(tx, run, binding);
    const roundToken = await currentRunRoundToken(tx, run);
    return enqueueOrcaCommand(tx, {
      nodeId: commandTarget.nodeId,
      targetInstanceId: commandTarget.targetInstanceId,
      hostId: commandTarget.hostId,
      projectId: run.projectId,
      taskId: task.id,
      commandType: "task.merge_requested",
      payload: {
        ...(roundToken ? { roundToken } : {}),
        runId: run.id,
        taskId: task.id,
        taskCode: taskCode(task),
        projectId: run.projectId,
        ...runExecutionPayloadFields(run, commandTarget),
        baseBranch: run.baseBranch,
        workBranch: run.workBranch,
        prNumber: run.prNumber,
        prUrl: run.prUrl,
        mergeStrategy: strategy,
        syncDualRemotes: binding?.syncDualRemotes ?? false,
        remoteWorktreeRef: run.remoteWorktreeRef,
        remoteDispatchId: run.remoteDispatchId,
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
      deferWake: (t) => wakes.push(t),
    });
  }, opts);
  for (const wake of wakes) void wake();

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "request_merge_pr",
    detail: `委托 Orca 合并任务 ${taskCode(task)} 的 PR（策略 ${strategy}，合并后自动清理临时 Worktree）`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, "MERGING", statusText);
  return { commandId: cmd.id, status: "MERGING", strategy };
}

export async function cancelOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ status: OrcaRunStatus }> {
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "cancelOrcaRun");
  if (run.status === "MERGED") {
    throw new OrcaPluginError(409, "already_merged", "该任务 PR 已合并完成，无法中止");
  }

  const targetRoundToken = checkpointRoundToken(safeJsonObject(run.checkpointJson));
  const now = new Date();
  const statusText = "研发流程已中止";
  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  const denied = { task: false };
  try {
    await runSqliteImmediateTx(client, async (tx) => {
      const freshUser = await reloadFreshUserForTx(tx, user);
      const freshTask = await tx.task.findUnique({
        where: { id: task.id },
        select: { id: true, projectId: true, reporterId: true, assigneeId: true, status: true },
      });
      if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
      if (!(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
        denied.task = true;
        throw new OrcaPluginError(403, "forbidden", "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作");
      }
      // 中止必须赢过同一轮内的并发状态推进；一旦锁内发现已经换轮，则整条中止作废，绝不触碰新一轮指令
      const freshRun = await tx.taskOrcaRun.findUnique({
        where: { id: run.id },
        include: {
          targetRepo: { include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } } },
          assignedBot: { select: { id: true, orcaBotId: true, name: true, agent: true } },
        },
      });
      if (!freshRun) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
      const cancelCheckpoint = (safeJsonObject(freshRun.checkpointJson) ?? {}) as Record<string, unknown>;
      const freshToken = checkpointRoundToken(cancelCheckpoint);
      if (freshToken !== targetRoundToken) throw runRoundConflictError();
      if (freshRun.status === "MERGED") {
        throw new OrcaPluginError(409, "already_merged", "该任务 PR 已合并完成，无法中止");
      }
      const payloadRoundToken = (payloadJson: string) => {
        const payload = safeJsonObject(payloadJson);
        return payload && typeof payload.roundToken === "string" ? payload.roundToken : null;
      };
      const activeCommands = await tx.orcaCommand.findMany({
        where: { taskId: task.id, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
        select: { id: true, commandType: true, payloadJson: true },
      });
      // 清理与停止指令不随中止作废；只取消本轮（或无轮次标记的旧数据）普通指令，旧轮次指令保持原状态
      const cancelIds = activeCommands
        .filter((cmd) => cmd.commandType !== "task.cleanup_worktree" && cmd.commandType !== "task.cancel_requested")
        .filter((cmd) => {
          const token = payloadRoundToken(cmd.payloadJson);
          return token === freshToken || !token;
        })
        .map((cmd) => cmd.id);
      if (cancelIds.length) {
        await tx.orcaCommand.updateMany({
          where: { id: { in: cancelIds }, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
          data: { status: "CANCELED", completedAt: now, claimLeaseUntil: null, errorMessage: "操作者手动中止" },
        });
      }

      await orcaRunWrites(tx).update({
        where: { id: freshRun.id },
        data: { status: "CANCELED", statusText, statusUpdatedAt: now },
      });

      const qaDispatchId = typeof cancelCheckpoint.qaDispatchId === "string" ? cancelCheckpoint.qaDispatchId : null;
      const activeStop = activeCommands.find((cmd) => cmd.commandType === "task.cancel_requested" && payloadRoundToken(cmd.payloadJson) === freshToken);
      if (!activeStop && (freshRun.remoteDispatchId || qaDispatchId || freshRun.remoteWorktreeRef)) {
        try {
          const commandTarget = await resolveRunCommandTarget(tx, freshRun, binding, { allowRemovedSetup: true });
          await enqueueOrcaCommand(tx, {
            nodeId: commandTarget.nodeId,
            targetInstanceId: commandTarget.targetInstanceId,
            hostId: commandTarget.hostId,
            projectId: freshRun.projectId,
            taskId: task.id,
            commandType: "task.cancel_requested",
            payload: {
              // 被取消轮次的 token：Bridge 只停同一轮的引擎，绝不误杀同任务上新一轮已启动的引擎
              ...(freshToken ? { roundToken: freshToken } : {}),
              runId: freshRun.id,
              taskId: task.id,
              ...runExecutionPayloadFields(freshRun, commandTarget),
              remoteDispatchId: freshRun.remoteDispatchId ?? undefined,
              qaDispatchId: qaDispatchId ?? undefined,
              remoteWorktreeRef: freshRun.remoteWorktreeRef ?? undefined,
            },
            requestedById: user.id,
            wakeFetch: opts.wakeFetch,
            deferWake: (t) => wakes.push(t),
          });
        } catch (error) {
          await tx.taskOrcaEvent.create({
            data: {
              runId: freshRun.id,
              kind: "status_note",
              title: "远端停止指令入队失败",
              bodyMarkdown: `已中止本地运行，但远端 Worker 停止指令未能入队：${error instanceof Error ? error.message : "未知错误"}`,
              actorUserId: user.id,
            },
          });
        }
      }

      await tx.taskOrcaEvent.create({
        data: {
          runId: freshRun.id,
          kind: "canceled",
          title: "已中止 Orca 自动研发流程",
          actorUserId: user.id,
        },
      });
    });
  } catch (err) {
    if (err instanceof OrcaPluginError && denied.task) {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", task.id, `越权拦截：非项目管理员且非任务创建人尝试执行 cancelOrcaRun（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`);
    }
    throw err;
  }
  for (const wake of wakes) void wake();

  await audit(client, {
    entityType: "orca_task_run",
    entityId: task.id,
    action: "cancel_run",
    detail: `中止任务 ${taskCode(task)} 的 Orca 自动研发流程`,
    userId: user.id,
  });

  await publishTaskRunEvent(client, task.id, run.projectId, "CANCELED", statusText);
  return { status: "CANCELED" };
}

/**
 * v5 #8 移出即停（也供 #7 / #10 级联复用）：把 Bot 从任务负责人 / 协作人里移掉后，立即停止它在该任务上的运行——
 * 本轮未完成的指令作废、运行置为 CANCELED、向 Bot 所在节点下发 task.cancel_requested（停掉进行中的引擎）、未绑定项目的评论交付指令取消；
 * 已产出的评论、附件与 PR 保留，任务活动记一条。由已通过权限校验的写入（或系统级联）在提交后调用，不再做操作者权限复查。
 */
export async function stopTaskBotRun(
  client: DbClient,
  actor: { id: string } | null,
  removal: { taskId: string; botId: string; role?: "assignee" | "collaborator" },
  opts: { wakeFetch?: typeof fetch; reason?: string } = {},
): Promise<{ stopped: boolean; canceledDeliveries: number }> {
  const now = new Date();
  const statusText = opts.reason ?? "Bot 已移出任务，研发流程已停止（已有评论、附件与 PR 保留）";
  const wakes: (() => Promise<boolean>)[] = [];
  const { stopped, canceledDeliveries } = await runSqliteImmediateTx(client, async (tx) => {
    const deliveries = await cancelUnboundDeliveries(tx, removal.taskId, removal.botId);
    const run = await tx.taskOrcaRun.findUnique({
      where: { taskId: removal.taskId },
      include: {
        targetRepo: { include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } } },
        assignedBot: { select: { id: true, orcaBotId: true, name: true, agent: true } },
      },
    });
    // 只停该 Bot 以被移出的身份在跑的运行（null = 手动派单，按负责人语义）
    const roleMatches = !removal.role || (run?.takeoverRole === "collaborator" ? "collaborator" : "assignee") === removal.role;
    const runActive = !!run && run.assignedBotId === removal.botId && roleMatches && ACTIVE_RUN_STATUSES.has(normalizeRunStatus(run.status));
    if (run && runActive) {
      const checkpoint = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
      const token = checkpointRoundToken(checkpoint);
      const activeCommands = await tx.orcaCommand.findMany({ where: { taskId: removal.taskId, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, select: { id: true, commandType: true, payloadJson: true } });
      const tokenOf = (payloadJson: string) => {
        const payload = safeJsonObject(payloadJson);
        return payload && typeof payload.roundToken === "string" ? payload.roundToken : null;
      };
      const cancelIds = activeCommands
        .filter((c) => c.commandType !== "task.cleanup_worktree" && c.commandType !== "task.cancel_requested" && (tokenOf(c.payloadJson) === token || !tokenOf(c.payloadJson)))
        .map((c) => c.id);
      if (cancelIds.length) {
        await tx.orcaCommand.updateMany({ where: { id: { in: cancelIds }, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, data: { status: "CANCELED", completedAt: now, claimLeaseUntil: null, errorMessage: "Bot 已移出任务" } });
      }
      await orcaRunWrites(tx).update({ where: { id: run.id }, data: { status: "CANCELED", statusText, statusUpdatedAt: now } });
      const binding = await tx.projectOrcaBinding.findUnique({ where: { projectId_repoId: { projectId: run.projectId, repoId: run.targetRepoId } } });
      const qaDispatchId = typeof checkpoint.qaDispatchId === "string" ? checkpoint.qaDispatchId : null;
      if (!activeCommands.some((c) => c.commandType === "task.cancel_requested" && tokenOf(c.payloadJson) === token)) {
        try {
          const target = await resolveRunCommandTarget(tx, run, binding, { allowRemovedSetup: true });
          await enqueueOrcaCommand(tx, {
            nodeId: target.nodeId,
            targetInstanceId: target.targetInstanceId,
            hostId: target.hostId,
            projectId: run.projectId,
            taskId: removal.taskId,
            commandType: "task.cancel_requested",
            payload: {
              ...(token ? { roundToken: token } : {}),
              runId: run.id,
              taskId: removal.taskId,
              ...runExecutionPayloadFields(run, target),
              remoteDispatchId: run.remoteDispatchId ?? undefined,
              qaDispatchId: qaDispatchId ?? undefined,
              remoteWorktreeRef: run.remoteWorktreeRef ?? undefined,
            },
            requestedById: actor?.id ?? null,
            wakeFetch: opts.wakeFetch,
            deferWake: (t) => wakes.push(t),
          });
        } catch (error) {
          await tx.taskOrcaEvent.create({
            data: { runId: run.id, kind: "status_note", title: "远端停止指令入队失败", bodyMarkdown: `已停止本地运行，但远端停止指令未能入队：${error instanceof Error ? error.message : "未知错误"}`, actorUserId: actor?.id ?? null },
          });
        }
      }
      await tx.taskOrcaEvent.create({ data: { runId: run.id, kind: "canceled", title: statusText, actorUserId: actor?.id ?? null } });
    }
    if (runActive || deliveries > 0) {
      await audit(tx, { entityType: "task", entityId: removal.taskId, action: "updated", detail: "Orca Bot 已停止在本任务上的工作（已有评论、附件与 PR 保留）", userId: actor?.id ?? null });
    }
    return { stopped: runActive ? run : null, canceledDeliveries: deliveries };
  });
  for (const wake of wakes) void wake();
  if (stopped) await publishTaskRunEvent(client, removal.taskId, stopped.projectId, "CANCELED", statusText);
  return { stopped: !!stopped, canceledDeliveries };
}

/**
 * 重试 / 单步恢复会重新驱动该 run 的负责 Bot：审批权只覆盖方案拍板与合并，不等于可操控他人私有 Bot。
 * 非所有者且未获授权 → denied 审计 + 403（文案不含 Bot 身份）。
 */
async function assertCanDriveRunBot(client: DbClient, user: OrcaActor, run: { taskId: string; assignedBotId: string }, action: string) {
  if (await hasOrcaBotCapability(client, user, run.assignedBotId, "use")) return;
  await recordOrcaDeniedAudit(client, user, "orca_task_run", run.taskId, `越权拦截：无权使用该任务的负责 Orca Bot（${action}）`);
  throw new OrcaPluginError(403, "forbidden", "你无权使用该任务的负责 Bot，无法重试或恢复研发流程");
}

/** 失败或已中止后一键重试（重新触发规划或开发）；已转交 Orca 的任务则「再发一轮」：换新指令、开新话题 */
export async function retryOrcaRun(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void>; takeoverRole?: "assignee" | "collaborator" } = {},
): Promise<{ commandId: string | null; status: OrcaRunStatus }> {
  await assertOrcaPluginEnabled(client);
  const retryTask = await client.task.findUnique({ where: { id: taskId }, include: { project: { select: { id: true, code: true, name: true } } } });
  if (!retryTask || !(await canViewTask(client, user, retryTask.id))) {
    throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
  }
  await assertCanApproveOrMergeOrcaTask(client, user, retryTask, "retryOrcaRun");
  const run = await client.taskOrcaRun.findUnique({ where: { taskId } });
  if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
  if (!["FAILED", "CANCELED", "DRAFT", "HANDED_OFF"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", "仅失败、已中止、待触发或已转交 Orca 的任务支持重试");
  }
  await assertCanDriveRunBot(client, user, run, "retryOrcaRun");

  if (run.status !== "HANDED_OFF" && run.approvedAt && run.currentPlanVersion > 0) {
    const res = await approvePlanAndDevelop(client, user, taskId, {}, { ...opts, requireBotAccess: true });
    return { commandId: res.commandId, status: res.status };
  }
  const res = await dispatchTaskToOrca(
    client,
    user,
    {
      taskId,
      targetRepoId: run.targetRepoId,
      assignedBotId: run.assignedBotId,
      baseBranch: run.baseBranch,
      executionMode: normalizeExecutionMode(run.executionMode),
      workMode: run.workMode as "BOT_LED" | "WORKER_DIRECT",
      hostSetupId: run.targetHostSetupId ?? undefined,
      pushRemoteName: run.pushRemoteName ?? undefined,
      acceptanceNotes: run.acceptanceNotes,
      includeDocsAndAttachments: run.includeDocsAndAttachments,
      startNow: true,
    },
    { ...opts, takeoverRole: run.takeoverRole === "collaborator" ? "collaborator" : opts.takeoverRole },
  );
  return { commandId: res.commandId, status: res.status };
}

/** E11 单步恢复：push/pr 失败以 FINALIZE checkpoint 续跑原工作区；merge 失败重新委托合并；无 checkpoint 回退整体重试。 */
export async function resumeOrcaRunStep(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string | null; status: OrcaRunStatus; resumedFrom: string | null }> {
  await assertOrcaPluginEnabled(client);
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "resumeOrcaRunStep");
  if (!["FAILED", "CANCELED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", "仅失败或已中止状态支持单步恢复");
  }
  await assertCanDriveRunBot(client, user, run, "resumeOrcaRunStep");
  const checkpoint = (safeJsonObject(run.checkpointJson) ?? null) as Record<string, unknown> | null;
  const failedStep = checkpoint && typeof checkpoint.failedStep === "string" ? checkpoint.failedStep : null;

  if (failedStep === "merge") {
    const res = await requestMergePr(client, user, taskId, { strategy: normalizeMergeStrategy(run.mergeStrategy) }, opts);
    return { commandId: res.commandId, status: res.status, resumedFrom: "merge" };
  }

  if ((failedStep === "push" || failedStep === "pr") && checkpoint) {
    assertCheckpointCurrentRound(checkpoint, await activeRoundToken(client, taskId));
    const now = new Date();
    const resumeCheckpoint = { ...checkpoint };
    delete resumeCheckpoint.failedStep;
    const wakes: (() => Promise<boolean>)[] = [];
    const cmd = await runGuardedRunWrite(client, user, task, run, "resumeOrcaRunStep", async (tx) => {
      await claimRunRound(tx, run, { status: "QUEUED", statusText: `已从失败步「${failedStep}」续跑收尾流程…`, statusUpdatedAt: now, lastError: null });
      const commandTarget = await resolveRunCommandTarget(tx, run, binding);
      const queued = await enqueueOrcaCommand(tx, {
        nodeId: commandTarget.nodeId,
        targetInstanceId: commandTarget.targetInstanceId,
        hostId: commandTarget.hostId,
        projectId: run.projectId,
        taskId: task.id,
        commandType: "task.develop_approved",
        payload: {
          roundToken: checkpointRoundToken(resumeCheckpoint),
          runId: run.id,
          taskId: task.id,
          taskCode: taskCode(task),
          projectId: run.projectId,
          ...runExecutionPayloadFields(run, commandTarget),
          baseBranch: run.baseBranch,
          workBranch: run.workBranch,
          resumeFinalize: true,
          checkpoint: resumeCheckpoint,
          assignedBotId: run.assignedBotId,
          orcaBotId: run.assignedBot.orcaBotId,
          botName: run.assignedBot.name,
          botAgent: run.assignedBot.agent,
          enableQaReview: binding?.enableQaReview ?? true,
          qaAgent: binding?.qaAgent ?? undefined,
          qaModel: binding?.qaModel ?? undefined,
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (t) => wakes.push(t),
      });
      await tx.orcaCommand.update({ where: { id: queued.id }, data: { checkpointJson: JSON.stringify(redactJsonValue(resumeCheckpoint)), phase: "FINALIZE" } });
      await tx.taskOrcaEvent.create({
        data: { runId: run.id, kind: "status_note", title: `已从失败步「${failedStep}」续跑（保留原工作区）`, actorUserId: user.id },
      });
      return queued;
    }, { ...opts, requireBotAccess: true });
    for (const wake of wakes) void wake();
    await audit(client, { entityType: "orca_task_run", entityId: task.id, action: "resume_step", detail: `任务 ${taskCode(task)} 从失败步 ${failedStep} 单步续跑`, userId: user.id });
    await publishTaskRunEvent(client, task.id, run.projectId, "QUEUED", `已从失败步「${failedStep}」续跑…`);
    return { commandId: cmd.id, status: "QUEUED", resumedFrom: failedStep };
  }

  const res = await retryOrcaRun(client, user, taskId, opts);
  return { commandId: res.commandId, status: res.status, resumedFrom: null };
}

/** E11 残留 Worktree 清理：桥端按安全句柄核验后删除；仅在终态且未清理时可用。 */
export async function cleanupOrcaRunWorktree(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ commandId: string; queued: true; hostOffline?: boolean; message?: string }> {
  await assertOrcaPluginEnabled(client);
  const { task, run, binding } = await loadTaskAndRunForApproval(client, user, taskId, "cleanupOrcaRunWorktree");
  if (!["FAILED", "CANCELED", "MERGED"].includes(run.status)) {
    throw new OrcaPluginError(409, "invalid_state", "仅失败、已中止或已合并状态支持清理残留工作区");
  }
  if (run.worktreeCleaned) throw new OrcaPluginError(409, "already_cleaned", "该任务的临时工作区已清理");
  if (!run.remoteWorktreeRef) throw new OrcaPluginError(409, "nothing_to_clean", "该任务没有已登记的远端工作区句柄，无可清理内容");
  // 清理不改运行状态，但入队与事件必须和「仍处终态、仍未清理」的复查同一写锁事务，避免对已重派的新一轮工作区下发清理
  const wakes: (() => Promise<boolean>)[] = [];
  const cleanupResult = await runGuardedRunWrite(client, user, task, run, "cleanupOrcaRunWorktree", async (tx) => {
    // 清理指令绑定入队时的轮次：之后任务重派，这条旧指令不可认领，其成功 / 失败回执也不会写进新一轮
    const roundToken = await currentRunRoundToken(tx, run);
    const activeCleanups = await tx.orcaCommand.findMany({
      where: { taskId: task.id, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] }, commandType: "task.cleanup_worktree" },
      select: { id: true, payloadJson: true },
    });
    const existing = activeCleanups.find((cmd) => {
      const payload = safeJsonObject(cmd.payloadJson);
      const token = payload && typeof payload.roundToken === "string" ? payload.roundToken : null;
      const ref = payload && typeof payload.remoteWorktreeRef === "string" ? payload.remoteWorktreeRef : null;
      return token === (roundToken ?? null) && ref === run.remoteWorktreeRef;
    });
    if (existing) {
      const row = await tx.orcaCommand.findUnique({ where: { id: existing.id } });
      if (row) return { command: row, reused: true };
    }
    const commandTarget = await resolveRunCommandTarget(tx, run, binding, { allowRemovedSetup: true });
    const queued = await enqueueOrcaCommand(tx, {
      nodeId: commandTarget.nodeId,
      targetInstanceId: commandTarget.targetInstanceId,
      hostId: commandTarget.hostId,
      projectId: run.projectId,
      taskId: task.id,
      commandType: "task.cleanup_worktree",
      payload: {
        ...(roundToken ? { roundToken } : {}),
        runId: run.id,
        taskId: task.id,
        taskCode: taskCode(task),
        ...runExecutionPayloadFields(run, commandTarget),
        remoteWorktreeRef: run.remoteWorktreeRef,
      },
      requestedById: user.id,
      wakeFetch: opts.wakeFetch,
      deferWake: (t) => wakes.push(t),
    });
    await tx.taskOrcaEvent.create({
      data: { runId: run.id, kind: "status_note", title: "已委托桥端清理残留临时 Worktree", actorUserId: user.id },
    });
    return { command: queued, reused: false };
  }, opts);
  for (const wake of wakes) void wake();
  if (!cleanupResult.reused) {
    await audit(client, { entityType: "orca_task_run", entityId: task.id, action: "cleanup_worktree", detail: `委托清理任务 ${taskCode(task)} 的残留临时 Worktree`, userId: user.id });
  }
  const cmd = cleanupResult.command;
  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
  return { commandId: cmd.id, queued: true, hostOffline: enriched.hostOffline, message: enriched.message };
}

// ── 5. 任务富上下文安全拉取（Bridge 专用，严防越权套取机密云文档） ──

export type BridgeTaskDocContext =
  | { docId: string; skipped: "no_access" | "not_found" }
  | { docId: string; title: string; kind: string; markdown: string; truncated: boolean };

export type BridgeTaskContextPayload = {
  taskId: string;
  taskCode: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  acceptanceNotes: string | null;
  targetRepo: { id: string; orcaRepoId: string; displayName: string; baseBranch: string };
  assignedBot: { id: string; orcaBotId: string; name: string; roleTag: string; specialty: string | null };
  currentPlanVersion: number;
  refinedSpecMarkdown: string | null;
  planMarkdown: string | null;
  questions: OrcaPlanQuestion[];
  answers: ReturnType<typeof parsePlanAnswersJson>;
  comments: { id: string; authorName: string; content: string; createdAt: string }[];
  docs: BridgeTaskDocContext[];
  attachments: {
    id: string;
    kind: string;
    fileName: string;
    mimeType: string;
    size: number;
    downloadPath: string;
  }[];
};

async function assertBridgeNodeActiveTaskCommand(
  client: DbClient,
  node: { id: string },
  taskId: string,
  commandId: string | null | undefined,
) {
  await assertOrcaPluginEnabled(client);
  const cid = typeof commandId === "string" ? commandId.trim() : "";
  if (!cid || !isSafeOrcaIdentifier(cid)) {
    throw new OrcaPluginError(403, "command_required", "拉取任务上下文或附件必须携带当前正在执行的有效 commandId");
  }
  const cmd = await client.orcaCommand.findFirst({
    where: {
      id: cid,
      nodeId: node.id,
      taskId,
      status: { in: ["CLAIMED", "RUNNING"] },
    },
    select: { id: true, commandType: true, requestedById: true },
  });
  if (!cmd) {
    throw new OrcaPluginError(403, "forbidden", "指定的指令不属于当前 Bridge 节点、任务不匹配或已结束");
  }

  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    include: {
      task: {
        include: {
          project: { select: { id: true, code: true, name: true } },
        },
      },
      targetRepo: {
        include: { host: { select: { id: true, nodeId: true } } },
      },
      assignedBot: {
        include: { host: { select: { id: true, nodeId: true } } },
      },
    },
  });
  if (!run || !run.task.project) {
    throw new OrcaPluginError(404, "not_found", "未找到该任务的活跃 Orca 研发流程");
  }
  return { run, cmd };
}

export async function buildBridgeTaskContext(
  client: DbClient,
  node: { id: string },
  taskId: string,
  commandId: string | null | undefined,
): Promise<BridgeTaskContextPayload> {
  const { run, cmd } = await assertBridgeNodeActiveTaskCommand(client, node, taskId, commandId);
  const task = run.task;

  const [comments, rawAttachments, descEditAudits] = await Promise.all([
    client.comment.findMany({
      where: { targetType: "task", targetId: task.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      include: { author: { select: { name: true } } },
    }),
    run.includeDocsAndAttachments
      ? client.taskAttachment.findMany({
          where: { taskId: task.id },
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        })
      : Promise.resolve([]),
    run.includeDocsAndAttachments
      ? client.auditLog.findMany({
          where: { entityType: "task", entityId: task.id, action: "updated", detail: { startsWith: "更新了描述" }, userId: { not: null } },
          select: { userId: true },
          distinct: ["userId"],
          take: 20,
        })
      : Promise.resolve([]),
  ]);

  // 收集显式关联云文档 + 任务描述中的站内 /docs/<id> 链接，并追踪每篇文档的附件添加人
  const docIds = new Set<string>();
  const docAttachmentCreators = new Map<string, Set<string>>();
  if (run.includeDocsAndAttachments) {
    for (const att of rawAttachments) {
      if (att.kind === "DOC" && att.docId) {
        docIds.add(att.docId);
        let s = docAttachmentCreators.get(att.docId);
        if (!s) {
          s = new Set<string>();
          docAttachmentCreators.set(att.docId, s);
        }
        if (att.createdById) s.add(att.createdById);
      }
    }
    if (task.description) {
      for (const seg of splitDocLinks(task.description)) {
        if (seg.type === "doc") docIds.add(seg.docId);
      }
    }
  }

  // Blocker 2 混淆代理人防线：最小权限交集 ACL
  // 必须确保 [当前 command.requestedById, run.triggeredById, task.reporterId, 所有编辑过描述的成员, 文档附件创建人]
  // 全员均具备 getDocAccess().canRead；任意一人无权即拒绝导出（0 标题、0 正文）
  const baseReaderIds = new Set<string>();
  if (cmd.requestedById) baseReaderIds.add(cmd.requestedById);
  if (run.triggeredById) baseReaderIds.add(run.triggeredById);
  if (task.reporterId) baseReaderIds.add(task.reporterId);
  for (const a of descEditAudits) {
    if (a.userId) baseReaderIds.add(a.userId);
  }

  const docUserCache = new Map<string, Awaited<ReturnType<typeof loadDocUser>>>();
  const getCachedDocUser = async (uid: string) => {
    if (!docUserCache.has(uid)) {
      docUserCache.set(uid, await loadDocUser(uid, client));
    }
    return docUserCache.get(uid) ?? null;
  };

  const docs: BridgeTaskDocContext[] = [];
  for (const docId of docIds) {
    if (!cmd.requestedById) {
      docs.push({ docId, skipped: "no_access" });
      continue;
    }
    const requiredReaders = new Set<string>(baseReaderIds);
    const creators = docAttachmentCreators.get(docId);
    if (creators) {
      for (const uid of creators) requiredReaders.add(uid);
    }

    let allowedAccess: Awaited<ReturnType<typeof getDocAccess>> = null;
    let allCanRead = requiredReaders.size > 0;
    for (const uid of requiredReaders) {
      const du = await getCachedDocUser(uid);
      if (!du) {
        allCanRead = false;
        break;
      }
      const access = await getDocAccess(du, docId, client);
      if (!access || access.doc.deletedAt || !access.canRead || access.doc.kind === "row") {
        allCanRead = false;
        break;
      }
      if (!allowedAccess) allowedAccess = access;
    }

    if (!allCanRead || !allowedAccess) {
      // 严禁泄露无权文档标题或任何正文
      docs.push({ docId, skipped: "no_access" });
      continue;
    }
    let body = "";
    if (allowedAccess.doc.kind === "file") {
      body = allowedAccess.doc.text || "";
    } else {
      try {
        body = docToMarkdown(parseContent(allowedAccess.doc.content), { title: allowedAccess.doc.title });
      } catch {
        body = extractText(parseContent(allowedAccess.doc.content));
      }
    }
    const clean = sanitizeOrcaText(body);
    const truncated = clean.length > MAX_DOC_CONTENT_CHARS;
    docs.push({
      docId,
      title: sanitizeOrcaText(allowedAccess.doc.title || "无标题文档"),
      kind: allowedAccess.doc.kind,
      markdown: truncated ? clean.slice(0, MAX_DOC_CONTENT_CHARS) + "\n\n…（正文已按 20KB 上限截断）" : clean,
      truncated,
    });
  }

  const recalledIds = await recalledAttachmentIds(client, rawAttachments);
  const attachments = rawAttachments
    .filter((a) => (a.kind === "UPLOAD" || a.kind === "IM_FILE") && !recalledIds.has(a.id))
    .map((a) => ({
      id: a.id,
      kind: a.kind,
      fileName: sanitizeOrcaText(a.fileName),
      mimeType: a.mimeType,
      size: a.size,
      downloadPath: `/api/orca/bridge/tasks/${encodeURIComponent(task.id)}/attachments/${encodeURIComponent(a.id)}?commandId=${encodeURIComponent(cmd.id)}`,
    }));

  return {
    taskId: task.id,
    taskCode: taskCode(task),
    projectId: task.project!.id,
    projectCode: task.project!.code,
    projectName: task.project!.name,
    title: sanitizeOrcaText(task.title),
    description: sanitizeOrcaOptional(task.description),
    status: task.status,
    priority: task.priority,
    acceptanceNotes: sanitizeOrcaOptional(run.acceptanceNotes),
    targetRepo: {
      id: run.targetRepo.id,
      orcaRepoId: run.targetRepo.orcaRepoId,
      displayName: run.targetRepo.displayName,
      baseBranch: run.baseBranch,
    },
    assignedBot: {
      id: run.assignedBot.id,
      orcaBotId: run.assignedBot.orcaBotId,
      name: run.assignedBot.name,
      roleTag: normalizeBotRoleTag(run.assignedBot.roleTag),
      specialty: sanitizeOrcaOptional(run.assignedBot.specialty),
    },
    currentPlanVersion: run.currentPlanVersion,
    refinedSpecMarkdown: sanitizeOrcaOptional(run.refinedSpecMarkdown),
    planMarkdown: sanitizeOrcaOptional(run.planMarkdown),
    questions: sanitizeQuestions(parsePlanQuestionsJson(run.questionsJson)),
    answers: await loadCurrentRoundAnswers(client, run),
    comments: comments.reverse().map((c) => ({
      id: c.id,
      authorName: c.author.name,
      content: sanitizeOrcaText(c.content).slice(0, 4000),
      createdAt: c.createdAt.toISOString(),
    })),
    docs,
    attachments,
  };
}

/** Bridge 任务作用域附件下载（强校验 commandId 活跃归属 + includeDocsAndAttachments === true） */
export async function streamBridgeTaskAttachment(
  client: DbClient,
  node: { id: string },
  taskId: string,
  attachmentId: string,
  commandId: string | null | undefined,
): Promise<Response> {
  const { run } = await assertBridgeNodeActiveTaskCommand(client, node, taskId, commandId);
  if (!run.includeDocsAndAttachments) {
    throw new OrcaPluginError(403, "attachments_disabled", "该任务已关闭附件与云文档携带开关，禁止拉取任务附件");
  }
  const att = await client.taskAttachment.findFirst({ where: { id: attachmentId, taskId } });
  if (!att || (att.kind !== "UPLOAD" && att.kind !== "IM_FILE")) {
    throw new OrcaPluginError(404, "not_found", "任务附件不存在");
  }
  if ((await recalledAttachmentIds(client, [att])).size) throw new OrcaPluginError(410, "message_recalled", "原消息已撤回，文件不可再读取");

  const headers: Record<string, string> = {
    "Content-Type": att.mimeType || "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.fileName)}`,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  };

  if (att.kind === "UPLOAD") {
    if (!att.storagePath) throw new OrcaPluginError(404, "missing_file", "附件物理文件缺失");
    const fullPath = resolveTaskUploadPath(att.storagePath);
    const st = await stat(fullPath).catch(() => null);
    if (!st) throw new OrcaPluginError(404, "missing_file", "附件物理文件缺失");
    headers["Content-Length"] = String(st.size);
    const body = Readable.toWeb(createReadStream(fullPath)) as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers });
  }

  if (!att.imAttachmentId) throw new OrcaPluginError(404, "missing_file", "聊天附件不存在");
  const imAtt = await client.attachment.findUnique({ where: { id: att.imAttachmentId }, select: { key: true } });
  if (!imAtt) throw new OrcaPluginError(404, "missing_file", "聊天附件不存在");
  const obj = await getStorage().get(imAtt.key);
  if (!obj) throw new OrcaPluginError(404, "missing_file", "聊天附件文件缺失");
  headers["Content-Length"] = String(obj.data.byteLength);
  return new Response(obj.data as Uint8Array<ArrayBuffer>, { status: 200, headers });
}

// ── 6. Bridge 进度 / 完成 / 失败回写处理（全字段纵深脱敏 + 状态联动） ──

const TASK_PROGRESS_STATUSES = new Set<OrcaRunStatus>([
  "PLANNING",
  "DEVELOPING",
  "QA_REVIEWING",
  "MERGING",
  "QUEUED",
]);

function sanitizeCommits(raw: unknown): OrcaCommit[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.sha === "string")
    .slice(0, 20)
    .map((x) => {
      const sha = sanitizeOrcaText(String(x.sha).trim()).slice(0, 64);
      return {
        sha,
        shortSha: typeof x.shortSha === "string" && x.shortSha ? sanitizeOrcaText(x.shortSha).slice(0, 12) : sha.slice(0, 7),
        message: sanitizeOrcaText(typeof x.message === "string" ? x.message : "").slice(0, 400),
        author: typeof x.author === "string" ? sanitizeOrcaText(x.author).slice(0, 100) : null,
        committedAt: typeof x.committedAt === "string" ? x.committedAt.slice(0, 60) : null,
      };
    });
}

function sanitizeQuestions(raw: unknown): OrcaPlanQuestion[] {
  const parsed = parsePlanQuestionsJson(typeof raw === "string" ? raw : JSON.stringify(raw ?? []));
  return parsed.map((q) => ({
    ...q,
    question: sanitizeOrcaText(q.question),
    options: q.options.map((o) => ({
      ...o,
      label: sanitizeOrcaText(o.label),
      detail: sanitizeOrcaOptional(o.detail ?? null),
    })),
  }));
}

function sanitizeBranch(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().replace(/^refs\/heads\//, "");
  if (!clean || looksLikeHostPath(clean) || !isSafeGitBranchName(clean)) return null;
  return sanitizeOrcaText(clean).slice(0, 120);
}

function sanitizeSafeWorktreeRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Blocker 4 防线：绝不落库任何宿主机磁盘路径，一律转为脱敏句柄（<repoId>::wt_<hash>）
  return sanitizeWorktreeId(trimmed).slice(0, 200);
}

function sanitizeSafeDispatchId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !isSafeOrcaIdentifier(trimmed)) return null;
  return sanitizeOrcaText(trimmed).slice(0, 120);
}

/** 进度回执：run 的读取、轮次 / 终态校验与写回在同一个写锁事务内完成，旧轮次或已中止运行的回执 0 写入。 */
export async function handleTaskCommandProgress(
  client: DbClient,
  cmd: Parameters<typeof applyTaskCommandProgress>[1],
  input: Parameters<typeof applyTaskCommandProgress>[2],
) {
  return runSqliteImmediateTx(client, (tx) => applyTaskCommandProgress(tx, cmd, input), RECEIPT_TX_OPTIONS);
}

async function applyTaskCommandProgress(
  client: OrcaWriteTx,
  cmd: {
    id: string;
    taskId: string | null;
    projectId: string | null;
    commandType: string;
    payloadJson?: string | null;
    targetInstanceId?: string | null;
    host: { id: string; hostKey: string } | null;
  },
  input: {
    phaseStatus?: string;
    statusText?: string | null;
    workBranch?: string | null;
    remoteDispatchId?: string | null;
    qaDispatchId?: string | null;
    remoteWorktreeRef?: string | null;
    session?: IncrementalSessionPayload | null;
  },
) {
  if (!cmd.taskId) return;
  const writes = taskRunProgressWrites(cmd.commandType);
  if (writes.size === 0) return;
  const run = await client.taskOrcaRun.findUnique({ where: { taskId: cmd.taskId } });
  if (!run) return;
  if (isRejectedRoundReceipt(cmd, run)) return;

  // 研发会话严格归属到指令目标实例（cmd.targetInstanceId / run.targetInstanceId）对应的主机，不采信 cmd.host
  const sessionHome = writes.has("stageSession") ? await resolveCommandSessionHome(client, cmd, run) : null;
  let syncedSessionId: string | null = null;
  if (input.session && sessionHome?.host) {
    const upserted = await upsertIncrementalSession(client, sessionHome.host, {
      ...input.session,
      repoId: sessionHome.repoId,
      sharedProjectId: run.projectId,
    }, new Date(), { instanceId: sessionHome.instanceId });
    syncedSessionId = upserted.id;
  }

  const nextStatus =
    input.phaseStatus && TASK_PROGRESS_STATUSES.has(input.phaseStatus as OrcaRunStatus)
      ? (input.phaseStatus as OrcaRunStatus)
      : run.status === "QUEUED" || run.status === "CHANGES_REQUESTED"
        ? cmd.commandType === "task.plan_requested" || cmd.commandType === "task.plan_feedback"
          ? "PLANNING"
          : cmd.commandType === "task.merge_requested"
            ? "MERGING"
            : "DEVELOPING"
        : normalizeRunStatus(run.status);

  const cleanText = sanitizeOrcaOptional(input.statusText?.trim() || null)?.slice(0, 300) ?? run.statusText;
  const cleanBranch = sanitizeBranch(input.workBranch);
  const cleanDispatchId = sanitizeSafeDispatchId(input.remoteDispatchId);
  const cleanQaDispatchId = sanitizeSafeDispatchId(input.qaDispatchId);
  const cleanWorktreeRef = sanitizeSafeWorktreeRef(input.remoteWorktreeRef);

  const progressData = (allowed: ReadonlySet<TaskRunProgressField>) => {
    const sessionPatch: Record<string, string> = {};
    if (syncedSessionId && allowed.has("stageSession")) {
      if (nextStatus === "PLANNING") sessionPatch.planSessionId = syncedSessionId;
      else if (nextStatus === "QA_REVIEWING") sessionPatch.qaSessionId = syncedSessionId;
      else sessionPatch.devSessionId = syncedSessionId;
    }
    let checkpointPatch: Record<string, string> = {};
    if (cleanQaDispatchId && allowed.has("qaDispatchId")) {
      const checkpoint = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
      checkpoint.qaDispatchId = cleanQaDispatchId;
      checkpointPatch = { checkpointJson: JSON.stringify(redactJsonValue(checkpoint)) };
    }
    return {
      ...(allowed.has("status") ? { status: nextStatus, statusUpdatedAt: new Date() } : {}),
      ...(allowed.has("statusText") ? { statusText: cleanText } : {}),
      ...(allowed.has("workBranch") && cleanBranch ? { workBranch: cleanBranch } : {}),
      ...(allowed.has("remoteDispatchId") && cleanDispatchId ? { remoteDispatchId: cleanDispatchId } : {}),
      ...(allowed.has("remoteWorktreeRef") && cleanWorktreeRef ? { remoteWorktreeRef: cleanWorktreeRef } : {}),
      ...checkpointPatch,
      ...sessionPatch,
    };
  };

  await orcaRunWrites(client).update({
    where: { id: run.id },
    data: progressData(writes),
  });

  await publishTaskRunEvent(client, run.taskId, run.projectId, nextStatus, cleanText);
}

/** 完成回执：run 的读取、轮次 / 终态校验与全部写回在同一个写锁事务内完成，旧轮次或已中止运行绝不被写成 PR_READY / MERGED。 */
export async function handleTaskCommandComplete(
  client: DbClient,
  cmd: Parameters<typeof applyTaskCommandComplete>[1],
  rawResult: Record<string, unknown>,
  opts: Parameters<typeof applyTaskCommandComplete>[3] = {},
) {
  return runSqliteImmediateTx(client, (tx) => applyTaskCommandComplete(tx, cmd, rawResult, opts), RECEIPT_TX_OPTIONS);
}

async function applyTaskCommandComplete(
  client: OrcaWriteTx,
  cmd: {
    id: string;
    taskId: string | null;
    projectId: string | null;
    commandType: string;
    payloadJson: string;
    requestedById: string | null;
    targetInstanceId?: string | null;
    host: { id: string; hostKey: string } | null;
  },
  rawResult: Record<string, unknown>,
  opts: { wakeFetch?: typeof fetch; deferWake?: (task: () => Promise<boolean>) => void } = {},
) {
  if (!cmd.taskId) return;
  if (cmd.commandType === UNBOUND_DELIVERY_COMMAND) return applyUnboundDeliveryComplete(client, cmd, rawResult);
  if (taskRunReceiptScope(cmd.commandType, "complete") === "none") return;
  const run = await client.taskOrcaRun.findUnique({
    where: { taskId: cmd.taskId },
    include: {
      task: { include: { project: { select: { id: true, code: true, name: true } } } },
      targetRepo: { include: { host: { select: { id: true, nodeId: true, orcaHostId: true } } } },
      assignedBot: { select: { id: true, name: true, roleTag: true, virtualUser: { select: { userId: true } } } },
    },
  });
  if (!run) return;
  if (isRejectedRoundReceipt(cmd, run)) return;

  const task = run.task;
  const now = new Date();
  let syncedSessionId: string | null = null;
  const isHandoff =
    ((cmd.commandType === "task.plan_requested" || cmd.commandType === "task.plan_feedback") && isTopicHandoffReceipt(rawResult, ["refinedSpecMarkdown", "planMarkdown", "questions"])) ||
    (cmd.commandType === "task.bot_consult" && isTopicHandoffReceipt(rawResult, ["reportMarkdown", "summary"]));
  const rawSession = rawResult.session as IncrementalSessionPayload | null | undefined;
  const writesSession = taskCompleteReceiptWritesSession(cmd.commandType);
  const sessionHome = writesSession ? await resolveCommandSessionHome(client, cmd, run) : { host: null, instanceId: null, repoId: null };
  // 转交的话题由 saveTopicHandoff 存成 Bot 私有会话；走这里会自动共享到项目
  if (!isHandoff && writesSession && rawSession && typeof rawSession === "object" && typeof rawSession.orcaSessionId === "string" && sessionHome.host) {
    const upserted = await upsertIncrementalSession(client, sessionHome.host, {
      ...rawSession,
      repoId: sessionHome.repoId,
      sharedProjectId: run.projectId,
    }, now, { instanceId: sessionHome.instanceId });
    syncedSessionId = upserted.id;
  }

  // 0) BOT_LED handoff 完成：绑定 Orca Bot 工作项句柄，后续由 syncBotLedRuns 接管状态映射
  if (cmd.commandType === "task.bot_led_handoff") {
    const botItemUid = typeof rawResult.botItemUid === "string" && isSafeOrcaIdentifier(rawResult.botItemUid) ? rawResult.botItemUid : null;
    const botItemNumber = typeof rawResult.itemNumber === "number" && Number.isInteger(rawResult.itemNumber) ? rawResult.itemNumber : null;
    const botChatOrcaId = typeof rawResult.orcaSessionId === "string" && isSafeOrcaIdentifier(rawResult.orcaSessionId) ? rawResult.orcaSessionId : null;
    const claimed = await orcaRunWrites(client).updateMany({
      where: { id: run.id, workMode: "BOT_LED", assignedBotId: run.assignedBotId, checkpointJson: run.checkpointJson },
      data: {
        botItemUid: botItemUid ?? run.botItemUid,
        botItemNumber: botItemNumber ?? run.botItemNumber,
        botChatOrcaId: botChatOrcaId ?? run.botChatOrcaId,
        status: "PLANNING",
        statusText: "已交接给专职 Bot，正在规划/拆解任务",
        statusUpdatedAt: now,
        lastError: null,
      },
    });
    if (claimed.count !== 1) return;
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "status_note",
        title: BOT_LED_HANDOFF_EVENT_TITLE,
        bodyMarkdown: botItemUid ? `Bot 工作项：${botItemUid}` : null,
        payloadJson: JSON.stringify({
          itemBotId: run.assignedBotId,
          hasPrivateItemDetail: true,
          ...(botItemUid ? { itemKey: botItemHistoryKey(run.assignedBotId, botItemUid) } : {}),
        }),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
      },
    });
    await publishTaskRunEvent(client, task.id, run.projectId, "PLANNING", "已交接给专职 Bot，正在规划/拆解任务");
    return;
  }

  // 1) 规划完成（task.plan_requested / task.plan_feedback）
  if (isHandoff && cmd.commandType !== "task.bot_consult") {
    const handoff = await saveTopicHandoff(client, sessionHome, run.assignedBotId, rawResult, now);
    await orcaRunWrites(client).update({
      where: { id: run.id },
      data: {
        status: "HANDED_OFF",
        statusText: ORCA_HANDED_OFF_TEXT,
        statusUpdatedAt: now,
        lastError: null,
        checkpointJson: JSON.stringify({ ...safeJsonObject(run.checkpointJson), handoff }),
        ...(handoff.sessionId ? { planSessionId: handoff.sessionId } : {}),
      },
    });
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "status_note",
        title: TOPIC_HANDOFF_EVENT_TITLE,
        payloadJson: JSON.stringify({ topicHandoff: handoff }),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
        relatedSessionId: handoff.sessionId,
      },
    });
    await publishTaskRunEvent(client, task.id, run.projectId, "HANDED_OFF", ORCA_HANDED_OFF_TEXT);
    return;
  }
  if (cmd.commandType === "task.plan_requested" || cmd.commandType === "task.plan_feedback") {
    const nextVersion = run.currentPlanVersion + 1;
    const refinedSpec = sanitizeOrcaOptional(typeof rawResult.refinedSpecMarkdown === "string" ? rawResult.refinedSpecMarkdown : null);
    const planMd = sanitizeOrcaOptional(typeof rawResult.planMarkdown === "string" ? rawResult.planMarkdown : null);
    const questions = sanitizeQuestions(rawResult.questions);
    const statusText = `方案 v${nextVersion} 已回写 OA，等待项目管理员或任务创建人拍板确认`;

    await orcaRunWrites(client).update({
      where: { id: run.id },
      data: {
        status: "AWAITING_APPROVAL",
        statusText,
        statusUpdatedAt: now,
        currentPlanVersion: nextVersion,
        refinedSpecMarkdown: refinedSpec ?? run.refinedSpecMarkdown,
        planMarkdown: planMd ?? run.planMarkdown,
        questionsJson: JSON.stringify(questions),
        lastError: null,
        ...(syncedSessionId ? { planSessionId: syncedSessionId } : {}),
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "plan_revision",
        planVersion: nextVersion,
        title: `${run.assignedBot.name} 完成需求完善与方案规划（v${nextVersion}）`,
        bodyMarkdown: planMd ?? refinedSpec,
        payloadJson: JSON.stringify({
          refinedSpecMarkdown: refinedSpec,
          planMarkdown: planMd,
          questions,
        }),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
        relatedSessionId: syncedSessionId,
      },
    });

    await notify(client, {
      userIds: [task.reporterId, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `Orca 方案 v${nextVersion} 已就绪：请拍板任务「${task.title}」`,
      body: questions.length ? `含 ${questions.length} 个待拍板决策问题` : "点击进入任务确认实施方案并派发开发 Worker",
      link: getTaskHref(task),
    });

    await publishTaskRunEvent(client, task.id, run.projectId, "AWAITING_APPROVAL", statusText);
    return;
  }

  // 2) 专职 Bot 专项会诊 / 合并后接力完成（task.bot_consult）
  if (cmd.commandType === "task.cancel_requested") {
    const stopped = rawResult.stopped === true;
    const worktreeRemains = rawResult.worktreeRemains === true;
    const detail = sanitizeOrcaOptional(typeof rawResult.detail === "string" ? rawResult.detail : null);
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "status_note",
        title: stopped ? "远端 Worker 已停止" : "远端停止流程已结束",
        bodyMarkdown: [
          detail,
          `远端停止：${stopped ? "是" : "否"}`,
          `残留工作区：${worktreeRemains ? "是" : "否"}`,
        ].filter(Boolean).join("\n"),
        payloadJson: JSON.stringify(redactJsonValue({ stopped, worktreeRemains, detail })),
        actorUserId: cmd.requestedById,
      },
    });
    return;
  }

  if (cmd.commandType === "task.bot_consult") {
    const payload = safeJsonObject(cmd.payloadJson) ?? {};
    const botId = typeof payload.consultBotId === "string" ? payload.consultBotId : run.assignedBotId;
    const botName = typeof payload.botName === "string" ? payload.botName : run.assignedBot.name;
    const botRoleTag = typeof payload.botRoleTag === "string" ? payload.botRoleTag : "general";
    const isPostMerge = payload.triggerKind === "post_merge_relay";
    if (isHandoff) {
      const handoff = await saveTopicHandoff(client, sessionHome, botId, rawResult, now);
      const label = isPostMerge ? "合并后接力" : "专项会诊";
      await client.taskOrcaEvent.create({
        data: {
          runId: run.id,
          kind: "bot_consult",
          title: `${label}已转交 Orca · @${botName}`,
          payloadJson: JSON.stringify({ topicHandoff: handoff }),
          actorBotId: botId,
          actorBotName: botName,
          relatedSessionId: handoff.sessionId,
        },
      });
      // 只为会诊建的运行从没派过单：转交后就是「已转交」；其余运行的主流程状态不动
      const consultOnly = (run.status === "DRAFT" || run.status === "HANDED_OFF") && !(await loadRoundStartedAt(client, run.id));
      const status = consultOnly ? "HANDED_OFF" : run.status;
      const statusText = consultOnly ? ORCA_HANDED_OFF_TEXT : `${label}${ORCA_HANDED_OFF_TEXT}`;
      // 主流程自己的话题已转交：会诊只记事件，不盖掉主话题的状态与转交时间
      const keepMain = !consultOnly && run.status === "HANDED_OFF";
      await orcaRunWrites(client).update({
        where: { id: run.id },
        data: {
          ...(keepMain ? {} : { statusText, statusUpdatedAt: now }),
          ...(consultOnly ? { status, lastError: null, checkpointJson: JSON.stringify({ ...safeJsonObject(run.checkpointJson), handoff }) } : {}),
        },
      });
      await publishTaskRunEvent(client, task.id, run.projectId, status, statusText);
      return;
    }
    const reportMd = sanitizeOrcaText(
      typeof rawResult.reportMarkdown === "string"
        ? rawResult.reportMarkdown
        : typeof rawResult.summary === "string"
          ? rawResult.summary
          : "专项会诊已完成。",
    );
    const title = isPostMerge ? `合并后专职接力报告 · @${botName}` : `专职 Bot 专项会诊报告 · @${botName}`;

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "bot_consult",
        title,
        bodyMarkdown: reportMd,
        payloadJson: JSON.stringify({
          botId,
          botName,
          roleTag: botRoleTag,
          triggerKind: payload.triggerKind ?? "manual_consult",
          prompt: typeof payload.prompt === "string" ? sanitizeOrcaText(payload.prompt) : null,
        }),
        actorBotId: botId,
        actorBotName: botName,
        relatedSessionId: syncedSessionId,
      },
    });

    const consultBot = await client.orcaBot.findUnique({ where: { id: botId }, select: { id: true, name: true, roleTag: true } });
    const vu = consultBot ? await ensureOrcaBotVirtualUser(client, consultBot) : null;
    if (vu) {
      await client.comment.create({
        data: {
          targetType: "task",
          targetId: task.id,
          authorId: vu.userId,
          content: `**${title}**\n\n${reportMd.slice(0, 18_000)}`,
        },
      });
    }

    await orcaRunWrites(client).update({
      where: { id: run.id },
      data: {
        statusText: `${title} 已回写`,
        statusUpdatedAt: now,
      },
    });

    await publishTaskRunEvent(client, task.id, run.projectId, run.status, `${title} 已回写`);
    return;
  }

  // 3) 开发 + 独立 QA + PR 回写完成（task.develop_approved / task.direct_develop / task.changes_requested）
  if (
    cmd.commandType === "task.develop_approved" ||
    cmd.commandType === "task.direct_develop" ||
    cmd.commandType === "task.changes_requested"
  ) {
    // 只有「同一轮」的后续指令（打回增量修改、FINALIZE 续跑）才允许沿用 run 上已有的 PR / QA 结论；
    // 全新一轮开发完成回写只认本轮指令结果，绝不回退到旧轮次残留字段。
    const completedPayload = safeJsonObject(cmd.payloadJson) ?? {};
    const sameRound = cmd.commandType === "task.changes_requested" || completedPayload.resumeFinalize === true;
    const prior = sameRound
      ? { prNumber: run.prNumber, prUrl: run.prUrl, testSummary: run.testSummary, qaVerdict: run.qaVerdict, qaSummary: run.qaSummary, qaSessionId: run.qaSessionId }
      : { prNumber: null, prUrl: null, testSummary: null, qaVerdict: null, qaSummary: null, qaSessionId: null };
    const workBranch = sanitizeBranch(rawResult.workBranch) ?? run.workBranch;
    const commits = sanitizeCommits(rawResult.commits);
    const prNumber = isSafePrNumber(rawResult.prNumber) ? rawResult.prNumber : prior.prNumber;
    const prUrl = safeExternalWebUrl(typeof rawResult.prUrl === "string" && rawResult.prUrl.length <= MAX_RECEIPT_PR_URL_CHARS ? rawResult.prUrl : null) ?? prior.prUrl;
    const rawPrState = typeof rawResult.prState === "string" ? rawResult.prState.toUpperCase() : null;
    const knownPrState = rawPrState && ["OPEN", "MERGED", "CLOSED", "DRAFT"].includes(rawPrState) ? rawPrState : null;
    const hasRealPr = Boolean(prNumber || prUrl);
    const prState = hasRealPr ? knownPrState ?? (rawPrState ? null : "OPEN") : null;
    const testSummary = sanitizeOrcaOptional(typeof rawResult.testSummary === "string" ? rawResult.testSummary : null) ?? prior.testSummary;
    const qaVerdict =
      rawResult.qaVerdict === "PASS" || rawResult.qaVerdict === "SKIPPED" || rawResult.qaVerdict === "FIXED_AFTER_BLOCK" || rawResult.qaVerdict === "NEEDS_REVIEW"
        ? rawResult.qaVerdict
        : prior.qaVerdict;
    const qaSummary = sanitizeOrcaOptional(typeof rawResult.qaSummary === "string" ? rawResult.qaSummary : null) ?? prior.qaSummary;
    const remoteDispatchId = sanitizeSafeDispatchId(rawResult.remoteDispatchId) ?? run.remoteDispatchId;
    const remoteWorktreeRef = sanitizeSafeWorktreeRef(rawResult.remoteWorktreeRef) ?? run.remoteWorktreeRef;

    let qaSessionId = prior.qaSessionId;
    const rawQaSession = rawResult.qaSession as IncrementalSessionPayload | null | undefined;
    if (rawQaSession && typeof rawQaSession === "object" && typeof rawQaSession.orcaSessionId === "string" && sessionHome.host) {
      const qaUpserted = await upsertIncrementalSession(client, sessionHome.host, {
        ...rawQaSession,
        repoId: sessionHome.repoId,
        sharedProjectId: run.projectId,
      }, now, { instanceId: sessionHome.instanceId });
      qaSessionId = qaUpserted.id;
    }

    const resolveReportedSessionRowId = async (value: unknown) => {
      if (!sessionHome.host || typeof value !== "string" || !isSafeOrcaIdentifier(value)) return null;
      const row = await client.orcaSession.findUnique({ where: { sessionKey: `${sessionHome.host.hostKey}:${value}` }, select: { id: true } });
      return row?.id ?? null;
    };
    const reportedDevSessionId = await resolveReportedSessionRowId(rawResult.devSessionId);
    const reportedQaSessionId = await resolveReportedSessionRowId(rawResult.qaSessionId);

    const isUpdate = cmd.commandType === "task.changes_requested";
    const needsReview = qaVerdict === "NEEDS_REVIEW";
    const statusText = needsReview
      ? "QA 无明确结论，待人工复核"
      : isUpdate
        ? `PR${prNumber ? ` #${prNumber}` : ""} 已按修改意见增量更新并通过复核，等待验收合并`
        : `开发与核验完成，PR${prNumber ? ` #${prNumber}` : ""} 已回写，等待评审接受或打回`;
    const priorCheckpoint = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
    const authoritativeRoundToken = typeof completedPayload.roundToken === "string" ? completedPayload.roundToken : checkpointRoundToken(priorCheckpoint);
    const needsReviewCheckpoint: Record<string, unknown> | null = needsReview
      ? {
          ...priorCheckpoint,
          ...(rawResult.checkpoint && typeof rawResult.checkpoint === "object" && !Array.isArray(rawResult.checkpoint) ? rawResult.checkpoint as Record<string, unknown> : {}),
          step: "awaiting_qa_human",
        }
      : null;
    if (needsReviewCheckpoint) {
      if (authoritativeRoundToken) needsReviewCheckpoint.roundToken = authoritativeRoundToken;
      else delete needsReviewCheckpoint.roundToken;
    }

    await orcaRunWrites(client).update({
      where: { id: run.id },
      data: {
        status: needsReview ? "QA_REVIEWING" : "PR_READY",
        statusText,
        statusUpdatedAt: now,
        workBranch,
        commitShasJson: JSON.stringify(commits.length || !sameRound ? commits : parseCommitsJson(run.commitShasJson)),
        prNumber,
        prUrl,
        prState,
        testSummary,
        qaVerdict,
        qaSummary,
        remoteDispatchId,
        remoteWorktreeRef,
        lastError: null,
        ...(needsReviewCheckpoint ? { checkpointJson: JSON.stringify(redactJsonValue(needsReviewCheckpoint)) } : {}),
        ...(!needsReviewCheckpoint && authoritativeRoundToken && checkpointRoundToken(priorCheckpoint) !== authoritativeRoundToken
          ? { checkpointJson: JSON.stringify(redactJsonValue({ ...priorCheckpoint, roundToken: authoritativeRoundToken })) }
          : {}),
        ...((reportedDevSessionId ?? syncedSessionId) ? { devSessionId: reportedDevSessionId ?? syncedSessionId } : {}),
        ...((reportedQaSessionId ?? qaSessionId) ? { qaSessionId: reportedQaSessionId ?? qaSessionId } : {}),
      },
    });

    if (needsReview) {
      await client.taskOrcaEvent.create({
        data: {
          runId: run.id,
          kind: "qa_needs_review",
          title: "QA 无明确结论，待人工复核",
          bodyMarkdown: sanitizeOrcaText(qaSummary || "QA Worker 未输出明确的 QA_VERDICT 行"),
          payloadJson: JSON.stringify(redactJsonValue({ workBranch, qaVerdict, qaSummary })),
          actorBotId: run.assignedBotId,
          actorBotName: run.assignedBot.name,
          relatedSessionId: qaSessionId ?? syncedSessionId,
        },
      });
      await queueTaskChanged(client, [task.id]);
      await publishTaskRunEvent(client, task.id, run.projectId, "QA_REVIEWING", statusText);
      return;
    }

    // 任务状态自动推进至 REVIEW（待验收）；协作人 Bot 不改任务状态
    if (task.status !== "REVIEW" && task.status !== "DONE" && takeoverTaskStatusTarget(run.takeoverRole, "REVIEW")) {
      await client.task.update({ where: { id: task.id }, data: { status: "REVIEW" } });
      await emitWorkflowEvent(client, { type: "task.status_changed", entityId: task.id, from: task.status, to: "REVIEW", actorId: cmd.requestedById });
    }

    // 在任务评论区自动插入格式清晰的 PR 交付评论卡片
    const commitLines = commits.slice(0, 5).map((c) => `- \`${c.shortSha}\` ${c.message}`).join("\n");
    const prCommentLines = [
      `### ${isUpdate ? "Orca PR 增量更新就绪" : "Orca 研发交付 · PR 已就绪"}`,
      "",
      `- **目标仓库**：\`${run.targetRepo.displayName}\`${workBranch ? ` · 分支 \`${workBranch}\` → \`${run.baseBranch}\`` : ""}`,
      ...(prUrl ? [`- **Pull Request**：${prNumber ? `[PR #${prNumber}](${prUrl})` : `[查看 / 创建 PR](${prUrl})`}（${prState}）`] : []),
      ...(testSummary ? [`- **自动化测试**：${testSummary}`] : []),
      ...(qaVerdict ? [`- **独立 QA 复核**：${qaVerdict}${qaSummary ? ` — ${qaSummary}` : ""}`] : []),
      ...(commitLines ? ["", "**最新提交**：", commitLines] : []),
    ];
    const prCommentMd = sanitizeOrcaText(prCommentLines.join("\n"));

    const vu = await ensureOrcaBotVirtualUser(client, run.assignedBot);
    await client.comment.create({
      data: {
        targetType: "task",
        targetId: task.id,
        authorId: vu.userId,
        content: prCommentMd,
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "pr_ready",
        title: isUpdate ? `PR${prNumber ? ` #${prNumber}` : ""} 增量修改完成` : `研发完成并回写 PR${prNumber ? ` #${prNumber}` : ""}`,
        bodyMarkdown: prCommentMd,
        payloadJson: JSON.stringify(redactJsonValue({ workBranch, prNumber, prUrl, prState, qaVerdict, commits })),
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
        relatedSessionId: syncedSessionId,
      },
    });

    await notify(client, {
      userIds: [task.reporterId, run.approvedById, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `PR${prNumber ? ` #${prNumber}` : ""} 已就绪：请验收任务「${task.title}」`,
      body: testSummary || "进入任务详情审查 PR、打回修改或一键委托 Orca 合并",
      link: getTaskHref(task),
    });

    await queueTaskChanged(client, [task.id]);
    await publishTaskRunEvent(client, task.id, run.projectId, "PR_READY", statusText);
    return;
  }

  // 3.5) 残留 Worktree 清理完成（task.cleanup_worktree）
  if (cmd.commandType === "task.cleanup_worktree") {
    const cleaned = rawResult.worktreeCleaned === true;
    if (run.worktreeCleaned) return;
    if (cleaned) {
      const existing = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
      const next = { ...existing };
      const removedFailedStep = next.failedStep === "cleanup";
      if (removedFailedStep) delete next.failedStep;
      await orcaRunWrites(client).update({
        where: { id: run.id },
        data: { worktreeCleaned: true, ...(removedFailedStep ? { checkpointJson: JSON.stringify(next) } : {}) },
      });
    }
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "status_note",
        title: cleaned ? "残留临时 Worktree 已清理" : "桥端未找到可清理的残留 Worktree（可能已被手动清理）",
        actorUserId: cmd.requestedById,
      },
    });
    await publishTaskRunEvent(client, run.taskId, run.projectId, run.status, cleaned ? "残留临时 Worktree 已清理" : "残留 Worktree 清理结束");
    return;
  }

  // 4) 委托合并与自动清理 Worktree 完成（task.merge_requested）
  if (cmd.commandType === "task.merge_requested") {
    const mergeCommitSha =
      typeof rawResult.mergeCommitSha === "string" && rawResult.mergeCommitSha.trim()
        ? sanitizeOrcaText(rawResult.mergeCommitSha.trim()).slice(0, 64)
        : null;
    const worktreeCleaned = rawResult.worktreeCleaned === true;
    const dualSynced = rawResult.dualRemotesSynced === true;
    const summaryNote = sanitizeOrcaOptional(typeof rawResult.summary === "string" ? rawResult.summary : null);
    const statusText = `PR 已合入 \`${run.baseBranch}\`${mergeCommitSha ? `（${mergeCommitSha.slice(0, 7)}）` : ""}${worktreeCleaned ? "，临时 Worktree 已自动清理" : ""}`;

    await orcaRunWrites(client).update({
      where: { id: run.id },
      data: {
        status: "MERGED",
        statusText,
        statusUpdatedAt: now,
        prState: "MERGED",
        mergeCommitSha,
        worktreeCleaned,
        mergedById: cmd.requestedById ?? run.mergedById,
        mergedAt: now,
        lastError: null,
      },
    });

    // 任务自动流转为 DONE（已完成）；Bot 接手的任务最多停在 REVIEW（待验收），由所有者 / 被授权人 / 项目管理者确认完成，协作人 Bot 不改状态
    const mergedStatus = takeoverTaskStatusTarget(run.takeoverRole, "DONE");
    if (mergedStatus === "DONE") {
      await client.task.update({ where: { id: task.id }, data: { status: "DONE", completedAt: now } });
      await emitWorkflowEvent(client, { type: "task.status_changed", entityId: task.id, from: task.status, to: "DONE", actorId: cmd.requestedById });
    } else if (mergedStatus === "REVIEW" && task.status !== "REVIEW" && task.status !== "DONE") {
      await client.task.update({ where: { id: task.id }, data: { status: "REVIEW", completedAt: null } });
      await emitWorkflowEvent(client, { type: "task.status_changed", entityId: task.id, from: task.status, to: "REVIEW", actorId: cmd.requestedById });
    }

    const mergeMd = [
      `### Orca PR 已合并并完成收尾`,
      "",
      `- **合入分支**：\`${run.workBranch ?? "feature"}\` → \`${run.baseBranch}\`（策略：\`${run.mergeStrategy ?? "squash"}\`）`,
      ...(mergeCommitSha ? [`- **合并提交**：\`${mergeCommitSha}\``] : []),
      `- **临时 Worktree 回收**：${worktreeCleaned ? "已自动清理" : "未检测到需清理的临时工作区"}`,
      ...(dualSynced ? [`- **双远端同步**：已同步推送至全部配置远端`] : []),
      ...(summaryNote ? ["", summaryNote] : []),
    ].join("\n");

    const vu = await ensureOrcaBotVirtualUser(client, run.assignedBot);
    await client.comment.create({
      data: {
        targetType: "task",
        targetId: task.id,
        authorId: vu.userId,
        content: mergeMd,
      },
    });

    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "merged",
        title: `PR${run.prNumber ? ` #${run.prNumber}` : ""} 已合入并自动流转任务为「已完成」`,
        bodyMarkdown: mergeMd,
        payloadJson: JSON.stringify({ mergeCommitSha, worktreeCleaned, dualRemotesSynced: dualSynced }),
        actorUserId: cmd.requestedById,
        actorBotId: run.assignedBotId,
        actorBotName: run.assignedBot.name,
      },
    });

    await audit(client, {
      entityType: "orca_task_run",
      entityId: task.id,
      action: "merged",
      detail: `任务 ${taskCode(task)} PR 已合并（commit ${mergeCommitSha?.slice(0, 7) ?? "—"}，Worktree 清理：${worktreeCleaned ? "是" : "否"}），任务已自动标记为已完成`,
      userId: cmd.requestedById,
    });

    // 若项目绑定配置了 autoPostMergeBotId，自动入队合并后专职 Bot 巡检/接力（如「文档维护」/「发行说明」）
    const binding = await client.projectOrcaBinding.findUnique({
      where: { projectId_repoId: { projectId: run.projectId, repoId: run.targetRepoId } },
      select: { autoPostMergeBotId: true },
    });
    if (binding?.autoPostMergeBotId) {
      const postBotRel = await client.projectOrcaBot.findUnique({
        where: { projectId_botId: { projectId: run.projectId, botId: binding.autoPostMergeBotId } },
        include: { bot: { include: { host: { select: { id: true, nodeId: true } } } } },
      });
      if (postBotRel && !postBotRel.bot.paused) {
        const relayBot = postBotRel.bot;
        const commandTarget = await resolveRunCommandTarget(client, run, null);
        const relayRoundToken = await currentRunRoundToken(client, run);
        await enqueueOrcaCommand(client, {
          nodeId: relayBot.host.nodeId,
          targetInstanceId: (await resolveCommandTarget(client, { botId: relayBot.id })).instanceId,
          hostId: relayBot.host.id,
          projectId: run.projectId,
          taskId: task.id,
          commandType: "task.bot_consult",
          payload: {
            ...(relayRoundToken ? { roundToken: relayRoundToken } : {}),
            runId: run.id,
            taskId: task.id,
            taskCode: taskCode(task),
            projectId: run.projectId,
            ...runExecutionPayloadFields(run, commandTarget),
            baseBranch: run.baseBranch,
            mergeCommitSha,
            prNumber: run.prNumber,
            prUrl: run.prUrl,
            consultBotId: relayBot.id,
            orcaBotId: relayBot.orcaBotId,
            botName: relayBot.name,
            botRoleTag: normalizeBotRoleTag(relayBot.roleTag),
            botAgent: relayBot.agent,
            prompt: `任务 ${taskCode(task)}「${task.title}」的 PR 已合入 ${run.baseBranch}（${mergeCommitSha?.slice(0, 7) ?? ""}）。请基于本次合并变更执行合并后专项巡检（如更新文档、检查变更影响或起草发行说明要点）。`,
            triggerKind: "post_merge_relay",
          },
          requestedById: cmd.requestedById,
          wakeFetch: opts.wakeFetch,
          deferWake: opts.deferWake,
        }).catch(() => {});

        await client.taskOrcaEvent.create({
          data: {
            runId: run.id,
            kind: "status_note",
            title: `已自动触发合并后接力专职 Bot：@${relayBot.name}`,
            actorBotId: relayBot.id,
            actorBotName: relayBot.name,
          },
        });
      }
    }

    await notify(client, {
      userIds: [task.reporterId, run.approvedById, run.triggeredById].filter((x): x is string => !!x),
      actorId: null,
      type: "task",
      title: `任务「${task.title}」已完成合并并回收开发工作区`,
      body: statusText,
      link: getTaskHref(task),
    });

    await queueTaskChanged(client, [task.id]);
    await publishTaskRunEvent(client, task.id, run.projectId, "MERGED", statusText);
  }
}

/** 失败回执：run 的读取、轮次 / 终态校验与写回在同一个写锁事务内完成，旧轮次或已中止运行绝不被写回 FAILED。 */
export async function handleTaskCommandFail(
  client: DbClient,
  cmd: Parameters<typeof applyTaskCommandFail>[1],
  errorMessage: string,
  opts: Parameters<typeof applyTaskCommandFail>[3] = {},
) {
  return runSqliteImmediateTx(client, (tx) => applyTaskCommandFail(tx, cmd, errorMessage, opts), RECEIPT_TX_OPTIONS);
}

async function applyTaskCommandFail(
  client: OrcaWriteTx,
  cmd: { id: string; taskId: string | null; projectId: string | null; commandType: string; payloadJson?: string | null },
  errorMessage: string,
  opts: { failedStep?: string | null } = {},
) {
  if (!cmd.taskId) return;
  if (cmd.commandType === UNBOUND_DELIVERY_COMMAND) return applyUnboundDeliveryFail(client, cmd);
  const scope = taskRunReceiptScope(cmd.commandType, "fail");
  if (scope === "none") return;
  const run = await client.taskOrcaRun.findUnique({ where: { taskId: cmd.taskId } });
  if (!run) return;
  if (isRejectedRoundReceipt(cmd, run)) return;
  if (cmd.commandType === "task.cleanup_worktree" && run.worktreeCleaned) return;

  const cleanErr = sanitizeOrcaText(errorMessage).slice(0, 2000);
  const now = new Date();

  // 失败步落进 run checkpointJson（脱敏），供 recovery.failedStep 单步恢复使用；
  // side command 中只有清理失败允许保留 cleanup 恢复语义，会诊 / 停止绝不触碰运行 checkpoint
  const mayWriteRunCheckpoint = scope === "main" || (cmd.commandType === "task.cleanup_worktree" && opts.failedStep === "cleanup");
  const existing = (safeJsonObject(run.checkpointJson) ?? {}) as Record<string, unknown>;
  const merged = withAuthoritativeRoundToken({ ...existing, ...(opts.failedStep ? { failedStep: opts.failedStep } : {}) }, cmd.payloadJson, run.checkpointJson);
  if (mayWriteRunCheckpoint && (opts.failedStep || merged.roundToken !== existing.roundToken)) {
    await orcaRunWrites(client).update({ where: { id: run.id }, data: { checkpointJson: JSON.stringify(redactJsonValue(merged)) } });
  }

  // 清理指令失败不翻转主流程状态（run 可能已 MERGED/CANCELED），仅记录事件与 checkpoint
  if (cmd.commandType === "task.cleanup_worktree") {
    await client.taskOrcaEvent.create({
      data: { runId: run.id, kind: "failed", title: "残留 Worktree 清理失败", bodyMarkdown: cleanErr },
    });
    await publishTaskRunEvent(client, run.taskId, run.projectId, run.status, "残留 Worktree 清理失败");
    return;
  }

  // 远端停止指令失败同样不翻转主流程状态：已中止的运行绝不能借此变回 FAILED 再被合并 / 打回
  if (cmd.commandType === "task.cancel_requested") {
    await client.taskOrcaEvent.create({
      data: { runId: run.id, kind: "status_note", title: "远端停止指令执行失败", bodyMarkdown: cleanErr },
    });
    return;
  }

  // 会诊失败不覆盖主流程状态（如 PR_READY），仅记录失败事件
  if (cmd.commandType === "task.bot_consult") {
    await client.taskOrcaEvent.create({
      data: {
        runId: run.id,
        kind: "failed",
        title: "专职 Bot 专项会诊执行失败",
        bodyMarkdown: cleanErr,
      },
    });
    await publishTaskRunEvent(client, run.taskId, run.projectId, run.status, "专职 Bot 会诊执行失败");
    return;
  }

  if (scope !== "main") return;

  await orcaRunWrites(client).update({
    where: { id: run.id },
    data: {
      status: "FAILED",
      statusText: `执行失败：${cleanErr.slice(0, 120)}`,
      statusUpdatedAt: now,
      lastError: cleanErr,
    },
  });

  await client.taskOrcaEvent.create({
    data: {
      runId: run.id,
      kind: "failed",
      title: `Orca 指令执行失败（${cmd.commandType}）`,
      bodyMarkdown: cleanErr,
    },
  });

  await publishTaskRunEvent(client, run.taskId, run.projectId, "FAILED", `执行失败：${cleanErr.slice(0, 120)}`);
}
