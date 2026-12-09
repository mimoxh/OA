"use client";

import type { ReactNode } from "react";
import { Network, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { SegmentedControl } from "@/components/ui/tabs";
import { Dot } from "@/components/ui/badge";
import { ORCA_TABS, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import type { OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import type { OrcaBoundProjectQuickOption, WritableSpaceOption } from "@/lib/orca/types";
import { PairNodeDialog } from "@/components/orca/pair-node-dialog";
import { useOrcaNav } from "./use-orca-nav";
import { useOrcaResource } from "./use-orca-resource";
import { OrcaLink, Mono } from "./parts";
import { OverviewView } from "./overview-view";
import { ProjectsView } from "./projects-view";
import { BotsView } from "./bots-view";
import { RunsView } from "./runs-view";
import { SessionsView } from "./sessions-view";
import { HostsView } from "./hosts-view";

export type WorkbenchOptions = {
  projects: { id: string; code: string; name: string }[];
  convertibleProjects: OrcaBoundProjectQuickOption[];
  writableSpaces: WritableSpaceOption[];
};

export type WorkbenchNav = OrcaNav;

function CountNum({ k, children }: { k: string; children: ReactNode }) {
  return <Mono className="text-ink" data-orca-count={k}>{children}</Mono>;
}

function StatusStrip({ overview, refresh }: { overview: OrcaOverviewDTO | null; refresh: () => void }) {
  const c = overview?.counts;
  const attention = c?.attention ?? 0;
  const offlinePairings = c?.offlinePairings ?? 0;
  const items: { key: string; href: string; node: ReactNode }[] = [
    {
      key: "instances",
      href: "/orca?tab=hosts",
      node: (
        <>
          在线实例 <CountNum k="instances">{c ? `${c.instancesOnline}/${c.instancesTotal}` : "—"}</CountNum>
          <span className="hidden" data-orca-count="offlinePairings">{offlinePairings}</span>
          {offlinePairings > 0 && <span className="ml-1 text-ink-4"><Mono>{offlinePairings}</Mono> 离线配对</span>}
        </>
      ),
    },
    {
      key: "projects",
      href: "/orca?tab=projects",
      node: (
        <>
          项目 <CountNum k="projects">{c?.projects ?? "—"}</CountNum>
          <span className="hidden" data-orca-count="crossMachine">{c?.crossMachineProjects ?? 0}</span>
          {(c?.crossMachineProjects ?? 0) > 0 && <span className="ml-1 text-ink-4">· <Mono>{c?.crossMachineProjects}</Mono> 跨机</span>}
        </>
      ),
    },
    { key: "bots", href: "/orca?tab=bots", node: <>专职 Bot <CountNum k="bots">{c?.bots ?? "—"}</CountNum></> },
    { key: "workers", href: "/orca?tab=runs", node: <>运行中 Worker <CountNum k="runningWorkers">{c?.runningWorkers ?? "—"}</CountNum></> },
    { key: "sessions", href: "/orca?tab=sessions", node: <>会话 <CountNum k="sessions">{c?.sessions ?? "—"}</CountNum></> },
  ];
  return (
    <div className="grid grid-cols-2 gap-y-2 text-[12.5px] text-ink-3 md:flex md:flex-wrap md:items-center" data-orca-status-strip>
      {items.map((item, i) => (
        <span key={item.key} className="inline-flex items-center">
          {i > 0 && <span className="mx-3 hidden h-3.5 w-px bg-line md:inline-block" />}
          <OrcaLink href={item.href} className="oa-row-hover rounded px-0.5 hover:text-ink">
            {item.node}
          </OrcaLink>
        </span>
      ))}
      <span className="inline-flex items-center">
        <span className="mx-3 hidden h-3.5 w-px bg-line md:inline-block" />
        <OrcaLink href="/orca?tab=overview" className="oa-row-hover inline-flex items-center gap-1.5 rounded px-0.5 hover:text-ink">
          {attention > 0 ? <Dot color="orange" /> : <Dot color="green" />}
          需要处理 <CountNum k="attention">{attention}</CountNum>
          {attention === 0 && <span className="text-ink-4">· 已就绪</span>}
        </OrcaLink>
      </span>
      <span className="col-span-2 md:col-span-1 md:ml-auto">
        <Button size="xs" variant="ghost" onClick={refresh}>
          <RefreshCw className="size-3" />
        </Button>
      </span>
    </div>
  );
}

export function OrcaWorkbench({
  initialOverview,
  options,
}: {
  initialOverview: OrcaOverviewDTO | null;
  options: WorkbenchOptions;
}) {
  const { nav, go } = useOrcaNav();
  const overview = useOrcaResource<OrcaOverviewDTO>("/api/orca/overview", { refreshMs: 15_000, initialData: initialOverview });

  const refreshAll = () => overview.refresh();
  const c = overview.data?.counts;

  const tabCount = (key: string): number | undefined => {
    if (!c) return undefined;
    if (key === "overview") return c.attention;
    if (key === "projects") return c.projects;
    if (key === "bots") return c.bots;
    if (key === "sessions") return c.sessions;
    return undefined;
  };

  return (
    <>
      <TopBar crumbs={[{ label: "Orca 研发协同" }]} mobileTitle="Orca 研发" />
      <Page wide>
        <PageHeader
          title="Orca 研发协同"
          icon={<Network strokeWidth={1.75} />}
          description="跨主机的专职 Bot、Worker 与会话统一工作台"
          actions={
            <div className="flex items-center gap-2">
              <PairNodeDialog onPairedRefresh={refreshAll} />
              <Button size="sm" onClick={refreshAll}>
                <RefreshCw className="size-3.5" />
                刷新
              </Button>
            </div>
          }
        />
        <div className="mb-4">
          <StatusStrip overview={overview.data} refresh={refreshAll} />
        </div>
        <div className="mb-5 min-w-0 max-w-full overflow-x-auto">
          <div className="hidden md:block">
            <SegmentedControl
              options={ORCA_TABS.map((t) => ({ value: t.key as string, label: t.label, count: tabCount(t.key) }))}
              value={nav.tab as string}
              onChange={(v) => go({ tab: v as OrcaNav["tab"] })}
            />
          </div>
          <div className="md:hidden">
            <SegmentedControl
              options={ORCA_TABS.map((t) => ({ value: t.key as string, label: t.shortLabel, count: tabCount(t.key) }))}
              value={nav.tab as string}
              onChange={(v) => go({ tab: v as OrcaNav["tab"] })}
            />
          </div>
        </div>
        <div data-orca-tab={nav.tab} className="min-w-0">
          {nav.tab === "overview" && <OverviewView overview={overview.data} loading={overview.loading} error={overview.error} onRetry={overview.refresh} onMutated={refreshAll} />}
          {nav.tab === "projects" && <ProjectsView nav={nav} options={options} onMutated={refreshAll} />}
          {nav.tab === "bots" && <BotsView nav={nav} options={options} onMutated={refreshAll} />}
          {nav.tab === "runs" && <RunsView nav={nav} initialQ={nav.q} />}
          {nav.tab === "sessions" && <SessionsView nav={nav} />}
          {nav.tab === "hosts" && <HostsView />}
        </div>
      </Page>
    </>
  );
}
