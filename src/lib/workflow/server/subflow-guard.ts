/**
 * 子流程的防环、层数与引用检查（不依赖 next/*）。审批回调（publish-approval.ts）会引用这里，不能带上执行器与节点。
 *
 * 直接读定义的原始 JSON，不经 parseDefinitionJson：认不出的旧内容也不能漏掉引用。
 * 查环从目标流程往下走，按流程判断，不看版本：引用了当前流程的任何一个在用版本都算成环。
 */
import "server-only";
import type { DbClient } from "@/lib/db";
import type { WorkflowDependency } from "../publish-shared";
import { MAX_CHAIN_DEPTH } from "./events";

export const SUBFLOW_TYPE = "subflow";
/** 最外层运行之下最多几层子流程。与事件触发流程共用 chainDepth，两种方式合计 */
export const MAX_SUBFLOW_DEPTH = MAX_CHAIN_DEPTH;

type SubflowRef = { nodeId: string; workflowId: string };
type LockedRef = { workflowId: string; versionId: string | null };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** 定义里的子流程节点；还没选目标的不列 */
export function subflowRefs(definition: unknown): SubflowRef[] {
  const nodes = isRecord(definition) && Array.isArray(definition.nodes) ? (definition.nodes as unknown[]) : [];
  return nodes.flatMap((n) => (isRecord(n) && n.type === SUBFLOW_TYPE && isRecord(n.config) && typeof n.config.workflowId === "string" && n.config.workflowId ? [{ nodeId: String(n.id), workflowId: n.config.workflowId }] : []));
}

/** 送审时锁定的子流程版本；没有锁定的为 null */
export const lockedVersionOf = (dependenciesJson: string, workflowId: string): string | null => {
  const found = (JSON.parse(dependenciesJson) as WorkflowDependency[]).find((d) => d.kind === "subflow" && d.id === workflowId);
  return found?.kind === "subflow" ? found.versionId : null;
};

const refsOfVersion = (v: { definitionJson: string; dependenciesJson: string }): LockedRef[] => subflowRefs(JSON.parse(v.definitionJson)).map(({ workflowId }) => ({ workflowId, versionId: lockedVersionOf(v.dependenciesJson, workflowId) }));

// ───────────── 防环 ─────────────

export type GuardOptions = {
  /**
   * 目标流程的哪些版本算数。pending（默认，保存与送审时）：生效、锁定与审批中的；published（审批通过时）：不含审批中的，
   * 否则两个互相引用的版本谁也通过不了；locked（运行时）：只看实际会执行的，不受子流程之后发布的版本影响。
   */
  scope?: "pending" | "published" | "locked";
  /** 锁定的目标版本 */
  versionId?: string | null;
};

export class SubflowError extends Error {
  constructor(
    readonly code: "cycle" | "too_deep",
    message: string,
  ) {
    super(message);
    this.name = "SubflowError";
  }
}

/** 一批引用此刻会用到的版本里，又引用了哪些流程 */
async function nextRefs(client: DbClient, refs: readonly LockedRef[], scope: NonNullable<GuardOptions["scope"]>): Promise<LockedRef[]> {
  const current = refs.filter((r) => scope !== "locked" || !r.versionId).map((r) => r.workflowId);
  const published = await client.workflow.findMany({ where: { id: { in: current }, publishedVersionId: { not: null } }, select: { publishedVersionId: true } });
  const ids = [...refs.flatMap((r) => r.versionId ?? []), ...published.map((w) => w.publishedVersionId!)];
  const versions = await client.workflowVersion.findMany({
    where: { definitionJson: { contains: `"${SUBFLOW_TYPE}"` }, OR: [{ id: { in: ids } }, ...(scope === "pending" ? [{ workflowId: { in: current }, status: "PENDING" }] : [])] },
    select: { definitionJson: true, dependenciesJson: true },
  });
  return [...new Map(versions.flatMap(refsOfVersion).map((r) => [`${r.workflowId}@${r.versionId}`, r])).values()];
}

/**
 * workflowId 能否把 targetWorkflowId 当作子流程：直接或间接引用回自己，或嵌套超过上限时抛 SubflowError。
 * 保存、送审、审批通过与运行时都要调用。送审与审批须在已经写过一次的事务里调用：拿到 SQLite 写锁后，两个流程同时互相引用时后一个才看得到前一个。
 * 运行时的层数由 chainDepth 判断，这里只查环。
 */
