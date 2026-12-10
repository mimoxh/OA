"use client";

import { useMemo, useState } from "react";
import { Dot } from "@/components/ui/badge";
import { Input, Select } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import type { LogicalProjectRow, BotRow } from "@/lib/orca/v3/dto";
import { PROJECT_CATEGORY_META, projectMatchesFilter, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import { ErrorRow, LoadingRow, Mono, OrcaLink, StateDot } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { useOrcaNav } from "./use-orca-nav";
import { BindProjectButtonGroup, ProjectDetail } from "./project-detail";
import type { WorkbenchOptions } from "./orca-workbench";

export function ProjectsView({ nav, options, onMutated }: { nav: OrcaNav; options: WorkbenchOptions; onMutated: () => void }) {
  const { go } = useOrcaNav();
  const res = useOrcaResource<LogicalProjectRow[]>("/api/orca/projects", { refreshMs: 30_000, unwrapKey: "projects" });
  const botsRes = useOrcaResource<BotRow[]>("/api/orca/bots", { refreshMs: 30_000, unwrapKey: "bots" });
  const [category, setCategory] = useState("all");
  const [instanceId, setInstanceId] = useState("");
  const [bound, setBound] = useState<"all" | "bound" | "unbound">("all");
  const [hasAgent, setHasAgent] = useState(false);
  const [q, setQ] = useState(nav.q ?? "");

  const rows = useMemo(() => res.data ?? [], [res.data]);
  const filtered = useMemo(
    () => rows.filter((r) => projectMatchesFilter(r, { category, instanceId: instanceId || undefined, bound, hasActiveAgent: hasAgent, q })),
    [rows, category, instanceId, bound, hasAgent, q],
  );
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length };
    for (const r of rows) c[r.category] = (c[r.category] ?? 0) + 1;
    return c;
  }, [rows]);
  const instances = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of rows) for (const i of r.instances) m.set(i.id, i.name);
    return [...m.entries()];
  }, [rows]);

  if (nav.project) {
    return <ProjectDetail projectId={nav.project} bots={botsRes.data ?? []} options={options} onMutated={() => { res.refresh(); onMutated(); }} />;
  }

  if (!res.data && res.loading) return <LoadingRow />;
  if (!res.data && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;

  return (
    <div className="space-y-4" data-orca-projects-view>
      <div className="flex flex-wrap items-center gap-2">
        {/* 5 项分类在 390px 视口放不下：自身横向滚动，绝不撑宽页面 */}
        <div className="max-w-full overflow-x-auto" data-orca-project-categories>
        <SegmentedControl
          options={[
            { value: "all", label: "全部", count: counts.all },
            { value: "cross_git", label: "跨机 Git", count: counts.cross_git ?? 0 },
            { value: "single_git", label: "单机 Git", count: counts.single_git ?? 0 },
            { value: "local_git", label: "本机无远端 Git", count: counts.local_git ?? 0 },
            { value: "folder", label: "文件夹", count: counts.folder ?? 0 },
          ]}
          value={category}
          onChange={setCategory}
        />
        </div>
        <Select value={instanceId} onChange={(e) => setInstanceId(e.target.value)} className="w-36">
          <option value="">全部主机</option>
          {instances.map(([id, name]) => (
            <option key={id} value={id}>{name}</option>
          ))}
        </Select>
        <Select value={bound} onChange={(e) => setBound(e.target.value as typeof bound)} className="w-28">
          <option value="all">全部</option>
          <option value="bound">已绑定</option>
          <option value="unbound">未绑定</option>
        </Select>
        <Checkbox checked={hasAgent} onChange={(e) => setHasAgent(e.target.checked)} label="有活跃 Agent" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="名称 / 别名 / 远端…" className="w-48" />
      </div>
      {res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}
      <div className="divide-y divide-line rounded-[9px] border border-line">
        {filtered.length === 0 && <div className="px-3 py-8 text-center text-[12.5px] text-ink-4">没有匹配的逻辑项目</div>}
        {filtered.map((r) => {
          const cat = PROJECT_CATEGORY_META[r.category] ?? { label: r.category, color: "gray" as const };
          return (
            <div key={r.id} className="oa-row-hover cursor-pointer px-3 py-2.5" onClick={() => go({ tab: "projects", project: r.id })} data-orca-project-row>
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
                <div className="flex min-w-0 flex-1 basis-[180px] items-center gap-2">
                  <StateDot color={cat.color} />
                  <span className="block min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink" title={r.displayName} data-orca-project-title>{r.displayName}</span>
                  {r.aliases.length > 0 && <span className="hidden min-w-0 max-w-[40%] shrink truncate text-[12px] text-ink-4 sm:block">{r.aliases.join(" / ")}</span>}
                  <span className="shrink-0 text-[12px] text-ink-3" data-orca-project-category>{cat.label}</span>
                </div>
                <span className="min-w-0 max-w-[150px] truncate text-[12px] text-ink-3" title={r.remote.summary}>{r.remote.summary}</span>
                <span className="inline-flex shrink-0 items-center gap-1">
                  {r.instances.map((i) => (
                    <Dot key={i.id} color={!i.online ? "gray" : i.dirExists ? "green" : "orange"} />
                  ))}
                </span>
                <Mono className="text-[11.5px] text-ink-3">工作区 {r.worktreeCount} · 活跃 Agent {r.activeAgentCount}</Mono>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 pl-5" onClick={(e) => e.stopPropagation()}>
                {r.boundProjects.length > 0 ? (
                  r.boundProjects.map((b) => (b.restricted ? (
                    <span key={b.projectId} className="text-[12px] text-ink-4" data-orca-restricted-project>{b.name}</span>
                  ) : (
                    <OrcaLink key={b.projectId} href={`/pms/projects/${b.projectId}?view=orca`} className="text-[12px] text-ink-2 underline-offset-2 hover:underline">
                      [{b.code}] {b.name}
                    </OrcaLink>
                  )))
                ) : (
                  <BindProjectButtonGroup project={r} bots={botsRes.data ?? []} oaProjects={options.projects} onDone={() => { res.refresh(); onMutated(); }} />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
