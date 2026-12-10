/** Orca v3 BOT_LED：Bot 工作项与 OA 任务研发运行的双向同步。 */
import { itemStatusKey } from "@/lib/orca/v3/view-helpers";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import { publishTaskRunEvent } from "@/lib/orca/task-run-events";
import type { DbClient } from "@/lib/db";
import { assertCanApproveOrMergeOrcaTask, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { normalizeRunStatus } from "@/lib/orca/types";

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

type ItemQuestion = {
  text?: string;
  question?: string;
  decisions?: { label?: string; detail?: string; recommended?: boolean }[];
  options?: { label?: string; detail?: string; recommended?: boolean }[];
  multi?: boolean;
};

export function botItemQuestions(item: { questionJson?: string | null }): unknown[] {
  const q = parseJson<ItemQuestion>(item.questionJson);
  if (!q) return [];
  const rawOptions = Array.isArray(q.decisions) ? q.decisions : Array.isArray(q.options) ? q.options : [];
  return [{
    id: "bot-item-decision",
    question: q.text || q.question || "专职 Bot 需要你拍板",
    options: rawOptions.map((o) => ({ label: String(o.label || "选项"), detail: o.detail, recommended: o.recommended === true })),
    multi: q.multi === true,
  }];
}

function prOfLink(link: { prJson: string | null }): { number?: number | null; url?: string | null; state?: string | null } | null {
  return parseJson(link.prJson);
}

function settledState(state: string | null | undefined): boolean {
  return ["succeeded", "failed", "canceled", "cancelled", "done", "settled"].includes(String(state || "").toLowerCase());
}

async function linkRunToItem(client: DbClient, run: {
  id: string; taskId: string; assignedBotId: string; botItemUid: string | null;
}): Promise<void> {
  if (run.botItemUid) return;
  const rows = await client.orcaBotItem.findMany({
    where: { botId: run.assignedBotId },
    select: { uid: true, title: true, description: true },
    orderBy: { updatedAt: "desc" },
    take: 100,
  });
  const marker = `(${run.taskId})`;
  const hit = rows.find((it: { uid: string; title: string; description: string | null }) => `${it.title}\n${it.description ?? ""}`.includes("OA-TASK:") && `${it.title}\n${it.description ?? ""}`.includes(marker));
  if (hit) await client.taskOrcaRun.update({ where: { id: run.id }, data: { botItemUid: hit.uid } });
}

/** 将 Orca Bot 工作项状态映射回 BOT_LED 的 TaskOrcaRun。 */
export async function syncBotLedRuns(client: DbClient): Promise<{ scanned: number; linked: number; updated: number }> {
  const runs = await client.taskOrcaRun.findMany({
    where: { workMode: "BOT_LED", status: { notIn: ["MERGED", "DONE", "CANCELED", "FAILED"] } },
    include: { task: { select: { id: true, projectId: true } } },
    orderBy: { updatedAt: "asc" },
    take: 200,
  });
  let linked = 0;
  let updated = 0;
  for (const run of runs) {
    const beforeUid = run.botItemUid;
    await linkRunToItem(client, run);
    if (!beforeUid) {
      const fresh = await client.taskOrcaRun.findUnique({ where: { id: run.id }, select: { botItemUid: true } });
      run.botItemUid = fresh?.botItemUid ?? null;
      if (run.botItemUid) linked++;
    }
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
    const prLink = item.links.map((l: { prJson: string | null }) => prOfLink(l)).find((pr: { url?: string | null; number?: number | null } | null) => pr?.url || pr?.number);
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
    } else if (item.links.some((l: { kind: string; settledAt: Date | null; state: string | null }) => ["dispatch", "worker", "run"].includes(l.kind) && !l.settledAt && !settledState(l.state))) {
      status = "DEVELOPING";
      statusText = "专职 Bot 已拆解并调度 Worker 开发";
    } else if (["in_progress", "in-progress", "planned", "waiting"].includes(itemStatus)) {
      status = "PLANNING";
      statusText = "专职 Bot 正在规划/拆解任务";
    }
    if (!status) continue;
    if (normalizeRunStatus(run.status) === status) {
      if (patch.questionsJson && run.questionsJson !== patch.questionsJson) {
        await client.taskOrcaRun.update({ where: { id: run.id }, data: { questionsJson: String(patch.questionsJson) } });
        updated++;
      }
      continue;
    }
    await client.taskOrcaRun.update({
      where: { id: run.id },
      data: { ...patch, status, statusText, statusUpdatedAt: new Date() },
    });
    await client.taskOrcaEvent.create({
      data: { runId: run.id, kind: "status_note", title: `Bot 工作项状态同步：${status}`, bodyMarkdown: item.title, actorBotId: run.assignedBotId },
    });
    await publishTaskRunEvent(client, run.taskId, run.projectId, status, statusText);
    updated++;
  }
  return { scanned: runs.length, linked, updated };
}

