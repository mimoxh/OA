"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { runAction } from "@/lib/action";
import { db } from "@/lib/db";
import { getActiveUsers } from "@/lib/members";
import { previewSteps } from "@/lib/oa/server";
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
import { listWorkflowVersions, previewWorkflowPublish, rollbackWorkflowVersion, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { parseRunFilter } from "@/lib/workflow/run-filter";
import { rerunWorkflow, resolveUnknownNode } from "@/lib/workflow/server/rerun";
import { listRunAudits } from "@/lib/workflow/server/run-audits";
import { cancelWorkflowRun } from "@/lib/workflow/server/runner";
import { getWorkflowRun, getWorkflowRunNode, listWorkflowRuns, startPublishedRun, startTrialRun, stepWorkflowRun } from "@/lib/workflow/server/runs";
import { workflowHref } from "@/lib/workflow/href";
import { parseTriggerConfig, upcomingTimes, type ScheduleConfig, type TriggerInput } from "@/lib/workflow/server/trigger-config";
import { createWorkflowTrigger, deleteWorkflowTrigger, listTriggerHistory, listWorkflowTriggers, loadTriggerFormOptions, setWorkflowTriggerEnabled, updateWorkflowTrigger } from "@/lib/workflow/server/triggers";

/** 登录与 workflow:view 由 runAction 检查；具体动作的权限点与流程角色由 definitions.ts 检查 */
const id = z.string().min(1).max(100);
const revalidate = () => revalidatePath(workflowHref());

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

// ───────────── 版本：运行身份由 publish.ts 取当前登录人，入参里没有这一项 ─────────────

const targetSchema = z.union([z.object({ baseRevision: z.int().min(0) }), z.object({ versionId: id })]);
const previewSchema = z.object({ workflowId: id, target: targetSchema });
/** 发布弹窗的内容、判级与实际审批人 */
export async function previewWorkflowPublishAction(input: z.input<typeof previewSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, target } = parseInput(previewSchema, input);
    const { steps, ...preview } = await previewWorkflowPublish(db, user.id, workflowId, target);
    const approvers = await previewSteps(steps, user.id);
    return { ...preview, steps: approvers.map((s) => ({ name: s.name, approvers: s.approvers.map((a) => a.name) })) };
  });
}

const submitSchema = previewSchema.extend({ note: z.string(), expectedMode: z.enum(["review", "exempt", "rollback"]) });
/** 提交发布或回滚：都生成新版本；必审的发起审批，免审的直接生效。expectedMode 是弹窗里显示的判级，变了就拒绝 */
export async function submitWorkflowVersionAction(input: z.input<typeof submitSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, target, ...rest } = parseInput(submitSchema, input);
    const submitted = "versionId" in target ? await rollbackWorkflowVersion(db, user.id, workflowId, { ...target, ...rest }) : await submitWorkflowVersion(db, user.id, workflowId, { ...target, ...rest });
    revalidate();
    revalidatePath("/oa/approvals");
    return submitted;
  });
}

export async function listWorkflowVersionsAction(workflowId: string) {
  return runAction("workflow:view", async (user) => listWorkflowVersions(db, user.id, parseInput(id, workflowId)));
}

// ───────────── 触发：权限与配置由 triggers.ts 检查 ─────────────

export async function listWorkflowTriggersAction(workflowId: string) {
  return runAction("workflow:view", async (user) => listWorkflowTriggers(db, user.id, parseInput(id, workflowId)));
}

export async function triggerFormOptionsAction(workflowId: string) {
  return runAction("workflow:view", async (user) => loadTriggerFormOptions(db, user.id, parseInput(id, workflowId)));
}

const historySchema = z.object({ workflowId: id, cursor: id.nullable() });
export async function listTriggerHistoryAction(input: z.input<typeof historySchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(historySchema, input);
    return listTriggerHistory(db, user.id, v.workflowId, v.cursor);
  });
}

