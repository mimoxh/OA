"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { getActiveUsers } from "@/lib/members";
import { parseInput } from "@/lib/validate";
import {
  createWorkflow,
  listWorkflowMembers,
  removeWorkflowMember,
  saveWorkflowDraft,
  setWorkflowArchived,
  setWorkflowEnabled,
  setWorkflowMember,
} from "@/lib/workflow/server/definitions";
import { cancelWorkflowRun } from "@/lib/workflow/server/runner";
import { getWorkflowRun, getWorkflowRunNode, listWorkflowRuns, startTrialRun, stepWorkflowRun } from "@/lib/workflow/server/runs";

/** 登录、插件开关与 workflow:view 由 runAction 检查；具体动作的权限点与流程角色由 definitions.ts 检查 */
const id = z.string().min(1).max(100);
const revalidate = () => revalidatePath("/studio/workflows");

const createSchema = z.object({ name: z.string(), description: z.string() });
export async function createWorkflowAction(input: z.input<typeof createSchema>) {
  return runAction("workflow:view", async (user) => {
    const created = await createWorkflow(db, user.id, parseInput(createSchema, input));
    revalidate();
    return created;
  });
}

const enabledSchema = z.object({ workflowId: id, enabled: z.boolean() });
export async function setWorkflowEnabledAction(input: z.input<typeof enabledSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(enabledSchema, input);
    await setWorkflowEnabled(db, user.id, v.workflowId, v.enabled);
    revalidate();
  });
}

const archivedSchema = z.object({ workflowId: id, archived: z.boolean() });
export async function setWorkflowArchivedAction(input: z.input<typeof archivedSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(archivedSchema, input);
    await setWorkflowArchived(db, user.id, v.workflowId, v.archived);
    revalidate();
  });
}

const draftSchema = z.object({ workflowId: id, definition: z.unknown(), baseRevision: z.int().min(0) });
/** 内容由 saveWorkflowDraft 校验；他人已保存过时返回 code: "draft_conflict" */
export async function saveWorkflowDraftAction(input: z.input<typeof draftSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, ...draft } = parseInput(draftSchema, input);
    const saved = await saveWorkflowDraft(db, user.id, workflowId, draft);
    revalidate();
    return saved;
  });
}

/** 成员抽屉的数据；candidates 是可添加的在职成员 */
export async function loadWorkflowMembersAction(workflowId: string) {
  return runAction("workflow:view", async (user) => {
    const members = await listWorkflowMembers(db, user.id, parseInput(id, workflowId));
    const taken = new Set(members.map((m) => m.id));
    return { members, candidates: (await getActiveUsers()).filter((u) => !taken.has(u.id)) };
  });
}

const memberSchema = z.object({ workflowId: id, userId: id, role: z.string() });
export async function setWorkflowMemberAction(input: z.input<typeof memberSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, ...member } = parseInput(memberSchema, input);
    await setWorkflowMember(db, user.id, workflowId, member);
  });
}

const removeSchema = memberSchema.omit({ role: true });
export async function removeWorkflowMemberAction(input: z.input<typeof removeSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(removeSchema, input);
    await removeWorkflowMember(db, user.id, v.workflowId, v.userId);
  });
}

// ───────────── 运行：权限由 runs.ts / runner.ts 检查，节点输入输出只给发起人与运行身份本人 ─────────────

const trialSchema = z.object({ workflowId: id, input: z.record(z.string(), z.unknown()), baseRevision: z.int().min(0), step: z.boolean() });
/** 以本人身份运行当前草稿；step 时走完第一个节点就停下 */
export async function startTrialRunAction(input: z.input<typeof trialSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, ...trial } = parseInput(trialSchema, input);
    return startTrialRun(db, user.id, workflowId, trial);
  });
}

const stepSchema = z.object({ runId: id, how: z.enum(["one", "rest"]) });
export async function stepWorkflowRunAction(input: z.input<typeof stepSchema>) {
  return runAction("workflow:view", async (user) => {
    const { runId, how } = parseInput(stepSchema, input);
    await stepWorkflowRun(db, user.id, runId, how);
  });
}

export async function cancelWorkflowRunAction(runId: string) {
  return runAction("workflow:view", async (user) => cancelWorkflowRun(db, user.id, parseInput(id, runId)));
}

export async function listWorkflowRunsAction(workflowId: string) {
  return runAction("workflow:view", async (user) => listWorkflowRuns(db, user.id, parseInput(id, workflowId)));
}

export async function loadWorkflowRunAction(runId: string) {
  return runAction("workflow:view", async (user) => getWorkflowRun(db, user.id, parseInput(id, runId)));
}

const nodeSchema = z.object({ runId: id, nodeRunId: id });
export async function loadWorkflowRunNodeAction(input: z.input<typeof nodeSchema>) {
  return runAction("workflow:view", async (user) => {
    const { runId, nodeRunId } = parseInput(nodeSchema, input);
    return getWorkflowRunNode(db, user.id, runId, nodeRunId);
  });
}
