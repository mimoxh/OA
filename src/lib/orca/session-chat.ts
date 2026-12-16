/**
 * Orca Phase 2 跨端会话续聊、会话一键转开发任务、Bot Needs-You 拍板与项目群 @OrcaBot 独立话题桥接（不依赖 next/*）。
 *
 * 安全红线：
 * 1. /orca 会话直接发消息续聊（session.send_message）与 Bot Item 跨端拍板（bot_item.reply）：
 *    仅限 Bot 所有者或被授权人；普通项目成员对共享会话仅只读查阅，绝不可反向操控他人开发机环境；
 * 2. 会话一键转开发任务：严格复用 getSessionDetail ACL 校验（非管理员无法触碰未共享私人会话）+ 目标项目编辑权；
 * 3. 项目关联群 @OrcaBot 对话：仅当 plugin:orca 开启且管理员对该项目 Bot 显式开启 allowProjectIm = true 时生效，
 *    按 conversationId + threadRootId + orcaBotId 1:1 映射独立 Orca 会话（绝不污染 Bot Home 主会话）。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { conversationUserIds } from "@/lib/im/queries";
import { sendBotReplyMessage } from "@/lib/im/service";
import { queueTaskChanged } from "@/lib/im/task-cards";
import {
  activateOutboundBotStatus,
  buildBotStatusUpsertEvent,
  clearBotWorkingStatusInBuffer,
  upsertBotWorkingStatus,
} from "@/lib/im/webhook-bot-status";
import { canAssignTaskAssignee, canEditProjectTasks } from "@/lib/pms/access";
import { getTaskHref } from "@/lib/pms/links";
import * as pmsService from "@/lib/pms/service";
import { TASK_DESCRIPTION_MAX, TASK_TITLE_MAX } from "@/lib/pms/service";
import { taskCode } from "@/lib/pms/task-project";
import { hasRealtimeBuffer, queueEvent, withRealtimeBuffer } from "@/lib/realtime/buffer";
import { applyBotModelSwitchReceipt } from "./bot-model";
import { viewerPrimaryBotIds } from "./project-bot-members-shared";
import { publish } from "@/lib/realtime/publish";
import { audit } from "@/lib/services/notify";
import {
  enqueueOrcaCommand,
  resolveCommandSessionHome,
  resolveCommandTarget,
  upsertIncrementalSession,
  type IncrementalSessionPayload,
} from "./commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaPluginEnabled,
  assertOrcaView,
  assertOrcaTaskAccess,
  hasOrcaDispatch,
  hasOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  reloadFreshUserForTx,
  withDeferredDeniedAudits,
  type OrcaActor,
} from "./guard";
import { loadOwnershipScope, assertOrcaBotCapability, assertOrcaItemBotAccess, hasOrcaBotCapability, canSeePrivateSession, isOrcaGroupSession, orcaBotsAudienceIds } from "./ownership";
import { visibleBotId, visibleBotName } from "./visible-bot-shared";
import { clampRedactedBotIdentityText, loadHiddenBotIdentities, redactBotIdentityText } from "./bot-identity";
import { assertSafeGitBranchName, sanitizeOrcaOptional, sanitizeOrcaText } from "./redact";
import { getSessionDetail } from "./service";
import { dispatchTaskToOrca, ORCA_ACCEPTANCE_NOTES_MAX } from "./task-loop";
import { publishTaskRunEvent } from "./task-run-events";
import {
  normalizeBotRoleTag,
  ORCA_EXECUTION_MODES,
  safeJsonObject,
  type OrcaBoundProjectQuickOption,
} from "./types";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { clearNativeGroupBotStatus, mirrorOrcaNativeGroups, NATIVE_GROUP_COMMAND_MODE } from "./native-group-messaging";
import { completeGroupBranchCommand, failGroupBranchCommand, GROUP_BRANCH_COMMAND_MODE } from "./group-branch-dispatch";
import { applyBotItemSnapshot, botItemSnapshotSchema, loadBotItemReplyStates, mergeBotActiveItem } from "./v3/bot-item-store";
export { loadBotItemReplyStates };
import { isClosedItemStatus, itemStatusKey } from "./v3/view-helpers";
import { isHardClosedChatState, normalizeChatState } from "./v3/chat-state";
import { isChatHardClosed, syncBotLedRuns } from "./v3/bot-led";
import {
  formatDecisionAnswer,
  isBridgeVersionAtLeast,
  MIN_DECISION_REPLY_BRIDGE_VERSION,
  normalizeDecision,
  type DecisionSet,
} from "./v3/decision";
import {
  backfillTaskLinksForCommand,
  buildTaskBriefContext,
  createOrcaTaskLinks,
  isItemLinkedToTask,
} from "./v3/task-links";
import { resolveTaskMentions } from "./v3/task-mentions";
import { runSqliteImmediateTx } from "./v3/tx";
import { resolveV3Access } from "./v3/access";
import { bindingRepoDisplayName, loadVisibleProjectIdentities } from "./v3/project-identity";
import { botHomeSources, canViewerAccessSessionRow } from "./v3/session-link";

/**
 * `orca.session.updated` 的接收人（v5 严格所有权，admin / orca:admin 不构成接收资格）：
 * - 无 Bot 会话所在节点的接入人；
 * - 会话所属 Bot（及调用方显式给出的 Bot）的所有者与有效 OrcaBotGrant 被授权人；
 * - 会话已共享到项目时，该项目的成员。
 * 找不到会话（如按工作项 uid / 指令 id 广播）时只按给出的 Bot 计算；两者都没有则无人接收。
 */
export async function orcaSessionAudienceIds(
  client: DbClient,
  input: { sessionId: string; sharedProjectId?: string | null; botId?: string | null },
): Promise<string[]> {
  const session = await client.orcaSession.findUnique({
    where: { id: input.sessionId },
    select: { botId: true, chatKind: true, sharedProjectId: true, host: { select: { node: { select: { createdById: true } } } } },
  });
  const candidates = new Set<string>();
  if (session?.host.node.createdById && !session.botId) candidates.add(session.host.node.createdById);
  const botIds = [...new Set([session?.botId, input.botId].filter((x): x is string => !!x))];
  // v5 #12：群会话属于群组所有者的私有群聊，只推给 Bot 所有者（grant 能力仅所有者持有）
  for (const id of await orcaBotsAudienceIds(client, botIds, session && isOrcaGroupSession(session) ? "grant" : "view")) candidates.add(id);
  const sharedProjectId = session ? session.sharedProjectId : input.sharedProjectId ?? null;
  if (sharedProjectId) {
    const members = await client.projectMember.findMany({ where: { projectId: sharedProjectId }, select: { userId: true } });
    for (const m of members) candidates.add(m.userId);
  }
  if (!candidates.size) return [];
  const active = await client.user.findMany({ where: { id: { in: [...candidates] }, active: true, isBot: false }, select: { id: true } });
  return active.map((u) => u.id);
}

async function publishSessionUpdated(
  client: DbClient,
  sessionId: string,
  state: string,
  sharedProjectId: string | null,
  extra: { orcaSessionId?: string | null; botId?: string | null } = {},
) {
  try {
    const userIds = await orcaSessionAudienceIds(client, { sessionId, sharedProjectId, botId: extra.botId });
    if (!userIds.length) return;
    const event = {
      type: "orca.session.updated",
      sessionId,
      state,
      ...(extra.orcaSessionId ? { orcaSessionId: extra.orcaSessionId } : {}),
      at: new Date().toISOString(),
    };
    if (hasRealtimeBuffer()) queueEvent(userIds, event);
    else await publish([{ userIds, event }]);
  } catch {
    // ignore realtime failure
  }
}

/**
 * Bridge 同步把既有会话翻转为关闭态后调用：逐个广播 `orca.session.updated`（state = "closed"，附 orcaSessionId），
 * 让空闲停留在该会话上的 Bot 会话工作区立即切换为只读态，无需等待轮询。
 */
export async function publishOrcaSessionsClosed(client: DbClient, sessionIds: readonly string[]): Promise<number> {
  const ids = [...new Set(sessionIds.filter((x) => typeof x === "string" && x))];
  if (!ids.length) return 0;
  const rows = await client.orcaSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, orcaSessionId: true, state: true, sharedProjectId: true },
  });
  let published = 0;
  for (const r of rows) {
    if (!isHardClosedChatState(r.state)) continue;
    await publishSessionUpdated(client, r.id, "closed", r.sharedProjectId, { orcaSessionId: r.orcaSessionId });
    published++;
  }
  return published;
}

/**
 * Bridge 同步后广播状态分层发生变化的会话：逐个发布 `orca.session.updated`（state 取行内规范化值，附 orcaSessionId），
 * 让停留在该会话上的页面立即切换到 inactive / closed / 重新活跃的正确态，无需等待轮询。
 */
