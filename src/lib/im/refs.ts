import { format } from "date-fns";
import { db, type DbClient } from "@/lib/db";
import { formatMoney } from "@/lib/format";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { getDocAccess } from "@/lib/docs/access";
import { parseFileMeta, uploadFormatOf } from "@/lib/docs/upload-formats";
import { getDisabledApps } from "@/lib/apps-store";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { loadLatestDeliverableSummaries } from "@/lib/base/server/deliverables";
import { canEditTask, canViewTask } from "@/lib/pms/task-access";
import { maskHiddenTaskAssignees } from "@/lib/orca/introducer";
import { PMS_TASK_TABLE, STANDALONE_TASK_LABEL, taskCode } from "@/lib/pms/task-project";
import {
  canAccessCustomer,
  canAccessOpportunity,
  canAccessProject,
  canAccessPurchase,
  canAccessSales,
  canAccessTransport,
} from "@/lib/auth/scope-guard";
import { canViewPurchaseCost } from "@/lib/erp/purchase-cost";
import { canViewApprovalInstance } from "@/lib/oa/visibility";
import {
  APPROVAL_STATUS,
  CUSTOMER_STATUS,
  OPPORTUNITY_STAGE,
  PROJECT_STATUS,
  PURCHASE_STATUS,
  SALES_STATUS,
  TASK_STATUS,
  TRANSPORT_STATUS,
  type StatusMeta,
} from "@/lib/labels";
import type { Card, DocRefFile, RefPreview, RefType, TaskRefData } from "./types";
import { isImported } from "@/lib/calendar/visibility";

const MAX_REFS = 20;

export type RefViewer = ScopeSubject & { permissions: string[] };

/** 引用类型所属应用：应用停用后引用卡片一律不可见 */
const REF_APP: Record<RefType, ModuleKey> = {
  document: "docs",
  approval: "oa",
  event: "oa",
  customer: "crm",
  opportunity: "crm",
  sales: "erp",
  purchase: "erp",
  project: "pms",
  task: "pms",
  transport: "tms",
};

/** 上传文件文档的格式徽标（PDF / DOCX / XLSX …）；不是文件文档或元数据损坏时为 null */
export function docRefFile(doc: { kind: string; content: string }): DocRefFile | null {
  if (doc.kind !== "file") return null;
  const meta = parseFileMeta(doc.content);
  if (!meta) return null;
  const badge = uploadFormatOf(meta.fileName)?.badge ?? (meta.ext.toUpperCase().slice(0, 5) || "FILE");
  return { fileName: meta.fileName, ext: meta.ext, badge, family: meta.family, mimeType: meta.mediaType };
}

const day = (d: Date | null) => (d ? format(d, "yyyy-MM-dd") : null);

function cardColor(color: StatusMeta["color"]): NonNullable<Card["status"]>["color"] {
  switch (color) {
    case "green":
    case "red":
    case "blue":
      return color;
    case "yellow":
    case "orange":
      return "orange";
    default:
      return "gray";
  }
}

const statusOf = (map: Record<string, StatusMeta>, value: string): Card["status"] =>
  map[value] ? { label: map[value].label, color: cardColor(map[value].color) } : { label: value, color: "gray" };

const forbidden = (type: RefType, id: string): RefPreview => ({ type, id, ok: false, reason: "forbidden" });
const notFound = (type: RefType, id: string): RefPreview => ({ type, id, ok: false, reason: "not_found" });

export async function resolveRefs(user: RefViewer, refs: { type: RefType; id: string }[], client: DbClient = db): Promise<RefPreview[]> {
  const out: RefPreview[] = [];
  const disabled = await getDisabledApps(client);
  for (const ref of refs.slice(0, MAX_REFS)) {
    const app = REF_APP[ref.type];
    out.push(app && disabled.has(app) ? forbidden(ref.type, ref.id) : await resolveOne(user, ref, client));
  }
  return out;
}

