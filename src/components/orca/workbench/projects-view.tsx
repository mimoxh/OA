"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Bot, MessageSquareText, ListTodo } from "lucide-react";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import type { LogicalProjectRow, BotRow } from "@/lib/orca/v3/dto";
import { PROJECT_CATEGORY_META, boundProjectHref, fmtRelative, projectMatchesFilter, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import { ErrorRow, LoadingRow, Mono, OrcaLink } from "./parts";
import { useOrcaResource } from "./use-orca-resource";
import { useOrcaNav } from "./use-orca-nav";
import { BindProjectButtonGroup, ProjectDetail } from "./project-detail";
import type { WorkbenchOptions } from "./orca-workbench";

export function ProjectsView({ nav, options, onMutated }: { nav: OrcaNav; options: WorkbenchOptions; onMutated: () => void }) {
  const { go } = useOrcaNav();
  const router = useRouter();
  const res = useOrcaResource<LogicalProjectRow[]>("/api/orca/projects", { refreshMs: 30_000, unwrapKey: "projects" });
  const botsRes = useOrcaResource<BotRow[]>("/api/orca/bots", { refreshMs: 30_000, unwrapKey: "bots" });
  const [bound, setBound] = useState<"all" | "bound" | "unbound">("all");
  const [q, setQ] = useState(nav.q ?? "");

  const rows = useMemo(() => res.data ?? [], [res.data]);
  const bots = useMemo(() => botsRes.data ?? [], [botsRes.data]);

  const filtered = useMemo(
    () => rows.filter((r) => projectMatchesFilter(r, { bound, q })),
    [rows, bound, q],
  );

  const boundCounts = useMemo(() => {
    let b = 0;
    for (const r of rows) if (r.boundProjects.length > 0) b++;
    return { all: rows.length, bound: b, unbound: rows.length - b };
  }, [rows]);

  // OA 项目 id -> 挂载的专职 Bot 列表
  const botsByOaProject = useMemo(() => {
    const map = new Map<string, { id: string; name: string; isPrimary: boolean }[]>();
    for (const b of bots) {
      for (const mp of b.mountedProjects ?? []) {
        if (mp.restricted) continue;
        const list = map.get(mp.projectId) ?? [];
        if (!list.some((x) => x.id === b.id)) {
          list.push({ id: b.id, name: b.name, isPrimary: mp.isPrimary });
        }
        map.set(mp.projectId, list);
      }
    }
    return map;
  }, [bots]);

  if (nav.project) {
    return (
      <ProjectDetail
        projectId={nav.project}
        bots={bots}
        options={options}
        onMutated={() => {
          res.refresh();
          botsRes.refresh();
          onMutated();
        }}
      />
    );
  }

  if (!res.data && res.loading) return <LoadingRow />;
  if (!res.data && res.error) return <ErrorRow error={res.error} onRetry={res.refresh} />;

  return (
    <div className="space-y-4" data-orca-projects-view>
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="max-w-full overflow-x-auto" data-orca-project-categories>
          <SegmentedControl
            ariaLabel="项目绑定筛选"
            options={[
              { value: "all", label: "全部", count: boundCounts.all },
              { value: "bound", label: "已绑定", count: boundCounts.bound },
              { value: "unbound", label: "未绑定", count: boundCounts.unbound },
            ]}
            value={bound}
            onChange={(v) => setBound(v as typeof bound)}
          />
        </div>
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索项目名称 / 别名 / 远端…"
          className="w-full sm:w-56"
          data-orca-project-search
        />
      </div>

      {res.error && <ErrorRow error={res.error} onRetry={res.refresh} />}

      <div className="divide-y divide-line rounded-[9px] border border-line">
        {filtered.length === 0 && (
          <div className="px-3 py-8 text-center text-[12.5px] text-ink-4">没有匹配的项目</div>
        )}
        {filtered.map((r) => {
          const projectBots = [...new Map(
            r.boundProjects
              .filter((bp) => !bp.restricted)
              .flatMap((bp) => botsByOaProject.get(bp.projectId) ?? [])
              .map((b) => [b.id, b]),
          ).values()].sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

          return (
            <div
              key={r.id}
              className="oa-row-hover cursor-pointer px-3.5 py-3"
              onClick={() => {
                const boundHref = boundProjectHref(r.boundProjects);
                if (boundHref) router.push(boundHref);
                else go({ tab: "projects", project: r.id });
              }}
              data-orca-project-row
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <div className="flex min-w-0 flex-1 basis-[180px] items-center gap-2">
                  <span
                    className="block min-w-0 flex-1 truncate text-[14px] font-medium text-ink"
                    title={r.displayName}
                    data-orca-project-title
                  >
                    {r.displayName}
                  </span>
                  <span className="shrink-0 text-[11.5px] text-ink-4" data-orca-project-category>
                    {PROJECT_CATEGORY_META[r.category]?.label ?? r.category}
                  </span>
                  {r.boundProjects.length === 0 && (
                    <span className="shrink-0 text-[12px] text-ink-4">未绑定</span>
                  )}
                </div>

                {projectBots.length > 0 && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-ink-3">
                    <Bot className="size-3.5 text-ink-4" />
                    <span className="max-w-[160px] truncate">
                      {projectBots.map((b) => `${b.name}${b.isPrimary ? "（主）" : ""}`).join("、")}
                    </span>
                  </span>
                )}

                <span className="inline-flex shrink-0 items-center gap-3 text-[12px] text-ink-3">
                  <span className="inline-flex items-center gap-1" title="活跃会话">
                    <MessageSquareText className="size-3 text-ink-4" />
                    <Mono>{r.activeChatCount}</Mono>
                  </span>
                  {r.boundProjects.length > 0 && (
                    <span className="inline-flex items-center gap-1" title="待处理 OA 任务">
                      <ListTodo className="size-3 text-ink-4" />
                      <Mono>{r.openTaskCount}</Mono>
                    </span>
                  )}
                  <Mono className="text-[11.5px] text-ink-4">{fmtRelative(r.lastActivityAt)}</Mono>
                </span>
              </div>

              <div className="mt-1.5 flex flex-wrap items-center gap-2" onClick={(e) => e.stopPropagation()}>
                {r.boundProjects.length > 0 ? (
                  r.boundProjects.map((b) =>
                    b.restricted ? (
                      <span key={b.projectId} className="text-[12px] text-ink-4" data-orca-restricted-project>
                        {b.name}
                      </span>
                    ) : (
                      <OrcaLink
                        key={b.projectId}
                        href={`/pms/projects/${b.projectId}?view=orca`}
                        className="text-[12px] text-ink-2 underline-offset-2 hover:text-ink hover:underline"
                      >
                        <Mono className="mr-1 text-[11.5px] text-ink-3">[{b.code}]</Mono>
                        {b.name}
                      </OrcaLink>
                    ),
                  )
                ) : (
                  <BindProjectButtonGroup
                    project={r}
                    bots={bots}
                    oaProjects={options.projects}
                    onDone={() => {
                      res.refresh();
                      onMutated();
                    }}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
