/**
 * OA 写动作，动作节点与 Skill 共用。一律经网关（ai/actions/gateway.ts）判级、授权与防重复：
 *
 * - 回执与待拍板卡发到运行身份与助手的私聊。无人值守时只有标了 unattendedL1 的 L1 自动执行，其余、超限与熔断都等本人拍板。
 * - 等待时节点转为 WAITING，让出并发名额，定时查草稿状态。确认后继续；取消或满 7 天走「未通过」出口。
 * - 一次节点执行（nodeRunId）最多产生一条草稿：重复调用拿到原来的结果，人工确认重试时是新的节点执行。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import { isAiActionName } from "@/lib/ai/actions/catalog";
import { runActionCall } from "@/lib/ai/actions/gateway";
import { actionDef, parseActionInput } from "@/lib/ai/actions/registry";
import type { ActionResult } from "@/lib/ai/actions/types";
import { DraftError, cancelDraft } from "@/lib/ai/drafts";
import { ensureDirectChat } from "@/lib/ai/hermes-chat";
import type { AiToolChat } from "@/lib/ai/tools/context";
import { loadAiViewer, visibleAiAgentWhere } from "@/lib/ai/visibility";
import type { DbClient } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { notify } from "@/lib/services/notify";
import type { WorkflowNode } from "../../core/types";
import type { NodeExecution, NodeResult } from "../engine";
import { assertAvailable, toolContext } from "./oa-read";
import { NodeError, done, rejected } from "./value";

export type ActionExecution = NodeExecution<Extract<WorkflowNode, { type: "action" }>>;

/** 等待拍板的 waitKind，refId 为 AiActionDraft.id */
export const DRAFT_WAIT = "ai_draft";
/** 这么久没拍板就按取消处理 */
export const DRAFT_TIMEOUT_MS = 7 * 86_400_000;
const DRAFT_POLL_MS = 60_000;
/** 确认后这么久还没有结果，视为执行中断 */
const DRAFT_STUCK_MS = 10 * 60_000;

function writeAction(x: ActionExecution) {
  const { actionKey: name } = x.node.config;
  const def = isAiActionName(name) ? actionDef(name) : undefined;
  if (!def) throw new NodeError("node_not_available", `动作「${name}」不存在或不可用`);
  return def;
}

export async function executeWrite(x: ActionExecution): Promise<NodeResult> {
  const def = writeAction(x);
  const ctx = await toolContext(x);
  const { agentId, chat } = await cardChat(x);
  Object.assign(ctx, { agentId, chat });
  assertAvailable(ctx, def.name);
  const result = (await runActionCall(ctx, def.name, x.input as Record<string, unknown>)) as Record<string, unknown>;
  if (result.status === "pending_confirmation") {
    const draftId = String(result.draftId);
    if (!result.replayed) await remind(x, String(result.title ?? ""), chat);
    return waitFor(draftId, x.now());
  }
  if (result.status === "cancelled") return notApproved(String(result.draftId), "cancelled");
  // note 是写给模型看的
  return done(Object.fromEntries(Object.entries(result).filter(([key]) => key !== "note" && key !== "replayed")));
}

/** 试运行：检查权限与参数，不执行也不发卡片 */
export async function simulateWrite(x: ActionExecution): Promise<NodeResult> {
  const def = writeAction(x);
  const args = x.input as Record<string, unknown>;
  // 动作只看有没有会话，不会用到它；试运行不为此新建私聊
  assertAvailable({ ...(await toolContext(x)), chat: { conversationId: "", botUserId: "", replyToId: null, threadRootId: null } }, def.name);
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

/** 可以发回执与待拍板卡的助手：userId 此刻能用、最早创建的 */
export async function findCardAgent(client: DbClient, userId: string): Promise<{ id: string; botUserId: string } | null> {
  const viewer = await loadAiViewer(client, userId);
  if (!viewer) return null;
  return client.aiAgent.findFirst({ where: { AND: [visibleAiAgentWhere(viewer), { botUser: { is: { active: true } } }] }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, botUserId: true } });
}

async function cardChat({ client, identity }: ActionExecution): Promise<{ agentId: string; chat: AiToolChat }> {
  const agent = await findCardAgent(client, identity.userId);
  if (!agent) throw new NodeError("node_failed", "运行身份没有可用的 AI 助手，无法发送回执与待拍板卡片");
  const { conversationId } = await client.$transaction((tx) => ensureDirectChat(tx, identity.userId, agent.botUserId));
  return { agentId: agent.id, chat: { conversationId, botUserId: agent.botUserId, replyToId: null, threadRootId: null } };
}

/** 卡片本身是静默消息，没人在场时要另外提醒。提醒失败不影响等待 */
async function remind({ client, identity, run }: ActionExecution, title: string, chat: AiToolChat): Promise<void> {
  try {
    const { flush } = await withRealtimeBuffer(() =>
      notify(client, { userIds: [identity.userId], type: "system", title: `AI 工作流「${run.workflowName}」有操作待你拍板`, body: `${title}。7 天内没有处理会按取消继续。`, link: `/messages/${chat.conversationId}` }),
    );
    await flush();
  } catch (e) {
    console.error("[workflow] 提醒拍板失败", run.id, e instanceof Error ? e.message : e);
  }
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
