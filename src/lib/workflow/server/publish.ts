/**
 * 版本：送审、回滚、历史（不依赖 next/*）。
 *
 * - 提交时按 publish-tier.ts 判级。必审：新建一张审批单，通过后才切换 Workflow.publishedVersionId（publish-approval.ts）。
 *   免审与回滚例外：同一事务里直接切换，没有审批单，依据、修改说明与回滚来源写进审计，在版本历史里可见。
 * - 版本内容取自服务端草稿或历史版本，运行身份固定为提交发布的人；两者都不接受客户端传值。
 * - 一个流程同时只有一个审批中的版本，否则后通过的旧内容会盖掉新内容。
 * - 自动执行的熔断按版本 id 记录（ai/actions/unattended.ts）。发布和回滚都生成新的版本 id，审批通过后即按新版本重新计数，
 *   不需要再启用一次，即使内容与熔断过的旧版本相同；继续使用当前版本时，要先停用再启用触发才恢复。
 */
import "server-only";
import { aiActionMeta, isAiActionName } from "@/lib/ai/actions/catalog";
import { loadToolContext } from "@/lib/ai/tools/context";
import type { WorkflowVersion } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import { parseFormData } from "@/lib/oa/form";
import { hasPermission } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";
import { parseSteps, startApproval, type ApprovalStep, type FormField } from "@/lib/services/approval";
import { APPROVAL_FLOW_TEMPLATES, approvalFlowTemplateData } from "@/lib/setup/defaults";
import { DATABASE_ACCESS_LABELS, DATABASE_KINDS } from "../connect/databases-shared";
import { usableMcpTool } from "../connect/mcp-servers";
import { SKILL_INPUTS, checkSkillArgs, resolveSkillRevision, toCallNode, toNode } from "../connect/skills";
import type { SkillContent } from "../connect/skills-shared";
import { currentModeOnly } from "../core/ai-mode";
import { delayRule } from "../core/delay";
import { parseDefinitionJson } from "../core/schema";
import type { ValidationIssue, WorkflowDefinition, WorkflowNode, WorkflowStage } from "../core/types";
import { fieldsInTemplate, systemInputs, untrustedSystemIssues, type UntrustedOptions } from "../core/untrusted";
import { validateDefinition } from "../core/validate";
import { nodeTitle } from "../editor/node-catalog";
import { pinnedRevision } from "../editor/skill-pin";
import { SqlStatementError, statementEffect, validateExternalStatement } from "../sql/statement";
import {
  PUBLISH_NOTE_MAX,
  REASONS_FIELD,
  REVIEW_FIELD,
  REVIEW_ITEMS_KEY,
  SIDE_EFFECT_ITEMS_KEY,
  UNATTENDED_RULES,
  actionHandling,
  actionRisks,
  dependencyLabel,
  reviewText,
  sideEffectLine,
  type PublishPreview,
  type ReviewItem,
  type SideEffectItem,
  type WorkflowDependency,
  type WorkflowVersionItem,
} from "../publish-shared";
import { TIER_BASIS, publishTier, tierReasonLine, type FlowFacts, type PublishMode, type PublishTier, type RollbackFacts } from "../publish-tier";
import { assertSqlAllowed, assertWorkflowAccess, canOnWorkflow, type WorkflowActor } from "./access";
import { WorkflowDefinitionError, openForChange } from "./definitions";
import { unreachableParamIssues } from "./editor-options";
import type { NodeProblem, RootClient } from "./engine";
import { findUsableProvider, pickProviderModel } from "./model-providers";
import { httpScopeProblem, listWorkflowAgents, mcpArgsProblem, nodeProblem, workflowActionCatalog } from "./nodes";
import { findApprovalFlow } from "./nodes/approval";
import { unavailableReason } from "./nodes/oa-read";
import { sqlNode } from "./nodes/sql-node";
import { lockSubflowVersion } from "./nodes/subflow";
import { activateVersion, auditVersion, definitionHash, humanApprovals } from "./publish-approval";
import { MAX_SUBFLOW_DEPTH } from "./subflow-guard";

export const PUBLISH_FLOW_KEY = "workflow_publish";
export const VERSION_BIZ_TYPE = "workflow_version";
/** 免审与回滚例外的审计：entityId 是版本 id，detail 是整句依据，版本历史原样显示 */
const EXEMPT_ACTION = "workflow_version_exempt";

const PERSON = { id: true, name: true, avatarColor: true } as const;
const HISTORY = 50;

/** stage 是放行到哪个阶段的节点，默认全部放行 */
export type PublishOptions = { stage?: WorkflowStage };
/** 送审当前草稿（baseRevision 对不上说明草稿已被别人改过），或回滚到某个通过过审批的版本 */
export type PublishTarget = { baseRevision: number } | { versionId: string };

/** approvalId 为空：免审或回滚例外，已经生效 */
export type SubmittedVersion = { id: string; version: number; mode: PublishMode; approvalId: string | null };
/** expectedMode 是提交人在预览里看到的判级，和提交时不一致就拒绝 */
type SubmitInput = { note?: string; expectedMode?: PublishMode };