export async function publishOrcaSessionStateChanges(client: DbClient, sessionIds: readonly string[]): Promise<number> {
  const ids = [...new Set(sessionIds.filter((x) => typeof x === "string" && x))];
  if (!ids.length) return 0;
  const rows = await client.orcaSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, orcaSessionId: true, state: true, sharedProjectId: true },
  });
  let published = 0;
  for (const r of rows) {
    await publishSessionUpdated(client, r.id, normalizeChatState(r.state), r.sharedProjectId, { orcaSessionId: r.orcaSessionId });
    published++;
  }
  return published;
}

// ── 1. 跨端原上下文续聊（所有者或被授权人） ──

const sendSessionMessageSchema = z.object({
  message: z.string().trim().min(1, "请输入要发送的消息内容").max(12_000, "消息内容不能超过 12000 字"),
  taskIds: z.array(z.string().trim().min(1).max(64)).max(5, "单次最多关联 5 个任务").optional(),
  oaProjectId: z.string().trim().min(1).max(64).nullish(),
  source: z.enum(["composer", "task_drawer", "project_view"]).optional(),
});

export async function sendOrcaSessionMessage(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  rawInput: z.input<typeof sendSessionMessageSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; sessionId: string; state: string; linkedTaskIds?: string[] }> {
  await assertOrcaPluginEnabled(client);

  const parsed = sendSessionMessageSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "消息格式不正确");
  }

  const session = await client.orcaSession.findUnique({
    where: { id: sessionId },
    include: {
      host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
      bot: { select: { id: true, orcaBotId: true, name: true } },
    },
  });
  if (!session) throw new OrcaPluginError(404, "not_found", "会话不存在");
  {
    const ownership = await loadOwnershipScope(client, user);
    if (!canSeePrivateSession(ownership, session)) {
      await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, "越权拦截：尝试在他人会话中发送消息");
      throw new OrcaPluginError(404, "not_found", "会话不存在或无权操作");
    }
  }
  if (isHardClosedChatState(session.state)) {
    throw new OrcaPluginError(409, "session_closed", "该会话已关闭，无法继续发送消息");
  }

  const cleanMessage = sanitizeOrcaText(parsed.data.message);
  const explicitTaskIds = parsed.data.taskIds ?? [];
  const hasExplicitContext = explicitTaskIds.length > 0 || !!parsed.data.oaProjectId;
  const brief = hasExplicitContext
    ? await buildTaskBriefContext(client, user, {
        taskIds: explicitTaskIds,
        oaProjectId: parsed.data.oaProjectId ?? null,
        strictTaskIds: true,
      })
    : { contextBlock: "", tasks: [], oaProjectId: null };

  // 被动识别正文中的可见任务编号（不探测无权或不存在任务）
  const mentions = await resolveTaskMentions(client, user, cleanMessage);
  const explicitIds = new Set(brief.tasks.map((t) => t.id));
  const detectedTasks = mentions
    .filter((m) => !explicitIds.has(m.taskId))
    .map((m) => ({ id: m.taskId, projectId: m.projectId }));

  const contextBlock = brief.contextBlock || null;
  const mergedMessageText = contextBlock ? `${cleanMessage}\n\n${contextBlock}` : cleanMessage;
  const now = new Date();

  const wakes: (() => Promise<boolean>)[] = [];
  // 事务内的拒绝审计会随回滚丢失：记下会话访问复查是否失败，回滚后在事务外补写拒绝审计
  const recheck = { denied: false };
  let cmd: Awaited<ReturnType<typeof enqueueOrcaCommand>>;
  try {
    cmd = await runSqliteImmediateTx(client, async (tx) => {
      // 会话归属与关闭状态必须在写锁内按最新数据复查，与入队、任务关联、状态推进一起原子通过
      const freshSession = await tx.orcaSession.findUnique({
        where: { id: session.id },
        include: {
          host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
          bot: { select: { id: true, orcaBotId: true, name: true } },
        },
      });
      if (!freshSession) throw new OrcaPluginError(404, "not_found", "会话不存在");
      recheck.denied = true;
      const freshUser = await reloadFreshUserForTx(tx, user);
      const ownership = await loadOwnershipScope(tx, freshUser);
      if (!canSeePrivateSession(ownership, freshSession)) {
        throw new OrcaPluginError(404, "not_found", "会话不存在或无权操作");
      }
      recheck.denied = false;
      if (isHardClosedChatState(freshSession.state)) {
        throw new OrcaPluginError(409, "session_closed", "该会话已关闭，无法继续发送消息");
      }

      const created = await enqueueOrcaCommand(tx, {
        nodeId: freshSession.host.nodeId,
        targetInstanceId: (await resolveCommandTarget(tx, { sessionId: freshSession.id })).instanceId,
        hostId: freshSession.host.id,
        projectId: brief.oaProjectId ?? freshSession.sharedProjectId,
        taskId: brief.tasks[0]?.id ?? null,
        sessionId: freshSession.id,
        commandType: "session.send_message",
        payload: {
          mode: "session_reply",
          sessionId: freshSession.id,
          orcaSessionId: freshSession.orcaSessionId,
          sessionKind: freshSession.sessionKind,
          orcaBotId: freshSession.bot?.orcaBotId ?? null,
          botName: freshSession.bot?.name ?? null,
          // v4：主人可信指令与不可信任务简报分离；同时保留合并后的 messageText 兼容旧 Bridge
          instruction: cleanMessage,
          ...(contextBlock ? { contextBlock } : {}),
          messageText: mergedMessageText,
          ...(brief.tasks.length ? { taskIds: brief.tasks.map((t) => t.id) } : {}),
          ...(brief.oaProjectId ? { oaProjectId: brief.oaProjectId } : {}),
          senderName: user.name ?? "管理员",
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (wake) => wakes.push(wake),
      });

      if (brief.tasks.length > 0) {
        await createOrcaTaskLinks(tx, {
          tasks: brief.tasks,
          botId: freshSession.botId,
          sessionId: freshSession.id,
          commandId: created.id,
          source: parsed.data.source ?? "composer",
          createdById: user.id,
        });
      }
      if (detectedTasks.length > 0) {
        await createOrcaTaskLinks(tx, {
          tasks: detectedTasks,
          botId: freshSession.botId,
          sessionId: freshSession.id,
          source: "text_detect",
          createdById: user.id,
        });
      }

      await tx.orcaSession.update({
        where: { id: freshSession.id },
        data: {
          state: "working",
          lastAsked: cleanMessage.slice(0, 2000),
          lastActivityAt: now,
        },
      });

      await audit(tx, {
        entityType: "orca_session",
        entityId: freshSession.id,
        action: "send_message",
        detail: `在 Orca 会话「${freshSession.title.slice(0, 60)}」发送跨端续聊指令`,
        userId: user.id,
      });
      return created;
    });
  } catch (err) {
    if (err instanceof OrcaPluginError && recheck.denied) {
      await recordOrcaDeniedAudit(client, user, "orca_session", sessionId, "越权拦截：发送消息时会话访问权已失效");
    }
    throw err;
  }
  for (const wake of wakes) void wake();

  await publishSessionUpdated(client, session.id, "working", session.sharedProjectId);
  const linkedTaskIds = [...new Set([...brief.tasks.map((t) => t.id), ...detectedTasks.map((t) => t.id)])];
  return { commandId: cmd.id, sessionId: session.id, state: "working", ...(linkedTaskIds.length ? { linkedTaskIds } : {}) };
}

// ── 2. Bot `Needs you` 待拍板项统一提交（v4 经 Bot 会话送达） ──

export type SubmitBotItemDecisionInput = {
  botId: string;
  itemUid: string;
  version: number;
  eventId?: string | null;
  picks: Record<string, string[]>;
  note?: string;
  via: { kind: "admin" } | { kind: "task"; taskId: string; runId?: string };
};

export type SubmitBotItemDecisionResult = {
  commandId: string;
  /** 统一入口两条路径均已校验 Bot 访问权：有权时回传 Bot id */
  botId: string | null;
  itemUid: string;
  itemNumber: number | null;
  sessionId: string | null;
  queued: true;
  hostOffline?: boolean;
  message?: string;
};

/**
 * 统一拍板提交入口（管理员入口与任务入口共用）：
 * 1. 鉴权（admin → assertOrcaBotCapability(use)；task → assertOrcaTaskAccess + assertCanApproveOrMergeOrcaTask + assertOrcaItemBotAccess（先于一切 Bot / 事项查询，无权统一 403）+ 关联校验）；
 * 2. 校验事项处于 needs_you、version 乐观锁、eventId 未变更；
 * 3. 精确校验每个选中 label 属于当前子问题选项且尊重单选/多选；
 * 4. 校验目标节点 Bridge 版本 ≥ 3.3.0（低版本返 409 bridge_upgrade_required）；
 * 5. 入队 transport: "chat" 的 bot_item.reply 指令并挂到所属 OrcaSession.id，写审计与实时事件。
 */
