/**
 * 声明式 Skill：把提示词、HTTP 请求、MCP 工具或 OA 动作配好参数，供多个流程复用（不依赖 next/*）。管理入口都要求 workflow:manage。
 *
 * - 内容只有声明式配置，出现脚本字段一律拒绝。保存时换算成对应的节点（toNode），用流程自己的规则检查，运行时也交给那个节点执行。
 * - 每次修改都新建一条修订，旧修订不再变化。流程送审时固定修订（server/publish.ts），草稿没有 pin 时固定当时最新的；
 *   之后的修改只提示可升级，一键升级（upgradeSkillInDrafts）只改草稿，已发布的要重新送审。
 * - 被草稿或任一版本引用的只能停用，不能删除；停用后使用它的流程步骤会失败。
 */
import "server-only";
import { z } from "zod";
import type { DbClient, Tx, db } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { ExpressionError, parseExpression, parseTemplate } from "../core/expression";
import type { Expr } from "../core/expression/ast";
import { MAX_NODE_PAYLOAD_BYTES } from "../core/limits";
import { SCHEMA_VERSION, fieldKey, parseDefinitionJson, typeDecl, utf8Bytes } from "../core/schema";
import type { WorkflowDefinition, WorkflowNode } from "../core/types";
import { validateDefinition } from "../core/validate";
import { pinSkill, pinnedRevision, skillNodesOf, skillPinProblem } from "../editor/skill-pin";
import { WorkflowAccessError, assertWorkflowAccess, assertWorkflowPermission, canOnWorkflow, workflowScopeWhere } from "../server/access";
import { listWorkflowAgents } from "../server/nodes/ai";
import { httpNode } from "../server/nodes/http";
import { workflowActionCatalog, workflowActionOptions } from "../server/nodes/oa-read";
import { WorkflowConnectionError, methodsOf } from "./connections";
import { CONNECTION_METHODS } from "./connections-shared";
import { checkMcpArgs, paramsOf, usableMcpTool } from "./mcp-servers";
import {
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME_MAX,
  type SkillContent,
  type SkillHistory,
  type SkillOptions,
  type SkillUpgradeResult,
  type SkillUsage,
  type WorkflowSkillInput,
  type WorkflowSkillView,
} from "./skills-shared";

export { checkSkillArgs } from "./skills-shared";

type RootClient = typeof db;

const invalid = (message: string) => new WorkflowConnectionError("invalid_input", message);
const notFound = () => new WorkflowConnectionError("not_found", "Skill 不存在或已删除");

// ───────────── 结构 ─────────────

/** 字段名、参数名、输出名都不能用 */
const SCRIPT_FIELD = /^(?:scripts?|code|command|cmd|exec|eval|shell)$/i;

function scriptField(value: unknown, depth = 0): string | null {
  if (typeof value !== "object" || value === null || depth > 20) return null;
  for (const [key, v] of Object.entries(value)) {
    if (SCRIPT_FIELD.test(key)) return key;
    const found = scriptField(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/** 先于其他检查执行，脚本字段在哪一层都给出同样的说明 */
const noScript = z.unknown().superRefine((value, ctx) => {
  const key = scriptField(value);
  if (key) ctx.addIssue({ code: "custom", message: `Skill 只支持声明式配置，不能包含脚本字段「${key}」` });
});

const key = fieldKey.refine((s) => !SCRIPT_FIELD.test(s), "Skill 不支持脚本，参数与字段不能命名为 script、code、command、exec 等");
const field = { key, label: z.string().max(200).optional(), type: typeDecl };
const args = z.array(z.strictObject({ key, value: z.string() })).max(100);
const base = { params: z.array(z.strictObject({ ...field, required: z.boolean() })).max(50, "参数最多 50 个") };
const id = z.string().max(200);
const noOutputs = z.array(z.never()).max(0);

const contentSchema = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({ ...base, kind: z.literal("prompt"), outputs: z.array(z.strictObject(field)).max(50, "输出字段最多 50 个"), config: z.strictObject({ agentId: id, modelId: z.string().max(200).optional(), system: z.string().optional(), prompt: z.string() }) }),
    z.strictObject({
      ...base,
      kind: z.literal("http"),
      outputs: noOutputs,
      config: z.strictObject({ connectionId: id, method: z.enum(CONNECTION_METHODS), url: z.string(), headers: z.array(z.strictObject({ key: id, value: z.string() })).max(50), body: z.string() }),
    }),
    z.strictObject({ ...base, kind: z.literal("mcp"), outputs: noOutputs, config: z.strictObject({ serverId: id, toolName: id, args }) }),
    z.strictObject({ ...base, kind: z.literal("oa_action"), outputs: noOutputs, config: z.strictObject({ actionKey: id, args }) }),
  ],
  { error: (i) => (i.code === "invalid_union" ? "Skill 类型不正确，只支持提示词、HTTP 请求、MCP 工具与 OA 动作" : undefined) },
);

const nameSchema = z.object({
  name: z.string().trim().min(1, "请填写名称").max(SKILL_NAME_MAX, `名称最多 ${SKILL_NAME_MAX} 个字`),
  description: z.string().trim().max(SKILL_DESCRIPTION_MAX, `说明最多 ${SKILL_DESCRIPTION_MAX} 个字`),
});

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = noScript.pipe(schema).safeParse(raw, {
    error: (i) => (i.code === "unrecognized_keys" ? `包含无法识别的字段：${i.keys.join("、")}` : i.code === "invalid_type" || i.code === "invalid_value" ? "缺少内容，或类型、取值不正确" : undefined),
  });
  if (r.success) return r.data as z.output<T>;
  throw invalid(r.error.issues[0].message);
}

