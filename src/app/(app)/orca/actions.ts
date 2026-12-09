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
import {
  convertSessionToTask,
  replyOrcaBotItem,
  sendOrcaSessionMessage,
  type ConvertSessionToTaskInput,
} from "@/lib/orca/session-chat";
import {
  approvePlanAndDevelop,
  cancelOrcaRun,
  dispatchTaskToOrca,
  requestBotConsult,
  requestChangesOnPr,
  requestMergePr,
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
import { getCurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError } from "@/lib/orca/guard";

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
export async function launchLogicalWorkspaceAction(projectId: string, input: { hostSetupId: string; prompt: string; baseBranch?: string; agent?: string; name?: string }) {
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
  const user = await getCurrentUser();
  if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
  const { bindLogicalProject } = await import("@/lib/orca/v3/write-actions");
  return bindLogicalProject(db, user, logicalProjectId, input);
}