// ───────────── 有副作用的操作 ─────────────

const AUTHORIZED = "审批通过即授权，无人值守时自动调用";

/** 查询参数可能带密钥，只留到问号；{{ }} 里的问号属于表达式 */
function publicUrl(url: string): string {
  const cut = [...url.matchAll(/\{\{[^]*?\}\}|\?/g)].find((m) => m[0] === "?");
  return cut ? `${url.slice(0, cut.index)}?…` : url;
}

function effectOf(node: WorkflowNode, deps: readonly WorkflowDependency[]): Pick<SideEffectItem, "kind" | "module" | "target" | "risks" | "handling"> | null {
  switch (node.type) {
    case "http": {
      const { method, url, connectionId } = node.config;
      if (method === "GET") return null;
      const dep = deps.find((d) => d.kind === "http" && d.id === connectionId);
      return { kind: "http", target: `${method} ${dep?.kind === "http" ? `${dep.name} ${dep.baseUrl}` : ""}${publicUrl(url)}`, risks: [], handling: AUTHORIZED };
    }
    case "mcp": {
      const { serverId, toolName } = node.config;
      const dep = deps.find((d) => d.kind === "mcp" && d.serverId === serverId && d.toolName === toolName);
      if (dep?.kind === "mcp" && dep.effect === "read") return null;
      return { kind: "mcp", target: dep?.kind === "mcp" ? `${dep.serverName} · ${toolName}` : `${serverId} · ${toolName}（未登记）`, risks: [], handling: AUTHORIZED };
    }
    case "skill": {
      const dep = deps.find((d) => d.kind === "skill" && d.id === node.config.skillId);
      if (dep?.kind === "skill" && dep.effect === "read") return null;
      if (dep?.kind !== "skill") return { kind: "skill", target: `${node.config.skillId}（未登记）`, risks: [], handling: AUTHORIZED };
      const { target, risks, handling } = dep.call ?? { target: "", risks: [], handling: AUTHORIZED };
      return { kind: "skill", target: `${dep.name} · r${dep.revision}${target && `（${target}）`}`, risks, handling };
    }
    case "action": {
      const { module, actionKey } = node.config;
      const meta = aiActionMeta(actionKey);
      if (meta?.access === "read") return null;
      const risks = actionRisks(actionKey);
      return { kind: "action", ...(module && { module }), target: meta?.label ?? `${actionKey}（未知动作）`, risks, handling: actionHandling(actionKey) };
    }
    case "approval": {
      const { flowKey } = node.config;
      const dep = deps.find((d) => d.kind === "approval" && d.key === flowKey);
      return { kind: "approval", target: `发起审批流程 ${dep?.kind === "approval" ? dep.name : flowKey}`, risks: [], handling: "自动发起，等待审批结果后继续；不触发业务记账" };
    }
    case "sql": {
      const { config } = node;
      if (config.source === "oa" || statementEffect(config.statement) === "read") return null;
      const dep = databaseOf(config.databaseId, deps);
      return { kind: "sql", target: `写入外部数据库 ${dep?.name ?? `${config.databaseId}（未登记）`}`, risks: [], handling: AUTHORIZED };
    }
    default:
      return null;
  }
}

function databaseOf(id: string | null, deps: readonly WorkflowDependency[]) {
  const dep = deps.find((d) => d.kind === "database" && d.id === id);
  return dep?.kind === "database" ? dep : undefined;
}
function subflowOf(id: string | undefined, deps: readonly WorkflowDependency[]) {
  const dep = deps.find((d) => d.kind === "subflow" && d.id === id);
  return dep?.kind === "subflow" ? dep : undefined;
}

/** 要审批人逐字看的内容，按定义中的顺序 */
export function reviewItems(definition: WorkflowDefinition, dependencies: readonly WorkflowDependency[]): ReviewItem[] {
  return definition.nodes.flatMap((node): ReviewItem[] => {
    const item = { nodeId: node.id, nodeName: nodeTitle(node) };
    switch (node.type) {
      case "js": {
        const { code, inputs, timeoutMs, memoryMb } = node.config;
        return [{ ...item, kind: "js", summary: `在沙箱里执行，超时 ${timeoutMs} 毫秒，内存 ${memoryMb} MB`, code, bindings: inputs }];
      }
      case "sql": {
        const { config } = node;
        const db = config.source === "external" ? databaseOf(config.databaseId, dependencies) : undefined;
        const where = config.source === "oa" ? "OA 数据（只读，按运行身份的权限与数据范围）" : `外部数据库 ${db ? `${db.name}（${DATABASE_ACCESS_LABELS[db.accessMode]}）` : `${config.databaseId}（未登记）`}`;
        return [{ ...item, kind: "sql", summary: `${where}，最多 ${config.maxRows} 行，超时 ${config.timeoutMs} 毫秒`, code: config.statement, bindings: config.params }];
      }
      case "delay":
        return [{ ...item, kind: "delay", summary: delayRule(node.config), bindings: [] }];
      case "subflow": {
        const dep = subflowOf(node.config.workflowId, dependencies);
        return [{ ...item, kind: "subflow", summary: dep ? `${dep.name}，锁定 v${dep.version}` : `${node.config.workflowId}（未锁定）`, bindings: node.config.args }];
      }
      default:
        return [];
    }
  });
}