export async function submitBotItemDecision(
  client: DbClient,
  user: OrcaActor,
  input: SubmitBotItemDecisionInput,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<SubmitBotItemDecisionResult> {
  await assertOrcaPluginEnabled(client);

  let taskProjectId: string | null = null;
  if (input.via.kind === "admin") {
    await assertOrcaBotCapability(client, user, input.botId, "use", `reply_bot_item:${input.itemUid}`);
  } else {
    await assertOrcaTaskAccess(client, user, input.via.taskId, "bot_item_reply");
    const task = await client.task.findUnique({
      where: { id: input.via.taskId },
      select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
    });
    if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在");
    await assertCanApproveOrMergeOrcaTask(client, user, task, "bot_item_reply");
    await assertOrcaItemBotAccess(client, user, input.botId, `task_item_reply:${input.itemUid}`);
    taskProjectId = task.projectId;
  }

  const bot = await client.orcaBot.findUnique({
    where: { id: input.botId },
    include: { host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } } },
  });
  if (!bot) throw new OrcaPluginError(404, "not_found", "Orca 专职 Bot 不存在");

  const item = await client.orcaBotItem.findUnique({
    where: { botId_uid: { botId: bot.id, uid: input.itemUid } },
  });
  if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不存在");

  if (input.via.kind === "task") {
    const linked = await isItemLinkedToTask(client, input.via.taskId, bot.id, item);
    if (!linked) throw new OrcaPluginError(404, "not_found", "该 Bot 工作项未关联到此任务");
  }

  if (itemStatusKey(item.status) !== "needs_you") {
    throw new OrcaPluginError(409, "question_changed", "该事项已不在待拍板状态，请刷新后查看");
  }
  if (item.version !== input.version) {
    throw new OrcaPluginError(409, "version_conflict", "该事项已更新，请刷新后重试");
  }

  const decisionSet: DecisionSet = normalizeDecision(item.questionJson) ?? { eventId: null, context: "", questions: [] };
  const currentEventId = decisionSet.eventId ?? null;
  if (input.eventId !== undefined && (input.eventId ?? null) !== currentEventId) {
    throw new OrcaPluginError(409, "question_changed", "该事项的提问已变更，请刷新后重试");
  }

  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > 4000) {
    throw new OrcaPluginError(400, "invalid_payload", "补充说明不能超过 4000 字");
  }

  const questionById = new Map(decisionSet.questions.map((q) => [q.id, q]));
  const validatedPicks: Record<string, string[]> = {};
  let totalPicks = 0;
  for (const [qId, rawLabels] of Object.entries(input.picks ?? {})) {
    if (!Array.isArray(rawLabels)) {
      throw new OrcaPluginError(400, "invalid_payload", "选项格式不正确");
    }
    const labels = [...new Set(rawLabels.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean))];
    if (labels.length === 0) continue;
    const q = questionById.get(qId);
    if (!q) {
      throw new OrcaPluginError(400, "invalid_payload", `无效的子问题标识：${qId}`);
    }
    if (!q.multi && labels.length > 1) {
      throw new OrcaPluginError(400, "invalid_payload", "单选子问题只能选择一个选项");
    }
    const allowedLabels = new Set(q.options.map((o) => o.label));
    for (const lbl of labels) {
      if (!allowedLabels.has(lbl)) {
        throw new OrcaPluginError(400, "invalid_payload", `选项「${lbl.slice(0, 60)}」不属于当前待拍板选项`);
      }
    }
    validatedPicks[qId] = labels;
    totalPicks += labels.length;
  }

  if (totalPicks === 0 && !note) {
    throw new OrcaPluginError(400, "invalid_payload", "请至少选择一个决策选项或填写补充说明");
  }

  const target = await resolveCommandTarget(client, { botId: bot.id });
  const instanceRow = target.instanceId
    ? await client.orcaInstance.findUnique({ where: { id: target.instanceId }, select: { id: true, bridgeVersion: true, nodeId: true } })
    : null;
  const nodeRow = await client.orcaBridgeNode.findUnique({
    where: { id: instanceRow?.nodeId ?? bot.host.nodeId },
    select: { bridgeVersion: true },
  });
  const effectiveBridgeVersion = instanceRow?.bridgeVersion ?? nodeRow?.bridgeVersion ?? null;
  if (!isBridgeVersionAtLeast(effectiveBridgeVersion, MIN_DECISION_REPLY_BRIDGE_VERSION)) {
    throw new OrcaPluginError(
      409,
      "bridge_upgrade_required",
      "该主机的 Bridge 版本低于 3.3.0，暂不能从 OA 拍板，请前往「设置 → 应用管理 → Orca 研发协同」升级 Bridge",
    );
  }

  const chatOrcaSessionId = item.chatOrcaId ?? null;
  const ownerSession = chatOrcaSessionId
    ? await client.orcaSession.findFirst({
        where: {
          orcaSessionId: chatOrcaSessionId,
          OR: [...(target.instanceId ? [{ instanceId: target.instanceId }] : []), { hostId: bot.host.id }],
        },
        orderBy: [{ sessionKind: "asc" }, { lastActivityAt: "desc" }],
        select: { id: true, orcaSessionId: true, sharedProjectId: true, state: true },
      })
    : null;
  // 原会话已在 Orca 硬关闭（closed / archived，任一副本行为准）：不再把它作为首选投递目标，指令改走 handoff 直达 Bot
  const chatClosed = chatOrcaSessionId
    ? await isChatHardClosed(client, chatOrcaSessionId, [...(target.instanceId ? [{ instanceId: target.instanceId }] : []), { hostId: bot.host.id }])
    : false;

  const submitterName = user.name ?? (input.via.kind === "admin" ? "管理员" : "负责人");
  const answerText = formatDecisionAnswer({
    itemNumber: item.number,
    itemTitle: item.title,
    set: decisionSet,
    picks: validatedPicks,
    note: note || undefined,
    submittedBy: submitterName,
  });

  const wakes: (() => Promise<boolean>)[] = [];
  await opts.beforeCommit?.();
  let cmd: Awaited<ReturnType<typeof enqueueOrcaCommand>>;
  // 事务内的拒绝审计会随回滚丢失：记下任务授权复查是否失败，回滚后在事务外补写拒绝审计
  const taskRecheck = { denied: false };
  try {
    cmd = await runSqliteImmediateTx(client, async (tx) => {
      const freshUser = await reloadFreshUserForTx(tx, user);
      // 任务入口：任务可见性与当前拍板权（项目角色 / 任务创建人 / 负责人）必须在写锁内按最新数据复查，
      // 与 Bot 访问权、事项归属、任务关联一起原子通过后才入队
      let freshTaskProjectId = taskProjectId;
      if (input.via.kind === "task") {
        const freshTask = await tx.task.findUnique({
          where: { id: input.via.taskId },
          select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
        });
        if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
        taskRecheck.denied = true;
        await assertOrcaTaskAccess(tx, freshUser, freshTask.id, "bot_item_reply");
        await assertCanApproveOrMergeOrcaTask(tx, freshUser, freshTask, "bot_item_reply");
        taskRecheck.denied = false;
        freshTaskProjectId = freshTask.projectId;
      }
      if (!(await hasOrcaBotCapability(tx, freshUser, bot.id, "use"))) {
        throw new OrcaPluginError(
          403,
          "forbidden",
          input.via.kind === "task" ? "无权访问该事项所属的 Bot，不能在任务里拍板" : "无权访问该 Bot，不能提交拍板",
        );
      }
      const freshItem = await tx.orcaBotItem.findUnique({
        where: { botId_uid: { botId: bot.id, uid: input.itemUid } },
      });
      if (!freshItem) throw new OrcaPluginError(404, "not_found", "Bot 工作项不存在");
      if (itemStatusKey(freshItem.status) !== "needs_you") {
        throw new OrcaPluginError(409, "question_changed", "该事项已不在待拍板状态，请刷新后查看");
      }
      if (freshItem.version !== input.version) {
        throw new OrcaPluginError(409, "version_conflict", "该事项已更新，请刷新后重试");
      }
      const freshDecisionSet = normalizeDecision(freshItem.questionJson) ?? { eventId: null, context: "", questions: [] };
      const freshEventId = freshDecisionSet.eventId ?? null;
      if (input.eventId !== undefined && (input.eventId ?? null) !== freshEventId) {
        throw new OrcaPluginError(409, "question_changed", "该事项的提问已变更，请刷新后重试");
      }
      if (input.eventId === undefined && freshEventId !== currentEventId) {
        throw new OrcaPluginError(409, "question_changed", "该事项的提问已变更，请刷新后重试");
      }
      if (input.via.kind === "task" && !(await isItemLinkedToTask(tx, input.via.taskId, bot.id, freshItem))) {
        throw new OrcaPluginError(404, "not_found", "该 Bot 工作项未关联到此任务");
      }
      const created = await enqueueOrcaCommand(tx, {
        nodeId: bot.host.nodeId,
        targetInstanceId: target.instanceId,
        hostId: bot.host.id,
        projectId: freshTaskProjectId ?? ownerSession?.sharedProjectId ?? null,
        taskId: input.via.kind === "task" ? input.via.taskId : null,
        sessionId: ownerSession?.id ?? null,
        commandType: "bot_item.reply",
        payload: {
          transport: "chat",
          botId: bot.id,
          botItemUid: freshItem.uid,
          itemUid: freshItem.uid,
          itemNumber: freshItem.number ?? null,
          orcaBotId: bot.orcaBotId,
          botName: bot.name,
          chatOrcaSessionId: chatClosed ? null : (chatOrcaSessionId ?? ownerSession?.orcaSessionId ?? null),
          ...(chatClosed ? { chatClosed: true, preferHandoff: true } : {}),
          questionEventId: freshEventId,
          expectedVersion: freshItem.version,
          answerText,
          repliedByName: submitterName,
          ...(input.via.kind === "task"
            ? { taskId: input.via.taskId, ...(input.via.runId ? { runId: input.via.runId } : {}) }
            : {}),
        },
        requestedById: user.id,
        wakeFetch: opts.wakeFetch,
        deferWake: (task) => wakes.push(task),
      });
      await audit(tx, {
        entityType: input.via.kind === "task" ? "orca_task_run" : "orca_bot",
        entityId: input.via.kind === "task" ? input.via.taskId : bot.id,
        action: "reply_item",
        detail: `通过 Bot 会话提交拍板：Bot「${bot.name}」Item ${item.number != null ? `#${item.number}` : item.uid}`,
        userId: user.id,
      });
      return created;
    });
  } catch (err) {
    if (err instanceof OrcaPluginError && taskRecheck.denied && input.via.kind === "task") {
      await recordOrcaDeniedAudit(client, user, "orca_task_run", input.via.taskId, `越权拦截：提交拍板时任务拍板权限已失效（taskId: ${input.via.taskId}，事项 ${input.itemUid}）`);
    } else if (err instanceof OrcaPluginError && err.status === 403 && err.code === "forbidden") {
      await recordOrcaDeniedAudit(client, user, "orca_bot", bot.id, `越权操作被拦截：提交拍板时 Bot 授权已失效（${input.itemUid}）`);
    }
    throw err;
  }
  for (const wake of wakes) void wake();

  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };

  if (ownerSession) {
    await publishSessionUpdated(client, ownerSession.id, ownerSession.state, ownerSession.sharedProjectId);
  }

  return {
    commandId: cmd.id,
    botId: bot.id,
    itemUid: item.uid,
    itemNumber: item.number,
    sessionId: ownerSession?.id ?? null,
    queued: true,
    hostOffline: enriched.hostOffline,
    message: enriched.message,
  };
}

