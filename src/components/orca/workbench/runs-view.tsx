"use client";

import { useMemo, useState } from "react";
import { Input, Select } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import type { RunRow, WorkerRow } from "@/lib/orca/v3/dto";
import { fmtDuration, fmtRelative, workerSearchText, workerStateMeta, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import { Chip, ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { WorkerDrawer } from "./worker-drawer";

function WorkerLine({ w, onOpen }: { w: WorkerRow; onOpen: (dispatchId: string) => void }) {
  const meta = workerStateMeta(w.state);
  return (
    <div className="oa-row-hover cursor-pointer px-3 py-2.5" onClick={() => onOpen(w.dispatchId)} data-orca-worker-row>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <StateDot color={meta.color} />
        <div className="min-w-0 flex-1">
          <span className="text-[13.5px] text-ink">{w.title ?? "未命名派单"}</span>
          {w.agent && <Mono className="ml-2 text-[11.5px] text-ink-3">{w.agent}</Mono>}
        </div>
        <span className="text-[12px] text-ink-2">{meta.label}</span>
        {w.crossMachine ? (
          <span className="text-[12px] font-medium text-ink">
            {w.originInstanceName ?? "?"} → {w.executorInstanceName ?? "?"}
          </span>
        ) : (
          <span className="text-[12px] text-ink-3">{w.executorInstanceName ?? w.originInstanceName ?? ""}</span>
        )}
        {w.durationMs != null && <Mono className="text-[11.5px] text-ink-3">{fmtDuration(w.durationMs)}</Mono>}
        <span className="text-[11.5px] text-ink-4">{fmtRelative(w.updatedAt)}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-6 text-[12px] text-ink-3">
        {w.cachedOffline && (
          <span className="text-ink-4">离线缓存 · 截至 {fmtRelative(w.cachedAsOf)}</span>
        )}
        {w.projectName && (
          <span className="max-w-[200px] truncate">{w.projectName}{w.workspaceName ? ` › ${w.workspaceName}` : ""}</span>
        )}
        {w.item && (
          <OrcaLink
            href={`/orca?tab=bots&bot=${w.item.botId}&item=${encodeURIComponent(w.item.uid)}`}
            className="underline-offset-2 hover:underline"
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
          >
            Item <Mono className="text-[11px]">#{w.item.number ?? ""}</Mono>
          </OrcaLink>
        )}
        {w.task && (
          <OrcaLink href={`/pms/tasks/${w.task.id}`} className="underline-offset-2 hover:underline" onClick={(e: React.MouseEvent) => e.stopPropagation()}>
            <Mono className="text-[11.5px]">{w.task.code}</Mono>
          </OrcaLink>
        )}
        {w.lastSaid && <span className="min-w-0 max-w-full flex-1 truncate text-ink-4">{w.lastSaid}</span>}
        {w.waitingOnHuman && <Chip>等人回答</Chip>}
      </div>
    </div>
  );
}

export function RunsView({ nav, initialQ }: { nav: OrcaNav; initialQ?: string }) {
  const runsRes = useOrcaResource<RunRow[]>("/api/orca/runs", { refreshMs: 15_000, unwrapKey: "runs" });
  const workersRes = useOrcaResource<WorkerRow[]>("/api/orca/workers", { refreshMs: 15_000, unwrapKey: "workers" });
  const [mode, setMode] = useState<"runs" | "workers">("runs");
  const [instanceId, setInstanceId] = useState("");
  const [state, setState] = useState("");
  const [agent, setAgent] = useState("");
  const [project, setProject] = useState("");
  const [bot, setBot] = useState("");
  const [item, setItem] = useState("");
  const [q, setQ] = useState(initialQ ?? "");
  const [drawerWorker, setDrawerWorker] = useState<string | null>(nav.worker ?? null);
  // 深链同步：渲染期随 nav.worker 调整（React 认可的 adjust-state-during-render 模式）
  const [prevNavWorker, setPrevNavWorker] = useState(nav.worker);
  if (nav.worker !== prevNavWorker) {
    setPrevNavWorker(nav.worker);
    setDrawerWorker(nav.worker ?? null);
  }

  const workers = useMemo(() => workersRes.data ?? [], [workersRes.data]);
  const filtered = useMemo(
    () => workers.filter((w) => {
      if (instanceId && w.executorInstanceId !== instanceId && w.originInstanceId !== instanceId) return false;
      if (state && w.state !== state) return false;
      if (agent && w.agent !== agent) return false;
      if (project && w.orcaProjectId !== project) return false;
      if (bot && w.item?.botId !== bot) return false;
      if (item && w.item?.uid !== item) return false;
      if (q && !workerSearchText(w).toLowerCase().includes(q.toLowerCase())) return false;
      return true;
    }),
    [workers, instanceId, state, agent, project, bot, item, q],
  );
  const instances = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workers) {
      if (w.executorInstanceId && w.executorInstanceName) m.set(w.executorInstanceId, w.executorInstanceName);
      if (w.originInstanceId && w.originInstanceName) m.set(w.originInstanceId, w.originInstanceName);
    }
    return [...m.entries()];
  }, [workers]);
  const states = useMemo(() => [...new Set(workers.map((w) => w.state))], [workers]);
  const agents = useMemo(() => [...new Set(workers.map((w) => w.agent).filter((x): x is string => !!x))], [workers]);
  const projects = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workers) if (w.orcaProjectId && w.projectName) m.set(w.orcaProjectId, w.projectName);
    return [...m.entries()];
  }, [workers]);
  const bots = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workers) if (w.item) m.set(w.item.botId, w.item.botName);
    return [...m.entries()];
  }, [workers]);
  const items = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workers) if (w.item) m.set(w.item.uid, `#${w.item.number ?? ""} ${w.item.botName}`);
    return [...m.entries()];
  }, [workers]);
  const runs = useMemo(() => runsRes.data ?? [], [runsRes.data]);
  const workersByRun = useMemo(() => {
    const m = new Map<string, WorkerRow[]>();
    for (const w of filtered) {
      if (!w.orcaRunId) continue;
      const list = m.get(w.orcaRunId) ?? [];
      list.push(w);
      m.set(w.orcaRunId, list);
    }
    return m;
  }, [filtered]);

  const loading = !runsRes.data && runsRes.loading;
  const error = !runsRes.data && runsRes.error ? runsRes.error : null;
  if (loading) return <LoadingRow />;
  if (error) return <ErrorRow error={error} onRetry={runsRes.refresh} />;

  const openWorker = (dispatchId: string) => setDrawerWorker(dispatchId);

  return (
    <div className="space-y-4" data-orca-runs-view>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          options={[{ value: "runs", label: "按 Run 聚合" }, { value: "workers", label: "按 Worker 列表" }]}
          value={mode}
          onChange={(v) => setMode(v as "runs" | "workers")}
        />
        <Select value={instanceId} onChange={(e) => setInstanceId(e.target.value)} className="w-32">
          <option value="">全部主机</option>
          {instances.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </Select>
        <Select value={state} onChange={(e) => setState(e.target.value)} className="w-28">
          <option value="">全部状态</option>
          {states.map((s) => (
            <option key={s} value={s}>{workerStateMeta(s).label}</option>
          ))}
        </Select>
        <Select value={agent} onChange={(e) => setAgent(e.target.value)} className="w-28">
          <option value="">全部 Agent</option>
          {agents.map((a) => (
            <option key={a} value={a}>{a}</option>
          ))}
        </Select>
        <Select value={project} onChange={(e) => setProject(e.target.value)} className="w-36">
          <option value="">全部项目</option>
          {projects.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </Select>
        <Select value={bot} onChange={(e) => { setBot(e.target.value); if (!e.target.value) setItem(""); }} className="w-32">
          <option value="">全部 Bot</option>
          {bots.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </Select>
        <Select value={item} onChange={(e) => setItem(e.target.value)} className="w-32">
          <option value="">全部 Item</option>
          {items.filter(([uid]) => !bot || workers.some((w) => w.item?.uid === uid && w.item.botId === bot)).map(([uid, label]) => (
            <option key={uid} value={uid}>{label}</option>
          ))}
        </Select>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="标题 / 工作区 / 项目…" className="w-40" />
      </div>
      {workersRes.error && <ErrorRow error={workersRes.error} onRetry={workersRes.refresh} />}

      {mode === "workers" ? (
        <div className="divide-y divide-line rounded-[9px] border border-line">
          {filtered.length === 0 && <div className="px-3 py-8 text-center text-[12.5px] text-ink-4">没有匹配的 Worker</div>}
          {filtered.map((w) => (
            <WorkerLine key={w.dispatchId} w={w} onOpen={openWorker} />
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          {runs.length === 0 && <div className="rounded-[9px] border border-line px-3 py-8 text-center text-[12.5px] text-ink-4">暂无 Run</div>}
          {runs.map((r) => {
            const list = workersByRun.get(r.orcaRunId) ?? [];
            return (
              <div key={r.id} className="rounded-[9px] border border-line">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-3 py-2 text-[12.5px]">
                  <span className="min-w-0 flex-1 truncate font-medium text-ink">{r.objective}</span>
                  <span className="text-ink-3">{r.instance.name}</span>
                  <span className="inline-flex items-center gap-1 text-ink-2">
                    <StateDot color={r.runningCount > 0 ? "blue" : "gray"} />
                    <Mono>{r.runningCount}</Mono> 运行中 / <Mono>{r.workerCount}</Mono>
                  </span>
                  <span className="text-[11.5px] text-ink-4">{fmtRelative(r.lastSeenAt)}</span>
                </div>
                <div className="divide-y divide-line">
                  {list.length === 0 && <div className="px-3 py-2 text-[12px] text-ink-4">没有匹配筛选条件的 Worker</div>}
                  {list.map((w) => (
                    <WorkerLine key={w.dispatchId} w={w} onOpen={openWorker} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {drawerWorker && <WorkerDrawer dispatchId={drawerWorker} onClose={() => setDrawerWorker(null)} onMutated={() => { workersRes.refresh(); runsRes.refresh(); }} />}
    </div>
  );
}
