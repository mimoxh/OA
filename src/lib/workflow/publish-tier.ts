/**
 * 一次发布或回滚要不要审批（纯函数，不查数据库，前后端与测试共用）。
 *
 * 判断按顺序，命中即停：回滚例外 → 红线 → 涉及他人 → 免审。界面要说清原因，所以红线与涉及他人的命中项全部列出。
 * 用允许清单：不认识的节点与动作一律必审，新增节点类型时不会漏掉。
 */
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeType } from "./core/types";
import { nodeTitle } from "./editor/node-catalog";

export type TierReason = { rule: "red" | "shared"; nodeId?: string; nodeName: string; text: string };
export type PublishMode = "review" | "exempt" | "rollback";
export type PublishTier = { mode: PublishMode; reasons: TierReason[] };

export type FlowFacts = {
  ownerId: string;
  /** 所有者以外的成员，查看者也算 */
  memberNames: readonly string[];
  definition: WorkflowDefinition;
  /** 子流程的 Workflow.id → 本次锁定的版本；找不到、认不出、互相引用或嵌套过深的为 null */
  subflows: ReadonlyMap<string, FlowFacts | null>;
};

export type RollbackFacts = {
  /** 来源版本（或同流程里内容、能力、运行身份都相同的版本）的审批单有人点过同意 */
  humanApproved: boolean;
  sameContent: boolean;
  sameCapabilities: boolean;
  runAsUserId: string;
};

/** 只在流程内部计算，或没有工具的模型调用。subflow 与 action 另外判断 */
const SAFE_NODES: ReadonlySet<WorkflowNodeType> = new Set<WorkflowNodeType>(["start", "end", "condition", "transform", "loop", "delay", "ai", "js"]);

const RED_TEXT: Partial<Record<WorkflowNodeType, string>> = {
  http: "会访问外部接口，GET 也会把数据带出去",
  mcp: "会调用外部 MCP 工具，只读的也会把数据带出去",
  sql: "会直接执行 SQL，只读的也一样",
  skill: "封装了别的调用，需要审批人核对",
  approval: "会自动发起审批单",
};

/** 每次发送都要本人在卡片上确认，免审不会让它自动发出 */
const MESSAGE_ACTION = "im_send_message";

/** 节点是红线时返回原因 */
function redText(node: WorkflowNode): string | null {
  if (SAFE_NODES.has(node.type)) return null;
  if (node.type !== "action") return RED_TEXT[node.type] ?? "是不认识的步骤";
  const { actionKey } = node.config;
  const meta = aiActionMeta(actionKey);
  if (meta?.access === "read" || actionKey === MESSAGE_ACTION) return null;
  return meta ? `会执行写动作「${meta.label}」` : "使用了不认识的动作";
}

function collect(flow: FlowFacts, actorId: string, at: { nodeId: string; nodeName: string } | null): TierReason[] {
  const locate = (node: WorkflowNode) => ({ nodeId: at ? `${at.nodeId}/${node.id}` : node.id, nodeName: at ? `${at.nodeName} › ${nodeTitle(node)}` : nodeTitle(node) });
  const reasons = flow.definition.nodes.flatMap((node): TierReason[] => {
    const here = locate(node);
    if (node.type !== "subflow") {
      const text = redText(node);
      return text ? [{ rule: "red", ...here, text }] : [];
    }
    const child = flow.subflows.get(node.config.workflowId ?? "");
    return child ? collect(child, actorId, here) : [{ rule: "red", ...here, text: "子流程的内容无法核对" }];
  });
  const where = at ?? { nodeName: "流程成员" };
  const whose = at ? "子流程" : "流程";
  if (flow.ownerId !== actorId) reasons.push({ rule: "shared", ...where, text: `${whose}的所有者不是你` });
  if (flow.memberNames.length) {
    const shown = flow.memberNames.slice(0, 3).join("、");
    reasons.push({ rule: "shared", ...where, text: `${whose}还有其他成员：${shown}${flow.memberNames.length > 3 ? ` 等 ${flow.memberNames.length} 人` : ""}` });
  }
  return reasons;
}

export function publishTier(flow: FlowFacts, actorId: string, rollback?: RollbackFacts): PublishTier {
  if (rollback?.humanApproved && rollback.sameContent && rollback.sameCapabilities && rollback.runAsUserId === actorId) return { mode: "rollback", reasons: [] };
  const reasons = collect(flow, actorId, null);
  return { mode: reasons.length ? "review" : "exempt", reasons };
}

export const tierReasonLine = (r: TierReason) => `${r.nodeName}：${r.text}`;

/** 免审与回滚例外的依据，写进审计，也显示在发布弹窗里 */
export const TIER_BASIS: Record<Exclude<PublishMode, "review">, string> = {
  exempt: "只有你自己使用，也没有需要审批的步骤",
  rollback: "这份内容经真人审批通过，内容、能力与运行身份都没有变",
};