const replyBotItemSchema = z.object({
  botId: z.string().min(1, "缺少 Bot ID"),
  itemNumber: z.number().int().positive().optional(),
  itemUid: z.string().max(200).optional(),
  eventId: z.string().max(120).nullish(),
  picks: z.record(z.string(), z.array(z.string())).optional(),
  note: z.string().trim().max(4000).optional(),
  decisionLabel: z.string().trim().max(300).optional(),
  comment: z.string().trim().max(4000).optional(),
  version: z.number().int().min(0).optional(),
});

/**
 * 管理员端回复 Bot 待拍板项：同时支持 v4 `{ botId, itemUid, version, eventId, picks, note }`
 * 与过渡期旧前端入参 `{ botId, itemNumber, itemUid?, decisionLabel?, comment?, version? }`，内部统一走 `submitBotItemDecision`。
 */
export async function replyOrcaBotItem(
  client: DbClient,
  user: OrcaActor,
  rawInput: z.input<typeof replyBotItemSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string; itemNumber: number; itemUid: string; sessionId: string | null }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaBotCapability(client, user, rawInput.botId, "use", `reply_bot_item:${rawInput.itemUid ?? rawInput.itemNumber ?? ""}`);

  const parsed = replyBotItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "拍板参数不正确");
  }
  const v = parsed.data;

  // 新协议直接转调统一入口
  if (v.picks !== undefined && v.itemUid && v.version !== undefined) {
    const res = await submitBotItemDecision(
      client,
      user,
      {
        botId: v.botId,
        itemUid: v.itemUid,
        version: v.version,
        eventId: v.eventId,
        picks: v.picks,
        note: v.note ?? v.comment,
        via: { kind: "admin" },
      },
      opts,
    );
    return {
      commandId: res.commandId,
      botId: v.botId,
      itemNumber: res.itemNumber ?? v.itemNumber ?? 0,
      itemUid: res.itemUid,
      sessionId: res.sessionId,
    };
  }

  // 过渡兼容：按 itemUid 或 itemNumber 定位事项，把旧 decisionLabel/comment 归一成 picks/note
  const item = await client.orcaBotItem.findFirst({
    where: {
      botId: v.botId,
      OR: [
        ...(v.itemUid ? [{ uid: v.itemUid }] : []),
        ...(v.itemNumber ? [{ number: v.itemNumber }] : []),
      ],
    },
  });
  if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不存在");

  const set = normalizeDecision(item.questionJson);
  const picks: Record<string, string[]> = {};
  let note = v.note ?? v.comment ?? "";
  if (v.decisionLabel) {
    const matchedQ = set?.questions.find((q) => q.options.some((o) => o.label === v.decisionLabel));
    if (matchedQ) {
      picks[matchedQ.id] = [v.decisionLabel];
    } else {
      note = [v.decisionLabel, note].filter(Boolean).join("\n\n");
    }
  }

  const res = await submitBotItemDecision(
    client,
    user,
    {
      botId: v.botId,
      itemUid: item.uid,
      version: v.version ?? item.version,
      ...(v.eventId !== undefined ? { eventId: v.eventId } : {}),
      picks,
      note: note || undefined,
      via: { kind: "admin" },
    },
    opts,
  );
  return {
    commandId: res.commandId,
    botId: v.botId,
    itemNumber: res.itemNumber ?? v.itemNumber ?? 0,
    itemUid: res.itemUid,
    sessionId: res.sessionId,
  };
}

// ── 3. 会话一键转为 OA 开发任务（并双向关联 sourceSessionId） ──