function parseSkillInput(raw: WorkflowSkillInput): { name: string; description: string; content: SkillContent } {
  if (typeof raw !== "object" || raw === null) throw invalid("Skill 内容不正确");
  const { name, description, ...content } = raw;
  return { ...parse(nameSchema, { name, description }), content: parse(contentSchema, content) as SkillContent };
}

type RevisionRow = { inputSchemaJson: string; outputSchemaJson: string; configJson: string };

const columnsOf = (c: SkillContent) => ({ inputSchemaJson: JSON.stringify({ fields: c.params }), outputSchemaJson: JSON.stringify({ fields: c.outputs }), configJson: JSON.stringify(c.config) });

/** 读库时同样过一遍结构检查；无法识别为 null */
function contentOf(kind: string, r: RevisionRow): SkillContent | null {
  try {
    const fields = (json: string) => (JSON.parse(json) as { fields?: unknown }).fields ?? [];
    return parse(contentSchema, { kind, params: fields(r.inputSchemaJson), outputs: fields(r.outputSchemaJson), config: JSON.parse(r.configJson) }) as SkillContent;
  } catch {
    return null;
  }
}

// ───────────── 换算成节点 ─────────────

/** 参数在表达式里的来源节点；配置里写的 inputs.x 就是 nodes.inputs.x */
export const SKILL_INPUTS = "inputs";
export type SkillCallNode = Extract<WorkflowNode, { type: "ai" | "http" | "mcp" | "action" }>;

/** 封装的那个节点，表达式保持 inputs.x 的写法 */
export function toNode(c: SkillContent): SkillCallNode {
  const node = { id: "call", name: "", position: { x: 0, y: 0 } };
  switch (c.kind) {
    case "prompt":
      return { ...node, type: "ai", config: { ...c.config, output: c.outputs.length ? { mode: "fields", fields: c.outputs } : { mode: "text" } } };
    case "http":
      return { ...node, type: "http", config: c.config };
    case "mcp":
      return { ...node, type: "mcp", config: c.config };
    case "oa_action":
      return { ...node, type: "action", config: c.config };
  }
}

function inputPositions(e: Expr, out: number[] = []): number[] {
  switch (e.type) {
    case "literal":
      break;
    case "ident":
      if (e.name === SKILL_INPUTS) out.push(e.pos);
      break;
    case "member":
      inputPositions(e.object, out);
      break;
    case "index":
      inputPositions(e.object, out);
      inputPositions(e.index, out);
      break;
    case "call":
      for (const a of e.args) inputPositions(a, out);
      break;
    case "unary":
      inputPositions(e.arg, out);
      break;
    case "binary":
      inputPositions(e.left, out);
      inputPositions(e.right, out);
      break;
    case "ternary":
      for (const x of [e.test, e.then, e.else]) inputPositions(x, out);
  }
  return out;
}

