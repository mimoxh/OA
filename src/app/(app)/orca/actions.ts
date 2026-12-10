"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import {
  deleteBridgeNode,
  issueBridgePairToken,
  resolveOriginFromHeaders,
  revokeBridgeNode,
  rotateBridgeNodeToken,
  setBridgeNodeEnabled,
  setBridgeNodeWakeWebhook,
} from "@/lib/orca/bridge";
import {
  bindRepoToProject,
  exportSessionToDoc,
  setProjectBotAllowIm,
  setProjectBots,
  setSessionSharedProject,
  syncRepoToNewProject,
  unbindRepoFromProject,
  updateBotRoleTag,
  updateProjectBindingPolicy,
  type SyncRepoToNewProjectInput,
  type UpdateProjectBindingPolicyInput,
} from "@/lib/orca/service";
import { reorganizeLegacyViews } from "@/lib/orca/v3/legacy-fold";
import { assertCanApproveOrMergeOrcaTask, assertOrcaPluginEnabled, assertOrcaTaskAccess, OrcaPluginError } from "@/lib/orca/guard";
import { enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import {
  convertSessionToTask,
  replyOrcaBotItem,
  sendOrcaSessionMessage,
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

async function resolveOriginFromRequest(): Promise<string | null> {
  const h = await headers();
  return resolveOriginFromHeaders((name) => h.get(name), process.env.OA_PUBLIC_BASE_URL);
}

function revalidateOrca(projectId?: string | null) {
  revalidatePath("/orca");
  revalidatePath("/work");
  revalidatePath("/pms");
  if (projectId) revalidatePath(`/pms/projects/${projectId}`);
  else revalidatePath("/pms", "layout");
}

export async function reorganizeOrcaHostsAction() {
  return runAction("orca:admin", async (user) => {
    const result = await reorganizeLegacyViews(db, user);
    revalidateOrca();
    return result;
  });
}

export async function issuePairCodeAction(input: { nodeName?: string | null } = {}) {
  return runAction("orca:admin", async (user) => {
    const baseUrl = await resolveOriginFromRequest();
    const issued = await issueBridgePairToken(db, user, { nodeName: input.nodeName, baseUrl });
    return issued;
  });
}

export async function rotateNodeTokenAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    const res = await rotateBridgeNodeToken(db, user, nodeId);
    revalidateOrca();
    return res;
  });
}

export async function toggleNodeEnabledAction(nodeId: string, enabled: boolean) {
  return runAction("orca:admin", async (user) => {
    await setBridgeNodeEnabled(db, user, nodeId, enabled);
    revalidateOrca();
  });
}

export async function revokeNodeAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    await revokeBridgeNode(db, user, nodeId);
    revalidateOrca();
  });
}

export async function deleteNodeAction(nodeId: string) {
  return runAction("orca:admin", async (user) => {
    await deleteBridgeNode(db, user, nodeId);
    revalidateOrca();
  });
}

export async function syncRepoToNewProjectAction(input: SyncRepoToNewProjectInput) {
  return runAction("orca:admin", async (user) => {
    const res = await syncRepoToNewProject(db, user, input);
    revalidateOrca(res.project.id);
    return res;
  });
}