/** 按还没保存的定时配置算接下来几次；配置不正确是正常的填写过程，返回 problem */
export async function previewTriggerScheduleAction(config: Record<string, unknown>) {
  return runAction("workflow:view", async () => {
    const parsed = parseTriggerConfig("SCHEDULE", config);
    if (!parsed.ok) return { times: [], problem: parsed.message };
    return { times: upcomingTimes(parsed.config as ScheduleConfig, new Date()), problem: null };
  });
}

/** 不带 triggerId 为新建 */
const triggerSchema = z.object({
  workflowId: id,
  triggerId: id.nullable(),
  kind: z.enum(["SCHEDULE", "EVENT"]),
  config: z.record(z.string(), z.unknown()),
  conditions: z.array(z.unknown()).optional(),
  fixedInput: z.record(z.string(), z.unknown()).nullable().optional(),
});
export async function saveWorkflowTriggerAction(input: z.input<typeof triggerSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, triggerId, ...rest } = parseInput(triggerSchema, input);
    const trigger = rest as TriggerInput;
    if (triggerId) await updateWorkflowTrigger(db, user.id, workflowId, triggerId, trigger);
    else await createWorkflowTrigger(db, user.id, workflowId, trigger);
  });
}

const triggerRefSchema = z.object({ workflowId: id, triggerId: id });
const triggerEnabledSchema = triggerRefSchema.extend({ enabled: z.boolean() });
export async function setWorkflowTriggerEnabledAction(input: z.input<typeof triggerEnabledSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(triggerEnabledSchema, input);
    await setWorkflowTriggerEnabled(db, user.id, v.workflowId, v.triggerId, v.enabled);
  });
}

export async function deleteWorkflowTriggerAction(input: z.input<typeof triggerRefSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(triggerRefSchema, input);
    await deleteWorkflowTrigger(db, user.id, v.workflowId, v.triggerId);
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

const publishedRunSchema = z.object({ workflowId: id, input: z.record(z.string(), z.unknown()) });
/** 以本人身份运行已发布的版本，写操作会真正执行 */
export async function startPublishedRunAction(input: z.input<typeof publishedRunSchema>) {
  return runAction("workflow:view", async (user) => {
    const v = parseInput(publishedRunSchema, input);
    return startPublishedRun(db, user.id, v.workflowId, v.input);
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

const rerunSchema = z.object({ runId: id, mode: z.enum(["from_failed", "full"]) });
/** 重跑，返回新的运行 */
export async function rerunWorkflowAction(input: z.input<typeof rerunSchema>) {
  return runAction("workflow:view", async (user) => {
    const { runId, mode } = parseInput(rerunSchema, input);
    return rerunWorkflow(db, user.id, runId, mode);
  });
}

const unknownSchema = z.object({ runId: id, nodeRunId: id, decision: z.enum(["effective", "retry"]), output: z.unknown().optional() });
/** 处置「结果不明」的节点；全部处置完时返回继续执行的新运行 */
export async function resolveUnknownNodeAction(input: z.input<typeof unknownSchema>) {
  return runAction("workflow:view", async (user) => resolveUnknownNode(db, user.id, parseInput(unknownSchema, input)));
}

const auditsSchema = z.object({ runId: id, q: z.string().max(100) });
export async function listWorkflowRunAuditsAction(input: z.input<typeof auditsSchema>) {
  return runAction("workflow:view", async (user) => {
    const { runId, q } = parseInput(auditsSchema, input);
    return listRunAudits(db, user.id, runId, q);
  });
}

const filterText = z.string().max(100).optional();
const runsSchema = z.object({ workflowId: id, filter: z.object({ status: filterText, trigger: filterText, by: filterText, from: filterText, to: filterText }).optional(), cursor: z.string().max(200).nullish() });
export async function listWorkflowRunsAction(input: z.input<typeof runsSchema>) {
  return runAction("workflow:view", async (user) => {
    const { workflowId, filter = {}, cursor = null } = parseInput(runsSchema, input);
    return listWorkflowRuns(db, user.id, workflowId, parseRunFilter(filter), cursor);
  });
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
