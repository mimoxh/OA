/** 编辑器里各类节点的可选项（不依赖 next/*）。只含已启用的，不带凭据；能否使用在送审与运行时再按运行身份判断 */
import "server-only";
import { allowed } from "@/lib/ai/actions/domains/common";
import { visibleDocWhere } from "@/lib/ai/actions/domains/docs";
import { canView as canViewProjects, projectLabel } from "@/lib/ai/actions/domains/pms";
import { loadToolContext, type AiToolContext } from "@/lib/ai/tools/context";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import type { DbClient } from "@/lib/db";
import { PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import { hasPermission } from "@/lib/permissions";
import { parseFormSchema } from "@/lib/services/approval";
import { methodsOf } from "../connect/connections";
import { DATABASE_KINDS } from "../connect/databases-shared";
import { mcpParamFields, paramsOf } from "../connect/mcp-servers";
import { resolveSkillRevision } from "../connect/skills";
import type { ValidationIssue, WorkflowDefinition } from "../core/types";
import type { EditorOptions, SubflowOption } from "../definitions-shared";
import { nodeTitle } from "../editor/node-catalog";
import { approvalParamFields, isOpaqueId, refValues, type ParamField, type RefEntity, type RefOption } from "../editor/param-fields";
import { OA_TABLES } from "../sql/oa-tables";
import { assertWorkflowAccess, assertWorkflowPermission, canOnWorkflow, workflowScopeWhere, type WorkflowActor } from "./access";
import { startFieldsOf } from "./definitions";
import { listWorkflowAgents, workflowActionOptions } from "./nodes";
import { findApprovalFlow } from "./nodes/approval";
import { listWorkflowProviders } from "./model-providers";

const byName = [{ name: "asc" }, { id: "asc" }] as { name?: "asc"; id?: "asc" }[];

export async function loadEditorOptions(client: DbClient, userId: string): Promise<EditorOptions> {
  const actor = await assertWorkflowPermission(client, userId, "workflow:view");
  const canUseSql = hasPermission(actor.permissions, "workflow:manage");
  const [databases, subflows, agents, providers, connections, tools, skills, flows] = await Promise.all([
    canUseSql ? client.workflowDatabase.findMany({ where: { enabled: true }, orderBy: byName, select: { id: true, name: true, kind: true, accessMode: true } }) : [],
    listSubflowOptions(client, actor),
    listWorkflowAgents(client, userId),
    listWorkflowProviders(client, userId),
    client.workflowConnection.findMany({ where: { enabled: true }, orderBy: byName }),
    client.workflowMcpTool.findMany({ where: { enabled: true, missingAt: null, server: { enabled: true } }, include: { server: { select: { name: true } } }, orderBy: [{ server: { name: "asc" } }, { name: "asc" }] }),
    client.workflowSkill.findMany({ where: { enabled: true }, orderBy: byName, select: { id: true, description: true } }),
    client.approvalFlow.findMany({ where: { enabled: true, system: false }, orderBy: byName, select: { key: true, name: true, formSchema: true } }),
  ]);
  const resolved = await Promise.all(skills.map(async (s) => ({ ...s, skill: await resolveSkillRevision(client, s.id) })));
  return {
    canUseSql,
    databases: databases.flatMap((d) => {
      const kind = DATABASE_KINDS.find((k) => k === d.kind);
      return kind ? [{ id: d.id, name: d.name, kind, accessMode: d.accessMode === "READ_WRITE" ? "READ_WRITE" : "READ_ONLY" }] : [];
    }),
    oaTables: canUseSql ? Object.entries(OA_TABLES).map(([name, { label, columns }]) => ({ name, label, columns })) : [],
    subflows,
    agents,
    providers,
    actions: workflowActionOptions(),
    connections: connections.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, methods: methodsOf(c) })),
    tools: tools.map((t) => ({ serverId: t.serverId, serverName: t.server.name, name: t.name, effect: t.effect === "READ" ? "READ" : "WRITE", params: paramsOf(t.inputSchemaJson), fields: mcpParamFields(t.inputSchemaJson) })),
    skills: resolved.flatMap(({ id, description, skill }) => ("problem" in skill ? [] : [{ id, name: skill.name, revision: skill.revision, description, kind: skill.content.kind, params: skill.content.params }])),
    approvalFlows: flows.map((f) => ({ key: f.key, name: f.name, fields: parseFormSchema(f.formSchema).map(({ name, label, type, required, options }) => ({ name, label, type, required: !!required, ...(options ? { options } : {}) })) })),
  };
}

