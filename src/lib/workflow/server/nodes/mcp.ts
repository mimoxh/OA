/**
 * MCP 工具节点。发布审批通过即授权，已发布版本运行时直接调用；试运行只模拟，不连接对方。
 * 调用的定义以发布时固定的为准：登记的或对方现有的与它不一致就失败，不改用新参数。
 */
import { WorkflowMcpError } from "../../connect/mcp-client";
import { checkMcpArgs, invokeMcpTool, usableMcpTool } from "../../connect/mcp-servers";
import type { WorkflowDependency } from "../../publish-shared";
import type { NodeAdapters, NodeExecution, NodeProblem } from "../engine";
import { NodeError, done, evaluateArgs } from "./value";

type McpDependency = Extract<WorkflowDependency, { kind: "mcp" }>;
type McpExecution = Parameters<NonNullable<NodeAdapters["mcp"]>["execute"]>[0];

async function pinnedOf({ client, node, run }: McpExecution): Promise<McpDependency> {
  const { serverId, toolName } = node.config;
  const version = run.versionId === null ? null : await client.workflowVersion.findUnique({ where: { id: run.versionId }, select: { dependenciesJson: true } });
  const pinned = (JSON.parse(version?.dependenciesJson ?? "[]") as WorkflowDependency[]).find((d) => d.kind === "mcp" && d.serverId === serverId && d.toolName === toolName);
  if (pinned?.kind !== "mcp") throw new NodeError("node_failed", "只有发布并通过审批的版本才能调用 MCP 工具");
  return pinned;
}

async function toolOf({ client, node, input }: Pick<NodeExecution<McpExecution["node"]>, "client" | "node" | "input">, pinned?: McpDependency) {
  const usable = await usableMcpTool(client, node.config.serverId, node.config.toolName, pinned);
  if ("problem" in usable) throw new NodeError("node_failed", usable.problem);
  // 审批单只列了有副作用的工具，当时按只读批准的不能变成写入
  if (pinned?.effect === "read" && usable.dependency.effect === "write") throw new NodeError("node_failed", `MCP 工具「${node.config.toolName}」已改标为写入，请重新发布并通过审批`);
  const problem = checkMcpArgs(usable.tool, input as Record<string, unknown>);
  if (problem) throw new NodeError("node_failed", `MCP 工具「${node.config.toolName}」${problem}`);
  return usable;
}

/** 参数名与登记的定义是否对得上；取值运行时才有 */
export function mcpArgsProblem({ config }: McpExecution["node"], tool: Parameters<typeof checkMcpArgs>[0]): NodeProblem | null {
  const message = checkMcpArgs(tool, Object.fromEntries(config.args.map((a) => [a.key, null])));
  return message ? { field: "config.args", message } : null;
}

export const mcpNode: NodeAdapters["mcp"] = {
  // 读写标注在数据库里，这里拿不到，一律按写入：中断后不自动重做，试运行走 dryRun
  effect: () => "write",
  validate: () => null,
  resolveInput: (node, scope) => evaluateArgs(node.config.args, scope),
  async execute(x) {
    const usable = await toolOf(x, await pinnedOf(x));
    try {
      return done({ ...(await invokeMcpTool(x.client, usable, x.input as Record<string, unknown>, { signal: x.signal, now: x.now })), simulated: false });
    } catch (e) {
      if (!(e instanceof WorkflowMcpError)) throw e;
      throw e.outcomeUnknown ? new NodeError("outcome_unknown", `结果不明：${e.message}。对方可能已经执行，请核对后再处理`) : new NodeError("node_failed", e.message);
    }
  },
  /** 字段与真实调用相同，后面的步骤可以照常引用 */
  async dryRun(x) {
    const { server, tool } = await toolOf(x);
    return done({ text: `试运行没有调用 ${server.name} 的 ${tool.name}`, structured: null, truncated: false, simulated: true, arguments: x.input });
  },
};