/** 版本里全部有副作用的节点，按定义中的顺序；子流程展开成里面的各项。没登记的 MCP 工具与 Skill、没锁定的子流程按有副作用列出 */
export function summarizeVersionSideEffects(definition: WorkflowDefinition, dependencies: readonly WorkflowDependency[]): SideEffectItem[] {
  return definition.nodes.flatMap((node): SideEffectItem[] => {
    if (node.type === "subflow") {
      const effects = subflowOf(node.config.workflowId, dependencies)?.effects;
      const inLoop = node.parentId !== undefined;
      if (effects) return effects.map((e) => ({ ...e, nodeId: `${node.id}/${e.nodeId}`, nodeName: `${nodeTitle(node)} › ${e.nodeName}`, inLoop: inLoop || e.inLoop }));
      return [{ nodeId: node.id, nodeName: nodeTitle(node), kind: "subflow", target: `${node.config.workflowId}（未锁定）`, risks: [], handling: AUTHORIZED, inLoop }];
    }
    const effect = effectOf(node, dependencies);
    return effect ? [{ nodeId: node.id, nodeName: nodeTitle(node), ...effect, inLoop: node.parentId !== undefined }] : [];
  });
}

// ───────────── 准备版本 ─────────────

/**
 * 逐个检查节点配置，并固定版本引用的能力。助手与直选的模型服务按提交人（即运行身份）此刻能否使用检查；HTTP 连接须已登记且启用，
 * 方法与路径在放行范围内；MCP 工具固定此刻登记的定义，参数名要对得上；回滚时定义与来源版本不一致就拒绝，来源版本的参数是按旧定义写的。
 * 参数里选定的人员、项目与文档同样按运行身份检查。审批流程只查此刻能否发起，运行时按当时的流程；OA 写动作须是提交人此刻有权执行的。
 * 外部数据库须已登记且启用，语句按它的类型与读写方式检查。子流程锁定此刻生效的版本，回滚时沿用来源版本锁定的，并记下它里面有副作用的操作。
 * Skill 固定草稿指定的修订，没有指定时为此刻最新的，回滚时沿用来源版本的修订；它封装的助手、连接与工具按同样的规则一并固定。
 */