export async function assertNoSubflowCycle(client: DbClient, workflowId: string, targetWorkflowId: string, { scope = "pending", versionId = null }: GuardOptions = {}): Promise<void> {
  if (workflowId === targetWorkflowId) throw new SubflowError("cycle", "流程不能把自己当作子流程，会形成循环");
  let level: LockedRef[] = [{ workflowId: targetWorkflowId, versionId }];
  // 每下一层都要数，层数有上限，不会因别处已有的环停不下来
  for (let depth = 1; level.length; depth++) {
    if (depth > MAX_SUBFLOW_DEPTH) {
      if (scope === "locked") return;
      throw new SubflowError("too_deep", `子流程最多嵌套 ${MAX_SUBFLOW_DEPTH} 层`);
    }
    level = await nextRefs(client, level, scope);
    if (level.some((r) => r.workflowId === workflowId)) throw new SubflowError("cycle", "选择的子流程直接或间接引用了当前流程，会形成循环");
  }
}

/** 逐个检查定义里的子流程节点。dependenciesJson 是这个版本锁定的内容，草稿没有 */
export async function assertSubflowsAllowed(client: DbClient, workflowId: string, definition: unknown, { scope, dependenciesJson = "[]" }: { scope?: GuardOptions["scope"]; dependenciesJson?: string } = {}): Promise<void> {
  for (const target of new Set(subflowRefs(definition).map((r) => r.workflowId))) await assertNoSubflowCycle(client, workflowId, target, { scope, versionId: lockedVersionOf(dependenciesJson, target) });
}

// ───────────── 引用保护 ─────────────

/** published、pending：生效、审批中的版本；run：没结束的正式运行；locked：被别的在用版本锁定的旧版本 */
export type ReferencerPlace = "published" | "pending" | "run" | "locked";
export type SubflowReferencer = { id: string; name: string; places: ReferencerPlace[] };

/**
 * 正在把 subflowId 当作子流程的流程。草稿不算，否则任何人存一份草稿就能让别人停用不了自己的流程；已归档的流程不会再运行，也不算，但没结束的运行仍算。
 * 含流程名称，不能直接给没有权限的人看。
 */
export async function findSubflowReferencers(client: DbClient, subflowId: string): Promise<SubflowReferencer[]> {
  const uses = { definitionJson: { contains: `"${SUBFLOW_TYPE}"` } };
  // 历史版本可能很多，先不取内容
  const candidates = await client.workflowVersion.findMany({ where: { ...uses, status: { in: ["PENDING", "APPROVED"] }, workflow: { archivedAt: null } }, select: { id: true, status: true, workflow: { select: { publishedVersionId: true } } } });
  const runs = await client.workflowRun.findMany({ where: { ...uses, mode: "LIVE", status: { in: ["QUEUED", "RUNNING", "WAITING"] }, versionId: { not: null } }, distinct: ["versionId"], select: { versionId: true } });
  let batch = [
    ...candidates.flatMap((v): [string, ReferencerPlace][] => (v.status === "PENDING" ? [[v.id, "pending"]] : v.workflow.publishedVersionId === v.id ? [[v.id, "published"]] : [])),
    ...runs.map((r): [string, ReferencerPlace] => [r.versionId!, "run"]),
  ];
  const seen = new Set<string>();
  const found = new Map<string, SubflowReferencer>();
  while (batch.length) {
    const versions = await client.workflowVersion.findMany({ where: { ...uses, id: { in: batch.map(([id]) => id) } }, select: { id: true, workflowId: true, definitionJson: true, dependenciesJson: true, workflow: { select: { name: true } } } });
    const locked: string[] = [];
    for (const v of versions) {
      const refs = refsOfVersion(v);
      for (const [, place] of batch.filter(([id]) => id === v.id && refs.some((r) => r.workflowId === subflowId))) {
        const entry = found.get(v.workflowId) ?? { id: v.workflowId, name: v.workflow.name, places: [] };
        if (!entry.places.includes(place)) entry.places.push(place);
        found.set(v.workflowId, entry);
      }
      if (!seen.has(v.id)) locked.push(...refs.flatMap((r) => r.versionId ?? []));
      seen.add(v.id);
    }
    batch = [...new Set(locked)].filter((id) => !seen.has(id)).map((id) => [id, "locked"]);
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** 被引用时返回不能停用或归档的原因，只含数量 */
export async function subflowBlocker(client: DbClient, workflowId: string, action: "停用" | "归档"): Promise<string | null> {
  const { length } = await findSubflowReferencers(client, workflowId);
  return length ? `有 ${length} 个流程正把它当作子流程，不能${action}。请先在那些流程里去掉引用并重新发布，或等它们的运行结束` : null;
}
