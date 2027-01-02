import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requireUser, type CurrentUser } from "@/lib/auth/dal";
import { notificationTypeWhere } from "@/lib/inbox/service";
import { isAiActionSource } from "@/lib/ai/actions/catalog";
import { loadActivityStream } from "@/lib/ai/studio/center";
import { isActivityStatus } from "@/lib/ai/studio/center-shared";
import { countInbox, filterPending, loadPendingItems } from "@/lib/inbox/pending";
import { parsePendingFilter, PENDING_SOURCES } from "@/lib/inbox/shared";
import { loadWorkflowReceipts } from "@/lib/inbox/workflow";
import { NOTIFICATION_TYPE } from "@/lib/labels";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { FilterPills } from "@/components/ui/common";
import { ActivityPanel } from "@/components/inbox/activity-panel";
import { PendingPanel } from "@/components/inbox/pending-panel";
import { QueryTabs } from "@/components/oa/query-tabs";
import { InboxList } from "./inbox-list";
import { InboxToolbar } from "./inbox-toolbar";
import { WorkflowReceipts } from "./workflow-receipts";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
/** 「全部」「未读」里的类型筛选 */
const TYPES = ["mention", "comment", "approval", "task", "order", "announcement", "event", "workflow", "system"];

/** source、module 沿用旧「AI 协作中心」地址里的参数 */
async function todoPanel(user: CurrentUser, source: string, module: string) {
  const items = await loadPendingItems(db, user);
  const filter = parsePendingFilter(source, module);
  const n = (key: (typeof PENDING_SOURCES)[number]["key"]) => filterPending(items, { source: key }).length;
  return <PendingPanel items={filterPending(items, filter)} counts={{ all: items.length, approval: n("approval"), workflow: n("workflow"), assistant: n("assistant") }} filter={filter} meId={user.id} />;
}

async function donePanel(userId: string, source: string, status: string) {
  const entries = await loadActivityStream(db, userId, { source: isAiActionSource(source) ? source : null, status: isActivityStatus(status) ? status : null, limit: 100 });
  return <ActivityPanel entries={entries} />;
}

export default async function InboxPage({ searchParams }: PageProps<"/inbox">) {
  const user = await requireUser();
  const sp = await searchParams;
  const filter = str(sp.filter);
  const unreadOnly = filter === "unread";
  const todoTab = filter === "todo";
  const doneTab = filter === "done";
  // 旧的工作流通知仍链到这里，平时不显示这个页签
  const workflowTab = filter === "workflow";
  const noticeTab = !todoTab && !doneTab;
  const type = workflowTab ? "workflow" : noticeTab && TYPES.includes(str(sp.type)) ? str(sp.type) : "";
  const base: Prisma.NotificationWhereInput = { userId: user.id };
  const where: Prisma.NotificationWhereInput = { ...base, ...(unreadOnly ? { read: false } : {}), ...notificationTypeWhere(type) };

  const [rows, unreadTotal, byType, readCount, workflowUnread, summary, receipts] = await Promise.all([
    !noticeTab ? [] : db.notification.findMany({
      where,
      include: { actor: { select: { name: true, avatarColor: true } } },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
    db.notification.count({ where: { ...base, read: false } }),
    db.notification.groupBy({ by: ["type"], where: { ...base, ...(unreadOnly ? { read: false } : {}) }, _count: { _all: true } }),
    db.notification.count({ where: { ...base, read: true } }),
    db.notification.count({ where: { ...base, read: false, ...notificationTypeWhere("workflow") } }),
    countInbox(db, user),
    workflowTab ? loadWorkflowReceipts(db, user.id) : [],
  ]);
  const typeUnread = type === "workflow" ? workflowUnread : type ? await db.notification.count({ where: { ...base, read: false, type } }) : unreadTotal;

  return (
    <>
      <TopBar
        crumbs={[{ label: "收件箱" }]}
        actions={noticeTab && <InboxToolbar type={type || undefined} unread={typeUnread} hasRead={readCount > 0} />}
      />
      <Page>
        <PageHeader icon="📥" title="收件箱" description="审批单、工作流和 AI 助手需要你决定的事，以及所有通知" />
        <QueryTabs
          param="filter"
          defaultValue="all"
          keep={["type"]}
          items={[
            { value: "todo", label: "待我处理", count: summary.pending },
            { value: "unread", label: "未读通知", count: unreadTotal },
            { value: "all", label: "全部通知" },
            { value: "done", label: "已执行" },
            ...(workflowTab ? [{ value: "workflow", label: "工作流通知", count: workflowUnread }] : []),
          ]}
          className="max-md:overflow-x-auto max-md:overflow-y-hidden max-md:whitespace-nowrap max-md:[scrollbar-width:none] *:shrink-0"
        />
        {todoTab && (await todoPanel(user, str(sp.source), str(sp.module)))}
        {doneTab && (await donePanel(user.id, str(sp.source), str(sp.status)))}
        {workflowTab && <WorkflowReceipts items={receipts} meId={user.id} />}
        {noticeTab && !workflowTab && (
          <div className="py-3">
            <FilterPills
              param="type"
              options={TYPES.filter((t) => byType.some((b) => b.type === t) || t === type).map((t) => ({
                value: t,
                label: NOTIFICATION_TYPE[t] ?? t,
                count: byType.find((b) => b.type === t)?._count._all ?? 0,
              }))}
            />
          </div>
        )}
        {!noticeTab ? null : rows.length === 0 ? (
          (!workflowTab || receipts.length === 0) && (
            <EmptyState
              icon="📭"
              title={workflowTab ? "没有工作流通知" : unreadOnly ? "没有未读通知" : "收件箱是空的"}
              description={workflowTab ? "工作流的执行回执、运行失败与停用提醒会出现在这里" : "审批、评论、@提及、任务、公告和日程邀请等通知都会出现在这里"}
            />
          )
        ) : (
          <InboxList
            items={rows.map((n) => ({
              id: n.id,
              type: n.type,
              title: n.title,
              body: n.body,
              link: n.link,
              read: n.read,
              createdAt: n.createdAt.toISOString(),
              actor: n.actor,
            }))}
          />
        )}
      </Page>
    </>
  );
}