async function resolveDependencies(client: DbClient, actor: WorkflowActor, workflowId: string, definition: WorkflowDefinition, pinned: readonly WorkflowDependency[]) {
  const userId = actor.id;
  const issues: ValidationIssue[] = [];
  const found = new Map<string, WorkflowDependency>();
  let agents: ReturnType<typeof listWorkflowAgents> | undefined;
  let submitter: ReturnType<typeof loadToolContext> | undefined;
  const skills = new Map<string, SkillContent>();
  /** 子流程节点 id → 会进入它的系统提示词的输入 */
  const subflows = new Map<string, ReadonlySet<string>>();
  /** 固定一个节点引用的能力，返回不能使用的原因 */
  const resolve = async (node: WorkflowNode): Promise<{ field: string; problem: string } | null> => {
    const misconfigured = (p: NodeProblem) => ({ field: p.field, problem: `的配置不正确：${p.message}` });
    const own = nodeProblem(node);
    if (own) return misconfigured(own);
    switch (node.type) {
      case "ai": {
        if (node.config.mode === "direct") {
          const usable = await findUsableProvider(client, node.config.providerId ?? "", userId);
          if ("problem" in usable) return { field: "config.providerId", problem: `不能使用：${usable.problem}` };
          const { provider } = usable;
          const picked = pickProviderModel(provider, node.config.modelId);
          if ("problem" in picked) return misconfigured({ field: "config.modelId", message: picked.problem });
          found.set(`provider:${provider.id}:${picked.model}`, { kind: "provider", id: provider.id, name: provider.name, model: picked.model });
          return null;
        }
        const agent = (await (agents ??= listWorkflowAgents(client, userId))).find((a) => a.id === node.config.agentId);
        if (!agent) return { field: "config.agentId", problem: "使用的助手不存在，或你无权使用" };
        const model = node.config.modelId || agent.model || null;
        found.set(`agent:${agent.id}:${model}`, { kind: "agent", id: agent.id, name: agent.name, model });
        return null;
      }
      case "http": {
        const connection = await client.workflowConnection.findFirst({ where: { id: node.config.connectionId ?? "", enabled: true } });
        if (!connection) return { field: "config.connectionId", problem: "使用的 HTTP 连接不存在或已停用" };
        const outside = httpScopeProblem(node, connection);
        if (outside) return misconfigured(outside);
        const { id, name, baseUrl } = connection;
        found.set(`http:${id}`, { kind: "http", id, name, baseUrl });
        return null;
      }
      case "mcp": {
        const { serverId, toolName } = node.config;
        const from = pinned.find((d) => d.kind === "mcp" && d.serverId === serverId && d.toolName === toolName);
        const usable = await usableMcpTool(client, serverId, toolName, from?.kind === "mcp" ? from : undefined);
        if ("problem" in usable) return { field: "config.toolName", problem: `不能使用：${usable.problem}` };
        const mismatch = mcpArgsProblem(node, usable.tool);
        if (mismatch) return misconfigured({ ...mismatch, message: `MCP 工具「${toolName}」${mismatch.message}` });
        found.set(`mcp:${serverId}:${toolName}`, usable.dependency);
        return null;
      }
      case "skill": {
        const { skillId, args } = node.config;
        const from = pinned.find((d) => d.kind === "skill" && d.id === skillId);
        const skill = await resolveSkillRevision(client, skillId, from?.kind === "skill" ? from.revision : pinnedRevision(node.config));
        const problem = "problem" in skill ? skill.problem : checkSkillArgs(skill.content.params, args.map((a) => a.key));
        if ("problem" in skill || problem) return { field: "config.skillId", problem: `不能使用：${problem}` };
        const { id, name, revision } = skill;
        const locked = found.get(`skill:${id}`);
        if (locked?.kind === "skill" && locked.revision !== revision) return { field: "config.skillId", problem: `和别的步骤把 Skill「${name}」固定在两个修订（r${locked.revision}、r${revision}），请升级到同一个` };
        skills.set(node.id, skill.content);
        const inner = toNode(skill.content);
        const blocked = await resolve(inner);
        if (blocked) return { field: "config.skillId", problem: `使用的 Skill「${name}」${blocked.problem}` };
        const effect = effectOf(inner, [...found.values()]);
        found.set(`skill:${id}`, { kind: "skill", id, name, revision, ...(effect ? { effect: "write", call: { target: effect.target, risks: effect.risks, handling: effect.handling } } : { effect: "read" }) });
        return null;
      }
      case "action": {
        if (workflowActionCatalog().get(node.config.actionKey)?.effect === "read") return null;
        const { actionKey } = node.config;
        const ctx = await (submitter ??= loadToolContext(client, userId));
        const reason = ctx && isAiActionName(actionKey) ? unavailableReason({ ...ctx, source: "workflow" }, actionKey) : "permission_denied";
        if (!reason) return null;
        return { field: "config.actionKey", problem: reason === "app_disabled" ? "使用的动作所在的应用已停用" : "使用的动作你没有权限执行" };
      }
      case "approval": {
        const { flowKey, args } = node.config;
        const flow = await findApprovalFlow(client, flowKey);
        if (!flow) return { field: "config.flowKey", problem: "使用的审批流程不存在、已停用，或由业务单据专用" };
        const given = new Set(args.map((a) => a.key));
        const extra = args.find((a) => !flow.fields.some((f) => f.name === a.key));
        if (extra) return { field: "config.args", problem: `的审批表单没有字段「${extra.key}」` };
        const missing = flow.fields.find((f) => f.required && !given.has(f.name));
        if (missing) return { field: "config.args", problem: `的审批表单缺少必填的「${missing.label}」` };
        found.set(`approval:${flow.key}`, { kind: "approval", key: flow.key, name: flow.name });
        return null;
      }
      case "sql": {
        const { config } = node;
        if (config.source === "oa") {
          const missing = sqlNode.requires!(node).find((p) => !hasPermission(actor.permissions, p));
          return missing ? { field: "config.statement", problem: `查询的表需要权限 ${missing}，你没有` } : null;
        }
        const row = await client.workflowDatabase.findFirst({ where: { id: config.databaseId ?? "", enabled: true }, select: { id: true, name: true, kind: true, accessMode: true } });
        const kind = DATABASE_KINDS.find((k) => k === row?.kind);
        if (!row || !kind) return { field: "config.databaseId", problem: "使用的外部数据库不存在或已停用" };
        const accessMode = row.accessMode === "READ_WRITE" ? "READ_WRITE" : "READ_ONLY";
        try {
          validateExternalStatement(config.statement, accessMode, kind);
        } catch (e) {
          if (e instanceof SqlStatementError) return misconfigured({ field: "config.statement", message: e.message });
          throw e;
        }
        found.set(`database:${row.id}`, { kind: "database", id: row.id, name: row.name, accessMode });
        return null;
      }
      case "subflow": {
        const { workflowId: targetId = "", args } = node.config;
        const locked = await lockSubflowVersion(client, { workflowId, userId, targetId, args: args.map((a) => a.key), from: subflowOf(targetId, pinned)?.versionId });
        if ("problem" in locked) return { field: "config.workflowId", problem: `不能使用：${locked.problem}` };
        const child = await inspectSubflow(client, locked.dependency.versionId);
        if (!child) return { field: "config.workflowId", problem: "不能使用：子流程的内容无法识别" };
        subflows.set(node.id, child.guarded);
        found.set(`subflow:${targetId}`, { ...locked.dependency, effects: child.effects });
        return null;
      }
      default:
        return null;
    }
  };
  for (const node of definition.nodes) {
    const blocked = await resolve(node);
    if (blocked) issues.push({ code: "node_not_available", nodeId: node.id, field: blocked.field, message: `「${nodeTitle(node)}」${blocked.problem}` });
  }
  issues.push(...(await unreachableParamIssues(client, userId, definition)));
  return { dependencies: [...found.values()], issues: issues.length ? issues : untrustedSystemIssues(definition, innerContent(skills, subflows)) };
}

