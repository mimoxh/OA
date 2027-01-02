/**
 * 收件箱「待我处理」：把等本人处理的审批单、工作流卡片和 AI 卡片汇成一份列表，并算出唯一的角标数。
 * 不依赖 next/*。所有查询都限定本人：超级管理员也只看到自己的。处理时由各自的服务再次校验。
 */
import type { DbClient } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { approvalFormFor } from "@/lib/erp/purchase-cost";
import { approvalTabWhere } from "@/lib/oa/approval-tabs";
import { parseFormData } from "@/lib/oa/form";
import { formDisplay } from "@/lib/oa/form-display";
import { hasPermission } from "@/lib/permissions";
import { parseFormSchema } from "@/lib/services/approval";
import { APPROVAL_DECISION_ACTION, loadPendingInbox, type InboxItem } from "@/lib/ai/studio/center";
import { PENDING_DRAFT_WHERE, PENDING_PLAN_WHERE } from "@/lib/ai/studio/pending";
import { WORKFLOW_TODO_HREF, type PendingFilter } from "./shared";

export type PendingUser = { id: string; permissions: string[] };

export type PendingApproval = {
  id: string;
  no: string;
  title: string;
  href: string;
  flow: { name: string; icon: string };
  applicant: { name: string; avatarColor: string };
  stepName: string | null;
  /** 表单内容摘要，完整内容在审批单详情里 */
  fields: { label: string; value: string }[];
};

export type PendingItem =
  /** suggestion：AI 对这张审批单的处理建议，与审批单合并成一项 */
  | { kind: "approval"; id: string; at: string; approval: PendingApproval; suggestion: InboxItem | null }
  | { kind: "ai"; group: "workflow" | "assistant"; id: string; at: string; item: InboxItem };

export type InboxSummary = { pending: number; otherUnread: number; total: number };

const approvalHref = (id: string) => `/oa/approvals/${id}`;
const MAX_FIELDS = 8;
const MAX_VALUE = 300;
const clip = (s: string) => (s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}…` : s);

const canSeeApprovals = async (client: DbClient, user: PendingUser) => hasPermission(user.permissions, "oa:view") && !(await getDisabledApps(client)).has("oa");

async function loadApprovals(client: DbClient, user: PendingUser): Promise<{ at: string; approval: PendingApproval }[]> {
  if (!(await canSeeApprovals(client, user))) return [];
  const rows = await client.approvalInstance.findMany({
    where: approvalTabWhere("todo", user.id),
    select: {
      id: true,
      no: true,
      title: true,
      createdAt: true,
      bizType: true,
      formData: true,
      flow: { select: { name: true, icon: true, formSchema: true } },
      applicant: { select: { name: true, avatarColor: true } },
      tasks: { where: { approverId: user.id, status: "PENDING" }, select: { approverId: true, stepName: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  return Promise.all(
    rows.map(async ({ createdAt, bizType, formData, flow, ...a }) => {
      const schema = parseFormSchema(flow.formSchema);
      const data = approvalFormFor(user, { bizType, tasks: a.tasks }, parseFormData(formData));
      // 业务单据写入的内容不一定登记在表单里；工作流的附加内容是内部结构，只在详情页展示
      const extra = bizType === "workflow_version" ? [] : Object.keys(data).filter((k) => !schema.some((f) => f.name === k));
      const fields = await formDisplay(client, [...schema, ...extra.map((k) => ({ name: k, label: k, type: "text" as const }))], data);
      const [task] = a.tasks;
      return {
        at: (task?.createdAt ?? createdAt).toISOString(),
        approval: {
          id: a.id,
          no: a.no,
          title: a.title,
          href: approvalHref(a.id),
          flow: { name: flow.name, icon: flow.icon },
          applicant: a.applicant,
          stepName: task?.stepName ?? null,
          fields: fields.slice(0, MAX_FIELDS).map((f) => ({ label: f.label, value: clip(f.value) })),
        },
      };
    }),
  );
}

/**
 * 全部待办，最近的在前。
 * AI 对审批单的建议并入对应的审批单；审批单已不在本人待办里时不再列出。
 * 工作流产生的除外：流程正停在这一步等结果，仍要列出来，让本人可以取消并让流程继续。
 */
export async function loadPendingItems(client: DbClient, user: PendingUser): Promise<PendingItem[]> {
  const [approvals, inbox] = await Promise.all([loadApprovals(client, user), loadPendingInbox(client, user.id)]);
  const open = new Set(approvals.map((a) => a.approval.id));
  const suggestions = new Map<string, InboxItem>();
  const items: PendingItem[] = [];
  for (const item of inbox.items) {
    const target = item.approval?.id;
    if (target && open.has(target)) {
      if (!suggestions.has(target)) suggestions.set(target, item);
    } else if (!target || item.source === "workflow") {
      items.push({ kind: "ai", group: item.source === "workflow" ? "workflow" : "assistant", id: item.id, at: item.createdAt, item });
    }
  }
  for (const { at, approval } of approvals) items.push({ kind: "approval", id: approval.id, at, approval, suggestion: suggestions.get(approval.id) ?? null });
  return items.sort((a, b) => b.at.localeCompare(a.at));
}

/** 来源与业务模块筛选。来源可以是大类，也可以是 AI 卡片的具体来源（旧地址里的 source） */
export function filterPending(items: PendingItem[], f: PendingFilter): PendingItem[] {
  return items.filter((i) => {
    if (i.kind === "approval") return (!f.source || f.source === "approval") && (!f.module || f.module === "oa");
    return (!f.source || f.source === i.group || f.source === i.item.source) && (!f.module || i.item.modules.includes(f.module));
  });
}

/**
 * 角标数：待办件数（规则同 loadPendingItems，只查数量），加上与这些待办无关的未读通知。
 * 同一件事往往既在待办里又发过通知，所以指向待办页、或指向仍待本人处理的审批单的通知不再计数。
 */
export async function countInbox(client: DbClient, user: PendingUser): Promise<InboxSummary> {
  const approvals = (await canSeeApprovals(client, user)) ? await client.approvalInstance.findMany({ where: approvalTabWhere("todo", user.id), select: { id: true } }) : [];
  const open = new Set(approvals.map((a) => a.id));
  const suggestion = { actionName: APPROVAL_DECISION_ACTION, contextEntityType: "approval", contextEntityId: { not: null } };
  const mine = { ...PENDING_DRAFT_WHERE, userId: user.id };
  const [drafts, suggestions, fromWorkflow, plans, unread] = await Promise.all([
    client.aiActionDraft.count({ where: mine }),
    client.aiActionDraft.count({ where: { ...mine, ...suggestion } }),
    client.aiActionDraft.findMany({ where: { ...mine, ...suggestion, source: "workflow" }, select: { contextEntityId: true } }),
    client.aiActionPlan.count({ where: { ...PENDING_PLAN_WHERE, userId: user.id } }),
    client.notification.findMany({ where: { userId: user.id, read: false }, select: { link: true } }),
  ]);
  const waiting = fromWorkflow.filter((d) => !open.has(d.contextEntityId!)).length;
  const pending = open.size + (drafts - suggestions) + waiting + plans;
  const counted = new Set<string>([WORKFLOW_TODO_HREF, ...[...open].map(approvalHref)]);
  const otherUnread = unread.filter((n) => !n.link || !counted.has(n.link)).length;
  return { pending, otherUnread, total: pending + otherUnread };
}
