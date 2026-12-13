"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { withPmsDenialAudit } from "@/lib/pms/service";
import {
  issueBridgePairToken,
  removeRevokedBridgeNode,
  resolveOriginFromHeaders,
  revokeBridgeNode,
} from "@/lib/orca/bridge";
import {
  exportSessionToDoc,
  setProjectBotAllowIm,
  setProjectBots,
  setSessionSharedProject,
  unbindRepoFromProject,
  updateBotRoleTag,
  updateProjectBindingPolicy,
  type UpdateProjectBindingPolicyInput,
} from "@/lib/orca/service";
import { assertCanApproveOrMergeOrcaTask, assertOrcaPluginEnabled, assertOrcaTaskAccess, OrcaPluginError } from "@/lib/orca/guard";
import { assertOrcaItemBotAccess, grantOrcaBot, listOrcaBotGrants, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import {
  convertSessionToTask,
  replyOrcaBotItem,
  sendOrcaSessionMessage,
  submitBotItemDecision,
  type ConvertSessionToTaskInput,
} from "@/lib/orca/session-chat";
import {
  approvePlanAndDevelop,
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  dispatchTaskToOrca,
  requestBotConsult,
  requestChangesOnPr,
  requestMergePr,
  resumeOrcaRunStep,
  retryOrcaRun,
  submitPlanFeedback,
  type DispatchTaskToOrcaInput,
  type PlanDecisionInput,
} from "@/lib/orca/task-loop";
import { normalizeDecision } from "@/lib/orca/v3/decision";
import { unlinkOrcaTaskLink } from "@/lib/orca/v3/task-links";
import { bindLogicalProject, enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { requestOrcaBotModelSwitch } from "@/lib/orca/bot-model";
import { addProjectBotMember, removeProjectBotMember } from "@/lib/orca/project-bot-members";

async function resolveOriginFromRequest(): Promise<string | null> {
  const h = await headers();
  return resolveOriginFromHeaders((name) => h.get(name), process.env.OA_PUBLIC_BASE_URL);
}

function revalidateOrca(projectId?: string | null) {
  revalidatePath("/orca");
  revalidatePath("/work");
  revalidatePath("/pms");
  revalidatePath("/pms/projects");
  if (projectId) revalidatePath(`/pms/projects/${projectId}`);
  else revalidatePath("/pms", "layout");
}

export async function issuePairCodeAction(input: { nodeName?: string | null } = {}) {
  return runAction("orca:view", async (user) => {
    const baseUrl = await resolveOriginFromRequest();
    return issueBridgePairToken(db, user, { nodeName: input.nodeName, baseUrl });
  });
}

export async function revokeNodeAction(nodeId: string) {
  return runAction("orca:view", async (user) => {
    await revokeBridgeNode(db, user, nodeId);
    revalidateOrca();
  });
}

export async function removeRevokedNodeAction(nodeId: string) {
  return runAction("orca:view", async (user) => {
    const res = await removeRevokedBridgeNode(db, user, nodeId);
    revalidateOrca();
    return res;
  });
}

export async function unbindRepoFromProjectAction(projectId: string, repoId: string) {
  return runAction("orca:admin", async (user) => {
    await unbindRepoFromProject(db, user, projectId, repoId);
    revalidateOrca(projectId);
  });
}

export async function updateBotRoleTagAction(botId: string, roleTag: string) {
  return runAction("orca:admin", async (user) => {
    await updateBotRoleTag(db, user, botId, roleTag);
    revalidateOrca();
  });
}

export async function setProjectBotsAction(input: { projectId: string; botIds: string[]; primaryBotId?: string | null }) {
  return runAction("orca:admin", async (user) => {
    await setProjectBots(db, user, input);
    revalidateOrca(input.projectId);
  });
}

export async function setSessionSharedProjectAction(sessionId: string, projectId: string | null) {
  return runAction("orca:admin", async (user) => {
    const res = await setSessionSharedProject(db, user, sessionId, projectId);
    revalidateOrca(projectId);
    return res;
  });
}

export async function exportSessionToDocAction(input: { sessionId: string; spaceId: string; title?: string | null }) {
  return runAction("orca:view", async (user) => {
    const res = await exportSessionToDoc(db, user, input);
    revalidatePath("/docs");
    return res;
  });
}

export async function updateProjectBindingPolicyAction(input: UpdateProjectBindingPolicyInput) {
  return runAction("orca:admin", async (user) => {
    const res = await updateProjectBindingPolicy(db, user, input);
    revalidateOrca(input.projectId);
    return res;
  });
}

export async function setProjectBotAllowImAction(input: { projectId: string; botId: string; allowProjectIm: boolean }) {
  return runAction("orca:admin", async (user) => {
    const res = await setProjectBotAllowIm(db, user, input);
    revalidateOrca(input.projectId);
    return res;
  });
}

export async function addProjectBotMemberAction(projectId: string, botId: string) {
  return runAction("orca:view", async (user) => {
    const res = await addProjectBotMember(db, user, { projectId, botId });
    revalidateOrca(projectId);
    return res;
  });
}

export async function removeProjectBotMemberAction(projectId: string, botId: string) {
  return runAction("orca:view", async (user) => {
    const res = await removeProjectBotMember(db, user, { projectId, botId });
    revalidateOrca(projectId);
    return res;
  });
}

export async function switchOrcaBotModelAction(botId: string, selection: { agent: string; model: string | null; effort: string | null }) {
  return runAction("orca:view", async (user) => requestOrcaBotModelSwitch(db, user, botId, selection));
}

export async function sendOrcaSessionMessageAction(
  sessionId: string,
  message: string,
  opts?: { taskIds?: string[]; oaProjectId?: string | null; source?: "composer" | "task_drawer" | "project_view" },
) {
  return runAction(null, async (user) => {
    const res = await sendOrcaSessionMessage(db, user, sessionId, {
      message,
      ...(opts?.taskIds ? { taskIds: opts.taskIds } : {}),
      ...(opts?.oaProjectId !== undefined ? { oaProjectId: opts.oaProjectId } : {}),
      ...(opts?.source ? { source: opts.source } : {}),
    });
    revalidateOrca();
    return res;
  });
}

export async function replyOrcaBotItemAction(input: {
  botId: string;
  itemNumber?: number;
  itemUid?: string;
  eventId?: string | null;
  picks?: Record<string, string[]>;
  note?: string;
  decisionLabel?: string;
  comment?: string;
  version?: number;
}) {
  return runAction(null, async (user) => {
    const res = await replyOrcaBotItem(db, user, input);
    revalidateOrca();
    return res;
  });
}

export async function convertSessionToTaskAction(sessionId: string, input: ConvertSessionToTaskInput) {
  return runAction("orca:view", async (user) => {
    const res = await convertSessionToTask(db, user, sessionId, input);
    revalidateOrca(res.projectId);
    revalidatePath("/pms/tasks");
    return res;
  });
}

export async function dispatchTaskToOrcaAction(input: DispatchTaskToOrcaInput) {
  return runAction("orca:dispatch", async (user) => {
    const res = await withPmsDenialAudit(user, () => dispatchTaskToOrca(db, user, input));
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${input.taskId}`);
    return res;
  });
}

/** 任务侧 Bot 工作项拍板回复（与 /api/orca/tasks/[taskId]/item-reply 统一走 submitBotItemDecision）。 */
export async function replyTaskBotItemAction(
  taskId: string,
  input: {
    botId?: string;
    itemUid?: string;
    version: number;
    eventId?: string | null;
    picks?: Record<string, string[]>;
    note?: string;
    answer?: string;
    optionLabel?: string;
  },
) {
  return runAction("pms:view", async (user) => {
    await assertOrcaPluginEnabled(db);
    await assertOrcaTaskAccess(db, user, taskId, "bot_item_reply");
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true },
    });
    if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在");
    await assertCanApproveOrMergeOrcaTask(db, user, task, "bot_item_reply");

    const run = await db.taskOrcaRun.findUnique({
      where: { taskId },
      select: { id: true, assignedBotId: true, botItemUid: true },
    });
    const botId = input.botId ?? run?.assignedBotId ?? null;
    const itemUid = input.itemUid ?? run?.botItemUid ?? null;
    if (!botId || !itemUid) {
      if (run && !run.botItemUid) throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
      throw new OrcaPluginError(404, "run_not_found", "该任务尚未关联 Bot 工作项");
    }
    await assertOrcaItemBotAccess(db, user, botId, `task_item_reply:${itemUid}`);

    let picks = input.picks;
    let note = input.note ?? input.answer;
    if (picks === undefined) {
      if (!input.answer?.trim() && !input.optionLabel?.trim()) {
        throw new OrcaPluginError(400, "invalid_payload", "answer 与 optionLabel 至少提供一个");
      }
      picks = {};
      if (input.optionLabel?.trim()) {
        const item = await db.orcaBotItem.findUnique({
          where: { botId_uid: { botId, uid: itemUid } },
          select: { questionJson: true },
        });
        const set = normalizeDecision(item?.questionJson);
        const lbl = input.optionLabel.trim();
        const matchedQ = set?.questions.find((q) => q.options.some((o) => o.label === lbl));
        if (matchedQ) picks[matchedQ.id] = [lbl];
        else note = [lbl, note].filter(Boolean).join("\n\n");
      }
    }

    const res = await submitBotItemDecision(db, user, {
      botId,
      itemUid,
      version: input.version,
      ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
      picks,
      note: note?.trim() || undefined,
      via: { kind: "task", taskId, ...(run ? { runId: run.id } : {}) },
    });
    revalidatePath(`/pms/tasks/${taskId}`);
    revalidatePath("/orca");
    return res;
  });
}

/** 单步续跑 / 残留工作区清理（与 /api/orca/tasks/[taskId]/recover 同一服务链路）。 */
export async function recoverOrcaRunAction(taskId: string, action: "retry_step" | "cleanup_worktree") {
  return runAction("pms:view", async (user) => {
    await assertOrcaPluginEnabled(db);
    await assertOrcaTaskAccess(db, user, taskId, `orca_recover_${action}`);
    const run = await db.taskOrcaRun.findUnique({ where: { taskId }, include: { task: { select: { id: true, projectId: true, reporterId: true } } } });
    if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
    await assertCanApproveOrMergeOrcaTask(db, user, run.task, `orca_recover_${action}`);
    const res = action === "cleanup_worktree"
      ? await cleanupOrcaRunWorktree(db, user, taskId)
      : await resumeOrcaRunStep(db, user, taskId);
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function submitPlanFeedbackAction(taskId: string, input: PlanDecisionInput) {
  return runAction("pms:view", async (user) => {
    const res = await submitPlanFeedback(db, user, taskId, input);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function approvePlanAndDevelopAction(taskId: string, input: PlanDecisionInput = {}) {
  return runAction("pms:view", async (user) => {
    const res = await approvePlanAndDevelop(db, user, taskId, input);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function requestBotConsultAction(taskId: string, input: { botId: string; prompt: string }) {
  return runAction("orca:dispatch", async (user) => {
    const res = await requestBotConsult(db, user, taskId, input);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function requestChangesOnPrAction(taskId: string, feedback: string) {
  return runAction("pms:view", async (user) => {
    const res = await requestChangesOnPr(db, user, taskId, { feedback });
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function requestMergePrAction(taskId: string, strategy: "squash" | "merge" | "rebase" = "squash") {
  return runAction("pms:view", async (user) => {
    const res = await requestMergePr(db, user, taskId, { strategy });
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function cancelOrcaRunAction(taskId: string) {
  return runAction("pms:view", async (user) => {
    const res = await cancelOrcaRun(db, user, taskId);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function retryOrcaRunAction(taskId: string) {
  return runAction("pms:view", async (user) => {
    const res = await retryOrcaRun(db, user, taskId);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}

export async function startBotTopicAction(
  botId: string,
  input: {
    subject: string;
    body: string;
    taskIds?: string[];
    oaProjectId?: string | null;
    orcaProjectRefId?: string | null;
    source?: "composer" | "task_drawer" | "project_view";
  },
) {
  return runAction(null, async (user) => {
    const res = await enqueueBotTopic(db, user, botId, input);
    revalidateOrca(input.oaProjectId ?? null);
    return res;
  });
}

/** v4 轻量「交给 Orca Bot」（项目视图与任务抽屉共用，Bot 所有者或被授权人）：新开话题或发往已有会话并写入 OrcaTaskLink。 */
export async function handoffTaskToBotAction(input: {
  botId: string;
  mode: "new_topic" | "existing_session";
  sessionId?: string;
  subject?: string;
  body?: string;
  taskIds: string[];
  oaProjectId?: string | null;
  orcaProjectRefId?: string | null;
  source?: "task_drawer" | "project_view";
}) {
  return runAction(null, async (user) => {
    const source = input.source ?? "task_drawer";
    const taskIds = input.taskIds.filter(Boolean).slice(0, 5);
    if (taskIds.length === 0) throw new OrcaPluginError(400, "invalid_payload", "请至少选择一个任务");

    if (input.mode === "existing_session") {
      if (!input.sessionId) throw new OrcaPluginError(400, "invalid_payload", "请选择目标已有会话");
      const message = input.body?.trim() || "请处理以下 OA 任务并汇报进展。";
      const res = await sendOrcaSessionMessage(db, user, input.sessionId, {
        message,
        taskIds,
        oaProjectId: input.oaProjectId ?? null,
        source,
      });
      revalidateOrca(input.oaProjectId ?? null);
      for (const tid of taskIds) revalidatePath(`/pms/tasks/${tid}`);
      return { mode: "existing_session" as const, ...res };
    }

    const subject = input.subject?.trim() || "OA 任务交接";
    const body = input.body?.trim() || "请接收以下 OA 任务，拆解方案并在需要拍板时提出明确选项。";
    const res = await enqueueBotTopic(db, user, input.botId, {
      subject,
      body,
      taskIds,
      oaProjectId: input.oaProjectId ?? null,
      orcaProjectRefId: input.orcaProjectRefId ?? null,
      source,
    });
    revalidateOrca(input.oaProjectId ?? null);
    for (const tid of taskIds) revalidatePath(`/pms/tasks/${tid}`);
    return { mode: "new_topic" as const, ...res };
  });
}

export async function unlinkOrcaTaskLinkAction(linkId: string) {
  return runAction("pms:view", async (user) => {
    const res = await unlinkOrcaTaskLink(db, user, linkId);
    revalidateOrca();
    return res;
  });
}

export async function bindLogicalProjectAction(logicalProjectId: string, input: unknown) {
  return runAction("orca:admin", async (user) => {
    const r = await bindLogicalProject(db, user, logicalProjectId, input);
    revalidateOrca(r.projectId);
    return r;
  });
}

export async function grantOrcaBotAction(botId: string, granteeUserId: string, level: "USE" | "MANAGE" = "MANAGE") {
  return runAction("orca:view", async (user) => {
    const res = await grantOrcaBot(db, user, botId, granteeUserId, level);
    revalidateOrca();
    revalidatePath("/contacts");
    return res;
  });
}

export async function revokeOrcaBotGrantAction(botId: string, granteeUserId: string) {
  return runAction("orca:view", async (user) => {
    const res = await revokeOrcaBotGrant(db, user, botId, granteeUserId);
    revalidateOrca();
    revalidatePath("/contacts");
    return res;
  });
}

export async function listOrcaBotGrantsAction(botId: string) {
  return runAction("orca:view", async (user) => {
    return listOrcaBotGrants(db, user, botId);
  });
}
