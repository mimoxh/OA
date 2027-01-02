/**
 * OA 只读动作与动作目录。只读动作以运行身份的权限与数据范围读取；写动作见 oa-write.ts。
 */
import { AI_ACTION_DEFS, AI_PLAN_ACTION, aiActionMeta, isAiActionName, isWorkflowToolAction, type AiActionName } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { actionDef, actionParameters } from "@/lib/ai/actions/registry";
import { loadToolContext, type AiToolContext } from "@/lib/ai/tools/context";
import { APPROVAL_STATUS, CUSTOMER_STATUS, FOLLOWUP_TYPE, MILESTONE_STATUS, OPPORTUNITY_STAGE, PROJECT_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import type { ActionOption } from "../../definitions-shared";
import { moduleOfAction } from "../../core/action-modules";
import type { ActionCatalog, ActionSpec, WorkflowNode } from "../../core/types";
import { paramFieldsOf, type ParamField, type ParamHint, type RefEntity } from "../../editor/param-fields";
import { actionRisks } from "../../publish-shared";
import { STEP_TRIGGER, type NodeExecution, type NodeResult } from "../engine";
import { NodeError, done } from "./value";

/** 目录与实现都标明只读才算；操作工作流自身的动作不给节点用 */
export function isReadAction(name: string): name is AiActionName {
  const meta = aiActionMeta(name);
  return isAiActionName(name) && !isWorkflowToolAction(name) && meta?.access === "read" && meta.risk === "L0" && actionDef(name)?.access === "read";
}

// ───────────── 参数声明 ─────────────

/** 这些参数用 resolveUser 查找，认编号。calendar_update_event 的 removeAttendees 只按姓名匹配，不能列入 */
const PEOPLE: ReadonlySet<string> = new Set(["assignee", "owner", "collaborators", "members", "attendees", "addAttendees", "users"]);
const LABELS: readonly Readonly<Record<string, string | { label: string }>>[] = [TASK_PRIORITY, TASK_STATUS, PROJECT_STATUS, MILESTONE_STATUS, CUSTOMER_STATUS, OPPORTUNITY_STAGE, APPROVAL_STATUS, FOLLOWUP_TYPE];

function refOf(action: string, key: string): RefEntity | undefined {
  if (PEOPLE.has(key)) return "user";
  if (key === "project") return "project";
  if (key === "docIds") return "document";
  // 回收站里的文档选不到；任务动作的 parentId 是父任务
  return action.startsWith("docs_") && action !== "docs_restore_document" && (key === "documentId" || key === "parentId") ? "document" : undefined;
}

/** 动作的参数声明只写给模型看，选择器需要的信息在这里补上 */
const hintFor = (action: string) => (key: string, schema: Record<string, unknown>): ParamHint => {
  const text = typeof schema.description === "string" ? schema.description : "";
  const values = Array.isArray(schema.enum) ? schema.enum.map(String) : [];
  const labels = values.length ? LABELS.find((map) => values.every((v) => v in map)) : undefined;
  return {
    ref: refOf(action, key),
    date: /YYYY-MM-DD HH:mm|结束时间/.test(text) ? "time" : /YYYY-MM-DD/.test(text) ? "date" : undefined,
    ...(labels ? { labels: Object.fromEntries(values.map((v) => [v, typeof labels[v] === "string" ? labels[v] : labels[v].label])) } : {}),
  };
};

/** 动作参数的表单字段 */
export const workflowActionFields = (name: AiActionName): ParamField[] => paramFieldsOf(actionParameters(name), hintFor(name));

let cached: ActionCatalog | undefined;

/** 流程校验用的动作目录。不含复合计划：流程本身就是编排；也不含操作工作流自身的动作，流程不能改自己或运行自己 */
export function workflowActionCatalog(): ActionCatalog {
  return (cached ??= new Map(
    AI_ACTION_DEFS.filter((d) => d.name !== AI_PLAN_ACTION && !isWorkflowToolAction(d.name)).map((d): [string, ActionSpec] => {
      const inputs = workflowActionFields(d.name as AiActionName).map(({ key, type, required }) => ({ key, type, required }));
      return [d.name, { effect: isReadAction(d.name) ? "read" : "write", inputs }];
    }),
  ));
}

/** 可选的动作、参数说明与等级。能否执行仍按运行身份判断 */
export function workflowActionOptions(): ActionOption[] {
  const catalog = workflowActionCatalog();
  return AI_ACTION_DEFS.flatMap((d) => {
    const spec = catalog.get(d.name);
    const actionModule = moduleOfAction(d.name);
    if (!spec || !actionModule) return [];
    const fields = workflowActionFields(d.name as AiActionName);
    return [{ key: d.name, module: actionModule, label: d.label, description: d.description, effect: spec.effect, risks: actionRisks(d.name), params: fields.map(({ key, type, required, description }) => ({ key, type, required, description })), fields }];
  });
}

export async function executeRead(x: NodeExecution<Extract<WorkflowNode, { type: "action" }>>): Promise<NodeResult> {
  const name = x.node.config.actionKey;
  if (!isReadAction(name)) throw new NodeError("node_not_available", `动作「${name}」不是只读动作`);
  const ctx = await toolContext(x);
  assertAvailable(ctx, name);
  return done(await runActionCall(ctx, name, x.input as Record<string, unknown>));
}

/** 运行身份此刻能否使用动作；不能时区分应用停用与缺少权限 */
export function assertAvailable(ctx: AiToolContext, name: AiActionName): void {
  const problem = unavailableReason(ctx, name);
  if (problem) throw new NodeError(problem);
}

export function unavailableReason(ctx: AiToolContext, name: AiActionName): "app_disabled" | "permission_denied" | null {
  const { available } = actionDef(name)!;
  if (available(ctx)) return null;
  return available({ ...ctx, disabledApps: new Set() }) ? "app_disabled" : "permission_denied";
}

const TRIGGERS: Record<string, "manual" | "schedule"> = { MANUAL: "manual", [STEP_TRIGGER]: "manual", SCHEDULE: "schedule" };

export async function toolContext({ client, identity, run, nodeRunId, now }: NodeExecution): Promise<AiToolContext> {
  const ctx = await loadToolContext(client, identity.userId);
  if (!ctx) throw new NodeError("permission_denied", "运行身份的账号不可用");
  return {
    ...ctx,
    now: now(),
    source: "workflow",
    workflowRun: { runId: run.id, nodeRunId, workflowId: run.workflowId, versionId: run.versionId, name: run.workflowName, trigger: TRIGGERS[run.triggerKind] ?? "event" },
  };
}