const convertSessionToTaskSchema = z.object({
  projectId: z.string().min(1, "请选择目标已绑定开发项目"),
  title: z.string().trim().min(1, "请填写任务标题").max(TASK_TITLE_MAX, "标题不能超过 200 字"),
  description: z.string().trim().max(TASK_DESCRIPTION_MAX).nullish(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional().default("MEDIUM"),
  targetRepoId: z.string().min(1).optional(),
  assignedBotId: z.string().min(1).optional(),
  baseBranch: z.string().trim().max(120).optional(),
  executionMode: z.enum(ORCA_EXECUTION_MODES).optional().default("PLAN_FIRST"),
  acceptanceNotes: z.string().trim().max(ORCA_ACCEPTANCE_NOTES_MAX).nullish(),
  autoDispatch: z.boolean().optional().default(true),
});

export type ConvertSessionToTaskInput = z.input<typeof convertSessionToTaskSchema>;

/** 脱敏与上限收敛后什么都不剩时的固定非空任务标题。 */
export const ORCA_TASK_FALLBACK_TITLE = "Orca 任务";

export async function convertSessionToTask(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  rawInput: ConvertSessionToTaskInput,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ taskId: string; code: string; href: string; projectId: string; runId: string | null; commandId: string | null }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, `session_create_task:${sessionId.slice(0, 64)}`);
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) {
    throw new OrcaPluginError(403, "pms_disabled", "需要 PMS 访问权限且 PMS 应用处于启用状态");
  }

  // 严格复用会话详情 ACL（非管理员严禁转换未共享的私人会话）
  await getSessionDetail(client, user, sessionId, { limit: 30, offset: 0 });

  const parsed = convertSessionToTaskSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "转任务参数不正确");
  }
  const v = parsed.data;

  async function authorize(c: DbClient, u: OrcaActor): Promise<{ shouldDispatch: boolean; bindingCount: number }> {
    if (!(await canEditProjectTasks(u, v.projectId, c))) {
      await recordOrcaDeniedAudit(
        c,
        u,
        "orca_session",
        sessionId,
        `越权拦截：无权在项目 ${v.projectId} 中创建任务（会话转任务）`,
      );
      throw new OrcaPluginError(403, "forbidden", "你没有在目标项目中创建任务的权限");
    }

    const bindingCount = await c.projectOrcaBinding.count({ where: { projectId: v.projectId } });
    const ownership = await loadOwnershipScope(c, u);
    const usableBotIds = [...ownership.botIds];
    const botCount = usableBotIds.length
      ? await c.projectOrcaBot.count({ where: { projectId: v.projectId, botId: { in: usableBotIds } } })
      : 0;
    if (v.assignedBotId && bindingCount > 0 && hasOrcaDispatch(u)) {
      const assignedMount = await c.projectOrcaBot.findUnique({
        where: { projectId_botId: { projectId: v.projectId, botId: v.assignedBotId } },
        select: { id: true },
      });
      if (!assignedMount || !ownership.botIds.has(v.assignedBotId)) {
        await recordOrcaDeniedAudit(c, u, "orca_task_run", v.projectId, `越权拦截：尝试向无权使用的 Orca Bot ${v.assignedBotId} 派单（会话转任务）`);
        throw new OrcaPluginError(403, "bot_not_mounted", "所选 Orca 专职 Bot 未挂载到当前项目，已拦截跨项目调用");
      }
    }
    if (bindingCount > 0 && botCount > 0 && hasOrcaDispatch(u) && !(await canAssignTaskAssignee(u, v.projectId, c))) {
      await recordOrcaDeniedAudit(c, u, "task", v.projectId, `越权拦截：非项目管理者尝试经会话转任务并派单变更任务负责人（projectId: ${v.projectId}）`);
      throw new OrcaPluginError(403, "forbidden", "仅项目管理者可安排任务负责人");
    }
    return { shouldDispatch: bindingCount > 0 && botCount > 0 && hasOrcaDispatch(u), bindingCount };
  }

  const preAuthorization = await authorize(client, user);

  if (v.baseBranch?.trim()) {
    try {
      assertSafeGitBranchName(v.baseBranch.trim(), "基线分支");
    } catch (e) {
      throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "基线分支名不合法");
    }
  }

  const project = await client.project.findUnique({
    where: { id: v.projectId },
    select: { id: true, code: true, name: true },
  });
  if (!project) throw new OrcaPluginError(404, "not_found", "目标 OA 项目不存在");

  // 构造带会话上下文摘要的任务描述；写锁内必须用重新读取并脱敏后的 freshDetail 重建
  const buildDefaultDesc = (sessionDetail: Awaited<ReturnType<typeof getSessionDetail>>) => {
    const recentSummary = sessionDetail.entries
      .filter((e) => e.kind === "message")
      .slice(-4)
      .map((e) => `- **${e.role === "user" ? "开发者" : (sessionDetail.botName ?? "Orca")}**：${e.content.slice(0, 360)}`)
      .join("\n");
    const sourceMeta = [
      ...(sessionDetail.hostName ? [`主机：${sessionDetail.hostName}`] : []),
      ...(sessionDetail.botName ? [`Bot：${sessionDetail.botName}`] : []),
    ];
    return [
      `> 来源 Orca 会话：**${sessionDetail.title}**${sourceMeta.length ? `（${sourceMeta.join(" · ")}）` : ""}`,
      ...(recentSummary ? ["", "### 会话提纲摘要", recentSummary] : []),
    ].join("\n");
  };

  await opts.beforeCommit?.();
  const wakes: (() => Promise<boolean>)[] = [];
  const { result, flush } = await withDeferredDeniedAudits(client, () => withRealtimeBuffer(() => runSqliteImmediateTx(client, async (tx) => {
    let freshUser: OrcaActor;
    try {
      freshUser = await reloadFreshUserForTx(tx, user);
    } catch (error) {
      await recordOrcaDeniedAudit(tx, user, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前账号已停用");
      throw error;
    }
    try {
      await assertOrcaPluginEnabled(tx);
    } catch (error) {
      await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前 Orca 插件已停用");
      throw error;
    }
    if (!hasOrcaView(freshUser)) {
      await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前已失去 orca:view");
      throw new OrcaPluginError(403, "forbidden", "没有查看 Orca 研发信息的权限（需要 orca:view）");
    }
    if (!hasPmsView(freshUser) || !(await isPmsAppEnabled(tx))) {
      await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前已失去 pms:view 或 PMS 应用已停用");
      throw new OrcaPluginError(403, "pms_disabled", "需要 PMS 访问权限且 PMS 应用处于启用状态");
    }
    const sessionAccess = await resolveV3Access(tx, freshUser);
    if (!(await canViewerAccessSessionRow(tx, sessionId, { userId: freshUser.id, sharedProjectIds: sessionAccess.projectIds }))) {
      await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话不存在或无权访问，已拒绝会话转任务");
      throw new OrcaPluginError(404, "not_found", "会话不存在或无权访问");
    }
    const freshDetail = await getSessionDetail(tx, freshUser, sessionId, { limit: 30, offset: 0 });
    const sourceRow = await tx.orcaSession.findUnique({ where: { id: sessionId }, select: { botId: true } });
    const hiddenSourceBots = sourceRow?.botId ? await loadHiddenBotIdentities(tx, freshUser, { botIds: [sourceRow.botId] }) : [];
    const cleanSource = (text: string, max: number) => hiddenSourceBots.length ? clampRedactedBotIdentityText(redactBotIdentityText(text, hiddenSourceBots, { strict: true }), max, hiddenSourceBots, { strict: true }) : text;
    const freshAuthorization = await authorize(tx, freshUser);
    if (preAuthorization.shouldDispatch && preAuthorization.bindingCount > 0 && freshAuthorization.bindingCount === 0) {
      await recordOrcaDeniedAudit(tx, freshUser, "orca_task_run", v.projectId, "越权拦截：会话转任务提交前项目已解除全部 Orca 仓库绑定");
      throw new OrcaPluginError(403, "project_not_bound", "当前项目尚未绑定 Orca 代码仓库，请联系管理员在项目「代码与 Orca」中绑定");
    }
    if (preAuthorization.shouldDispatch && !freshAuthorization.shouldDispatch) {
      if (!hasOrcaDispatch(freshUser)) {
        await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前已失去 orca:dispatch，已拒绝创建任务与派单");
        throw new OrcaPluginError(403, "forbidden", "没有调用与派单 Orca 研发 Bot 的权限（需要 orca:dispatch）");
      }
      await recordOrcaDeniedAudit(tx, freshUser, "orca_session", sessionId.slice(0, 64), "越权拦截：会话转任务提交前项目内已无可用的 Orca Bot，已拒绝创建任务与派单");
      throw new OrcaPluginError(403, "bot_not_mounted", "所选 Orca 专职 Bot 未挂载到当前项目，已拦截跨项目调用");
    }
    const { shouldDispatch } = freshAuthorization;
    const actor: pmsService.ServiceActor = {
      ...freshUser,
      name: freshUser.name ?? "成员",
    };
    const task = await pmsService.createTask(tx, actor, v.projectId, {
      title: cleanSource(v.title, TASK_TITLE_MAX).trim() || ORCA_TASK_FALLBACK_TITLE,
      description: v.description?.trim() ? cleanSource(v.description.trim(), TASK_DESCRIPTION_MAX) : buildDefaultDesc(freshDetail),
      priority: v.priority,
      status: "TODO",
    });

    let runId: string | null = null;
    let commandId: string | null = null;
    if (shouldDispatch) {
      const dispatched = await dispatchTaskToOrca(
        tx,
        freshUser,
        {
          taskId: task.id,
          targetRepoId: v.targetRepoId,
          assignedBotId: v.assignedBotId,
          baseBranch: v.baseBranch,
          executionMode: v.executionMode,
          acceptanceNotes: v.acceptanceNotes == null ? v.acceptanceNotes : cleanSource(v.acceptanceNotes, ORCA_ACCEPTANCE_NOTES_MAX),
          sourceSessionId: sessionId,
          startNow: v.autoDispatch,
        },
        { wakeFetch: opts.wakeFetch, deferWake: (wake) => wakes.push(wake) },
      );
      runId = dispatched.runId;
      commandId = dispatched.commandId;
    }

    await audit(tx, {
      entityType: "orca_session",
      entityId: sessionId,
      action: "convert_to_task",
      detail: `将 Orca 会话「${freshDetail.title.slice(0, 60)}」转为项目「${project.name}」任务 ${taskCode({ no: task.no, project })}`,
      userId: freshUser.id,
    });
    await queueTaskChanged(tx, [task.id]);

    return {
      taskId: task.id,
      code: taskCode({ no: task.no, project }),
      href: getTaskHref({ id: task.id, projectId: project.id }),
      projectId: project.id,
      runId,
      commandId,
    };
  }, { timeout: 30_000, maxWait: 5_000 })));
  await flush();
  for (const wake of wakes) void wake();
  return result;
}

