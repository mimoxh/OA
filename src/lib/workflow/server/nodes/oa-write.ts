/**
 * OA 写动作，动作节点与 Skill 共用。一律经网关（ai/actions/gateway.ts）判级、授权与防重复：
 *
 * - 回执与待办进运行身份本人的收件箱（ai/actions/receipt-sink.ts），不需要 ai:use 或 AI 助手。无人值守时只有标了 unattendedL1 的 L1 自动执行，其余、超限与熔断都等本人拍板。
 * - 等待时节点转为 WAITING，让出并发名额。本人处理后立即唤醒，另有定时轮询兜底。确认后继续；取消或满 7 天走「未通过」出口。
 * - 一次节点执行（nodeRunId）最多产生一条草稿：重复调用拿到原来的结果，人工确认重试时是新的节点执行。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import { isAiActionName, isWorkflowToolAction } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { actionDef, parseActionInput } from "@/lib/ai/actions/registry";
import type { ActionResult } from "@/lib/ai/actions/types";
import { DraftError, cancelDraft } from "@/lib/ai/drafts";
import type { WorkflowNode } from "../../core/types";
import type { NodeExecution, NodeResult } from "../engine";
import { DRAFT_WAIT } from "../wait";
import { assertAvailable, toolContext } from "./oa-read";
import { NodeError, done, rejected } from "./value";

export type ActionExecution = NodeExecution<Extract<WorkflowNode, { type: "action" }>>;

/** 这么久没拍板就按取消处理 */
export const DRAFT_TIMEOUT_MS = 7 * 86_400_000;
const DRAFT_POLL_MS = 60_000;
/** 确认后这么久还没有结果，视为执行中断 */
const DRAFT_STUCK_MS = 10 * 60_000;

function writeAction(x: ActionExecution) {
  const { actionKey: name } = x.node.config;
  const def = isAiActionName(name) && !isWorkflowToolAction(name) ? actionDef(name) : undefined;
  if (!def) throw new NodeError("node_not_available", `动作「${name}」不存在或不可用`);
  return def;
}

export async function executeWrite(x: ActionExecution): Promise<NodeResult> {
  const def = writeAction(x);
  const ctx = await toolContext(x);
  assertAvailable(ctx, def.name);
  const result = (await runActionCall(ctx, def.name, x.input as Record<string, unknown>)) as Record<string, unknown>;
  if (result.status === "pending_confirmation") {
    return waitFor(String(result.draftId), x.now());
  }
  if (result.status === "cancelled") return notApproved(String(result.draftId), "cancelled");
  // note 是写给模型看的
  return done(Object.fromEntries(Object.entries(result).filter(([key]) => key !== "note" && key !== "replayed")));
}

/** 试运行：检查权限与参数，不执行，也不留待办与回执 */
export async function simulateWrite(x: ActionExecution): Promise<NodeResult> {
  const def = writeAction(x);
  const args = x.input as Record<string, unknown>;
  assertAvailable(await toolContext(x), def.name);
  parseActionInput(def, args);
  return done({ status: "simulated", simulated: true, action: def.name, arguments: args });
}

export async function resumeWrite({ client, identity, wait, now }: Pick<NodeExecution, "client" | "identity" | "now"> & { wait: { kind: string; refId: string | null } }): Promise<NodeResult> {
  const load = () => (wait.kind === DRAFT_WAIT && wait.refId ? client.aiActionDraft.findUnique({ where: { id: wait.refId } }) : null);
  const draft = await load();
  if (!draft) throw new NodeError("node_failed", "待拍板的卡片已不存在，动作没有执行");
  const open = draft.status === "PENDING" || draft.status === "FAILED";
  if (!open || now().getTime() - draft.createdAt.getTime() < DRAFT_TIMEOUT_MS) return afterDecision(draft, now());
  try {
    await cancelDraft(client, draft.id, identity.userId);
  } catch (e) {
    if (!(e instanceof DraftError)) throw e;
    // 本人刚好在这时处理了
    return afterDecision((await load()) ?? draft, now());
  }
  return notApproved(draft.id, "timeout");
}

const waitFor = (draftId: string, now: Date): NodeResult => ({ status: "waiting", kind: DRAFT_WAIT, refId: draftId, resumeAt: new Date(now.getTime() + DRAFT_POLL_MS) });
const notApproved = (draftId: string, reason: "cancelled" | "timeout") => rejected({ status: "cancelled", reason, draftId });

/** 执行失败的卡片（如确认时已失去权限）可以修正后再次确认，与未处理的一样继续等 */
function afterDecision(draft: AiActionDraft, now: Date): NodeResult {
  if (draft.status === "PENDING" || draft.status === "FAILED") return waitFor(draft.id, now);
  if (draft.status === "CANCELLED") return notApproved(draft.id, "cancelled");
  const result = draft.result ? (JSON.parse(draft.result) as ActionResult) : null;
  if (!result) {
    // 协同类动作先标为已确认再执行
    if (now.getTime() - (draft.decidedAt?.getTime() ?? 0) < DRAFT_STUCK_MS) return waitFor(draft.id, now);
    throw new NodeError("outcome_unknown", "结果不明：动作已确认，但没有得到执行结果，请核对后再处理");
  }
  const { title, href, summary, fields, data } = result;
  return done({ status: draft.status === "UNDONE" ? "undone" : "executed", risk: draft.riskLevel, draftId: draft.id, title, href, ...(summary ? { summary } : {}), ...(fields ? { fields } : {}), ...(data ? { data } : {}) });
}