/** 在每个 inputs 变量前补上 nodes.；语法不对的原样返回，由后面的检查报错 */
function qualify(source: string, positions: () => number[]): string {
  try {
    return positions()
      .sort((a, b) => b - a)
      .reduce((s, pos) => `${s.slice(0, pos)}nodes.${s.slice(pos)}`, source);
  } catch (e) {
    if (e instanceof ExpressionError) return source;
    throw e;
  }
}
const expression = (s: string) => qualify(s, () => inputPositions(parseExpression(s)));
const template = (s: string) => qualify(s, () => parseTemplate(s).flatMap((p) => (p.type === "expr" ? inputPositions(p.expr).map((pos) => pos + p.offset) : [])));

/** 可以执行的节点：表达式从 nodes.inputs 取参数 */
export function toCallNode(c: SkillContent): SkillCallNode {
  const node = toNode(c);
  switch (node.type) {
    case "ai":
      return { ...node, config: { ...node.config, ...(node.config.system === undefined ? {} : { system: template(node.config.system) }), prompt: template(node.config.prompt) } };
    case "http":
      return { ...node, config: { ...node.config, url: template(node.config.url), body: template(node.config.body), headers: node.config.headers.map((h) => ({ ...h, value: template(h.value) })) } };
    case "mcp":
      return { ...node, config: { ...node.config, args: node.config.args.map((a) => ({ ...a, value: expression(a.value) })) } };
    case "action":
      return { ...node, config: { ...node.config, args: node.config.args.map((a) => ({ ...a, value: expression(a.value) })) } };
  }
}

/** 按流程的规则检查内容（开始节点的输入就是 Skill 的参数），再检查绑定的能力此刻可用 */
async function assertUsable(tx: Tx, userId: string, c: SkillContent, current: SkillContent | null): Promise<void> {
  if (utf8Bytes(JSON.stringify(c)) > MAX_NODE_PAYLOAD_BYTES) throw invalid(`Skill 内容超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB`);
  const node = toCallNode(c);
  const at = { name: "", position: { x: 0, y: 0 } };
  const checked = validateDefinition(
    {
      schemaVersion: SCHEMA_VERSION,
      nodes: [{ ...at, id: SKILL_INPUTS, type: "start", config: { fields: c.params } }, node, { ...at, id: "end", type: "end", config: { outputs: [] } }],
      edges: [
        { id: "a", source: SKILL_INPUTS, target: node.id },
        { id: "b", source: node.id, target: "end" },
      ],
    },
    { mode: "publish", stage: "B", actions: workflowActionCatalog() },
  );
  if (!checked.ok) throw invalid(checked.issues[0].message);

  if (c.kind === "prompt") {
    // 别的管理员私有的助手自己看不到，没改动就不拦
    const kept = current?.kind === "prompt" && current.config.agentId === c.config.agentId;
    if (!kept && !(await listWorkflowAgents(tx, userId)).some((a) => a.id === c.config.agentId)) throw invalid("选择的助手不存在，或你无权使用");
  } else if (c.kind === "http") {
    const connection = await tx.workflowConnection.findUnique({ where: { id: c.config.connectionId } });
    if (!connection?.enabled) throw invalid("选择的 HTTP 连接不存在或已停用");
    if (!methodsOf(connection).includes(c.config.method)) throw invalid(`连接「${connection.name}」不允许 ${c.config.method} 请求`);
    const problem = node.type === "http" ? httpNode!.validate(node) : null;
    if (problem) throw invalid(problem);
  } else if (c.kind === "mcp") {
    const usable = await usableMcpTool(tx, c.config.serverId, c.config.toolName);
    if ("problem" in usable) throw invalid(usable.problem);
    const problem = checkMcpArgs(usable.tool, Object.fromEntries(c.config.args.map((a) => [a.key, null])));
    if (problem) throw invalid(`MCP 工具「${c.config.toolName}」${problem}`);
  }
}

// ───────────── 引用 ─────────────

type References = { usedBy: Set<string>; /** 生效版本锁定的修订 */ live: Map<string, number> };