/**
 * 锁定的子流程版本里有副作用的操作，以及哪些输入会进入系统提示词。内容认不出时为 null。
 * 它用的 Skill 与下级子流程都看它自己锁定的；取不到 Skill 的内容时，当作每个参数都会进入系统提示词。
 */
async function inspectSubflow(client: DbClient, versionId: string): Promise<{ effects: SideEffectItem[]; guarded: ReadonlySet<string> } | null> {
  const version = await client.workflowVersion.findUniqueOrThrow({ where: { id: versionId }, select: { definitionJson: true, dependenciesJson: true } });
  const parsed = parseDefinitionJson(version.definitionJson);
  if (!parsed.ok) return null;
  const { definition } = parsed;
  const locked = JSON.parse(version.dependenciesJson) as WorkflowDependency[];
  const skills = new Map<string, SkillContent>();
  const guardedArgs = new Map<string, ReadonlySet<string>>();
  for (const node of definition.nodes) {
    if (node.type !== "skill" && node.type !== "subflow") continue;
    const every = new Set(node.config.args.map((a) => a.key));
    if (node.type === "skill") {
      const { skillId } = node.config;
      const pin = locked.find((d) => d.kind === "skill" && d.id === skillId);
      const skill = pin?.kind === "skill" ? await resolveSkillRevision(client, skillId, pin.revision) : null;
      if (skill && !("problem" in skill)) skills.set(node.id, skill.content);
      else guardedArgs.set(node.id, every);
    } else {
      const inner = subflowOf(node.config.workflowId, locked);
      guardedArgs.set(node.id, (inner && (await inspectSubflow(client, inner.versionId))?.guarded) ?? every);
    }
  }
  return { effects: summarizeVersionSideEffects(definition, locked), guarded: systemInputs(definition, innerContent(skills, guardedArgs)) };
}

/** Skill 与子流程里面的 MCP 和系统提示词，只看流程定义查不出来 */
function innerContent(skills: ReadonlyMap<string, SkillContent>, guardedArgs: ReadonlyMap<string, ReadonlySet<string>>): UntrustedOptions {
  const sources = new Set<string>();
  const systemArgs = new Map(guardedArgs);
  for (const [nodeId, content] of skills) {
    const call = toCallNode(content);
    if (call.type === "mcp") sources.add(nodeId);
    if (call.type === "ai") systemArgs.set(nodeId, fieldsInTemplate(call.config.system ?? "", SKILL_INPUTS, content.params.map((p) => p.key)));
  }
  return { actions: workflowActionCatalog(), sources, systemArgs };
}

const versionMissing = () => new WorkflowDefinitionError("invalid_input", "只能回滚到以前发布过的版本");

async function loadSource(client: DbClient, workflowId: string, publishedVersionId: string | null, target: PublishTarget) {
  if ("versionId" in target) {
    const v = await client.workflowVersion.findFirst({ where: { id: target.versionId, workflowId, status: "APPROVED" } });
    if (!v || v.id === publishedVersionId) throw versionMissing();
    return { json: v.definitionJson, pinned: JSON.parse(v.dependenciesJson) as WorkflowDependency[], rollbackFrom: v };
  }
  const { draftJson, draftRevision } = await client.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { draftJson: true, draftRevision: true } });
  if (draftRevision !== target.baseRevision) throw new WorkflowDefinitionError("draft_conflict", "草稿已被其他人更新，请刷新后再提交发布");
  return { json: draftJson, pinned: [], rollbackFrom: null };
}

// ───────────── 判级 ─────────────

const ACL = { ownerId: true, members: { select: { userId: true, user: { select: { name: true } } }, orderBy: { userId: "asc" } } } as const;
type AclRow = { ownerId: string; members: { userId: string; user: { name: string } }[] };

/**
 * 判级要看的事实。子流程看本次锁定的版本的完整定义，逐层往下；dependency.effects 不含 HTTP GET 与只读的 MCP、SQL，不能用来判级。
 * path 是从最外层到这里的流程，用来认出互相引用。
 */