/** 本人能运行的已发布流程。能否当作某个流程的子流程（防环、层数），保存与送审时再判断 */
async function listSubflowOptions(client: DbClient, actor: WorkflowActor): Promise<SubflowOption[]> {
  const rows = await client.workflow.findMany({
    where: { AND: [workflowScopeWhere(actor, "content"), { archivedAt: null, enabled: true, publishedVersionId: { not: null } }] },
    orderBy: byName,
    select: { id: true, name: true, publishedVersionId: true, ownerId: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } },
  });
  const usable = rows.filter((w) => canOnWorkflow(actor, w, "run"));
  const versions = await client.workflowVersion.findMany({ where: { id: { in: usable.map((w) => w.publishedVersionId!) }, status: "APPROVED" }, select: { workflowId: true, version: true, definitionJson: true } });
  return usable.flatMap(({ id, name }) => {
    const version = versions.find((v) => v.workflowId === id);
    const fields = version && startFieldsOf(version.definitionJson);
    return fields ? [{ id, name, version: version.version, fields: fields.map((f) => ({ key: f.key, label: f.label?.trim() || null, type: f.type, required: f.required })) }] : [];
  });
}

// ───────────── 人员、项目、文档 ─────────────

export const PARAM_OPTIONS_PAGE = 20;

/** q：按名称搜索；ids：按编号；refs：按动作认的写法（编号、姓名、项目编号等） */
type Filter = { q: string } | { ids: string[] } | { refs: string[] };
type Page = { skip?: number; take?: number };

/** 某人此刻能看到的对象，与动作执行时用同样的可见范围。没有权限或应用停用时一个也没有 */
async function findRefs(ctx: AiToolContext, entity: RefEntity, filter: Filter, page: Page = {}): Promise<RefOption[]> {
  const { client, user } = ctx;
  const byId = "ids" in filter ? { id: { in: filter.ids } } : null;
  switch (entity) {
    case "user": {
      const match = byId ?? ("refs" in filter ? { OR: [{ id: { in: filter.refs } }, { email: { in: filter.refs } }, { name: { in: filter.refs } }] } : { name: { contains: "q" in filter ? filter.q : "" } });
      const rows = await client.user.findMany({ where: { AND: [{ active: true, isBot: false }, match] }, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true, avatarColor: true, department: { select: { name: true } } }, ...page });
      return rows.map(({ department, ...u }) => ({ ...u, detail: department?.name ?? null }));
    }
    case "project": {
      if (!canViewProjects(ctx)) return [];
      const q = "q" in filter ? filter.q : "";
      const match = byId ?? ("refs" in filter ? { OR: [{ id: { in: filter.refs } }, { code: { in: filter.refs } }, { name: { in: filter.refs } }] } : { OR: [{ name: { contains: q } }, { code: { contains: q } }] });
      const rows = await client.project.findMany({ where: { AND: [await projectScopeWhere(client, user), match] }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], select: { id: true, code: true, name: true, ownerId: true }, ...page });
      return rows.map((p) => ({ id: p.id, name: projectLabel(p), detail: p.code }));
    }
    case "document": {
      if (!allowed(ctx, "docs:view", "docs")) return [];
      const match = byId ?? ("refs" in filter ? { id: { in: filter.refs } } : { title: { contains: "q" in filter ? filter.q : "" } });
      const rows = await client.document.findMany({ where: { AND: [visibleDocWhere(ctx), match] }, orderBy: [{ updatedAt: "desc" }, { id: "asc" }], select: { id: true, title: true, space: { select: { name: true, ownerId: true } } }, ...page });
      return rows.map((d) => ({ id: d.id, name: d.title || "无标题", detail: d.space.ownerId ? PERSONAL_SPACE_NAME : d.space.name }));
    }
  }
}

