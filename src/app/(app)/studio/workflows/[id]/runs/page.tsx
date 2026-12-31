import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { History } from "lucide-react";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { RunFilters } from "@/components/workflow/run-filters";
import { RunHistory } from "@/components/workflow/run-panel";
import { can, requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { str } from "@/lib/search-params";
import { RUN_FILTER_PARAMS, parseRunFilter, type RunFilterParams } from "@/lib/workflow/run-filter";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { listWorkflowRuns, workflowRunsOverview } from "@/lib/workflow/server/runs";

export const metadata: Metadata = { title: "运行记录" };

/** 只有状态、触发方式、时间与发起人；看不到流程的人得到 404 */
export default async function WorkflowRunsPage({ params, searchParams }: PageProps<"/studio/workflows/[id]/runs">) {
  const user = await requirePermission("workflow:view");
  const { id } = await params;
  const sp = await searchParams;
  const filter: RunFilterParams = Object.fromEntries(RUN_FILTER_PARAMS.flatMap((k) => (str(sp[k]) ? [[k, str(sp[k])]] : [])));
  const [overview, runs] = await Promise.all([workflowRunsOverview(db, user.id, id), listWorkflowRuns(db, user.id, id, parseRunFilter(filter))]).catch((e: unknown) => {
    if (e instanceof WorkflowAccessError) notFound();
    throw e;
  });
  const filtered = Object.keys(filter).length > 0;

  return (
    <>
      <TopBar
        crumbs={[
          { label: "AI 协作中心", ...(can(user, "ai:use") && { href: "/studio" }) },
          { label: "AI 工作流", href: "/studio/workflows" },
          { label: overview.name, ...(overview.canOpen && { href: `/studio/workflows/${id}` }) },
          { label: "运行记录" },
        ]}
      />
      <Page wide>
        <PageHeader icon={<History />} title="运行记录" description="这里只有状态、触发方式与时间；节点的输入输出只有发起人与运行身份本人能看" />
        <RunFilters starters={overview.starters} />
        {runs.items.length ? (
          <RunHistory key={`${JSON.stringify(filter)}:${runs.items[0].id}`} workflowId={id} filter={filter} initial={runs} />
        ) : (
          <EmptyState icon={<History />} title={filtered ? "没有符合条件的运行" : "还没有运行过"} description={filtered ? "换个条件试试" : "试运行、手动运行与自动触发的记录都会列在这里"} />
        )}
      </Page>
    </>
  );
}