async function flowFacts(client: DbClient, { ownerId, members }: AclRow, definition: WorkflowDefinition, dependencies: readonly WorkflowDependency[], path: readonly string[]): Promise<FlowFacts> {
  const subflows = new Map<string, FlowFacts | null>();
  for (const node of definition.nodes) {
    const id = node.type === "subflow" ? node.config.workflowId : undefined;
    if (id && !subflows.has(id)) subflows.set(id, await subflowFacts(client, id, subflowOf(id, dependencies)?.versionId, path));
  }
  return { ownerId, memberNames: members.filter((m) => m.userId !== ownerId).map((m) => m.user.name), definition, subflows };
}

async function subflowFacts(client: DbClient, id: string, versionId: string | undefined, path: readonly string[]): Promise<FlowFacts | null> {
  if (!versionId || path.includes(id) || path.length > MAX_SUBFLOW_DEPTH) return null;
  const version = await client.workflowVersion.findFirst({ where: { id: versionId, workflowId: id }, select: { definitionJson: true, dependenciesJson: true, workflow: { select: ACL } } });
  if (!version) return null;
  const parsed = parseDefinitionJson(version.definitionJson);
  return parsed.ok ? flowFacts(client, version.workflow, parsed.definition, JSON.parse(version.dependenciesJson) as WorkflowDependency[], [...path, id]) : null;
}

/** 免审版本也是 APPROVED，所以要查到真人点过同意的任务；来源自己没有审批单时，同流程里内容、能力、运行身份都相同的版本也算 */
async function rollbackFacts(client: DbClient, source: WorkflowVersion, definition: WorkflowDefinition, dependencies: readonly WorkflowDependency[]): Promise<RollbackFacts> {
  const capabilities = definitionHash(JSON.parse(source.dependenciesJson));
  const same = await client.workflowVersion.findMany({
    where: { workflowId: source.workflowId, status: "APPROVED", contentHash: source.contentHash, runAsUserId: source.runAsUserId, approvalInstanceId: { not: null } },
    select: { approvalInstanceId: true, dependenciesJson: true },
  });
  const approvals = same.filter((v) => definitionHash(JSON.parse(v.dependenciesJson)) === capabilities).map((v) => v.approvalInstanceId!);
  return {
    humanApproved: (await humanApprovals(client, approvals)).length > 0,
    sameContent: definitionHash(definition) === source.contentHash,
    sameCapabilities: definitionHash(dependencies) === capabilities,
    runAsUserId: source.runAsUserId,
  };
}

/** 预览与送审共用：权限、来源、校验与逐项清单 */
async function prepareVersion(client: DbClient, userId: string, workflowId: string, target: PublishTarget, { stage }: PublishOptions) {
  const { actor, workflow } = await openForChange(client, userId, workflowId, "publish");
  const pending = await client.workflowVersion.findFirst({ where: { workflowId, status: "PENDING" }, select: { version: true } });
  if (pending) throw new WorkflowDefinitionError("version_pending", `v${pending.version} 还在审批中，处理或撤回后才能再次提交`);
  const source = await loadSource(client, workflowId, workflow.publishedVersionId, target);

  const parsed = parseDefinitionJson(source.json);
  const checked = parsed.ok ? validateDefinition(parsed.definition, { mode: "publish", stage, actions: workflowActionCatalog() }) : parsed;
  const invalid = (issues: readonly ValidationIssue[]) => new WorkflowDefinitionError("invalid_definition", `流程还不能发布：${issues[0].message}`, issues);
  if (!checked.ok) throw invalid(checked.issues);
  // 草稿里另一种模式填过的内容不进版本；检查、审批与哈希都针对裁剪后的内容
  const definition = currentModeOnly(checked.definition);
  assertSqlAllowed(actor, definition);
  const { dependencies, issues } = await resolveDependencies(client, actor, workflowId, definition, source.pinned);
  if (issues.length) throw invalid(issues);

  const [last, current, runAs, acl] = await Promise.all([
    client.workflowVersion.findFirst({ where: { workflowId }, orderBy: { version: "desc" }, select: { version: true } }),
    workflow.publishedVersionId ? client.workflowVersion.findUnique({ where: { id: workflow.publishedVersionId }, select: { version: true } }) : null,
    client.user.findUniqueOrThrow({ where: { id: actor.id }, select: PERSON }),
    client.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: ACL }),
  ]);
  const facts = await flowFacts(client, acl, definition, dependencies, [workflowId]);
  const preview: PublishPreview = {
    workflowName: workflow.name,
    currentVersion: current?.version ?? null,
    nextVersion: (last?.version ?? 0) + 1,
    rollbackFrom: source.rollbackFrom?.version ?? null,
    tier: publishTier(facts, actor.id, source.rollbackFrom ? await rollbackFacts(client, source.rollbackFrom, definition, dependencies) : undefined),
    runAs,
    sideEffects: summarizeVersionSideEffects(definition, dependencies),
    contents: reviewItems(definition, dependencies),
    dependencies,
  };
  return { definition, preview };
}