/** 草稿与全部版本（含未通过、已归档流程的）对 Skill 的引用。给出 skillId 时只查这一个 */
async function loadReferences(client: DbClient, skillId?: string): Promise<Map<string, References>> {
  const contains = skillId ?? '"skillId"';
  const [drafts, versions] = await Promise.all([
    client.workflow.findMany({ where: { draftJson: { contains } }, select: { id: true, draftJson: true } }),
    client.workflowVersion.findMany({ where: { definitionJson: { contains } }, select: { id: true, workflowId: true, definitionJson: true, dependenciesJson: true, workflow: { select: { publishedVersionId: true } } } }),
  ]);
  const found = new Map<string, References>();
  const add = (workflowId: string, json: string, live?: string) => {
    const parsed = parseDefinitionJson(json);
    // 解析不了的旧内容也不能漏掉：按文本里出现过 id 处理
    const used = parsed.ok ? parsed.definition.nodes.flatMap((n) => (n.type === "skill" ? [n.config.skillId] : [])) : skillId ? [skillId] : [];
    for (const skill of used) {
      const refs = found.get(skill) ?? { usedBy: new Set(), live: new Map() };
      found.set(skill, refs);
      refs.usedBy.add(workflowId);
      if (live === undefined) continue;
      const pinned = (JSON.parse(live) as { kind: string; id?: string; revision?: number }[]).find((d) => d.kind === "skill" && d.id === skill);
      if (pinned?.revision) refs.live.set(workflowId, pinned.revision);
    }
  };
  for (const w of drafts) add(w.id, w.draftJson);
  for (const v of versions) add(v.workflowId, v.definitionJson, v.workflow.publishedVersionId === v.id ? v.dependenciesJson : undefined);
  return found;
}

// ───────────── 展示 ─────────────

export async function listWorkflowSkills(client: DbClient, userId: string): Promise<WorkflowSkillView[]> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const [rows, references] = await Promise.all([
    client.workflowSkill.findMany({ include: { revisions: { orderBy: { revision: "desc" }, take: 1 } }, orderBy: [{ enabled: "desc" }, { name: "asc" }, { id: "asc" }] }),
    loadReferences(client),
  ]);
  return rows.map(({ revisions: [last], ...s }) => {
    const refs = references.get(s.id);
    const revision = last?.revision ?? 0;
    return {
      id: s.id,
      name: s.name,
      description: s.description ?? "",
      enabled: s.enabled,
      revision,
      content: last ? contentOf(s.kind, last) : null,
      usedBy: refs?.usedBy.size ?? 0,
      outdated: [...(refs?.live.values() ?? [])].filter((r) => r < revision).length,
    };
  });
}

