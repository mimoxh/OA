/**
 * MCP 工具节点。发布审批通过即授权，已发布版本运行时直接调用；试运行真实调用只读工具，写入工具只模拟，不连接对方。
 * 读写以管理员确认的标注为准，发布时固定一份；两者不一致时按写入对待。
 * 调用的定义以发布时固定的为准：登记的或对方现有的与它不一致就失败，不改用新参数。
 */
import { WorkflowMcpError } from "../../connect/mcp-client";
import { checkMcpArgs, invokeMcpTool, usableMcpTool } from "../../connect/mcp-servers";
import type { WorkflowDependency } from "../../publish-shared";
import type { EffectContext, NodeAdapters, NodeEffect, NodeExecution, NodeProblem } from "../engine";
import { NodeError, done, evaluateArgs } from "./value";

type McpDependency = Extract<WorkflowDependency, { kind: "mcp" }>;
type McpExecution = Parameters<NonNullable<NodeAdapters["mcp"]>["execute"]>[0];

async function findPinned({ client, run }: EffectContext, { serverId, toolName }: McpExecution["node"]["config"]): Promise<McpDependency | null> {
  const version = run.versionId === null ? null : await client.workflowVersion.findUnique({ where: { id: run.versionId }, select: { dependenciesJson: true } });
  const pinned = (JSON.parse(version?.dependenciesJson ?? "[]") as WorkflowDependency[]).find((d) => d.kind === "mcp" && d.serverId === serverId && d.toolName === toolName);
  return pinned?.kind === "mcp" ? pinned : null;
}

/** 只有登记与快照都是只读才算只读；没登记、没确认、没有快照或定义变了都按写入 */
async function effectOf(node: McpExecution["node"], x: EffectContext): Promise<NodeEffect> {
  const { serverId, toolName } = node.config;
  const tool = await x.client.workflowMcpTool.findUnique({ where: { serverId_name: { serverId, name: toolName } }, select: { effect: true, schemaHash: true } });
  if (tool?.effect !== "READ") return "write";
  if (x.run.mode === "TRIAL") return "read";
  const pinned = await findPinned(x, node.config);
  return pinned?.effect === "read" && pinned.schemaHash === tool.schemaHash ? "read" : "write";
}

async function toolOf({ client, node, input }: Pick<NodeExecution<McpExecution["node"]>, "client" | "node" | "input">, pinned?: McpDependency) {
  const usable = await usableMcpTool(client, node.config.serverId, node.config.toolName, pinned);
  if ("problem" in usable) throw new NodeError("node_failed", usable.problem);
  // 审批单只列了有副作用的工具，当时按只读批准的不能变成写入
  if (pinned?.effect === "read" && usable.dependency.effect === "write") throw new NodeError("node_failed", `MCP 工具「${node.config.toolName}」已改标为写入，请重新发布并通过审批`);
  const problem = checkMcpArgs(usable.tool, input as Record<string, unknown>);
  if (problem) throw new NodeError("node_failed", `MCP 工具「${node.config.toolName}」${problem}`);
  // 按写入送审的，之后改标只读也仍按写入
  return pinned?.effect === "write" ? { ...usable, dependency: pinned } : usable;
}

/** 参数名与登记的定义是否对得上；取值运行时才有 */
export function mcpArgsProblem({ config }: McpExecution["node"], tool: Parameters<typeof checkMcpArgs>[0]): NodeProblem | null {
  const message = checkMcpArgs(tool, Object.fromEntries(config.args.map((a) => [a.key, null])));
  return message ? { field: "config.args", message } : null;
}

/** 字段与真实调用相同，后面的步骤可以照常引用 */
const simulated = ({ server, tool }: Awaited<ReturnType<typeof toolOf>>, args: unknown) => done({ text: `试运行没有调用 ${server.name} 的 ${tool.name}`, structured: null, truncated: false, simulated: true, arguments: args });

export const mcpNode: NodeAdapters["mcp"] = {
  effect: effectOf,
  validate: () => null,
  resolveInput: (node, scope) => evaluateArgs(node.config.args, scope),
  async execute(x) {
    const trial = x.run.mode === "TRIAL";
    const pinned = trial ? null : await findPinned(x, x.node.config);
    if (!trial && !pinned) throw new NodeError("node_failed", "只有发布并通过审批的版本才能调用 MCP 工具");
    const usable = await toolOf(x, pinned ?? undefined);
    // 判断过只读之后，管理员可能刚改成写入
    if (trial && usable.dependency.effect === "write") return simulated(usable, x.input);
    try {
      return done({ ...(await invokeMcpTool(x.client, usable, x.input as Record<string, unknown>, { signal: x.signal, now: x.now })), simulated: false });
    } catch (e) {
      if (!(e instanceof WorkflowMcpError)) throw e;
      throw e.outcomeUnknown ? new NodeError("outcome_unknown", `结果不明：${e.message}。对方可能已经执行，请核对后再处理`) : new NodeError("node_failed", e.message);
    }
  },
  dryRun: async (x) => simulated(await toolOf(x), x.input),
};
