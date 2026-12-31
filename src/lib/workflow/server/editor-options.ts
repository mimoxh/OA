/** 编辑器里各类节点的可选项（不依赖 next/*）。只含已启用的，不带凭据；能否使用在送审与运行时再按运行身份判断 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { parseFormSchema } from "@/lib/services/approval";
import { methodsOf } from "../connect/connections";
import { paramsOf } from "../connect/mcp-servers";
import { resolveSkillRevision } from "../connect/skills";
import type { EditorOptions } from "../definitions-shared";
import { assertWorkflowPermission } from "./access";
import { listWorkflowAgents, workflowActionOptions } from "./nodes";

const byName = [{ name: "asc" }, { id: "asc" }] as { name?: "asc"; id?: "asc" }[];

export async function loadEditorOptions(client: DbClient, userId: string): Promise<EditorOptions> {
  await assertWorkflowPermission(client, userId, "workflow:view");
  const [agents, connections, tools, skills, flows] = await Promise.all([
    listWorkflowAgents(client, userId),
    client.workflowConnection.findMany({ where: { enabled: true }, orderBy: byName }),
    client.workflowMcpTool.findMany({ where: { enabled: true, missingAt: null, server: { enabled: true } }, include: { server: { select: { name: true } } }, orderBy: [{ server: { name: "asc" } }, { name: "asc" }] }),
    client.workflowSkill.findMany({ where: { enabled: true }, orderBy: byName, select: { id: true, description: true } }),
    client.approvalFlow.findMany({ where: { enabled: true, system: false }, orderBy: byName, select: { key: true, name: true, formSchema: true } }),
  ]);
  const resolved = await Promise.all(skills.map(async (s) => ({ ...s, skill: await resolveSkillRevision(client, s.id) })));
  return {
    agents,
    actions: workflowActionOptions(),
    connections: connections.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, methods: methodsOf(c) })),
    tools: tools.map((t) => ({ serverId: t.serverId, serverName: t.server.name, name: t.name, effect: t.effect === "READ" ? "READ" : "WRITE", params: paramsOf(t.inputSchemaJson) })),
    skills: resolved.flatMap(({ id, description, skill }) => ("problem" in skill ? [] : [{ id, name: skill.name, revision: skill.revision, description, kind: skill.content.kind, params: skill.content.params }])),
    approvalFlows: flows.map((f) => ({ key: f.key, name: f.name, fields: parseFormSchema(f.formSchema).map(({ name, label, type, required, options }) => ({ name, label, type, required: !!required, ...(options ? { options } : {}) })) })),
  };
}