/** 参数选择器的选项，按本人的权限与数据范围过滤。page 从 0 起 */
export async function listParamOptions(client: DbClient, userId: string, workflowId: string, { entity, q, page }: { entity: RefEntity; q: string; page: number }): Promise<{ items: RefOption[]; hasMore: boolean }> {
  await assertWorkflowAccess(client, userId, workflowId, "edit");
  const ctx = await loadToolContext(client, userId);
  const found = ctx ? await findRefs(ctx, entity, { q: q.trim() }, { skip: page * PARAM_OPTIONS_PAGE, take: PARAM_OPTIONS_PAGE + 1 }) : [];
  return { items: found.slice(0, PARAM_OPTIONS_PAGE), hasMore: found.length > PARAM_OPTIONS_PAGE };
}

/** 已选编号的名称。删除的、停用的与本人无权看的都不返回，也不说明是哪一种 */
export async function describeParamOptions(client: DbClient, userId: string, workflowId: string, { entity, ids }: { entity: RefEntity; ids: string[] }): Promise<RefOption[]> {
  await assertWorkflowAccess(client, userId, workflowId, "view");
  const ctx = await loadToolContext(client, userId);
  return ctx && ids.length ? findRefs(ctx, entity, { ids }) : [];
}

/**
 * 参数里写死的对象，运行身份 userId 此刻找不到或无权访问的；编辑者选得到，运行身份不一定。
 * 只查系统生成的编号：手写的姓名与项目编号由动作在运行时匹配，变量的值这时还不知道。
 */
export async function unreachableParamIssues(client: DbClient, userId: string, definition: WorkflowDefinition): Promise<ValidationIssue[]> {
  const used: { nodeId: string; title: string; field: string; label: string; entity: RefEntity; approval: boolean; ids: string[] }[] = [];
  const actions = new Map(workflowActionOptions().map((a) => [a.key, a.fields]));
  for (const node of definition.nodes) {
    if (node.type !== "action" && node.type !== "approval") continue;
    const fields: ParamField[] = (node.type === "action" ? actions.get(node.config.actionKey) : approvalParamFields(((await findApprovalFlow(client, node.config.flowKey))?.fields ?? []).map((f) => ({ ...f, required: !!f.required })))) ?? [];
    node.config.args.forEach((arg, i) => {
      const field = fields.find((f) => f.key === arg.key);
      if (field?.control.kind !== "ref") return;
      const ids = refValues(field.control, arg.value).filter(isOpaqueId);
      if (ids.length) used.push({ nodeId: node.id, title: nodeTitle(node), field: `config.args.${i}.value`, label: field.label ?? field.key, entity: field.control.entity, approval: node.type === "approval", ids });
    });
  }
  if (!used.length) return [];
  const ctx = await loadToolContext(client, userId);
  const issues: ValidationIssue[] = [];
  for (const { nodeId, title, field, label, entity, approval, ids } of used) {
    // 审批表单的成员只要求账号在用，可以是机器人
    const count = approval ? await client.user.count({ where: { id: { in: ids }, active: true } }) : ctx ? await reachable(ctx, entity, ids) : 0;
    if (count < new Set(ids).size) issues.push({ code: "node_not_available", nodeId, field, message: `「${title}」的参数「${label}」选择的对象不存在，或运行身份无权访问` });
  }
  return issues;
}

/** ids 里能找到几个。项目编号、姓名也可能长得像系统编号，按动作认的写法查 */
async function reachable(ctx: AiToolContext, entity: RefEntity, ids: string[]): Promise<number> {
  const found = await Promise.all([...new Set(ids)].map((id) => findRefs(ctx, entity, { refs: [id] }, { take: 1 })));
  return found.filter((x) => x.length).length;
}
