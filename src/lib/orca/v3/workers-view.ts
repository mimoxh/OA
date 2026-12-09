import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { cleanRequired, cleanText, filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";

function dto(w: {
  dispatchId: string; title: string | null; state: string; dispatchStatus: string | null; stage: string | null; liveness: string | null;
  activity: string | null; waitingOnHuman: boolean; retryOfDispatchId: string | null; orcaSessionId: string | null; lastSaid: string | null;
  startedAt: Date | null; settledAt: Date | null; updatedAt: Date; executorHostLabel: string | null; hostSetupId: string | null;
}) {
  return {
    dispatchId: w.dispatchId,
    title: cleanText(w.title),
    state: w.state,
    dispatchStatus: w.dispatchStatus,
    stage: w.stage,
    liveness: w.liveness,
    activity: cleanText(w.activity),
    waitingOnHuman: w.waitingOnHuman,
    retryOfDispatchId: w.retryOfDispatchId,
    orcaSessionId: w.orcaSessionId,
    lastSaid: cleanText(w.lastSaid),
    hostSetupId: w.hostSetupId,
    executorHostLabel: cleanText(w.executorHostLabel),
    startedAt: w.startedAt?.toISOString() ?? null,
    settledAt: w.settledAt?.toISOString() ?? null,
    updatedAt: w.updatedAt.toISOString(),
  };
}

/** Run objectives can contain global orchestration details; v3 runs are admin-only by design. */
export async function listV3Runs(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client); await assertOrcaView(client, user, "v3_runs");
  const access = await resolveV3Access(client, user);
  if (!access.admin) throw new OrcaPluginError(403, "forbidden", "Orca Run 列表仅管理员可见");
  const rows = await client.orcaRun.findMany({ where: { isContainer: false }, include: { instance: { select: { id: true, name: true } } }, orderBy: { lastSeenAt: "desc" }, take: 200 });
  return rows.map((r) => ({ id: r.id, orcaRunId: r.orcaRunId, objective: cleanRequired(r.objective), instance: { id: r.instance.id, name: cleanRequired(r.instance.name) }, lastSeenAt: r.lastSeenAt.toISOString() }));
}

export async function listV3Workers(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client); await assertOrcaView(client, user, "v3_workers");
  const access = await resolveV3Access(client, user);
  const rows = await client.orcaWorker.findMany({ orderBy: { updatedAt: "desc" }, take: 300 });
  return (await filterVisibleWorkers(client, access, rows)).map(dto);
}

export async function getV3Worker(client: DbClient, user: OrcaActor, dispatchId: string) {
  await assertOrcaPluginEnabled(client); await assertOrcaView(client, user, "v3_worker_detail");
  const row = await client.orcaWorker.findUnique({ where: { dispatchId } });
  if (!row) throw new OrcaPluginError(404, "not_found", "Worker 不存在");
  const access = await resolveV3Access(client, user);
  if (!(await filterVisibleWorkers(client, access, [row])).length) throw new OrcaPluginError(404, "not_found", "Worker 不存在或无权访问");
  return { ...dto(row), outputCursor: cleanText(row.outputCursor), originInstanceId: row.originInstanceId, executorInstanceId: row.executorInstanceId };
}
