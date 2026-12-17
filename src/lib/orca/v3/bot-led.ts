/** Orca v3/v4 BOT_LED：Bot 工作项与 OA 任务研发运行的双向同步。 */
import type { DbClient } from "@/lib/db";
import { isHardClosedChatState } from "@/lib/orca/v3/chat-state";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaPluginEnabled,
  assertOrcaTaskAccess,
  assertOrcaTaskMember,
  canApproveOrMergeOrcaTask,
  OrcaPluginError,
  reloadFreshUserForTx,
  type OrcaActor,
} from "@/lib/orca/guard";
import { assertOrcaItemBotAccess, hasOrcaBotCapability } from "@/lib/orca/ownership";
import { publishTaskRunEvent } from "@/lib/orca/task-run-events";
import { normalizeRunStatus, type OrcaPlanQuestion } from "@/lib/orca/types";
import { orcaRunWrites, runSqliteImmediateTx, type OrcaWriteTx } from "@/lib/orca/v3/tx";
import { audit } from "@/lib/services/notify";
import {
  formatDecisionAnswer,
  isBridgeVersionAtLeast,
  MIN_DECISION_REPLY_BRIDGE_VERSION,
  normalizeDecision,
} from "./decision";

export { BOT_LED_HANDOFF_EVENT_TITLE, staleBotAssignmentError } from "./round";
import { botItemHistoryKey, botLedRoundMarker, loadRoundStartedAt, loadUsedBotItemKeys, staleBotAssignmentError } from "./round";
export const BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX = "Bot 工作项状态同步：";
export const BOT_LED_PRIVATE_EVENT_TEXT = "（内容仅事项所属 Bot 的所有者与被授权人可见）";
export const BOT_LED_PRIVATE_ERROR_TEXT = "执行失败（详情仅事项所属 Bot 的所有者与被授权人可见）";

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 用 v4 DecisionSet 归一 Bot 工作项提问（还原真实子问题与选项说明，不再产出假「选项」）。 */
export function botItemQuestions(item: { questionJson?: string | null }): OrcaPlanQuestion[] {
  const set = normalizeDecision(item.questionJson);
  if (!set) return [];
  if (set.questions.length === 0) {
    return set.context
      ? [{ id: set.eventId ?? "bot-item-decision", question: set.context, options: [], multi: false }]
      : [];
  }
  return set.questions.map((q) => ({
    id: q.id,
    question: q.prompt || set.context || "专职 Bot 需要你拍板",
    options: q.options.map((o) => ({ label: o.label, detail: o.detail, recommended: o.recommended })),
    multi: q.multi,
  }));
}

function prOfLink(link: { prJson: string | null }): { number?: number | null; url?: string | null; state?: string | null } | null {
  return parseJson(link.prJson);
}

function settledState(state: string | null | undefined): boolean {
  return ["succeeded", "failed", "canceled", "cancelled", "done", "settled"].includes(String(state || "").toLowerCase());
}

/**
 * syncBotLedRuns 唯一允许写回的运行状态（明确白名单）：已交接且仍在进行中的 BOT_LED 运行。
 * 终态（MERGED / DONE / CANCELED / FAILED）与尚未触发的 DRAFT 一律不在其中——陈旧同步绝不能把刚中止的运行重新激活。
 */
export const BOT_LED_SYNC_ACTIVE_STATUSES = [
  "QUEUED",
  "PLANNING",
  "AWAITING_APPROVAL",
  "DEVELOPING",
  "QA_REVIEWING",
  "PR_READY",
  "CHANGES_REQUESTED",
  "MERGING",
] as const;

function isBotLedSyncActiveStatus(status: string | null | undefined): boolean {
  return (BOT_LED_SYNC_ACTIVE_STATUSES as readonly string[]).includes(String(status ?? ""));
}