export async function bindBotItemToTask(client: DbClient, user: OrcaActor, taskId: string, itemUid: string): Promise<{ bound: true; botItemUid: string }> {
  const bindTask = await client.task.findUnique({ where: { id: taskId }, select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true } });
  if (!bindTask) throw new OrcaPluginError(404, "not_found", "任务不存在");
  await assertCanApproveOrMergeOrcaTask(client, user, bindTask, "bind_bot_item");
  const run = await client.taskOrcaRun.findUnique({ where: { taskId }, select: { id: true, assignedBotId: true, workMode: true } });
  if (!run || run.workMode !== "BOT_LED") throw new OrcaPluginError(404, "not_found", "该任务没有 BOT_LED 研发运行");
  const item = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: run.assignedBotId, uid: itemUid } }, select: { uid: true } });
  if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不属于该任务的专职 Bot");
  await client.taskOrcaRun.update({ where: { id: run.id }, data: { botItemUid: item.uid } });
  return { bound: true, botItemUid: item.uid };
}

/** BOT_LED 拍板/反馈转为 bot_item.reply 指令，发往 Bot 所在实例。 */
export async function enqueueBotItemReply(client: DbClient, input: {
  runId: string;
  userId: string;
  decision: "approve" | "feedback";
  text: string;
  wakeFetch?: typeof fetch;
}): Promise<{ commandId: string; queued: true; hostOffline?: boolean; message?: string }> {
  const run = await client.taskOrcaRun.findUnique({
    where: { id: input.runId },
    include: { assignedBot: true },
  });
  if (!run?.botItemUid) throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
  const instanceId = run.assignedBot.instanceId;
  if (!instanceId) throw new OrcaPluginError(409, "host_unmanaged", "Bot 不属于可寻址的 v3 实例");
  // 带上最新 version 做乐观并发；needs-you 事项被答复后恢复推进
  const item = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: run.assignedBotId, uid: run.botItemUid } }, select: { version: true, status: true, number: true } });
  const text = input.text.slice(0, 4000);
  const cmd = await enqueueOrcaCommand(client, {
    nodeId: "",
    targetInstanceId: instanceId,
    hostId: run.assignedBot.hostId,
    projectId: run.projectId,
    taskId: run.taskId,
    commandType: "bot_item.reply",
    payload: {
      runId: run.id,
      taskId: run.taskId,
      botId: run.assignedBotId,
      orcaBotId: run.assignedBot.orcaBotId,
      botName: run.assignedBot.name,
      botItemUid: run.botItemUid,
      itemNumber: run.botItemNumber ?? item?.number ?? undefined,
      ...(item ? { expectedVersion: item.version } : {}),
      ...(item && itemStatusKey(item.status) === "needs_you" ? { status: "in-progress" } : {}),
      decision: input.decision,
      comment: text,
      body: text,
    },
    requestedById: input.userId,
    wakeFetch: input.wakeFetch,
  });
  const enriched = cmd as typeof cmd & { hostOffline?: boolean; message?: string };
  return { commandId: cmd.id, queued: true, hostOffline: enriched.hostOffline, message: enriched.message };
}
