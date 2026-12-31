/**
 * HTTP 连接、MCP Server、外部数据库与 Skill 被谁引用（不依赖 next/*）。能否删除、列表里的引用数都以这里为准。
 *
 * - 算引用：草稿、待审版本、当前生效版本、未结束的运行（含已归档流程的）；连接与 MCP Server 另算 Skill 的最新修订，
 *   以及上述各处还在用的旧修订。历史版本不算，回滚时由 publish.ts 按此刻的登记重新检查。
 * - 流程名称只给能打开该流程的人，其余只计数；workflow:manage 没有旁路。
 * - 删除要在事务里先写一次再调用 deletionBlocker：拿到 SQLite 写锁后，读到的引用才不会过期。
 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { parseDefinitionJson } from "../core/schema";
import type { WorkflowNode } from "../core/types";
import type { ReferenceCounts, ReferenceKind, ReferencePlace, WorkflowReferences } from "../connect/references-shared";
import type { WorkflowDependency } from "../publish-shared";
import { assertWorkflowPermission, workflowScopeWhere } from "./access";

export type ReferenceUsage = {
  workflows: Map<string, Set<ReferencePlace>>;
  /** 最新修订在用的 Skill：id → 名称 */
  skills: Map<string, string>;
  /** 查 Skill 时：流程 → 生效版本锁定的修订 */
  live: Map<string, number>;
};

const ACTIVE_RUN = ["QUEUED", "RUNNING", "WAITING"];
const PLACES: readonly ReferencePlace[] = ["draft", "pending", "published", "run"];
const NODE_KEY: Record<ReferenceKind, string> = { connection: "connectionId", mcp_server: "serverId", database: "databaseId", skill: "skillId" };

/** dependenciesJson 为空表示没有固定过，按 Skill 的最新修订算 */
type Source = { workflowId: string; place: ReferencePlace; definitionJson: string; dependenciesJson?: string };

async function loadSources(client: DbClient, contains: readonly string[]): Promise<Source[]> {
  const matches = (field: "draftJson" | "definitionJson") => contains.map((c) => ({ [field]: { contains: c } }));
  const [drafts, versions, runs] = await Promise.all([
    client.workflow.findMany({ where: { OR: matches("draftJson") }, select: { id: true, draftJson: true } }),
    // 先不取内容，历史版本可能很多
    client.workflowVersion.findMany({ where: { status: { in: ["PENDING", "APPROVED"] }, OR: matches("definitionJson") }, select: { id: true, status: true, workflow: { select: { publishedVersionId: true } } } }),
    client.workflowRun.findMany({ where: { status: { in: ACTIVE_RUN }, OR: matches("definitionJson") }, select: { workflowId: true, definitionJson: true, version: { select: { dependenciesJson: true } } } }),
  ]);
  const current = versions.filter((v) => v.status === "PENDING" || v.workflow.publishedVersionId === v.id).map((v) => v.id);
  const inUse = await client.workflowVersion.findMany({ where: { id: { in: current } }, select: { workflowId: true, status: true, definitionJson: true, dependenciesJson: true } });
  return [
    ...drafts.map((w): Source => ({ workflowId: w.id, place: "draft", definitionJson: w.draftJson })),
    ...inUse.map(({ status, ...v }): Source => ({ ...v, place: status === "PENDING" ? "pending" : "published" })),
    ...runs.map((r): Source => ({ workflowId: r.workflowId, place: "run", definitionJson: r.definitionJson, dependenciesJson: r.version?.dependenciesJson })),
  ];
}

const targetOf = (kind: ReferenceKind, n: WorkflowNode): string | undefined =>
  kind === "database" ? (n.type === "sql" && n.config.source === "external" ? (n.config.databaseId ?? undefined) : undefined) : kind === "connection" && n.type === "http" ? n.config.connectionId : kind === "mcp_server" && n.type === "mcp" ? n.config.serverId : kind === "skill" && n.type === "skill" ? n.config.skillId : undefined;

/** 修订里的连接或 Server id；内容无法识别时同样按出现过的 id 处理 */
function configTarget(kind: ReferenceKind, json: string, ids: readonly string[]): string {
  try {
    return String((JSON.parse(json) as Record<string, unknown>)[NODE_KEY[kind]]);
  } catch {
    return ids.find((id) => json.includes(id)) ?? "";
  }
}

type SkillTargets = { name: string; latest: number; byRevision: Map<number, string> };