async function linkRunToItem(
  client: DbClient,
  run: {
    id: string;
    taskId: string;
    assignedBotId: string;
    botItemUid: string | null;
    status: string;
    updatedAt: Date;
    checkpointJson: string | null;
  },
): Promise<void> {
  if (run.botItemUid) return;
  const roundStartedAt = await loadRoundStartedAt(client, run.id);
  const used = await loadUsedBotItemKeys(client, run.id, roundStartedAt);
  const checkpoint = parseJson<Record<string, unknown>>(run.checkpointJson);
  const roundToken = typeof checkpoint?.roundToken === "string" ? checkpoint.roundToken : null;
  const marker = roundToken ? botLedRoundMarker(roundToken) : null;
  const rows = await client.orcaBotItem.findMany({
    where: { botId: run.assignedBotId },
    select: { uid: true, title: true, description: true, createdAt: true, orcaCreatedAt: true },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  const taskMarker = `(${run.taskId})`;
  const candidates = rows
    .map((it) => ({ ...it, text: `${it.title}\n${it.description ?? ""}` }))
    .filter((it) => it.text.includes("OA-TASK:") && it.text.includes(taskMarker))
    .filter((it) => !used.has(botItemHistoryKey(run.assignedBotId, it.uid)));
  const exact = marker ? candidates.filter((it) => it.text.includes(marker)) : [];
  let hit: (typeof candidates)[number] | undefined = exact[0];
  if (!hit) {
    hit = candidates.find((it) => {
      if (it.text.includes("OA-ROUND:")) return false;
      if (roundToken) {
        // 有 roundToken 的运行只认「本轮远端新建」的无标记事项：远端创建时间必须严格晚于本轮派单，
        // 缺少远端创建时间的旧事项一律不回链，防止重派后吸收上一轮残留工作项
        if (!roundStartedAt) return false;
        if (it.createdAt < roundStartedAt) return false;
        if (!it.orcaCreatedAt || it.orcaCreatedAt <= roundStartedAt) return false;
        return true;
      }
      if (!roundStartedAt) return true;
      if (it.createdAt < roundStartedAt) return false;
      if (it.orcaCreatedAt && it.orcaCreatedAt < roundStartedAt) return false;
      return true;
    });
  }
  if (!hit) return;
  await runSqliteImmediateTx(client, async (tx) => {
    await orcaRunWrites(tx).updateMany({
      where: {
        id: run.id,
        workMode: "BOT_LED",
        assignedBotId: run.assignedBotId,
        botItemUid: null,
        AND: [{ status: run.status }, { status: { in: [...BOT_LED_SYNC_ACTIVE_STATUSES] } }],
        updatedAt: run.updatedAt,
        checkpointJson: run.checkpointJson,
      },
      data: { botItemUid: hit.uid },
    });
  });
}

/** 将 Orca Bot 工作项状态映射回 BOT_LED 的 TaskOrcaRun。 */
export async function syncBotLedRuns(
  client: DbClient,
  hooks: { beforeWriteBack?: (run: { id: string; taskId: string }) => Promise<void> } = {},
): Promise<{ scanned: number; linked: number; updated: number }> {
  const runs = await client.taskOrcaRun.findMany({
    where: { workMode: "BOT_LED", status: { in: [...BOT_LED_SYNC_ACTIVE_STATUSES] } },
    include: { task: { select: { id: true, projectId: true } } },
    orderBy: { updatedAt: "asc" },
    take: 200,
  });
  let linked = 0;
  let updated = 0;
  for (const run of runs) {
    const beforeUid = run.botItemUid;
    await linkRunToItem(client, run);
    const fresh = await client.taskOrcaRun.findUnique({
      where: { id: run.id },
      select: { status: true, updatedAt: true, botItemUid: true, workMode: true, assignedBotId: true, questionsJson: true, checkpointJson: true },
    });
    if (!fresh || fresh.workMode !== "BOT_LED" || fresh.assignedBotId !== run.assignedBotId) continue;
    // 候选读取之后运行已被中止 / 进入终态：绝不把终态采纳为写回的匹配状态
    if (!isBotLedSyncActiveStatus(fresh.status)) continue;
    run.status = fresh.status;
    run.updatedAt = fresh.updatedAt;
    run.checkpointJson = fresh.checkpointJson;
    run.botItemUid = fresh.botItemUid;
    run.questionsJson = fresh.questionsJson;
    if (!beforeUid && run.botItemUid) linked++;
    if (!run.botItemUid) continue;
    const item = await client.orcaBotItem.findUnique({
      where: { botId_uid: { botId: run.assignedBotId, uid: run.botItemUid } },
      include: { links: { orderBy: { position: "asc" } } },
    });
    if (!item) continue;

    let status: string | null = null;
    let statusText: string | null = null;
    const patch: Record<string, unknown> = {};
    const itemStatus = item.status.toLowerCase();
    const prLink = item.links
      .map((l: { prJson: string | null }) => prOfLink(l))
      .find((pr: { url?: string | null; number?: number | null } | null) => pr?.url || pr?.number);
    if (itemStatus === "done") {
      status = prLink ? "MERGED" : "DONE";
      statusText = prLink ? "专职 Bot 工作项已完成，PR 已合并/关闭" : "专职 Bot 工作项已完成";
    } else if (itemStatus === "canceled" || itemStatus === "cancelled") {
      status = "CANCELED";
      statusText = "专职 Bot 工作项已取消";
    } else if (itemStatus === "needs_you" || itemStatus === "needs-you" || itemStatus === "needs_input" || itemStatus === "needs-input") {
      status = "AWAITING_APPROVAL";
      statusText = "专职 Bot 需要你拍板后继续";
      patch.questionsJson = JSON.stringify(botItemQuestions(item));
    } else if (prLink) {
      status = "PR_READY";
      statusText = "专职 Bot 已提交 PR，待验收";
      patch.prUrl = prLink.url ?? null;
      patch.prNumber = prLink.number ?? null;
      patch.prState = prLink.state ?? "OPEN";
    } else if (
      item.links.some(
        (l: { kind: string; settledAt: Date | null; state: string | null }) =>
          ["dispatch", "worker", "run"].includes(l.kind) && !l.settledAt && !settledState(l.state),
      )
    ) {
      status = "DEVELOPING";
      statusText = "专职 Bot 已拆解并调度 Worker 开发";
    } else if (["in_progress", "in-progress", "planned", "waiting"].includes(itemStatus)) {
      status = "PLANNING";
      statusText = "专职 Bot 正在规划/拆解任务";
    }
    if (!status) continue;
    const writeBack = async (data: Record<string, unknown>, withEvent: boolean): Promise<boolean> => {
      await hooks.beforeWriteBack?.({ id: run.id, taskId: run.taskId });
      return runSqliteImmediateTx(client, async (tx) => {
        // 只作用于活跃非终态的同一轮运行：状态必须仍是读取时的活跃状态（白名单），roundToken 所在的 checkpointJson 与 updatedAt 一并锁定。
        // 运行已中止 / 终态 / 改派 / 开启新一轮时命中 0 行：0 更新、0 事件、0 实时推送。
        if (!isBotLedSyncActiveStatus(run.status)) return false;
        const claimed = await orcaRunWrites(tx).updateMany({
          where: {
            id: run.id,
            workMode: "BOT_LED",
            assignedBotId: run.assignedBotId,
            botItemUid: run.botItemUid,
            AND: [{ status: run.status }, { status: { in: [...BOT_LED_SYNC_ACTIVE_STATUSES] } }],
            checkpointJson: run.checkpointJson,
            updatedAt: run.updatedAt,
          },
          data,
        });
        if (claimed.count !== 1) return false;
        if (withEvent) {
          await tx.taskOrcaEvent.create({
            data: {
              runId: run.id,
              kind: "status_note",
              title: `${BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX}${status}`,
              bodyMarkdown: item.title,
              payloadJson: JSON.stringify({ itemBotId: run.assignedBotId, hasPrivateItemDetail: true }),
              actorBotId: run.assignedBotId,
            },
          });
        }
        return true;
      });
    };
    if (normalizeRunStatus(run.status) === status) {
      if (patch.questionsJson && run.questionsJson !== patch.questionsJson) {
        if (await writeBack({ questionsJson: String(patch.questionsJson) }, false)) updated++;
      }
      continue;
    }
    if (!(await writeBack({ ...patch, status, statusText, statusUpdatedAt: new Date() }, true))) continue;
    await publishTaskRunEvent(client, run.taskId, run.projectId, status, statusText);
    updated++;
  }
  return { scanned: runs.length, linked, updated };
}

/**
 * 把 Bot 工作项手动绑定到 BOT_LED 任务。目前没有页面入口（也没有 REST 端点或 Server Action），
 * 因此插件开关、任务可见性、拍板权、事项所属 Bot 访问权与审计全部由本函数负责，接入口时直接调用即可。
 */
export async function bindBotItemToTask(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  itemUid: string,
): Promise<{ bound: true; botItemUid: string }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaTaskMember(client, user, taskId, "bind_bot_item");
  await assertOrcaTaskAccess(client, user, taskId, "bind_bot_item");
  const bindTask = await client.task.findUnique({
    where: { id: taskId },
    select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
  });
  if (!bindTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
  await assertCanApproveOrMergeOrcaTask(client, user, bindTask, "bind_bot_item");
  const run = await client.taskOrcaRun.findUnique({
    where: { taskId },
    select: { id: true, assignedBotId: true, workMode: true },
  });
  if (!run || run.workMode !== "BOT_LED") throw new OrcaPluginError(404, "not_found", "该任务没有 BOT_LED 研发运行");
  // 绑定即探查 / 关联他人私有 Bot 的事项命名空间：先校验事项所属 Bot 的访问权
  await assertOrcaItemBotAccess(client, user, run.assignedBotId, "task_bind_item");
  const authorizedBotId = run.assignedBotId;
  return runSqliteImmediateTx(client, async (tx) => {
    const freshUser = await reloadFreshUserForTx(tx, user);
    const freshTask = await tx.task.findUnique({
      where: { id: taskId },
      select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
    });
    if (!freshTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
    if (!(await canApproveOrMergeOrcaTask(tx, freshUser, freshTask))) {
      throw new OrcaPluginError(403, "forbidden", "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作");
    }
    if (!(await hasOrcaBotCapability(tx, freshUser, authorizedBotId, "use"))) {
      throw new OrcaPluginError(403, "forbidden", "无权访问该事项所属的 Bot，不能在任务里拍板");
    }
    const item = await tx.orcaBotItem.findUnique({
      where: { botId_uid: { botId: authorizedBotId, uid: itemUid } },
      select: { uid: true },
    });
    if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不属于该任务的专职 Bot");
    const claimed = await orcaRunWrites(tx).updateMany({
      where: { id: run.id, assignedBotId: authorizedBotId, workMode: "BOT_LED" },
      data: { botItemUid: item.uid },
    });
    if (claimed.count !== 1) throw staleBotAssignmentError();
    await audit(tx, { entityType: "orca_task_run", entityId: taskId, action: "bind_bot_item", detail: `手动绑定 Bot 工作项 ${item.uid}`, userId: user.id });
    return { bound: true as const, botItemUid: item.uid };
  });
}

/**
 * BOT_LED 拍板/反馈转为 v4 bot_item.reply 指令（transport: "chat"，送入事项所属 Bot 会话）。
 * 供任务方案反馈 / 方案批准（BOT_LED 分支）调用。
 */
export async function enqueueBotItemReply(
  client: OrcaWriteTx,
  input: {
    runId: string;
    userId: string;
    decision: "approve" | "feedback";
    text: string;
    submittedBy?: string;
    authorizedBotId: string;
    wakeFetch?: typeof fetch;
    deferWake?: (task: () => Promise<boolean>) => void;
  },
): Promise<{ commandId: string; queued: true; hostOffline?: boolean; message?: string }> {
  const run = await client.taskOrcaRun.findUnique({
    where: { id: input.runId },
    include: { assignedBot: true },
  });
  if (!run || run.assignedBotId !== input.authorizedBotId) throw staleBotAssignmentError();
  if (!run.botItemUid) throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
  const instanceId = run.assignedBot.instanceId;
  if (!instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Bot 不属于可寻址的 v3 实例");

  const instance = await client.orcaInstance.findUnique({
    where: { id: instanceId },
    select: { id: true, bridgeVersion: true, nodeId: true },
  });
  const nodeRow = instance?.nodeId
    ? await client.orcaBridgeNode.findUnique({ where: { id: instance.nodeId }, select: { bridgeVersion: true } })
    : null;
  const effectiveBridgeVersion = instance?.bridgeVersion ?? nodeRow?.bridgeVersion ?? null;
  if (!isBridgeVersionAtLeast(effectiveBridgeVersion, MIN_DECISION_REPLY_BRIDGE_VERSION)) {
    throw new OrcaPluginError(
      409,
      "bridge_upgrade_required",
      "该主机的 Bridge 版本低于 3.3.0，暂不能从 OA 拍板，请前往「设置 → 应用管理 → Orca 研发协同」升级 Bridge",
    );
  }

  const item = await client.orcaBotItem.findUnique({
    where: { botId_uid: { botId: input.authorizedBotId, uid: run.botItemUid } },
    select: { uid: true, title: true, version: true, status: true, number: true, chatOrcaId: true, questionJson: true },
  });

  const decisionSet = normalizeDecision(item?.questionJson);
  const chatOrcaSessionId = item?.chatOrcaId ?? run.botChatOrcaId ?? null;
  const ownerSession = chatOrcaSessionId
    ? await client.orcaSession.findFirst({
        where: {
          orcaSessionId: chatOrcaSessionId,
          OR: [{ instanceId }, { hostId: run.assignedBot.hostId }],
        },
        orderBy: [{ sessionKind: "asc" }, { lastActivityAt: "desc" }],
        select: { id: true, orcaSessionId: true },
      })
    : null;
  const chatClosed = chatOrcaSessionId
    ? await isChatHardClosed(client, chatOrcaSessionId, [{ instanceId }, { hostId: run.assignedBot.hostId }])
    : false;

  const answerText = formatDecisionAnswer({
    itemNumber: run.botItemNumber ?? item?.number ?? null,
    itemTitle: item?.title ?? null,
    set: decisionSet ?? { eventId: null, context: "", questions: [] },
    picks: {},
    note: input.text.slice(0, 4000),
    submittedBy: input.submittedBy,
  });

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: "",
    targetInstanceId: instanceId,
    hostId: run.assignedBot.hostId,
    projectId: run.projectId,
    taskId: run.taskId,
    sessionId: ownerSession?.id ?? null,
    commandType: "bot_item.reply",
    payload: {
      transport: "chat",
      runId: run.id,
      taskId: run.taskId,
      botId: input.authorizedBotId,
      orcaBotId: run.assignedBot.orcaBotId,
      botName: run.assignedBot.name,
      botItemUid: run.botItemUid,
      itemUid: run.botItemUid,
      itemNumber: run.botItemNumber ?? item?.number ?? null,
      chatOrcaSessionId: chatClosed ? null : (chatOrcaSessionId ?? ownerSession?.orcaSessionId ?? null),
      ...(chatClosed ? { chatClosed: true, preferHandoff: true } : {}),
      questionEventId: decisionSet?.eventId ?? null,
      expectedVersion: item?.version ?? null,
      answerText,
      decision: input.decision,
    },
    requestedById: input.userId,
    wakeFetch: input.wakeFetch,
    ...(input.deferWake ? { deferWake: input.deferWake } : {}),
  });
  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
  return { commandId: cmd.id, queued: true, hostOffline: enriched.hostOffline, message: enriched.message };
}

/** 事项原会话是否已硬关闭：同一 orcaSessionId 在给定范围内的任一副本行为 closed / archived 即视为关闭（硬关闭绝不回开）。 */
export async function isChatHardClosed(
  client: DbClient,
  orcaSessionId: string,
  scope: ({ instanceId: string } | { hostId: string })[],
): Promise<boolean> {
  const rows = await client.orcaSession.findMany({ where: { orcaSessionId, OR: scope }, select: { state: true } });
  return rows.some((r) => isHardClosedChatState(r.state));
}
