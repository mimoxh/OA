import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { requireUser } from "@/lib/auth/dal";
import { notificationTypeWhere } from "@/lib/inbox/service";
import { countWorkflowTodos, loadWorkflowReceipts, loadWorkflowTodos } from "@/lib/inbox/workflow";
import { NOTIFICATION_TYPE } from "@/lib/labels";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { FilterPills } from "@/components/ui/common";
import { QueryTabs } from "@/components/oa/query-tabs";
import { InboxList } from "./inbox-list";
import { InboxToolbar } from "./inbox-toolbar";
import { WorkflowCards } from "./workflow-cards";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
/** 「全部」「未读」里的类型筛选；工作流通知有自己的页签 */
const TYPES = ["mention", "comment", "approval", "task", "order", "announcement", "event", "system"];

export default async function InboxPage({ searchParams }: PageProps<"/inbox">) {
  const user = await requireUser();
  const sp = await searchParams;
  const filter = str(sp.filter);
  const unreadOnly = filter === "unread";
  const todoTab = filter === "todo";
  const workflowTab = filter === "workflow";
  const type = workflowTab ? "workflow" : !todoTab && TYPES.includes(str(sp.type)) ? str(sp.type) : "";
  const base: Prisma.NotificationWhereInput = { userId: user.id };
  const where: Prisma.NotificationWhereInput = { ...base, ...(unreadOnly ? { read: false } : {}), ...notificationTypeWhere(type) };

  const [rows, unreadTotal, byType, readCount, workflowUnread, todoCount, cards] = await Promise.all([
    todoTab ? [] : db.notification.findMany({
      where,
      include: { actor: { select: { name: true, avatarColor: true } } },
      orderBy: { createdAt: "desc" },
      take: 300,
    }),
    db.notification.count({ where: { ...base, read: false } }),
    db.notification.groupBy({ by: ["type"], where: { ...base, ...(unreadOnly ? { read: false } : {}) }, _count: { _all: true } }),
    db.notification.count({ where: { ...base, read: true } }),
    db.notification.count({ where: { ...base, read: false, ...notificationTypeWhere("workflow") } }),
    countWorkflowTodos(db, user.id),
    todoTab ? loadWorkflowTodos(db, user.id) : workflowTab ? loadWorkflowReceipts(db, user.id) : [],
  ]);
  const typeUnread = workflowTab ? workflowUnread : type ? await db.notification.count({ where: { ...base, read: false, type } }) : unreadTotal;

  return (
    <>
      <TopBar
        crumbs={[{ label: "收件箱" }]}
        actions={!todoTab && <InboxToolbar type={type || undefined} unread={typeUnread} hasRead={readCount > 0} />}
      />
      <Page>
        <PageHeader icon="📥" title="收件箱" description={unreadTotal ? `${unreadTotal} 条未读通知` : "所有通知都已读"} />
        <QueryTabs
          param="filter"
          defaultValue="all"
          keep={["type"]}
          items={[
            { value: "all", label: "全部" },
            { value: "unread", label: "未读", count: unreadTotal },
            { value: "todo", label: "审批待办", count: todoCount },
            { value: "workflow", label: "工作流通知", count: workflowUnread },
          ]}
        />
        {(todoTab || workflowTab) && <WorkflowCards kind={todoTab ? "todo" : "receipt"} items={cards} meId={user.id} />}
        {!todoTab && !workflowTab && (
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
        {todoTab ? null : rows.length === 0 ? (
          (!workflowTab || cards.length === 0) && (
            <EmptyState
              icon="📭"
              title={workflowTab ? "没有工作流通知" : unreadOnly ? "没有未读通知" : "收件箱是空的"}
              description={workflowTab ? "AI 工作流的执行回执、运行失败与停用提醒会出现在这里" : "审批、评论、@提及、任务、公告和日程邀请等通知都会出现在这里"}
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