/** 列出当前用户有权建任务的已绑定 Orca 项目（供 SessionReader「转为 OA 开发任务」弹窗使用） */
export async function listConvertibleBoundProjectsForUser(
  client: DbClient,
  user: OrcaActor,
): Promise<OrcaBoundProjectQuickOption[]> {
  if (!(await isOrcaPluginEnabled(client)) || !hasOrcaView(user) || !hasPmsView(user) || !(await isPmsAppEnabled(client))) {
    return [];
  }
  const scope = await projectScopeWhere(client, user);
  const ownership = await loadOwnershipScope(client, user);
  const projects = await client.project.findMany({
    where: { AND: [scope, { orcaBindings: { some: {} } }] },
    orderBy: [{ updatedAt: "desc" }],
    select: {
      id: true,
      code: true,
      name: true,
      orcaBindings: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          targetBranch: true,
          orcaProjectRefId: true,
          repo: { select: { id: true, displayName: true, defaultBranch: true, currentBranch: true } },
        },
      },
      orcaBots: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          bot: { select: { id: true, name: true, roleTag: true } },
        },
      },
    },
  });

  // 绑定展示名与项目 Orca 摘要同一规则：逻辑项目绑定只在仍有有效检出时用查看者级身份名，否则中性占位
  const bindingIdentities = await loadVisibleProjectIdentities(client, projects.flatMap((p) => p.orcaBindings.map((b) => b.orcaProjectRefId)), ownership.ownedInstanceIds);
  const out: OrcaBoundProjectQuickOption[] = [];
  for (const p of projects) {
    if (!(await canEditProjectTasks(user, p.id, client))) continue;
    out.push({
      projectId: p.id,
      code: p.code,
      name: p.name,
      repos: p.orcaBindings.map((b) => ({
        id: b.repo.id,
        displayName: bindingRepoDisplayName(b, bindingIdentities),
        targetBranch: b.targetBranch || b.repo.defaultBranch || b.repo.currentBranch || "main",
        isPrimary: b.isPrimary,
      })),
      bots: (() => {
        const visible = p.orcaBots.filter((pb) => ownership.botIds.has(pb.bot.id));
        const primaryIds = viewerPrimaryBotIds(visible, (pb) => pb.bot.id);
        return visible.map((pb) => ({
          id: visibleBotId(ownership, pb.bot.id)!,
          name: visibleBotName(ownership, pb.bot.id, pb.bot.name)!,
          roleTag: normalizeBotRoleTag(pb.bot.roleTag),
          isPrimary: primaryIds.has(pb.bot.id),
        }));
      })(),
    });
  }
  return out;
}

// ── 4. 项目关联群 @OrcaBot 独立话题桥接（含 #74 实时思考气泡） ──

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsBotName(text: string, botName: string): boolean {
  const clean = botName.trim();
  if (!clean) return false;
  const variants = [clean, `Orca · ${clean}`, `Orca·${clean}`];
  return variants.some((v) => new RegExp(`@${escapeRegExp(v)}(?=$|[\\s,，。.:：!?！？])`, "i").test(text));
}

function parseMentionsArray(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 新 IM 消息落库后异步调用：若插件已启用、会话为已绑定 Orca 的项目业务群（bizType = "project"），
 * 且消息 @了已开启 allowProjectIm 的项目专职 Bot（或在已绑定的该 Bot 话题中续聊），
 * 自动激活 #74 实时思考气泡并入队 session.send_message（独立 Orca 会话，绝不污染 Home 主会话）。
 */
export async function dispatchProjectGroupOrcaMentions(
  client: DbClient,
  messageId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string; threadRootId: string }[]> {
  try {
    if (!(await isOrcaPluginEnabled(client))) return [];

    const msg = await client.message.findUnique({
      where: { id: messageId },
      include: {
        sender: { select: { id: true, name: true, isBot: true } },
        conversation: { select: { id: true, type: true, name: true, bizType: true, bizId: true } },
      },
    });
    if (!msg || !msg.senderId || !msg.sender || msg.sender.isBot) return [];
    if (msg.type !== "TEXT" || msg.recalledAt) return [];
    // v5 #15：@ 经 #14 拉入的私有 Bot 的消息是私密支线，由 group-branch-dispatch 投递，不进项目群公开话题
    if (msg.orcaBranchBotId) return [];
    const conv = msg.conversation;
    if (conv.type !== "GROUP" || conv.bizType !== "project" || !conv.bizId) return [];

    const projectId = conv.bizId;
    const projectBots = await client.projectOrcaBot.findMany({
      where: {
        projectId,
        allowProjectIm: true,
        bot: { paused: false, host: { node: { enabled: true } } },
      },
      include: {
        bot: {
          include: {
            host: { select: { id: true, nodeId: true, orcaHostId: true } },
            virtualUser: { select: { userId: true } },
          },
        },
      },
    });
    if (!projectBots.length) return [];

    const threadRootId = msg.threadRootId ?? msg.id;
    const existingBindings = msg.threadRootId
      ? await client.orcaImThreadBinding.findMany({
          where: { conversationId: conv.id, threadRootId: msg.threadRootId },
        })
      : [];
    const existingByBotId = new Map(existingBindings.map((b) => [b.orcaBotId, b]));
    const mentions = new Set(parseMentionsArray(msg.mentions));

    const matched = projectBots.filter((pb) => {
      if (pb.bot.virtualUser?.userId && mentions.has(pb.bot.virtualUser.userId)) return true;
      if (mentionsBotName(msg.text, pb.bot.name)) return true;
      if (msg.threadRootId && existingByBotId.has(pb.bot.id)) return true;
      return false;
    });
    if (!matched.length) return [];

    const memberIds = await conversationUserIds(client, conv.id);
    const senderName = msg.sender.name;
    const out: { commandId: string; botId: string; threadRootId: string }[] = [];

    for (const pb of matched) {
      const bot = pb.bot;
      const wakes: (() => Promise<boolean>)[] = [];
      // 虚拟执行者、群成员、话题绑定与指令入队在同一写事务内提交；气泡激活与唤醒留在提交后
      const { vu, cmd } = await runSqliteImmediateTx(client, async (tx) => {
        const vu = await ensureOrcaBotVirtualUser(tx, bot);

        // 确保虚拟执行者静默存在于本项目群成员表中，便于回复落库
        await tx.conversationMember.upsert({
          where: { conversationId_userId: { conversationId: conv.id, userId: vu.userId } },
          create: { conversationId: conv.id, userId: vu.userId, role: "MEMBER", hidden: true },
          update: {},
        });

        const binding = await tx.orcaImThreadBinding.upsert({
          where: {
            conversationId_threadRootId_orcaBotId: {
              conversationId: conv.id,
              threadRootId,
              orcaBotId: bot.id,
            },
          },
          create: {
            conversationId: conv.id,
            threadRootId,
            projectId,
            orcaBotId: bot.id,
            createdById: msg.senderId,
          },
          update: {},
        });

        const created = await enqueueOrcaCommand(tx, {
          nodeId: bot.host.nodeId,
          targetInstanceId: (await resolveCommandTarget(tx, { botId: bot.id })).instanceId,
          hostId: bot.host.id,
          projectId,
          sessionId: binding.sessionId,
          commandType: "session.send_message",
          payload: {
            mode: "im_thread",
            threadBindingId: binding.id,
            conversationId: conv.id,
            threadRootId,
            triggerMessageId: msg.id,
            projectId,
            botId: bot.id,
            orcaBotId: bot.orcaBotId,
            botName: bot.name,
            botUserId: vu.userId,
            botAvatar: vu.avatarColor,
            orcaSessionId: binding.orcaSessionId,
            subject: `[项目群话题] ${conv.name ?? "项目群"} · ${msg.text.slice(0, 48)}`,
            messageText: sanitizeOrcaText(msg.text),
            senderName,
          },
          requestedById: msg.senderId,
          wakeFetch: opts.wakeFetch,
          deferWake: (wake) => wakes.push(wake),
        });
        return { vu, cmd: created };
      });

      const recipients = memberIds.filter((id) => id !== vu.userId);
      const runToken = randomUUID();
      await activateOutboundBotStatus({
        conversationId: conv.id,
        threadRootId,
        botUserId: vu.userId,
        botName: vu.name,
        botAvatar: vu.avatarColor,
        triggerMessageId: msg.id,
        runToken,
        recipientUserIds: recipients,
      });
      for (const wake of wakes) void wake();

      out.push({ commandId: cmd.id, botId: bot.id, threadRootId });
    }

    return out;
  } catch (e) {
    console.error("[orca] 项目群 @OrcaBot 派发失败", e);
    return [];
  }
}

// ── 5. Bridge 会话/Item 指令进度、完成与失败回写 ──

export async function handleSessionOrItemCommandProgress(
  client: DbClient,
  cmd: {
    id: string;
    commandType: string;
    sessionId: string | null;
    payloadJson: string;
    host: { id: string; hostKey: string } | null;
  },
  input: {
    statusText?: string | null;
    session?: IncrementalSessionPayload | null;
  },
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};
  let publishedSessionId: string | null = null;
  if (input.session && cmd.host) {
    const upserted = await upsertIncrementalSession(client, cmd.host, {
      ...input.session,
      ...(payload.mode === "im_thread" && typeof payload.projectId === "string" ? { sharedProjectId: payload.projectId } : {}),
    });
    const shared = payload.mode === "im_thread" && typeof payload.projectId === "string" ? payload.projectId : null;
    await publishSessionUpdated(client, upserted.id, input.session.state ?? "working", shared);
    publishedSessionId = upserted.id;
  }

  // Bot 会话工具进度（如 Bridge 3.5.0「正在执行：<工具名>」）推送实时刷新事件
  if (input.statusText && cmd.sessionId && cmd.sessionId !== publishedSessionId) {
    const sess = await client.orcaSession.findUnique({
      where: { id: cmd.sessionId },
      select: { id: true, state: true, sharedProjectId: true, sessionKind: true },
    });
    if (sess && sess.sessionKind === "bot_chat") {
      await publishSessionUpdated(client, sess.id, sess.state, sess.sharedProjectId);
    }
  }

  // 若为项目群 @OrcaBot 话题，刷新 #74 思考气泡阶段文案
  if (
    cmd.commandType === "session.send_message" &&
    payload.mode === "im_thread" &&
    typeof payload.conversationId === "string" &&
    typeof payload.botUserId === "string"
  ) {
    const status = upsertBotWorkingStatus({
      conversationId: payload.conversationId,
      threadRootId: typeof payload.threadRootId === "string" ? payload.threadRootId : null,
      botUserId: payload.botUserId,
      botName: typeof payload.botName === "string" ? `Orca · ${payload.botName}` : "Orca 助手",
      botAvatar: typeof payload.botAvatar === "string" ? payload.botAvatar : "#1E293B",
      state: "working",
      statusText: sanitizeOrcaOptional(input.statusText ?? null) ?? "Orca 正在思考并检索仓库上下文…",
    });
    const memberIds = await conversationUserIds(client, payload.conversationId);
    const recipients = memberIds.filter((id) => id !== payload.botUserId);
    if (recipients.length) {
      await publish([{ userIds: recipients, event: buildBotStatusUpsertEvent(status) }]);
    }
  }
}

