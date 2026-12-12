"use client";

import { Network, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { SegmentedControl } from "@/components/ui/tabs";
import { ORCA_TABS, type OrcaNav } from "@/lib/orca/v3/ui-shared";
import type { OrcaOverviewDTO } from "@/lib/orca/v3/dto";
import type { OrcaBoundProjectQuickOption, WritableSpaceOption } from "@/lib/orca/types";
import { UsageCapsule } from "@/components/orca/usage/usage-capsule";
import { SessionPeekDrawer } from "@/components/orca/chat/session-peek-drawer";
import { refreshOrcaPendingCount } from "@/components/orca/orca-pending-count";
import { OrcaNodeAccessDialog } from "@/components/settings/orca-node-access-dialog";
import { useOrcaNav } from "./use-orca-nav";
import { useOrcaResource } from "./use-orca-resource";
import { OverviewView } from "./overview-view";
import { ProjectsView } from "./projects-view";

export type WorkbenchOptions = {
  projects: { id: string; code: string; name: string }[];
  convertibleProjects: OrcaBoundProjectQuickOption[];
  writableSpaces: WritableSpaceOption[];
};

export type WorkbenchNav = OrcaNav;

export function OrcaWorkbench({
  initialOverview,
  options,
}: {
  initialOverview: OrcaOverviewDTO | null;
  options: WorkbenchOptions;
}) {
  const { nav, go } = useOrcaNav();
  const overview = useOrcaResource<OrcaOverviewDTO>("/api/orca/overview", {
    refreshMs: 15_000,
    initialData: initialOverview,
  });

  const refreshAll = () => {
    overview.refresh();
    refreshOrcaPendingCount();
  };

  const c = overview.data?.counts;
  const pendingDecisions = c?.pendingDecisions ?? c?.attention ?? 0;

  const tabCount = (key: string): number | undefined => {
    if (!c) return undefined;
    if (key === "overview") return pendingDecisions > 0 ? pendingDecisions : undefined;
    return undefined;
  };

  return (
    <>
      <TopBar crumbs={[{ label: "Orca 研发协同" }]} mobileTitle="Orca 研发" />
      <Page wide>
        <PageHeader
          title="Orca 研发协同"
          icon={<Network strokeWidth={1.75} />}
          description="分发任务、跟进拍板、查看项目"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <OrcaNodeAccessDialog triggerLabel="接入我的节点" />
              <UsageCapsule />
              <Button size="sm" variant="default" onClick={refreshAll} data-orca-refresh>
                <RefreshCw className="size-3.5" />
                刷新
              </Button>
            </div>
          }
        />

        <div className="mb-5 min-w-0 max-w-full overflow-x-auto">
          <div className="hidden md:block">
            <SegmentedControl
              ariaLabel="Orca 工作台视图"
              options={ORCA_TABS.map((t) => ({ value: t.key as string, label: t.label, count: tabCount(t.key) }))}
              value={nav.tab as string}
              onChange={(v) => go({ tab: v as OrcaNav["tab"] })}
            />
          </div>
          <div className="md:hidden">
            <SegmentedControl
              ariaLabel="Orca 工作台视图"
              options={ORCA_TABS.map((t) => ({ value: t.key as string, label: t.shortLabel, count: tabCount(t.key) }))}
              value={nav.tab as string}
              onChange={(v) => go({ tab: v as OrcaNav["tab"] })}
            />
          </div>
        </div>

        <div data-orca-tab={nav.tab} className="min-w-0">
          {nav.tab === "overview" && (
            <OverviewView
              overview={overview.data}
              loading={overview.loading}
              error={overview.error}
              onRetry={overview.refresh}
              onMutated={refreshAll}
            />
          )}
          {nav.tab === "projects" && <ProjectsView nav={nav} options={options} onMutated={refreshAll} />}
        </div>

        {/* 无 Bot 的会话深链（/orca?tab=overview&session=<id>）：只读抽屉 */}
        {nav.session && (
          <SessionPeekDrawer
            sessionId={nav.session}
            options={options}
            onClose={() => go({ tab: nav.tab, session: undefined })}
          />
        )}
      </Page>
    </>
  );
}