/** 修订历史与使用它的流程。流程只给名称，属于 workflow:manage 可见的元数据 */
export async function getWorkflowSkillHistory(client: DbClient, userId: string, skillId: string): Promise<SkillHistory> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const skill = await client.workflowSkill.findUnique({ where: { id: skillId }, include: { revisions: { orderBy: { revision: "desc" } } } });
  if (!skill) throw notFound();
  const refs = (await loadReferences(client, skillId)).get(skillId);
  const [people, workflows] = await Promise.all([
    client.user.findMany({ where: { id: { in: skill.revisions.map((r) => r.createdById) } }, select: { id: true, name: true } }),
    client.workflow.findMany({ where: { id: { in: [...(refs?.usedBy ?? [])] } }, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
  ]);
  return {
    latest: skill.revisions[0]?.revision ?? 0,
    revisions: skill.revisions.map((r) => ({ revision: r.revision, createdAt: r.createdAt, createdBy: people.find((p) => p.id === r.createdById)?.name ?? null, content: contentOf(skill.kind, r) })),
    usage: workflows.map((w): SkillUsage => ({ workflowId: w.id, name: w.name, revision: refs!.live.get(w.id) ?? null })),
  };
}

export async function workflowSkillOptions(client: DbClient, userId: string): Promise<SkillOptions> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const [agents, connections, tools] = await Promise.all([
    listWorkflowAgents(client, userId),
    client.workflowConnection.findMany({ where: { enabled: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }),
    client.workflowMcpTool.findMany({ where: { enabled: true, missingAt: null, server: { enabled: true } }, include: { server: { select: { name: true } } }, orderBy: [{ server: { name: "asc" } }, { name: "asc" }] }),
  ]);
  return {
    agents,
    connections: connections.map((c) => ({ id: c.id, name: c.name, baseUrl: c.baseUrl, methods: methodsOf(c) })),
    tools: tools.map((t) => ({ serverId: t.serverId, serverName: t.server.name, name: t.name, effect: t.effect === "READ" ? "READ" : "WRITE", params: paramsOf(t.inputSchemaJson) })),
    actions: workflowActionOptions(),
  };
}

// ───────────── 登记 ─────────────

/** 在事务里校验权限后写入，并记审计；detail 只写名称与修订号，不写配置内容 */
function write(client: RootClient, userId: string, action: string, fn: (tx: Tx) => Promise<{ id: string; name: string; note?: string }>): Promise<{ id: string }> {
  return client.$transaction(async (tx) => {
    await assertWorkflowPermission(tx, userId, "workflow:manage");
    const { id: entityId, name, note } = await fn(tx);
    await audit(tx, { entityType: "workflow_skill", entityId, action, detail: note ? `${name}（${note}）` : name, userId });
    return { id: entityId };
  });
}

async function find(tx: DbClient, skillId: string) {
  const row = await tx.workflowSkill.findUnique({ where: { id: skillId }, include: { revisions: { orderBy: { revision: "desc" }, take: 1 } } });
  if (!row) throw notFound();
  return row;
}

export function createWorkflowSkill(client: RootClient, userId: string, raw: WorkflowSkillInput): Promise<{ id: string }> {
  return write(client, userId, "create", async (tx) => {
    const { name, description, content } = parseSkillInput(raw);
    await assertUsable(tx, userId, content, null);
    const row = await tx.workflowSkill.create({ data: { name, description: description || null, kind: content.kind, createdById: userId, revisions: { create: { revision: 1, ...columnsOf(content), createdById: userId } } } });
    return { id: row.id, name, note: "r1" };
  });
}

/** 生成新的修订；baseRevision 是编辑者打开时看到的修订号。已发布的流程不受影响 */
export function updateWorkflowSkill(client: RootClient, userId: string, skillId: string, raw: WorkflowSkillInput, baseRevision: number): Promise<{ id: string }> {
  return write(client, userId, "update", async (tx) => {
    const { name, description, content } = parseSkillInput(raw);
    const { kind, revisions } = await find(tx, skillId);
    const last = revisions[0];
    if (kind !== content.kind) throw invalid("Skill 的类型不能修改，请新建一个");
    if ((last?.revision ?? 0) !== baseRevision) throw invalid("Skill 已被其他人修改，请刷新后再编辑");
    await assertUsable(tx, userId, content, last ? contentOf(kind, last) : null);
    const revision = baseRevision + 1;
    await tx.workflowSkill.update({ where: { id: skillId }, data: { name, description: description || null, revisions: { create: { revision, ...columnsOf(content), createdById: userId } } } });
    return { id: skillId, name, note: `r${revision}` };
  });
}

export function setWorkflowSkillEnabled(client: RootClient, userId: string, skillId: string, enabled: boolean): Promise<{ id: string }> {
  return write(client, userId, enabled ? "enable" : "disable", async (tx) => {
    await find(tx, skillId);
    return tx.workflowSkill.update({ where: { id: skillId }, data: { enabled }, select: { id: true, name: true } });
  });
}

export function deleteWorkflowSkill(client: RootClient, userId: string, skillId: string): Promise<{ id: string }> {
  return write(client, userId, "delete", async (tx) => {
    const { name } = await find(tx, skillId);
    const used = (await loadReferences(tx, skillId)).get(skillId)?.usedBy.size;
    if (used) throw invalid(`「${name}」正被 ${used} 个流程的草稿或版本使用，不能删除，可以停用`);
    return tx.workflowSkill.delete({ where: { id: skillId }, select: { id: true, name: true } });
  });
}

// ───────────── 升级草稿 ─────────────

/** 用到的参数在两个修订里类型不同时返回说明 */
function changedParam(definition: WorkflowDefinition, skillId: string, contents: ReadonlyMap<number, SkillContent | null>, latest: SkillContent): string | null {
  const typeOf = (c: SkillContent | null | undefined, key: string) => JSON.stringify(c?.params.find((p) => p.key === key)?.type);
  for (const { config } of skillNodesOf(definition, skillId)) {
    const from = contents.get(pinnedRevision(config) ?? 0);
    const changed = from && config.args.find((a) => typeOf(from, a.key) !== typeOf(latest, a.key));
    if (changed) return `参数 ${changed.key} 的类型变了`;
  }
  return null;
}

/**
 * 把操作人能编辑的草稿里的这个 Skill 固定到最新修订。逐个草稿单独提交，按读取时的 draftRevision 加乐观锁，一个冲突不影响其他。
 * 没有编辑权、已归档的草稿跳过，不出现在结果里。只改草稿：已发布的版本不动，也不代为送审。
 */
export async function upgradeSkillInDrafts(client: RootClient, userId: string, skillId: string): Promise<SkillUpgradeResult> {
  const actor = await assertWorkflowPermission(client, userId, "workflow:edit");
  const latest = await resolveSkillRevision(client, skillId);
  if ("problem" in latest) throw invalid(latest.problem);
  const { revision, content, name: skillName } = latest;
  const revisions = await client.workflowSkillRevision.findMany({ where: { skillId } });
  const contents = new Map(revisions.map((r) => [r.revision, contentOf(content.kind, r)]));
  const drafts = await client.workflow.findMany({
    where: { AND: [workflowScopeWhere(actor, "content"), { archivedAt: null, draftJson: { contains: skillId } }] },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, draftJson: true, draftRevision: true, ownerId: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } },
  });

  const result: SkillUpgradeResult = { latest: revision, updated: [], conflict: [], incompatible: [] };
  for (const w of drafts) {
    if (!canOnWorkflow(actor, w, "edit")) continue;
    const item = { workflowId: w.id, name: w.name };
    const parsed = parseDefinitionJson(w.draftJson);
    if (!parsed.ok) {
      result.incompatible.push({ ...item, reason: "草稿的内容无法识别" });
      continue;
    }
    if (skillNodesOf(parsed.definition, skillId).every((n) => pinnedRevision(n.config) === revision)) continue;
    const reason = skillPinProblem(parsed.definition, skillId, content.params) ?? changedParam(parsed.definition, skillId, contents, content);
    if (reason) {
      result.incompatible.push({ ...item, reason });
      continue;
    }
    const saved = await client.$transaction(async (tx) => {
      // 权限可能在读取之后变了，写之前按现值再查一次
      await assertWorkflowAccess(tx, userId, w.id, "edit");
      const { count } = await tx.workflow.updateMany({
        where: { id: w.id, archivedAt: null, draftRevision: w.draftRevision },
        data: { draftJson: JSON.stringify(pinSkill(parsed.definition, skillId, revision)), draftRevision: w.draftRevision + 1 },
      });
      if (count) await audit(tx, { entityType: "workflow", entityId: w.id, action: "update", detail: `${w.name}：草稿的 Skill「${skillName}」升级到 r${revision}`, userId });
      return count > 0;
    }).catch((e: unknown) => {
      if (e instanceof WorkflowAccessError) return null;
      throw e;
    });
    if (saved !== null) result[saved ? "updated" : "conflict"].push(item);
  }
  return result;
}

// ───────────── 流程使用 ─────────────

export type ResolvedSkill = { id: string; name: string; revision: number; content: SkillContent };

/** 流程此刻能否使用这个 Skill；不能时给出原因。不给 revision 时取最新修订 */
export async function resolveSkillRevision(client: DbClient, skillId: string, revision?: number): Promise<ResolvedSkill | { problem: string }> {
  const skill = await client.workflowSkill.findUnique({ where: { id: skillId }, include: { revisions: { where: revision === undefined ? {} : { revision }, orderBy: { revision: "desc" }, take: 1 } } });
  if (!skill) return { problem: "Skill 没有登记" };
  if (!skill.enabled) return { problem: `Skill「${skill.name}」已停用` };
  const row = skill.revisions[0];
  if (!row) return { problem: `Skill「${skill.name}」没有修订 r${revision ?? 1}` };
  const content = contentOf(skill.kind, row);
  return content ? { id: skill.id, name: skill.name, revision: row.revision, content } : { problem: `Skill「${skill.name}」r${row.revision} 的内容无法识别，请管理员重新保存` };
}