export async function handleSessionOrItemCommandComplete(
  client: DbClient,
  cmd: {
    id: string;
    commandType: string;
    sessionId: string | null;
    targetInstanceId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
    payloadJson: string;
    host: { id: string; hostKey: string } | null;
  },
  rawResult: Record<string, unknown>,
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};

  // 0) Bot 基座/模型切换回执：应用新配置或记录失败，随即返回
  if (cmd.commandType === "bot.set_model") {
    await applyBotModelSwitchReceipt(client, cmd, rawResult, null);
    return;
  }

  // 1) Bot Item 拍板完成：刷新 native OrcaBotItem 与 activeItemsJson 快照（不再存选项）并推送实时事件
  if (cmd.commandType === "bot_item.reply") {
    const botId = typeof payload.botId === "string" ? payload.botId : null;
    // 桥端执行成功后回传的最新工作项快照：立即刷新 native OrcaBotItem 与 Bot 活跃列表，不必等下一轮同步
    const snapshot = botItemSnapshotSchema.safeParse(rawResult.item);
    if (botId && snapshot.success) {
      const botRow = await client.orcaBot.findUnique({ where: { id: botId }, select: { id: true, instanceId: true } });
      if (botRow) {
        await applyBotItemSnapshot(client, botRow.id, botRow.instanceId, snapshot.data);
        if (!Array.isArray(rawResult.activeItems)) await mergeBotActiveItem(client, botRow.id, snapshot.data);
        // BOT_LED 任务的工作项状态变化立即映射回 OA 任务研发运行
        if (typeof payload.runId === "string") await syncBotLedRuns(client);
      }
    }
    if (botId && Array.isArray(rawResult.activeItems)) {
      const sanitizedItems = rawResult.activeItems
        .slice(0, 100)
        .filter((it: unknown) => {
          const o = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
          return !isClosedItemStatus(typeof o.status === "string" ? o.status : "in_progress", typeof o.closedAt === "string" ? o.closedAt : null);
        })
        .map((it: unknown) => {
          const o = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
          return {
            uid: typeof o.uid === "string" ? o.uid : "",
            number: typeof o.number === "number" ? o.number : null,
            title: sanitizeOrcaText(typeof o.title === "string" ? o.title : "未命名事项"),
            status: typeof o.status === "string" ? o.status : "in_progress",
            gist: sanitizeOrcaOptional(typeof o.gist === "string" ? o.gist : null),
            updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : new Date().toISOString(),
          };
        });
      await client.orcaBot.update({
        where: { id: botId },
        data: { activeItemsJson: JSON.stringify(sanitizedItems), lastSyncedAt: new Date() },
      });
    }
    if (cmd.sessionId) {
      const s = await client.orcaSession.findUnique({ where: { id: cmd.sessionId }, select: { id: true, state: true, sharedProjectId: true } });
      if (s) await publishSessionUpdated(client, s.id, s.state, s.sharedProjectId);
    } else {
      await publishSessionUpdated(client, typeof payload.botItemUid === "string" ? payload.botItemUid : cmd.id, "updated", null, { botId });
    }
    return;
  }

  // 1.5) Bot 新话题完成：自动创建/定位 OrcaSession 并回填关联任务 OrcaTaskLink
  if (cmd.commandType === "bot.start_topic") {
    const returnedOrcaSessionId =
      typeof rawResult.orcaSessionId === "string" && rawResult.orcaSessionId.trim()
        ? rawResult.orcaSessionId.trim()
        : typeof rawResult.chatId === "string" && rawResult.chatId.trim()
          ? rawResult.chatId.trim()
          : null;
    const botItemUid =
      typeof rawResult.botItemUid === "string" && rawResult.botItemUid.trim()
        ? rawResult.botItemUid.trim()
        : null;
    const home = await resolveCommandSessionHome(client, cmd);
    let sessionId = cmd.sessionId;
    if (returnedOrcaSessionId && home.host) {
      const botId = typeof payload.botId === "string" ? payload.botId : null;
      const orcaBotId = typeof payload.orcaBotId === "string" ? payload.orcaBotId : null;
      const subject = typeof payload.subject === "string" && payload.subject.trim() ? payload.subject.trim() : "新话题";
      const lastAsked =
        typeof payload.instruction === "string" && payload.instruction.trim()
          ? payload.instruction.trim()
          : typeof payload.body === "string"
            ? payload.body
            : null;
      const lastSaid =
        typeof rawResult.replyText === "string" && rawResult.replyText.trim()
          ? rawResult.replyText.trim()
          : typeof rawResult.lastSaid === "string" && rawResult.lastSaid.trim()
            ? rawResult.lastSaid.trim()
            : null;
      const upserted = await upsertIncrementalSession(
        client,
        home.host,
        {
          orcaSessionId: returnedOrcaSessionId,
          sessionKind: "bot_chat",
          botId,
          orcaBotId,
          title: subject,
          state: "working",
          lastAsked,
          ...(lastSaid ? { lastSaid } : {}),
        },
        new Date(),
        { instanceId: home.instanceId },
      );
      sessionId = upserted.id;
      if (typeof payload.orcaProjectRefId === "string" && payload.orcaProjectRefId) {
        await client.orcaSession.updateMany({
          where: { id: upserted.id, orcaProjectRefId: null },
          data: { orcaProjectRefId: payload.orcaProjectRefId },
        });
      }
      await client.orcaCommand.update({
        where: { id: cmd.id },
        data: { sessionId: upserted.id },
      });
    }
    if (sessionId || botItemUid) {
      await backfillTaskLinksForCommand(client, cmd.id, { sessionId, botItemUid });
    }
    if (sessionId) {
      await publishSessionUpdated(client, sessionId, "working", null);
    }
    return;
  }

  // 2) 会话续聊 / 项目群独立话题完成
  if (cmd.commandType === "session.send_message") {
    const replyText = sanitizeOrcaText(
      typeof rawResult.replyText === "string" ? rawResult.replyText : typeof rawResult.lastSaid === "string" ? rawResult.lastSaid : "",
    ).trim();

    let syncedSessionId = cmd.sessionId;
    const rawSession = rawResult.session as IncrementalSessionPayload | null | undefined;
    const returnedOrcaSessionId =
      typeof rawResult.orcaSessionId === "string"
        ? rawResult.orcaSessionId
        : typeof rawSession?.orcaSessionId === "string"
          ? rawSession.orcaSessionId
          : typeof payload.orcaSessionId === "string"
            ? payload.orcaSessionId
            : null;

    if (rawSession && typeof rawSession === "object" && typeof rawSession.orcaSessionId === "string" && cmd.host) {
      // 迟到的成功回执即便携带 state=waiting，upsertIncrementalSession 也会保持库中已关闭（closed / archived）会话不被重新打开
      const upserted = await upsertIncrementalSession(client, cmd.host, {
        ...rawSession,
        state: rawSession.state ?? "waiting",
        lastSaid: replyText || rawSession.lastSaid,
        ...(payload.mode === "im_thread" && typeof payload.projectId === "string" ? { sharedProjectId: payload.projectId } : {}),
      });
      syncedSessionId = upserted.id;
    } else if (syncedSessionId) {
      // 无完整 entries 时至少把新增回复轮次追加到库中并切回 waiting
      const existing = await client.orcaSession.findUnique({ where: { id: syncedSessionId }, select: { id: true, sharedProjectId: true, state: true } });
      if (existing) {
        const lastEntry = await client.orcaSessionEntry.findFirst({
          where: { sessionId: syncedSessionId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        });
        let nextSeq = (lastEntry?.seq ?? -1) + 1;
        const userText = typeof payload.messageText === "string" ? sanitizeOrcaText(payload.messageText) : "";
        if (userText) {
          await client.orcaSessionEntry.create({
            data: {
              sessionId: syncedSessionId,
              seq: nextSeq++,
              fingerprint: `cmd_${cmd.id}_u`,
              kind: "message",
              role: "user",
              content: userText,
              occurredAt: new Date(),
            },
          });
        }
        if (replyText) {
          await client.orcaSessionEntry.create({
            data: {
              sessionId: syncedSessionId,
              seq: nextSeq++,
              fingerprint: `cmd_${cmd.id}_a`,
              kind: "message",
              role: "assistant",
              content: replyText,
              occurredAt: new Date(),
            },
          });
        }
        const msgCount = await client.orcaSessionEntry.count({ where: { sessionId: syncedSessionId, kind: "message" } });
        await client.orcaSession.update({
          where: { id: syncedSessionId },
          data: {
            // 迟到回执同样不得把已关闭会话改回 waiting
            ...(isHardClosedChatState(existing.state) ? {} : { state: "waiting" }),
            messageCount: msgCount,
            ...(replyText ? { lastSaid: replyText.slice(0, 2000) } : {}),
            lastActivityAt: new Date(),
          },
        });
      }
    }

    // 若是项目群 @OrcaBot 话题：更新绑定、清除 #74 思考气泡并将回复写入群话题
    if (
      payload.mode === "im_thread" &&
      typeof payload.conversationId === "string" &&
      typeof payload.botUserId === "string"
    ) {
      const threadBindingId = typeof payload.threadBindingId === "string" ? payload.threadBindingId : null;
      if (threadBindingId && (returnedOrcaSessionId || syncedSessionId)) {
        await client.orcaImThreadBinding.update({
          where: { id: threadBindingId },
          data: {
            ...(returnedOrcaSessionId ? { orcaSessionId: returnedOrcaSessionId } : {}),
            ...(syncedSessionId ? { sessionId: syncedSessionId } : {}),
          },
        });
      }
      const conversationId = payload.conversationId;
      const threadRootId = typeof payload.threadRootId === "string" ? payload.threadRootId : null;
      const botUserId = payload.botUserId;
      const memberIds = await conversationUserIds(client, conversationId);
      const recipients = memberIds.filter((id) => id !== botUserId);

      clearBotWorkingStatusInBuffer({
        conversationId,
        threadRootId,
        botUserId,
        recipientUserIds: recipients,
        alwaysBroadcast: true,
      });
      if (replyText) {
        await sendBotReplyMessage(client, {
          conversationId,
          botUserId,
          text: replyText.slice(0, 4900),
          threadRootId,
          replyToId: typeof payload.triggerMessageId === "string" ? payload.triggerMessageId : null,
          clientMsgId: `orca-im-${cmd.id}`,
        });
      }
    }

    if (syncedSessionId) {
      await backfillTaskLinksForCommand(client, cmd.id, { sessionId: syncedSessionId });
      const s = await client.orcaSession.findUnique({ where: { id: syncedSessionId }, select: { sharedProjectId: true, state: true } });
      await publishSessionUpdated(client, syncedSessionId, s?.state ?? "waiting", s?.sharedProjectId ?? null);
    }

    // v5 #13 Orca 原生群聊：清除所有者端的思考气泡，把群会话上的新回复回写进群聊
    if (payload.mode === NATIVE_GROUP_COMMAND_MODE) {
      clearNativeGroupBotStatus(payload);
      if (syncedSessionId) await mirrorOrcaNativeGroups(client, { sessionIds: [syncedSessionId] });
    }
    // v5 #15 普通群私密支线：记住 Orca 话题，回复与拍板卡写回群里（只对能 view 该 Bot 的人可见）
    if (payload.mode === GROUP_BRANCH_COMMAND_MODE) {
      await completeGroupBranchCommand(client, cmd, payload, { replyText, orcaSessionId: returnedOrcaSessionId, sessionId: syncedSessionId });
    }
  }
}

