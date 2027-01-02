import "server-only";
import type { DbClient } from "@/lib/db";
import type { WorkflowEdge } from "../../core/types";
import type { WorkflowStatus } from "../../definitions-shared";
import { getWorkflow } from "../definitions";
import { listWorkflowTriggers } from "../triggers";
import { briefOf, type NodeBrief } from "./draft";
import { redactText } from "./redact";

/** JSON.stringify 之后的字符数上限 */
export const SUMMARY_MAX_CHARS = 12_000;
const NAME_CHARS = 80;
/** 放不下时名称依次缩短，0 为不写名称 */
const LABEL_CHARS = [60, 40, 24, 12, 0];

export type WorkflowSummary = {
  id: string;
  name: string;
  status: WorkflowStatus;
  owner: string;
  /** 改草稿时作为 baseRevision 传回 */
  draftRevision: number;
  publishedVersion: number | null;
  pendingVersion: number | null;
  triggers: { total: number; enabled: number };
  /** 草稿无法识别时为 false，节点与连线为空 */
  readable: boolean;
  /** 实际的数量；truncated 时下面没有列全 */
  total: { nodes: number; edges: number };
  truncated: boolean;
  /** 名称过长会截短，放不下时整个省略 */
  nodes: (Omit<NodeBrief, "label"> & { label?: string; parentId?: string })[];
  /** 「起点>终点」，有出口的写作「起点:出口>终点」。连线编号用 getWorkflowNode 查 */
  edges: string[];
};

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // 不把表情等占两位的字切成两半
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

const edgeText = (e: WorkflowEdge) => `${e.source}${e.sourceHandle ? `:${e.sourceHandle}` : ""}>${e.target}`;

/** 满足 fits 的最大的 n，fits 随 n 增大只会由真变假 */
function largest(max: number, fits: (n: number) => boolean): number {
  let [low, high] = [0, max];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * 流程的概况，给模型看全貌用。只取编号、类型、名称与连线；节点的配置里只取 OA 动作所属的模块（固定的几个值），所以不含提示词、代码、SQL 与凭据。
 * 不超过 SUMMARY_MAX_CHARS：先缩短名称，再少列连线，最后才少列节点，后两种会标 truncated。
 */
export async function summarizeWorkflow(client: DbClient, userId: string, workflowId: string): Promise<WorkflowSummary> {
  const w = await getWorkflow(client, userId, workflowId);
  const triggers = await listWorkflowTriggers(client, userId, workflowId);
  const nodes = (w.draft?.nodes ?? []).map((n) => ({ ...briefOf(n), ...(n.parentId ? { parentId: n.parentId } : {}) }));
  const edges = (w.draft?.edges ?? []).map(edgeText);
  const build = (labelChars: number, nodeCount = nodes.length, edgeCount = edges.length): WorkflowSummary => ({
    id: w.id,
    name: clip(redactText(w.name), NAME_CHARS),
    status: w.status,
    owner: clip(w.owner.name, NAME_CHARS),
    draftRevision: w.draftRevision,
    publishedVersion: w.publishedVersion,
    pendingVersion: w.pendingVersion?.version ?? null,
    triggers: { total: triggers.length, enabled: triggers.filter((t) => t.enabled).length },
    readable: w.draft !== null,
    total: { nodes: nodes.length, edges: edges.length },
    truncated: nodeCount < nodes.length || edgeCount < edges.length,
    nodes: nodes.slice(0, nodeCount).map(({ label, ...n }) => (labelChars ? { ...n, label: clip(label, labelChars) } : n)),
    edges: edges.slice(0, edgeCount),
  });
  const fits = (s: WorkflowSummary) => JSON.stringify(s).length <= SUMMARY_MAX_CHARS;
  for (const labelChars of LABEL_CHARS) {
    const whole = build(labelChars);
    if (fits(whole)) return whole;
  }
  const nodeCount = largest(nodes.length, (n) => fits(build(0, n, 0)));
  return build(0, nodeCount, largest(edges.length, (n) => fits(build(0, nodeCount, n))));
}
