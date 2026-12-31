import Link from "next/link";
import { Workflow } from "lucide-react";
import { UserChip } from "@/components/ui/avatar";
import { StatusBadge } from "@/components/ui/badge";
import { LinkButton } from "@/components/ui/button";
import { FilterPills, SearchInput } from "@/components/ui/common";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { Pagination } from "@/components/ui/pagination";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { NewWorkflowButton } from "@/components/workflow/new-workflow-button";
import { WorkflowRowActions } from "@/components/workflow/workflow-row-actions";
import { can, requirePermission } from "@/lib/auth/dal";
import { db } from "@/lib/db";
import { formatDateTime, formatRelative } from "@/lib/format";
import { pageNum, str } from "@/lib/search-params";
import { WORKFLOW_ROLE_LABELS, WORKFLOW_RUN_STATUS, WORKFLOW_STATUS, type WorkflowListItem, type WorkflowStatus } from "@/lib/workflow/definitions-shared";
import { listWorkflows } from "@/lib/workflow/server/definitions";

const STATUS_ORDER = ["enabled", "disabled", "draft", "archived"] as const satisfies readonly WorkflowStatus[];

function LastRun({ workflowId, run }: { workflowId: string; run: WorkflowListItem["lastRun"] }) {
  if (!run) return <span className="whitespace-nowrap text-ink-3">还没有运行</span>;
  return (
    <Link href={`/studio/workflows/${workflowId}/runs`} title="查看运行记录" className="inline-flex items-center gap-2 whitespace-nowrap hover:underline">
      <StatusBadge map={WORKFLOW_RUN_STATUS} value={run.status} />
      <span className="font-mono text-[12.5px] tabular-nums text-ink-3" title={formatDateTime(run.at)}>
        {formatRelative(run.at)}
      </span>
    </Link>
  );
}

const versionText = (w: WorkflowListItem) => (w.version === null ? "—" : `v${w.version}`);
const roleText = (w: WorkflowListItem) => (w.role ? WORKFLOW_ROLE_LABELS[w.role] : "非成员");

export default async function WorkflowsPage({ searchParams }: PageProps<"/studio/workflows">) {
  const user = await requirePermission("workflow:view");
  const sp = await searchParams;
  const q = str(sp.q).trim();
  const status = STATUS_ORDER.find((s) => s === str(sp.status));
  const list = await listWorkflows(db, user.id, { q, status, page: pageNum(sp.page) });
  const canCreate = can(user, "workflow:edit");
  const filtered = !!q || !!status;

  return (
    <>
      <TopBar
        crumbs={[{ label: "AI 协作中心", ...(can(user, "ai:use") && { href: "/studio" }) }, { label: "AI 工作流" }]}
        actions={
          <>
            {can(user, "workflow:manage") && <LinkButton href="/settings/workflow">连接设置</LinkButton>}
            {canCreate && <NewWorkflowButton />}
          </>
        }
      />
      <Page wide>
        <PageHeader icon={<Workflow />} title="AI 工作流" description="把固定的步骤编排成流程，发布后手动或自动运行；每个流程只对所有者和成员开放" />
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <FilterPills options={STATUS_ORDER.map((value) => ({ value, label: WORKFLOW_STATUS[value].label, count: list.counts[value] }))} />
          <div className="flex-1" />
          <SearchInput placeholder="搜索流程名称或说明" className="max-md:w-full" />
        </div>

        {list.items.length === 0 ? (
          <EmptyState
            icon={<Workflow />}
            title={filtered ? "没有符合条件的流程" : "还没有流程"}
            description={filtered ? "换个关键词或状态试试" : canCreate ? "新建一个流程，或请同事把你加为成员" : "请流程所有者把你加为成员"}
          />
        ) : (
          <>
            <MobileList>
              {list.items.map((w) => (
                <MobileCard
                  key={w.id}
                  title={
                    w.can.view ? (
                      <Link href={`/studio/workflows/${w.id}`} className="block">
                        {w.name}
                      </Link>
                    ) : (
                      w.name
                    )
                  }
                  badge={<StatusBadge map={WORKFLOW_STATUS} value={w.status} />}
                  subtitle={w.description}
                  meta={
                    <>
                      <UserChip name={w.owner.name} color={w.owner.avatarColor} />
                      <MobileField label="我的角色">{roleText(w)}</MobileField>
                      <MobileField label="版本">
                        <span className="font-mono tabular-nums">{versionText(w)}</span>
                      </MobileField>
                      <LastRun workflowId={w.id} run={w.lastRun} />
                    </>
                  }
                >
                  <div className="mt-2 flex flex-wrap justify-end border-t border-line pt-2">
                    <WorkflowRowActions workflow={w} />
                  </div>
                </MobileCard>
              ))}
            </MobileList>
            <Table className="max-md:hidden">
              <THead>
                <TR>
                  <TH>流程</TH>
                  <TH>状态</TH>
                  <TH>版本</TH>
                  <TH>所有者</TH>
                  <TH>我的角色</TH>
                  <TH>最近运行</TH>
                  <TH>更新时间</TH>
                  <TH className="text-right">操作</TH>
                </TR>
              </THead>
              <TBody>
                {list.items.map((w) => (
                  <TR key={w.id} data-workflow={w.id}>
                    <TD className="w-full max-w-0 min-w-52">
                      {w.can.view ? (
                        <Link href={`/studio/workflows/${w.id}`} className="block truncate font-medium text-ink hover:underline" title={w.name}>
                          {w.name}
                        </Link>
                      ) : (
                        <div className="truncate font-medium text-ink" title={w.name}>
                          {w.name}
                        </div>
                      )}
                      {w.description && (
                        <div className="mt-0.5 truncate text-[12.5px] text-ink-3" title={w.description}>
                          {w.description}
                        </div>
                      )}
                    </TD>
                    <TD>
                      <StatusBadge map={WORKFLOW_STATUS} value={w.status} />
                    </TD>
                    <TD className="font-mono text-[13px] tabular-nums">{versionText(w)}</TD>
                    <TD className="whitespace-nowrap">
                      <UserChip name={w.owner.name} color={w.owner.avatarColor} />
                    </TD>
                    <TD className="whitespace-nowrap">{roleText(w)}</TD>
                    <TD>
                      <LastRun workflowId={w.id} run={w.lastRun} />
                    </TD>
                    <TD className="whitespace-nowrap font-mono text-[12.5px] tabular-nums text-ink-3">{formatDateTime(w.updatedAt)}</TD>
                    <TD>
                      <div className="flex justify-end">
                        <WorkflowRowActions workflow={w} />
                      </div>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            <Pagination basePath="/studio/workflows" searchParams={sp} page={list.page} pageSize={list.pageSize} total={list.total} />
          </>
        )}
      </Page>
    </>
  );
}