// ───────────── 审批流程 ─────────────

const FLOW_TEMPLATE = APPROVAL_FLOW_TEMPLATES.find((f) => f.key === PUBLISH_FLOW_KEY)!;

/** 停用「工作流发布」会停掉全部发布，免审的也一样；没有步骤只影响必审。免审时返回空 */
function usableSteps(flow: { enabled: boolean; steps: string }, { mode }: PublishTier): ApprovalStep[] {
  if (!flow.enabled) throw new WorkflowDefinitionError("approval_unavailable", "「工作流发布」审批流程已停用，请联系管理员在「流程管理」中启用");
  if (mode !== "review") return [];
  const steps = parseSteps(flow.steps);
  // 没有步骤时审批引擎会直接通过，等于免审
  if (!steps.length) throw new WorkflowDefinitionError("approval_unavailable", "「工作流发布」审批流程没有审批节点，请联系管理员在「流程管理」中设置");
  return steps;
}

/** 以前安装的库没有这条流程，首次送审时补上。key 有唯一约束，已有的只确保是系统流程，不改管理员设置的步骤 */
const ensurePublishFlow = (tx: Tx) => tx.approvalFlow.upsert({ where: { key: PUBLISH_FLOW_KEY }, update: { system: true }, create: approvalFlowTemplateData(FLOW_TEMPLATE) });

// ───────────── 送审与回滚 ─────────────

/** 送审单的内容。键与 defaults.ts 里 workflow_publish 的 formSchema 对应 */
function approvalForm(p: PublishPreview, note: string): Record<FormField["name"], unknown> {
  const from = p.rollbackFrom === null ? "" : `，内容与 v${p.rollbackFrom} 相同（回滚）`;
  return {
    version: `${p.currentVersion === null ? "首次发布" : `v${p.currentVersion}`} → v${p.nextVersion}${from}`,
    runAs: `${p.runAs.name}（提交发布的人），定时与事件触发时使用其权限与数据范围`,
    sideEffects: p.sideEffects.length ? p.sideEffects.map((i, n) => `${n + 1}. ${sideEffectLine(i)}`).join("\n") : "没有：只读取数据，不写入也不调用外部写接口",
    unattended: UNATTENDED_RULES.join("\n"),
    [REASONS_FIELD.name]: p.tier.reasons.map((r, n) => `${n + 1}. ${tierReasonLine(r)}`).join("\n"),
    ...(note ? { note } : {}),
    ...(p.dependencies.length ? { dependencies: p.dependencies.map((d) => Object.values(dependencyLabel(d)).filter(Boolean).join(" ")).join("\n") } : {}),
    [SIDE_EFFECT_ITEMS_KEY]: p.sideEffects,
    ...(p.contents.length ? { [REVIEW_FIELD.name]: p.contents.map((i, n) => `${n + 1}. ${reviewText(i)}`).join("\n\n"), [REVIEW_ITEMS_KEY]: p.contents } : {}),
    ...(p.rollbackFrom === null ? {} : { rollbackFrom: p.rollbackFrom }),
  };
}

async function submit(root: RootClient, userId: string, workflowId: string, target: PublishTarget, { note: rawNote, expectedMode }: SubmitInput, options: PublishOptions): Promise<SubmittedVersion> {
  const note = rawNote?.trim() ?? "";
  if (note.length > PUBLISH_NOTE_MAX) throw new WorkflowDefinitionError("invalid_input", `修改说明不能超过 ${PUBLISH_NOTE_MAX} 个字`);
  // 先过权限再开写事务，外人不会占用写锁
  await assertWorkflowAccess(root, userId, workflowId, "publish");
  return root.$transaction(async (tx) => {
    // 第一条语句就写：先拿到 SQLite 写锁，后面对「审批中的版本」与版本号的读取才不会过期
    const flow = await ensurePublishFlow(tx);
    const { definition, preview } = await prepareVersion(tx, userId, workflowId, target, options);
    const { nextVersion, rollbackFrom, sideEffects, workflowName, tier } = preview;
    // 打开预览后流程可能刚加了成员，或引用的能力刚改过：不悄悄换一条路，让提交人重新看过再提交
    if (expectedMode && expectedMode !== tier.mode) throw new WorkflowDefinitionError("publish_mode_changed", "这次发布是否需要审批刚刚有变化，请关闭后重新打开再提交");
    usableSteps(flow, tier);
    const version = await tx.workflowVersion.create({
      data: {
        workflowId,
        version: nextVersion,
        definitionJson: JSON.stringify(definition),
        contentHash: definitionHash(definition),
        dependenciesJson: JSON.stringify(preview.dependencies),
        runAsUserId: preview.runAs.id,
        submittedById: preview.runAs.id,
      },
      include: { workflow: { select: { name: true } } },
    });
    const what = rollbackFrom === null ? "" : `，回滚到 v${rollbackFrom}`;
    if (tier.mode !== "review") {
      await activateVersion(tx, version, preview.runAs.id);
      const how = `${tier.mode === "exempt" ? "免审发布" : "免审回滚"}：${TIER_BASIS[tier.mode]}`;
      await audit(tx, { entityType: VERSION_BIZ_TYPE, entityId: version.id, action: EXEMPT_ACTION, detail: `「${workflowName}」v${nextVersion}${what}，${how}${note && `。修改说明：${note}`}`, userId: preview.runAs.id });
      return { id: version.id, version: nextVersion, mode: tier.mode, approvalId: null };
    }
    const approval = await startApproval(tx, {
      flowKey: PUBLISH_FLOW_KEY,
      // 消息卡片只显示标题，在这里提醒审批人有副作用
      title: `发布工作流「${workflowName}」v${nextVersion}${what}${sideEffects.length ? `（${sideEffects.length} 项有副作用的操作）` : ""}`,
      applicantId: preview.runAs.id,
      bizType: VERSION_BIZ_TYPE,
      bizId: version.id,
      formData: approvalForm(preview, note),
    });
    await tx.workflowVersion.update({ where: { id: version.id }, data: { approvalInstanceId: approval.id } });
    await auditVersion(tx, version, "workflow_version_submitted", preview.runAs.id, what);
    return { id: version.id, version: nextVersion, mode: tier.mode, approvalId: approval.id };
  });
}

