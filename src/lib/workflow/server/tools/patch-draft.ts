import "server-only";
import type { DbClient } from "@/lib/db";
import { moduleIssues } from "../../core/action-modules";
import { applyPatch, diffDefinitions } from "../../core/patch";
import type { ValidationIssue, WorkflowDefinition, WorkflowEdge } from "../../core/types";
import { validateDefinition } from "../../core/validate";
import { assertSqlAllowed, assertWorkflowAccess } from "../access";
import { WorkflowDefinitionError, checkSubflows, saveWorkflowDraft } from "../definitions";
import type { RootClient } from "../engine";
import { providerIssues } from "../model-providers";
import { briefOf, loadDraft, type NodeBrief } from "./draft";
import { HIDDEN, redactText } from "./redact";

type EdgeBrief = Pick<WorkflowEdge, "id" | "source" | "target" | "sourceHandle">;

export type DraftPatchResult = {
  /** 可以返回给调用方、写进审计：只说改了哪些节点的哪些字段，不含内容 */
  result: {
    workflowId: string;
    baseRevision: number;
    /** 接着改时作为下一次的 baseRevision */
    draftRevision: number;
    changes: {
      added: NodeBrief[];
      removed: NodeBrief[];
      updated: (NodeBrief & { fields: string[] })[];
      addedEdges: EdgeBrief[];
      removedEdges: EdgeBrief[];
    };
  };
  /**
   * 撤销用：原样传给 saveWorkflowDraft，草稿在这之后又被改过时会因修订号不符而拒绝。
   * 含完整的原草稿（提示词，可能还有写死的凭据），只能留在服务端，不能返回给模型或接口。
   */
  restore: { definition: WorkflowDefinition; baseRevision: number };
};

/** 补丁不成立，草稿没有改动 */
export class WorkflowPatchError extends WorkflowDefinitionError {
  constructor(
    /** 第几步，从 0 起；ops 整体不合法，或每步都成立但合起来不合法时为 null */
    readonly op: number | null,
    issues: readonly ValidationIssue[],
  ) {
    super("invalid_definition", `${op === null ? "" : `第 ${op + 1} 步：`}${issues[0].message}。草稿没有改动`, issues);
    this.name = "WorkflowPatchError";
  }
}

const invalidInput = (message: string) => new WorkflowDefinitionError("invalid_input", message);

/** 读节点时遮住的内容写回来会盖掉原来的值 */
function rejectHidden(ops: unknown): void {
  const at = Array.isArray(ops) ? ops.findIndex((op) => JSON.stringify(op)?.includes(HIDDEN)) : -1;
  if (at >= 0) throw new WorkflowPatchError(at, [{ code: "invalid_schema", message: `内容里有被遮住的「${HIDDEN}」，请不要改这个字段` }]);
}

type PatchInput = { baseRevision: number; ops: unknown };

/** 权限、修订号与补丁都成立时，算出修改后的草稿 */
async function preparePatch(client: DbClient, userId: string, workflowId: string, { baseRevision, ops }: PatchInput) {
  const { actor } = await assertWorkflowAccess(client, userId, workflowId, "edit");
  if (!Number.isSafeInteger(baseRevision)) throw invalidInput("baseRevision 必须是读取草稿时得到的修订号");
  const { name, status, draft: before, draftRevision: current } = await loadDraft(client, userId, workflowId);
  if (status === "archived") throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能修改");
  if (current !== baseRevision) throw new WorkflowDefinitionError("draft_conflict", "草稿已被更新，请重新读取后再改");
  rejectHidden(ops);

  const applied = applyPatch(before, ops);
  if (!applied.ok) throw new WorkflowPatchError(applied.op, applied.issues);
  const checked = validateDefinition(applied.definition, { mode: "draft" });
  if (!checked.ok) throw new WorkflowPatchError(null, checked.issues);
  // 只拦这次修改造成的：草稿里原来就有的不一致，不妨碍改别处
  const key = (i: ValidationIssue) => JSON.stringify([i.nodeId, i.message]);
  const known = new Set(moduleIssues(before).map(key));
  const mismatched = moduleIssues(checked.definition).filter((i) => !known.has(key(i)));
  if (mismatched.length) throw new WorkflowPatchError(null, mismatched);
  // 写入时 saveWorkflowDraft 会再查一次；这里先查，预览与拍板前就能说明
  assertSqlAllowed(actor, checked.definition);
  await checkSubflows(client, workflowId, checked.definition);
  const diff = diffDefinitions(before, checked.definition);
  if (diff.empty) throw invalidInput("补丁没有带来任何修改");
  const unusable = await providerIssues(client, userId, checked.definition, JSON.stringify(before));
  if (unusable.length) throw new WorkflowPatchError(null, unusable);

  const edge = ({ id, source, target, sourceHandle }: WorkflowEdge): EdgeBrief => ({ id, source, target, ...(sourceHandle ? { sourceHandle } : {}) });
  const changes: DraftPatchResult["result"]["changes"] = {
    added: diff.added.map(briefOf),
    removed: diff.removed.map(briefOf),
    updated: diff.updated.map(({ after, fields }) => ({ ...briefOf(after), fields: fields.map((f) => f.field) })),
    addedEdges: diff.addedEdges.map(edge),
    removedEdges: diff.removedEdges.map(edge),
  };
  return { name: redactText(name), before, next: checked.definition, changes };
}

/** 补丁会改什么，不写入；不成立时与 patchWorkflowDraft 抛同样的错误。供拍板前展示 */
export async function previewWorkflowPatch(client: DbClient, userId: string, workflowId: string, input: PatchInput): Promise<{ name: string; changes: DraftPatchResult["result"]["changes"] }> {
  const { name, changes } = await preparePatch(client, userId, workflowId, input);
  return { name, changes };
}

/**
 * 按补丁修改草稿：全部成立才写入一次。baseRevision 是读到的 draftRevision，不是最新的就拒绝；
 * 读取之后又被别人保存过的，由 saveWorkflowDraft 在写入时按同一个修订号拦下。
 */
export async function patchWorkflowDraft(root: RootClient, userId: string, workflowId: string, input: PatchInput): Promise<DraftPatchResult> {
  const { baseRevision } = input;
  const { before, next, changes } = await preparePatch(root, userId, workflowId, input);
  const { draftRevision } = await saveWorkflowDraft(root, userId, workflowId, { definition: next, baseRevision });
  return { result: { workflowId, baseRevision, draftRevision, changes }, restore: { definition: before, baseRevision: draftRevision } };
}
