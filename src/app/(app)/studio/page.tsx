import type { ReactNode } from "react";
import { BotMessageSquare, Workflow } from "lucide-react";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/auth/dal";
import { isAiActionSource } from "@/lib/ai/actions/catalog";
import { loadTrustSettings } from "@/lib/ai/actions/trust";
import { filterInbox, loadActivityStream, loadAgentsCenter, loadPendingInbox, loadStudioOverview } from "@/lib/ai/studio/center";
import { INSPECTION_TEMPLATES, isActivityStatus, isStudioModule, parseStudioTab, STUDIO_MODULES, STUDIO_SOURCES } from "@/lib/ai/studio/center-shared";
import { LinkButton } from "@/components/ui/button";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { StudioTabs } from "@/components/ai-studio/center/studio-tabs";
import { StudioOverviewCards } from "@/components/ai-studio/center/overview";
import { PendingInboxPanel } from "@/components/ai-studio/center/inbox-panel";
import { AgentsPanel } from "@/components/ai-studio/center/agents-panel";
import { ActivityPanel } from "@/components/ai-studio/center/activity-panel";
import { TrustPanel } from "@/components/ai-studio/center/trust-panel";
import { StudioPlaybooksSection } from "@/components/ai-studio/playbooks";
import { availablePlaybooks } from "@/lib/ai/studio/playbooks";
import { getDisabledApps } from "@/lib/apps-store";
import { hasPermission } from "@/lib/permissions";
import { workflowHref } from "@/lib/workflow/href";

/**
 * AI 协作中心：待我拍板收件箱、多智能体与定时巡检、执行轨迹与撤销流、个人信任策略。
 * 只展示与操作登录本人名下的数据（超级管理员同样看不到他人的待拍板卡片、巡检与信任配置）。
 */
export default async function StudioPage({ searchParams }: PageProps<"/studio">) {
  const user = await requirePermission("ai:use");
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? null;
  const tab = parseStudioTab(one(sp.tab));
  const source = one(sp.source);
  const me = { id: user.id, name: user.name };
  const [overview, disabledApps] = await Promise.all([loadStudioOverview(db, user.id), getDisabledApps(db)]);
  const playbooks = availablePlaybooks(user.permissions, disabledApps).map((p) => p.key);

  const showWorkflows = hasPermission(user.permissions, "workflow:view");

  let panel: ReactNode;
  if (tab === "inbox") {
    const { items } = await loadPendingInbox(db, user.id);
    const mod = one(sp.module);
    const f = { source: isAiActionSource(source) ? source : null, module: isStudioModule(mod) ? mod : null };
    const sourceCounts = Object.fromEntries(STUDIO_SOURCES.map((s) => [s.key, filterInbox(items, { module: f.module, source: s.key }).length]));
    const moduleCounts = Object.fromEntries(STUDIO_MODULES.map((m) => [m.key, filterInbox(items, { source: f.source, module: m.key }).length]));
    panel = <PendingInboxPanel items={filterInbox(items, f)} total={items.length} sourceCounts={sourceCounts} moduleCounts={moduleCounts} me={me} />;
  } else if (tab === "agents") {
    const center = await loadAgentsCenter(db, user);
    panel = <AgentsPanel agents={center.agents} inspections={center.inspections} templates={INSPECTION_TEMPLATES} />;
  } else if (tab === "activity") {
    const status = one(sp.status);
    const entries = await loadActivityStream(db, user.id, { source: isAiActionSource(source) ? source : null, status: isActivityStatus(status) ? status : null });
    panel = <ActivityPanel entries={entries} />;
  } else {
    panel = <TrustPanel view={await loadTrustSettings(db, user.id)} />;
  }

  return (
    <>
      <TopBar crumbs={[{ label: "AI 协作中心" }]} />
      <Page wide>
        <PageHeader
          icon={<BotMessageSquare />}
          title="AI 协作中心"
          description="待拍板变更、多智能体巡检、执行轨迹撤销与个人信任治理，一站式掌控 AI 在 OA 中的每一次写操作"
          actions={
            showWorkflows && (
              <LinkButton href={workflowHref()}>
                <Workflow className="size-3.5" />
                工作流
              </LinkButton>
            )
          }
        />
        <StudioOverviewCards overview={overview} />
        <StudioPlaybooksSection keys={playbooks} />
        <StudioTabs current={tab} pending={overview.pending} />
        <div className="mt-4 min-w-0" data-studio-panel={tab}>
          {panel}
        </div>
      </Page>
    </>
  );
}
