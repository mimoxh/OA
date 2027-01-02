import "server-only";
import { decryptApiKey } from "@/lib/ai/secret";
import type { DbClient } from "@/lib/db";
import type { WorkflowNode } from "../../core/types";
import { WorkflowDefinitionError } from "../definitions";
import { loadDraft } from "./draft";
import { HIDDEN, redact } from "./redact";

export type WorkflowNodeView = {
  workflowId: string;
  draftRevision: number;
  /** 坐标与尺寸不返回 */
  node: Pick<WorkflowNode, "id" | "type" | "name" | "parentId" | "onBranchFailure" | "config">;
  /** 编号用于补丁的 remove_edge */
  incoming: { id: string; source: string; sourceHandle?: string }[];
  outgoing: { id: string; target: string; sourceHandle?: string }[];
  /** 有内容被遮住。含遮住内容的字段不能原样写回 */
  hidden: boolean;
};

/** 太短的不逐字替换，否则会把正常内容换得面目全非 */
const MIN_KNOWN = 4;

/** 节点引用的连接、MCP Server、外部数据库或模型服务的地址、账号与密钥：有人可能把它们抄进了配置 */
async function referencedSecrets(client: DbClient, node: WorkflowNode): Promise<string[]> {
  const found: { url: string; username?: string | null; cipher: string | null }[] = [];
  if (node.type === "http" && node.config.connectionId) {
    const c = await client.workflowConnection.findUnique({ where: { id: node.config.connectionId }, select: { baseUrl: true, secretEncrypted: true } });
    if (c) found.push({ url: c.baseUrl, cipher: c.secretEncrypted });
  } else if (node.type === "mcp" && node.config.serverId) {
    const s = await client.workflowMcpServer.findUnique({ where: { id: node.config.serverId }, select: { url: true, secretEncrypted: true } });
    if (s) found.push({ url: s.url, cipher: s.secretEncrypted });
  } else if (node.type === "sql" && node.config.source === "external" && node.config.databaseId) {
    const d = await client.workflowDatabase.findUnique({ where: { id: node.config.databaseId }, select: { kind: true, host: true, database: true, username: true, secretEncrypted: true } });
    // SQLite 没有主机，地址就是文件路径；其他数据库的库名不算
    if (d) found.push({ url: (d.kind === "sqlite" ? d.database : d.host) ?? "", username: d.username, cipher: d.secretEncrypted });
  } else if (node.type === "ai") {
    const { agentId, providerId } = node.config;
    const providers = await client.aiProvider.findMany({ where: { OR: [{ id: providerId ?? "" }, { agents: { some: { id: agentId ?? "" } } }] }, select: { baseUrl: true, apiKeyEncrypted: true } });
    found.push(...providers.map((p) => ({ url: p.baseUrl, cipher: p.apiKeyEncrypted })));
  }
  const secretOf = (cipher: string | null) => {
    try {
      return decryptApiKey(cipher);
    } catch {
      // AUTH_SECRET 换过，解不开
      return null;
    }
  };
  // 长的先换，免得短的把它拆开
  return found.flatMap(({ url, username, cipher }) => [url, username, secretOf(cipher)]).filter((s): s is string => !!s && s.length >= MIN_KNOWN).sort((a, b) => b.length - a.length);
}

/** 草稿里一个节点的完整配置与两侧连线，凭据遮住 */
export async function getWorkflowNode(client: DbClient, userId: string, workflowId: string, nodeId: string): Promise<WorkflowNodeView> {
  const { draft, draftRevision } = await loadDraft(client, userId, workflowId);
  const found = draft.nodes.find((n) => n.id === nodeId);
  if (!found) throw new WorkflowDefinitionError("invalid_input", `节点「${nodeId}」不存在`);
  const { id, type, name, parentId, onBranchFailure, config } = found;
  const node = redact({ id, type, name, ...(parentId ? { parentId } : {}), ...(onBranchFailure ? { onBranchFailure } : {}), config }, await referencedSecrets(client, found));
  const exit = (handle: string | null | undefined) => (handle ? { sourceHandle: handle } : {});
  return {
    workflowId,
    draftRevision,
    node,
    incoming: draft.edges.filter((e) => e.target === id).map((e) => ({ id: e.id, source: e.source, ...exit(e.sourceHandle) })),
    outgoing: draft.edges.filter((e) => e.source === id).map((e) => ({ id: e.id, target: e.target, ...exit(e.sourceHandle) })),
    hidden: JSON.stringify(node).includes(HIDDEN),
  };
}