export async function handleSessionOrItemCommandFail(
  client: DbClient,
  cmd: { id: string; commandType: string; sessionId: string | null; payloadJson: string },
  errorMessage: string,
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};
  const cleanErr = sanitizeOrcaText(errorMessage).slice(0, 500);
  // Bot 基座/模型切换失败回执：原配置不动，记录脱敏失败原因
  if (cmd.commandType === "bot.set_model") {
    await applyBotModelSwitchReceipt(client, cmd, null, cleanErr);
    return;
  }
  if (cmd.sessionId) {
    const s = await client.orcaSession.findUnique({ where: { id: cmd.sessionId }, select: { id: true, sharedProjectId: true, state: true } });
    if (s) {
      // 迟到的 send_message 失败回调绝不把已关闭（closed / archived）会话改回 waiting：关闭态是 Orca 的权威终态
      const nextState = cmd.commandType === "session.send_message" && !isHardClosedChatState(s.state) ? "waiting" : s.state;
      if (nextState !== s.state) {
        await client.orcaSession.update({ where: { id: s.id }, data: { state: nextState } });
      }
      await publishSessionUpdated(client, s.id, nextState, s.sharedProjectId);
    }
  } else if (cmd.commandType === "bot_item.reply") {
    // 即使事项未匹配到已入库会话，也要广播实时事件，确保管理端拍板卡 100% 感知失败
    const chatOrcaId = typeof payload.chatOrcaSessionId === "string" ? payload.chatOrcaSessionId : null;
    const replyBot = typeof payload.botId === "string" ? await client.orcaBot.findUnique({ where: { id: payload.botId }, select: { instanceId: true, hostId: true } }) : null;
    const fallbackSession = chatOrcaId && replyBot
      ? await client.orcaSession.findFirst({ where: { orcaSessionId: chatOrcaId, OR: botHomeSources(replyBot) }, select: { id: true, state: true, sharedProjectId: true } })
      : null;
    if (fallbackSession) {
      await publishSessionUpdated(client, fallbackSession.id, fallbackSession.state, fallbackSession.sharedProjectId);
    } else {
      await publishSessionUpdated(client, typeof payload.botItemUid === "string" ? payload.botItemUid : cmd.id, "failed", null, { botId: typeof payload.botId === "string" ? payload.botId : null });
    }
  }

  // BOT_LED / 任务侧拍板送达失败：同步发布 orca.run.updated，使任务详情实时显示失败原因
  if (cmd.commandType === "bot_item.reply") {
    const runId = typeof payload.runId === "string" ? payload.runId : null;
    const taskId = typeof payload.taskId === "string" ? payload.taskId : null;
    const run = runId
      ? await client.taskOrcaRun.findUnique({ where: { id: runId }, select: { taskId: true, projectId: true, status: true, assignedBotId: true } })
      : taskId
        ? await client.taskOrcaRun.findUnique({ where: { taskId }, select: { taskId: true, projectId: true, status: true, assignedBotId: true } })
        : null;
    if (run) {
      await publishTaskRunEvent(client, run.taskId, run.projectId, run.status, `拍板送达失败：${cleanErr}`, {
        privateBotId: typeof payload.botId === "string" ? payload.botId : run.assignedBotId,
        neutralText: "拍板送达失败",
      });
    }
  }

  if (
    cmd.commandType === "session.send_message" &&
    payload.mode === "im_thread" &&
    typeof payload.conversationId === "string" &&
    typeof payload.botUserId === "string"
  ) {
    const memberIds = await conversationUserIds(client, payload.conversationId);
    const recipients = memberIds.filter((id) => id !== payload.botUserId);
    clearBotWorkingStatusInBuffer({
      conversationId: payload.conversationId,
      threadRootId: typeof payload.threadRootId === "string" ? payload.threadRootId : null,
      botUserId: payload.botUserId,
      recipientUserIds: recipients,
      alwaysBroadcast: true,
    });
    // 在日志中保留脱敏错误，不向群聊刷屏
    void cleanErr;
  }
  if (cmd.commandType === "session.send_message") {
    clearNativeGroupBotStatus(payload);
    await failGroupBranchCommand(client, payload);
  }
}