/** 把服务端草稿固化成新版本：必审的送审，免审的直接生效 */
export const submitWorkflowVersion = (root: RootClient, userId: string, workflowId: string, input: { baseRevision: number } & SubmitInput, options: PublishOptions = {}) =>
  submit(root, userId, workflowId, { baseRevision: input.baseRevision }, input, options);

/** 用历史版本的内容生成新版本，同样先判级；不改草稿 */
export const rollbackWorkflowVersion = (root: RootClient, userId: string, workflowId: string, input: { versionId: string } & SubmitInput, options: PublishOptions = {}) =>
  submit(root, userId, workflowId, { versionId: input.versionId }, input, options);

/** 提交前给提交人看的内容，与审批单一致；只读。steps 供页面算出实际审批人，免审时为空 */
export async function previewWorkflowPublish(client: DbClient, userId: string, workflowId: string, target: PublishTarget, options: PublishOptions = {}): Promise<PublishPreview & { steps: ApprovalStep[] }> {
  const { preview } = await prepareVersion(client, userId, workflowId, target, options);
  const flow = await client.approvalFlow.findUnique({ where: { key: PUBLISH_FLOW_KEY } });
  return { ...preview, steps: usableSteps(flow ?? { enabled: true, steps: JSON.stringify(FLOW_TEMPLATE.steps) }, preview.tier) };
}

// ───────────── 历史 ─────────────

/** 最近的版本，新的在前。能看流程内容的人都能看 */
export async function listWorkflowVersions(client: DbClient, userId: string, workflowId: string): Promise<WorkflowVersionItem[]> {
  const { actor } = await assertWorkflowAccess(client, userId, workflowId, "view");
  const { versions, ...workflow } = await client.workflow.findUniqueOrThrow({
    where: { id: workflowId },
    select: {
      ownerId: true,
      archivedAt: true,
      publishedVersionId: true,
      members: { where: { userId: actor.id }, select: { userId: true, role: true } },
      versions: { orderBy: { version: "desc" }, take: HISTORY, select: { id: true, version: true, status: true, contentHash: true, submittedById: true, createdAt: true, approvalInstanceId: true } },
    },
  });
  const [people, approvals, exempted] = await Promise.all([
    client.user.findMany({ where: { id: { in: versions.map((v) => v.submittedById) } }, select: PERSON }),
    client.approvalInstance.findMany({ where: { id: { in: versions.flatMap((v) => v.approvalInstanceId ?? []) } }, select: { id: true, formData: true } }),
    client.auditLog.findMany({ where: { entityType: VERSION_BIZ_TYPE, action: EXEMPT_ACTION, entityId: { in: versions.map((v) => v.id) } }, select: { entityId: true, detail: true } }),
  ]);
  const forms = new Map(approvals.map((a) => [a.id, parseFormData(a.formData)]));
  const canPublish = canOnWorkflow(actor, workflow, "publish") && !workflow.archivedAt && !versions.some((v) => v.status === "PENDING");
  return versions.map(({ submittedById, approvalInstanceId, ...v }) => {
    const form = forms.get(approvalInstanceId ?? "");
    const current = v.id === workflow.publishedVersionId;
    return {
      ...v,
      current,
      note: typeof form?.note === "string" ? form.note : null,
      rollbackFrom: typeof form?.rollbackFrom === "number" ? form.rollbackFrom : null,
      submittedBy: people.find((p) => p.id === submittedById) ?? null,
      approvalId: approvalInstanceId,
      exemption: exempted.find((a) => a.entityId === v.id)?.detail ?? null,
      canRollback: canPublish && v.status === "APPROVED" && !current,
    };
  });
}