async function resolveOne(user: RefViewer, ref: { type: RefType; id: string }, client: DbClient): Promise<RefPreview> {
  const perm = (p: Permission) => hasPermission(user.permissions, p);
  try {
    switch (ref.type) {
      case "document": {
        const res = await getDocAccess(user, ref.id, client);
        if (!res || res.doc.deletedAt) return notFound(ref.type, ref.id);
        if (!res.canRead) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: res.doc.title || "无标题",
          subtitle: res.doc.space?.name ?? null,
          icon: res.doc.icon ?? null,
          href: `/docs/${res.doc.id}`,
          docKind: res.doc.kind,
          file: docRefFile(res.doc),
        };
      }
      case "task": {
        // 独立任务默认私密：按统一任务可见性判定，不可见一律 forbidden，不返回标题等任何内容
        if (!perm("pms:view")) return forbidden(ref.type, ref.id);
        const t = await client.task.findUnique({
          where: { id: ref.id },
          include: { project: { select: { name: true, code: true } }, assignee: { select: { id: true, name: true, avatarColor: true } } },
        });
        if (!t) return notFound(ref.type, ref.id);
        if (!(await canViewTask(client, user, t.id))) return forbidden(ref.type, ref.id);
        const [canEdit, summaries] = await Promise.all([
          canEditTask(client, user, t),
          loadLatestDeliverableSummaries(client, PMS_TASK_TABLE.tableKind, PMS_TASK_TABLE.tableRef, [t.id]),
        ]);
        const perField = summaries.get(t.id) ?? {};
        const latest = perField.sys_deliverable ?? Object.values(perField)[0] ?? null;
        const code = taskCode(t);
        const task: TaskRefData = {
          code,
          status: t.status,
          priority: t.priority,
          projectName: t.project?.name ?? null,
          assignee: (await maskHiddenTaskAssignees(client, user, [t]))[0].assignee,
          dueDate: day(t.dueDate),
          deliverable: latest
            ? { versionLabel: latest.versionLabel, fileName: latest.fileName, ext: latest.ext, family: latest.family, totalVersions: latest.totalVersions }
            : null,
          canEdit,
        };
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: t.title,
          subtitle: `${code} · ${t.project?.name ?? STANDALONE_TASK_LABEL}`,
          icon: "✅",
          href: `/pms/tasks/${t.id}`,
          status: statusOf(TASK_STATUS, t.status),
          fields: [
            ...(t.assignee ? [{ label: "负责人", value: t.assignee.name }] : []),
            ...(task.dueDate ? [{ label: "截止", value: task.dueDate }] : []),
          ],
          task,
        };
      }
      case "approval": {
        if (!perm("oa:view")) return forbidden(ref.type, ref.id);
        const inst = await client.approvalInstance.findUnique({
          where: { id: ref.id },
          include: { flow: { select: { name: true, formSchema: true } }, tasks: { select: { approverId: true } } },
        });
        if (!inst) return notFound(ref.type, ref.id);
        if (!(await canViewApprovalInstance(client, user, inst))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: inst.title,
          subtitle: `${inst.flow.name} · ${inst.no}`,
          href: `/oa/approvals/${inst.id}`,
          status: statusOf(APPROVAL_STATUS, inst.status),
        };
      }
      case "customer": {
        if (!perm("crm:view")) return forbidden(ref.type, ref.id);
        const c = await client.customer.findUnique({ where: { id: ref.id }, include: { owner: { select: { name: true } } } });
        if (!c) return notFound(ref.type, ref.id);
        if (!(await canAccessCustomer(client, user, c.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: c.name,
          subtitle: c.industry ?? null,
          href: `/crm/customers/${c.id}`,
          status: statusOf(CUSTOMER_STATUS, c.status),
          fields: [
            { label: "编码", value: c.code },
            ...(c.owner ? [{ label: "负责人", value: c.owner.name }] : []),
          ],
        };
      }
      case "opportunity": {
        if (!perm("crm:view")) return forbidden(ref.type, ref.id);
        const o = await client.opportunity.findUnique({
          where: { id: ref.id },
          include: { customer: { select: { name: true } }, owner: { select: { name: true } } },
        });
        if (!o) return notFound(ref.type, ref.id);
        if (!(await canAccessOpportunity(client, user, o.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: o.name,
          subtitle: `${o.customer.name} · ${formatMoney(o.amount)}`,
          href: `/crm/opportunities/${o.id}`,
          status: statusOf(OPPORTUNITY_STAGE, o.stage),
          fields: o.owner ? [{ label: "负责人", value: o.owner.name }] : [],
        };
      }
      case "sales": {
        if (!perm("erp:view")) return forbidden(ref.type, ref.id);
        const s = await client.salesOrder.findUnique({ where: { id: ref.id }, include: { customer: { select: { name: true } } } });
        if (!s) return notFound(ref.type, ref.id);
        if (!(await canAccessSales(client, user, s.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: s.no,
          subtitle: s.customer.name,
          href: `/erp/sales/${s.id}`,
          status: statusOf(SALES_STATUS, s.status),
          fields: [{ label: "金额", value: formatMoney(s.totalAmount) }],
        };
      }
      case "purchase": {
        if (!perm("erp:view")) return forbidden(ref.type, ref.id);
        const p = await client.purchaseOrder.findUnique({ where: { id: ref.id }, include: { supplier: { select: { name: true } } } });
        if (!p) return notFound(ref.type, ref.id);
        if (!(await canAccessPurchase(client, user, p.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: p.no,
          subtitle: p.supplier.name,
          href: `/erp/purchase/${p.id}`,
          status: statusOf(PURCHASE_STATUS, p.status),
          fields: canViewPurchaseCost(user) ? [{ label: "金额", value: formatMoney(p.totalAmount) }] : [],
        };
      }
      case "project": {
        if (!perm("pms:view")) return forbidden(ref.type, ref.id);
        const p = await client.project.findUnique({ where: { id: ref.id }, include: { owner: { select: { name: true } } } });
        if (!p) return notFound(ref.type, ref.id);
        if (!(await canAccessProject(client, user, p.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: p.name,
          subtitle: "项目",
          icon: p.icon,
          href: `/pms/projects/${p.id}`,
          status: statusOf(PROJECT_STATUS, p.status),
          fields: [{ label: "负责人", value: p.owner.name }],
        };
      }
      case "transport": {
        if (!perm("tms:view")) return forbidden(ref.type, ref.id);
        const t = await client.transportOrder.findUnique({ where: { id: ref.id } });
        if (!t) return notFound(ref.type, ref.id);
        if (!(await canAccessTransport(client, user, t.id))) return forbidden(ref.type, ref.id);
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: t.no,
          subtitle: `${t.origin} → ${t.destination}`,
          href: `/tms/orders/${t.id}`,
          status: statusOf(TRANSPORT_STATUS, t.status),
        };
      }
      case "event": {
        if (!perm("oa:view")) return forbidden(ref.type, ref.id);
        const ev = await client.calendarEvent.findFirst({
          where: { id: ref.id, deletedAt: null },
          include: {
            organizer: { select: { name: true } },
            attendees: { select: { userId: true } },
          },
        });
        if (!ev) return notFound(ref.type, ref.id);
        const canSee =
          ev.organizerId === user.id ||
          ev.attendees.some((a) => a.userId === user.id) ||
          (!isImported(ev) && perm("admin"));
        if (!canSee) return forbidden(ref.type, ref.id);
        const pad = (n: number) => String(n).padStart(2, "0");
        const dateStr = `${ev.startAt.getFullYear()}-${pad(ev.startAt.getMonth() + 1)}-${pad(ev.startAt.getDate())}`;
        return {
          type: ref.type,
          id: ref.id,
          ok: true,
          title: ev.title,
          subtitle: ev.location ?? `组织者：${ev.organizer.name}`,
          icon: "📅",
          href: `/oa/calendar?date=${dateStr}&event=${ev.id}`,
          status: { label: "日程", color: "blue" },
        };
      }
      default:
        return notFound(ref.type, ref.id);
    }
  } catch (e) {
    console.error("[im] 解析引用失败", ref, e);
    return notFound(ref.type, ref.id);
  }
}
