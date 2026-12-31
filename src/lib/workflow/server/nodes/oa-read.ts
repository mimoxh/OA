/**
 * OA 只读动作与动作目录。只读动作以运行身份的权限与数据范围读取；写动作见 oa-write.ts。
 */
import { AI_ACTION_DEFS, AI_PLAN_ACTION, aiActionMeta, isAiActionName, type AiActionName } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { actionDef, actionParameters } from "@/lib/ai/actions/registry";
import { loadToolContext, type AiToolContext } from "@/lib/ai/tools/context";
import type { ActionOption } from "../../definitions-shared";
import type { ActionCatalog, ActionSpec, TypeDecl, WorkflowNode } from "../../core/types";
import { actionRisks } from "../../publish-shared";
import { STEP_TRIGGER, type NodeExecution, type NodeResult } from "../engine";
import { NodeError, done } from "./value";

/** 目录与实现都标明只读才算 */
export function isReadAction(name: string): name is AiActionName {
  const meta = aiActionMeta(name);
  return isAiActionName(name) && meta?.access === "read" && meta.risk === "L0" && actionDef(name)?.access === "read";
}

type JsonSchema = ReturnType<typeof actionParameters>;

/** 转成流程的类型；表达不了的（联合类型、含选填字段的对象）为 any，取值由动作自己的 Schema 把关 */
function toTypeDecl(s: JsonSchema | undefined): TypeDecl {
  switch (s?.type) {
    case "string":
    case "number":
    case "boolean":
      return { type: s.type };
    case "integer":
      return { type: "number" };
    case "array":
      return { type: "array", items: toTypeDecl(s.items) };
    case "object": {
      const fields = Object.entries(s.properties ?? {});
      return fields.length && fields.every(([key]) => s.required?.includes(key)) ? { type: "object", fields: fields.map(([key, p]) => ({ key, type: toTypeDecl(p) })) } : { type: "any" };
    }
    default:
      return { type: "any" };
  }
}

let cached: ActionCatalog | undefined;

/** 流程校验用的动作目录。不含复合计划：流程本身就是编排 */
export function workflowActionCatalog(): ActionCatalog {
  return (cached ??= new Map(
    AI_ACTION_DEFS.filter((d) => d.name !== AI_PLAN_ACTION).map((d): [string, ActionSpec] => {
      const { properties = {}, required = [] } = actionParameters(d.name as AiActionName);
      const inputs = Object.entries(properties).map(([key, s]) => ({ key, type: toTypeDecl(s), required: required.includes(key) }));
      return [d.name, { effect: isReadAction(d.name) ? "read" : "write", inputs }];
    }),
  ));
}

/** 可选的动作、参数说明与等级。能否执行仍按运行身份判断 */
export function workflowActionOptions(): ActionOption[] {
  const catalog = workflowActionCatalog();
  return AI_ACTION_DEFS.flatMap((d) => {
    const spec = catalog.get(d.name);
    if (!spec) return [];
    const { properties = {} } = actionParameters(d.name as AiActionName);
    const describe = (key: string) => {
      const text = properties[key]?.description;
      return typeof text === "string" ? text : null;
    };
    return [{ key: d.name, label: d.label, description: d.description, effect: spec.effect, risks: actionRisks(d.name), params: spec.inputs.map((i) => ({ ...i, description: describe(i.key) })) }];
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