/** 封装了连接或 MCP 工具的 Skill，各修订用到的 id */
async function loadSkillTargets(client: DbClient, kind: ReferenceKind, ids: readonly string[]): Promise<Map<string, SkillTargets>> {
  if (kind !== "connection" && kind !== "mcp_server") return new Map();
  const rows = await client.workflowSkill.findMany({ where: { kind: kind === "connection" ? "http" : "mcp" }, select: { id: true, name: true, revisions: { select: { revision: true, configJson: true } } } });
  return new Map(
    rows.map((s) => [
      s.id,
      { name: s.name, latest: Math.max(0, ...s.revisions.map((r) => r.revision)), byRevision: new Map(s.revisions.map((r) => [r.revision, configTarget(kind, r.configJson, ids)])) },
    ]),
  );
}

/** ids 里每一个的引用；没有引用的也有一项 */
export async function loadReferences(client: DbClient, kind: ReferenceKind, ids: readonly string[]): Promise<Map<string, ReferenceUsage>> {
  const found = new Map(ids.map((id): [string, ReferenceUsage] => [id, { workflows: new Map(), skills: new Map(), live: new Map() }]));
  if (!ids.length) return found;
  // 只查一个时按 id 找；经由 Skill 的引用在定义里只有 skillId
  const direct = ids.length === 1 ? ids[0] : `"${NODE_KEY[kind]}"`;
  const [sources, skills] = await Promise.all([loadSources(client, kind === "skill" || kind === "database" ? [direct] : [direct, '"skillId"']), loadSkillTargets(client, kind, ids)]);

  for (const [id, s] of skills) found.get(s.byRevision.get(s.latest) ?? "")?.skills.set(id, s.name);
  for (const { workflowId, place, definitionJson, dependenciesJson } of sources) {
    const pinned = new Map((JSON.parse(dependenciesJson ?? "[]") as WorkflowDependency[]).flatMap((d) => (d.kind === "skill" ? [[d.id, d.revision] as const] : [])));
    const parsed = parseDefinitionJson(definitionJson);
    // 解析不了的旧内容也不能漏掉：按文本里出现过 id 处理
    const used = parsed.ok
      ? parsed.definition.nodes.map((n) => {
          const skill = n.type === "skill" ? skills.get(n.config.skillId) : undefined;
          return skill && n.type === "skill" ? skill.byRevision.get(pinned.get(n.config.skillId) ?? skill.latest) : targetOf(kind, n);
        })
      : ids.filter((id) => definitionJson.includes(id));
    for (const id of used) {
      const usage = id === undefined ? undefined : found.get(id);
      if (!usage || id === undefined) continue;
      usage.workflows.set(workflowId, (usage.workflows.get(workflowId) ?? new Set()).add(place));
      const revision = pinned.get(id);
      if (kind === "skill" && place === "published" && revision) usage.live.set(workflowId, revision);
    }
  }
  return found;
}

export const countReferences = (u: ReferenceUsage | undefined): ReferenceCounts => ({ workflows: u?.workflows.size ?? 0, skills: u?.skills.size ?? 0 });

/** 按查看人能否打开流程拆开：能打开的给名称，其余只给数量 */
export async function visibleWorkflows(client: DbClient, userId: string, usage: ReferenceUsage): Promise<Pick<WorkflowReferences, "workflows" | "hidden">> {
  const actor = await assertWorkflowPermission(client, userId, "workflow:manage");
  const rows = await client.workflow.findMany({ where: { AND: [workflowScopeWhere(actor, "content"), { id: { in: [...usage.workflows.keys()] } }] }, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } });
  return { workflows: rows.map((w) => ({ ...w, places: PLACES.filter((p) => usage.workflows.get(w.id)!.has(p)) })), hidden: usage.workflows.size - rows.length };
}

/** 引用列表，要求 workflow:manage */
export async function findReferences(client: DbClient, userId: string, kind: ReferenceKind, id: string): Promise<WorkflowReferences> {
  await assertWorkflowPermission(client, userId, "workflow:manage");
  const usage = (await loadReferences(client, kind, [id])).get(id)!;
  return { ...(await visibleWorkflows(client, userId, usage)), skills: [...usage.skills].map(([skillId, name]) => ({ id: skillId, name })) };
}

/** 还有引用时返回不能删除的原因，只含数量 */
export async function deletionBlocker(client: DbClient, kind: ReferenceKind, target: { id: string; name: string }): Promise<string | null> {
  const { workflows, skills } = countReferences((await loadReferences(client, kind, [target.id])).get(target.id));
  const users = [workflows && `${workflows} 个流程`, skills && `${skills} 个 Skill`].filter(Boolean).join("和 ");
  return users ? `「${target.name}」正被 ${users}使用，不能删除，可以停用` : null;
}
