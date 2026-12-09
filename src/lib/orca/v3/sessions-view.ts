import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { accessibleOaProject, cleanRequired, cleanText, resolveV3Access, stripJsonHostPaths } from "@/lib/orca/v3/access";
import { mapSessionSummary } from "@/lib/orca/service";
import { taskCode } from "@/lib/pms/task-project";
import { hasOrcaAdmin } from "@/lib/orca/guard";

export type V3SessionListInput = {
  q?: string; cursor?: string; limit?: number; offset?: number;
  botId?: string; repoId?: string; hostId?: string; kind?: string; scope?: "all"|"shared"|"private"; projectId?: string;
};

function rowText(r: { title: string; lastAsked: string | null; lastSaid: string | null }, entries: { content: string }[]) {
  return { title: r.title, lastAsked: r.lastAsked, lastSaid: r.lastSaid, entries };
}

export async function listV3Sessions(client: DbClient, user: OrcaActor, input: V3SessionListInput) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_sessions");
  const access = await resolveV3Access(client, user);
  const admin = hasOrcaAdmin(user);
  if (!admin && input.scope === "private") throw new OrcaPluginError(403, "forbidden", "未共享的 Orca 私人会话仅对管理员可见");
  const limit = Math.max(1, Math.min(100, input.limit ?? 40));
  const offset = Math.max(0, input.offset ?? 0);
  const q = input.q?.trim().slice(0, 120) || "";
  const clauses: Record<string, unknown>[] = [];
  if (!admin) {
    const ids = [...(access.projectIds ?? [])];
    if (!ids.length) return { items: [], total: 0, nextCursor: null };
    clauses.push({ sharedProjectId: input.projectId && ids.includes(input.projectId) ? input.projectId : { in: ids } });
  } else {
    if (input.scope === "shared") clauses.push({ sharedProjectId: { not: null } });
    if (input.scope === "private") clauses.push({ sharedProjectId: null });
    if (input.projectId) clauses.push({ sharedProjectId: input.projectId });
  }
  if (input.botId) clauses.push({ botId: input.botId });
  if (input.repoId) clauses.push({ repoId: input.repoId });
  if (input.hostId) clauses.push({ hostId: input.hostId });
  if (input.kind && ["bot_chat","workspace_agent","worker_dispatch"].includes(input.kind)) clauses.push({ sessionKind: input.kind });
  if (q) clauses.push({ OR: [{ title: { contains: q } }, { lastAsked: { contains: q } }, { lastSaid: { contains: q } }, { entries: { some: { content: { contains: q } } } }] });
  const rows = await client.orcaSession.findMany({
    where: clauses.length ? { AND: clauses } : {},
    include: {
      host: { select: { name: true } }, bot: { select: { name: true } }, repo: { select: { displayName: true } }, sharedProject: { select: { name: true, code: true } },
      entries: q ? { orderBy: { seq: "asc" }, take: 200, select: { content: true, seq: true } } : false,
    },
    orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
    take: 2000,
  });
  const filteredRows = q ? rows.filter((r) => rowText(r, r.entries).title.includes(q) || (r.lastAsked ?? "").includes(q) || (r.lastSaid ?? "").includes(q) || r.entries.some((e) => e.content.includes(q))) : rows;

  // 先按 orcaSessionId 去重，再分页； owning instance 行优先。
  const unique = new Map<string, typeof filteredRows[number]>();
  for (const s of filteredRows) {
    const old = unique.get(s.orcaSessionId);
    if (!old || (!!s.instanceId && !old.instanceId)) unique.set(s.orcaSessionId, s);
  }
  let deduped = [...unique.values()].sort((a,b)=> b.lastActivityAt.getTime()-a.lastActivityAt.getTime() || a.id.localeCompare(b.id));
  if (input.cursor) {
    const [ts, id] = input.cursor.split("|");
    const t = Number(ts);
    deduped = deduped.filter((r) => r.lastActivityAt.getTime() < t || (r.lastActivityAt.getTime() === t && r.id > id));
  }
  const total = deduped.length;
  const page = deduped.slice(offset, offset + limit);

  const setupIds = page.map((r)=>r.hostSetupId).filter((x): x is string =>!!x);
  const setups = await client.orcaHostSetup.findMany({ where: { id: { in: setupIds } }, include: { project: { select: { customName: true, displayName: true } }, instance: { select: { name: true } } } });
  const setupById = new Map(setups.map((s)=>[s.id,s]));
  const sessionIds = page.map((r)=>r.id);
  const sessionOrcaIds = page.map((r)=>r.orcaSessionId);
  const dispatchIds = page.map((r)=>r.dispatchId).filter((x): x is string =>!!x);
  const linkedRuns = await client.taskOrcaRun.findMany({ where: { OR: [
    { sourceSessionId: { in: sessionIds } }, { planSessionId: { in: sessionOrcaIds } }, { devSessionId: { in: sessionOrcaIds } }, { qaSessionId: { in: sessionOrcaIds } }, { remoteDispatchId: { in: dispatchIds } },
  ] }, include: { task: { select: { id: true, no: true, project: { select: { code: true } } } } } });
  const visibleRuns = linkedRuns.filter((r)=>accessibleOaProject(access,r.projectId));

  const items = page.map((s) => {
    const base = mapSessionSummary(s);
    const setup = s.hostSetupId ? setupById.get(s.hostSetupId) : null;
    const linked = visibleRuns.find((r)=>r.sourceSessionId===s.id || r.planSessionId===s.orcaSessionId || r.devSessionId===s.orcaSessionId || r.qaSessionId===s.orcaSessionId || (!!s.dispatchId && r.remoteDispatchId===s.dispatchId));
    const matchedEntry = q ? s.entries.find((e)=>e.content.includes(q)) : null;
    const scalarMatch = q ? (s.title.includes(q) ? s.title : s.lastAsked?.includes(q) ? s.lastAsked : s.lastSaid?.includes(q) ? s.lastSaid : null) : null;
    return stripJsonHostPaths({
      ...base,
      instanceName: setup?.instance?.name ? cleanRequired(setup.instance.name) : null,
      projectName: setup?.project ? cleanRequired(setup.project.customName || setup.project.displayName) : null,
      chatKind: s.chatKind,
      groupKey: s.groupKey,
      dispatchId: s.dispatchId,
      linkedTaskId: linked?.taskId ?? null,
      linkedTaskCode: linked ? taskCode(linked.task) : null,
      snippet: q ? cleanText(matchedEntry?.content ?? scalarMatch)?.slice(0,240) ?? null : null,
    });
  });
  const last = items[items.length-1];
  const lastRow = last ? page[page.length-1] : null;
  return { items, total, nextCursor: lastRow && offset+limit<total ? `${lastRow.lastActivityAt.getTime()}|${lastRow.id}` : null };
}
