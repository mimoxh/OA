import { Plus } from "lucide-react";
import type { ApprovalStatus, Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth/dal";
import { APPROVAL_STATUS } from "@/lib/labels";
import { approvalTabWhere, canSeeAllApprovals, canSeeApprovalList, type ApprovalTab } from "@/lib/oa/server";
import { approvalScopeWhere } from "@/lib/auth/data-scope";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { LinkButton } from "@/components/ui/button";
import { FilterPills, SearchInput } from "@/components/ui/common";
import { QueryTabs } from "@/components/oa/query-tabs";
import { UrlSelect } from "@/components/oa/url-select";
import { RegisterPageContext } from "@/components/ai-studio/page-context";
import { ApprovalList, type ApprovalListRow } from "./approval-list";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

const EMPTY: Record<ApprovalTab, string> = {
  todo: "太棒了，没有待你审批的事项",
  done: "你还没有处理过审批",
  mine: "你还没有发起过审批",
  all: "暂无审批记录",
};

export default async function ApprovalsPage({ searchParams }: PageProps<"/oa/approvals">) {
  const user = await requireUser();
  const sp = await searchParams;
  const showAll = canSeeApprovalList(user);
  let tab = (str(sp.tab) || "todo") as ApprovalTab;
  if (!["todo", "done", "mine", "all"].includes(tab) || (tab === "all" && !showAll)) tab = "todo";
  const q = str(sp.q).trim();
  const flowKey = str(sp.flow);
  const status = str(sp.status);
  const validStatus = status in APPROVAL_STATUS ? (status as ApprovalStatus) : undefined;

  const where: Prisma.ApprovalInstanceWhereInput = {
    AND: [
      approvalTabWhere(tab, user.id),
      tab === "all" ? await approvalScopeWhere(db, user, { all: canSeeAllApprovals(user) }) : {},
      q ? { OR: [{ title: { contains: q } }, { no: { contains: q } }, { applicant: { name: { contains: q } } }] } : {},
      flowKey ? { flow: { key: flowKey } } : {},
      validStatus ? { status: validStatus } : {},
    ],
  };

  const [rows, todoCount, flows] = await Promise.all([
    db.approvalInstance.findMany({
      where,
      include: {
        flow: { select: { name: true, icon: true } },
        applicant: { select: { name: true, avatarColor: true } },
        tasks: { include: { approver: { select: { id: true, name: true, avatarColor: true } } }, orderBy: { step: "asc" } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    db.approvalInstance.count({ where: approvalTabWhere("todo", user.id) }),
    db.approvalFlow.findMany({ orderBy: { createdAt: "asc" }, select: { key: true, name: true, icon: true } }),
  ]);

  const tabs = [
    { value: "todo", label: "待我审批", count: todoCount },
    { value: "done", label: "我已审批" },
    { value: "mine", label: "我发起的" },
    ...(showAll ? [{ value: "all", label: "全部审批" }] : []),
  ];

  const listRows: ApprovalListRow[] = rows.map((r) => {
    const pendingTasks = r.tasks.filter((t) => t.status === "PENDING");
    const mine = r.tasks.filter((t) => t.approverId === user.id && (t.status === "APPROVED" || t.status === "REJECTED")).at(-1);
    return {
      id: r.id,
      no: r.no,
      title: r.title,
      status: r.status,
      applicantId: r.applicantId,
      createdAt: r.createdAt.toISOString(),
      flow: r.flow,
      applicant: r.applicant,
      pendingStepName: pendingTasks[0]?.stepName ?? null,
      pendingApprovers: pendingTasks.map((t) => ({ name: t.approver.name, avatarColor: t.approver.avatarColor })),
      hasMyPendingTask: pendingTasks.some((t) => t.approverId === user.id),
      myDecision: mine ? (mine.status as "APPROVED" | "REJECTED") : null,
    };
  });

  return (
    <>
      <RegisterPageContext entityType="approvals" />
      <TopBar
        crumbs={[{ label: "OA 办公", href: "/oa" }, { label: "审批中心" }]}
        actions={
          // 手机端只处理审批，不在手机上发起
          <LinkButton href="/oa/approvals/new" variant="primary" className="max-md:hidden">
            <Plus className="size-3.5" />
            发起审批
          </LinkButton>
        }
      />
      <Page wide>
        <PageHeader icon="✅" title="审批中心" description="处理待办审批，跟踪你发起的申请进度" />
        <QueryTabs items={tabs} defaultValue="todo" className="max-md:overflow-x-auto max-md:[scrollbar-width:none]" />
        <div className="flex flex-wrap items-center gap-2 py-3">
          <SearchInput placeholder="搜索标题、编号、申请人…" />
          <UrlSelect
            param="flow"
            placeholder="全部流程"
            options={flows.map((f) => ({ value: f.key, label: `${f.icon} ${f.name}` }))}
          />
          {tab !== "todo" && (
            <FilterPills
              options={Object.entries(APPROVAL_STATUS).map(([value, m]) => ({ value, label: m.label }))}
            />
          )}
          <span className="ml-auto text-xs text-ink-3">共 {rows.length} 条</span>
        </div>
        {rows.length === 0 ? (
          <EmptyState
            icon="📭"
            title={q || flowKey || status ? "没有符合条件的审批" : EMPTY[tab]}
            action={
              tab === "mine" ? (
                <LinkButton href="/oa/approvals/new" variant="primary" className="max-md:hidden">
                  发起审批
                </LinkButton>
              ) : undefined
            }
          />
        ) : (
          <ApprovalList rows={listRows} tab={tab} meId={user.id} />
        )}
      </Page>
    </>
  );
}