export async function bindRepoToProjectAction(input: {
  projectId: string;
  repoId: string;
  isPrimary?: boolean;
  targetBranch?: string | null;
  enableQaReview?: boolean;
}) {
  return runAction("orca:admin", async (user) => {
    await bindRepoToProject(db, user, input);
    revalidateOrca(input.projectId);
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

// ── Phase 2 Server Actions ──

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

export async function setBridgeNodeWakeWebhookAction(nodeId: string, input: { wakeWebhookUrl?: string; clear?: boolean }) {
  return runAction("orca:admin", async (user) => {
    const res = await setBridgeNodeWakeWebhook(db, user, nodeId, input);
    revalidateOrca();
    return res;
  });
}

export async function sendOrcaSessionMessageAction(sessionId: string, message: string) {
  return runAction("orca:admin", async (user) => {
    const res = await sendOrcaSessionMessage(db, user, sessionId, { message });
    revalidateOrca();
    return res;
  });
}

export async function replyOrcaBotItemAction(input: {
  botId: string;
  itemNumber: number;
  itemUid?: string;
  decisionLabel?: string;
  comment?: string;
  version?: number;
}) {
  return runAction("orca:admin", async (user) => {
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
    const res = await dispatchTaskToOrca(db, user, input);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${input.taskId}`);
    return res;
  });
}

/** BOT_LED 工作项拍板回复（与 /api/orca/tasks/[taskId]/item-reply 同一服务链路，version 乐观锁）。 */
export async function replyTaskBotItemAction(taskId: string, input: { answer?: string; optionLabel?: string; version: number }) {
  return runAction("pms:view", async (user) => {
    await assertOrcaPluginEnabled(db);
    await assertOrcaTaskAccess(db, user, taskId, "bot_item_reply");
    const run = await db.taskOrcaRun.findUnique({ where: { taskId }, include: { task: { select: { id: true, projectId: true, reporterId: true, assigneeId: true, parentId: true } } } });
    if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
    await assertCanApproveOrMergeOrcaTask(db, user, run.task, "bot_item_reply");
    if (!run.botItemUid) throw new OrcaPluginError(409, "bot_item_not_bound", "BOT_LED 任务尚未关联 Bot 工作项");
    const item = await db.orcaBotItem.findUnique({ where: { botId_uid: { botId: run.assignedBotId, uid: run.botItemUid } }, select: { version: true } });
    if (!item) throw new OrcaPluginError(404, "not_found", "Bot 工作项不存在");
    if (item.version !== input.version) throw new OrcaPluginError(409, "version_conflict", "工作项已被更新，请刷新后重试");
    if (!input.answer?.trim() && !input.optionLabel?.trim()) throw new OrcaPluginError(400, "invalid_payload", "answer 与 optionLabel 至少提供一个");
    const text = input.optionLabel?.trim() ? `选择：${input.optionLabel.trim()}${input.answer?.trim() ? `\n${input.answer.trim()}` : ""}` : input.answer!.trim();
    const res = await enqueueBotItemReply(db, { runId: run.id, userId: user.id, decision: "feedback", text });
    revalidatePath(`/pms/tasks/${taskId}`);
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

// Orca v3 write actions
import { decideSuggestion, mergeProjects, renameProject, splitSetup } from "@/lib/orca/v3/projects";
import { enqueueBotTopic, enqueueCreateCheckout, enqueueLaunchWorkspace, enqueueWorkerAction } from "@/lib/orca/v3/write-actions";
import { reviewQaNeedsReview } from "@/lib/orca/task-loop";

export async function mergeLogicalProjectsAction(input: { setupRefA: string; setupRefB: string }) {
  return runAction("orca:admin", async (user) => { const r = await mergeProjects(db, user, input.setupRefA, input.setupRefB); revalidateOrca(); return r; });
}
export async function splitLogicalSetupAction(setupRef: string) {
  return runAction("orca:admin", async (user) => { const r = await splitSetup(db, user, setupRef); revalidateOrca(); return r; });
}
export async function renameLogicalProjectAction(projectId: string, name: string | null) {
  return runAction("orca:admin", async (user) => { const r = await renameProject(db, user, projectId, name); revalidateOrca(); return r; });
}
export async function decideProjectSuggestionAction(suggestionId: string, decision: "ACCEPT" | "IGNORE") {
  return runAction("orca:admin", async (user) => { const r = await decideSuggestion(db, user, suggestionId, decision); revalidateOrca(); return r; });
}
export async function createLogicalCheckoutAction(projectId: string, input: { instanceId: string; cloneUrl: string; destination: string; folderName?: string; displayName?: string }) {
  return runAction("orca:admin", async (user) => enqueueCreateCheckout(db, user, projectId, input));
}
export async function launchLogicalWorkspaceAction(projectId: string, input: { hostSetupId: string; prompt: string; baseBranch?: string; agent?: string; name?: string; workspaceKey?: string }) {
  return runAction("orca:admin", async (user) => enqueueLaunchWorkspace(db, user, projectId, input));
}
export async function startBotTopicAction(botId: string, input: { subject: string; body: string }) {
  return runAction("orca:admin", async (user) => enqueueBotTopic(db, user, botId, input));
}
export async function workerAction(dispatchId: string, action: "stop" | "retry" | "send", input: { message?: string } = {}) {
  return runAction("orca:admin", async (user) => enqueueWorkerAction(db, user, dispatchId, action, input));
}
export async function reviewQaNeedsReviewAction(taskId: string, input: { decision: "PASS" | "BLOCK"; note?: string }) {
  return runAction("pms:view", async (user) => {
    const res = await reviewQaNeedsReview(db, user, taskId, input);
    revalidatePath("/pms", "layout");
    revalidatePath(`/pms/tasks/${taskId}`);
    return res;
  });
}
export async function bindLogicalProjectAction(logicalProjectId: string, input: unknown) {
  return runAction("orca:admin", async (user) => {
    const { bindLogicalProject } = await import("@/lib/orca/v3/write-actions");
    const r = await bindLogicalProject(db, user, logicalProjectId, input);
    revalidateOrca();
    return r;
  });
}

