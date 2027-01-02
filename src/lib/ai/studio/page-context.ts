/**
 * AI Studio 页面情境（PageEntityContext）的服务端解析：客户端只上报 { route, entityType, entityId } 指针，
 * 这里以当前登录用户的实时权限重新读取对象（getDocAccess / canViewProject / canAccessCustomer / canViewApprovalInstance 等），
 * 生成侧栏情境胶囊与注入提示词的摘要。无权、不存在、应用已停用一律返回 null（静默忽略，不泄露任何标题或内容）。
 * 不依赖 next/*：Server Action、AI 运行时与单元测试共用。
 */
import { addDays, endOfDay, startOfDay } from "date-fns";
import type { Prisma } from "@/generated/prisma/client";
import { getDocAccess, getSpaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { parseContent } from "@/lib/docs/content";
import { listHeadings } from "@/lib/docs/patch";
import { parseFileMeta, TEXT_STATUS_LABEL } from "@/lib/docs/upload-formats";
import { canAccessCustomer, canAccessOpportunity } from "@/lib/auth/scope-guard";
import { customerScopeWhere, followUpScopeWhere, opportunityScopeWhere, projectScopeWhere } from "@/lib/auth/data-scope";
import { canViewProject } from "@/lib/pms/access";
import { isPersonalTodoProject, PERSONAL_TODO_PROJECT_NAME } from "@/lib/pms/personal";
import { getTaskHref } from "@/lib/pms/links";
import { STANDALONE_TASK_LABEL, taskCode } from "@/lib/pms/task-project";
import { canViewTask, taskVisibleWhere } from "@/lib/pms/task-access";
import { maskHiddenTaskAssignees } from "@/lib/orca/introducer";
import { approvalFormFor } from "@/lib/erp/purchase-cost";
import { canViewApprovalInstance } from "@/lib/oa/visibility";
import { parseFormSchema } from "@/lib/services/approval";
import { APPROVAL_STATUS, CUSTOMER_LEVEL, CUSTOMER_STATUS, FOLLOWUP_TYPE, OPPORTUNITY_STAGE, PROJECT_STATUS, TASK_PRIORITY, TASK_STATUS } from "@/lib/labels";
import { formatMoney } from "@/lib/format";
import { allowed, clip, dateText, timeText } from "../actions/domains/common";
import type { AiToolContext } from "../tools/context";
import { DOC_KIND_META, PAGE_ENTITY_META, PAGE_LIST_TYPES, type PageContextChip, type PageEntityType, type PagePointer } from "./shared";

/** 注入提示词的摘要上限（字符） */
export const PAGE_SUMMARY_MAX = 2400;
const DOC_EXCERPT = 1500;

export type ResolvedPageContext = PageContextChip & { summary: string };

type Resolved = { title: string; href: string | null; summary: string[]; docKind?: string | null; emoji?: string; kindLabel?: string };

const label = <T extends Record<string, { label: string }>>(m: T, k: string) => (m as Record<string, { label: string }>)[k]?.label ?? k;
const lines = (rows: (string | null | undefined | false)[]) => rows.filter((x): x is string => typeof x === "string" && !!x);

async function resolveDoc(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "docs:view", "docs")) return null;
  const r = await getDocAccess(ctx.user, id, ctx.client);
  // 不存在、无权查看、回收站、模板与未知类型一律当作没有情境
  if (!r || !r.access.canView || r.doc.deletedAt || r.doc.isTemplate) return null;
  const { doc } = r;
  const kind = doc.kind;
  const title = doc.title || (kind === "file" ? "未命名文件" : "无标题");
  const head = `${DOC_KIND_META[kind]?.kindLabel.replace("当前", "") ?? "文档"}「${title}」（id: ${doc.id}，空间：${doc.space.ownerId ? "我的个人空间" : doc.space.name}，${r.canWrite ? "可编辑" : "只读"}，最近更新 ${timeText(doc.updatedAt)}）`;
  if (kind === "file") {
    const meta = parseFileMeta(doc.content);
    return {
      title,
      href: `/docs/${doc.id}`,
      docKind: kind,
      summary: lines([
        head,
        meta && `原文件：${meta.fileName}（${meta.ext.toUpperCase()}，${Math.max(1, Math.round(meta.size / 1024))} KB，第 ${meta.version} 版）；${TEXT_STATUS_LABEL[meta.textStatus]}`,
        doc.text.trim() ? `提取的正文（节选）：\n${doc.text.slice(0, DOC_EXCERPT)}` : "（该文件没有可读取的文字内容）",
        "上传文件文档只能阅读，不能直接修订正文；需要整理成可编辑内容时请新建文档页面。",
      ]),
    };
  }
  if (kind === "database") {
    const [schema, rows, count] = await Promise.all([
      ctx.client.databaseSchema.findUnique({ where: { documentId: doc.id }, select: { properties: true } }),
      ctx.client.document.findMany({ where: { parentId: doc.id, kind: "row", deletedAt: null }, orderBy: { sortOrder: "asc" }, take: 10, select: { title: true } }),
      ctx.client.document.count({ where: { parentId: doc.id, kind: "row", deletedAt: null } }),
    ]);
    let props: { name?: string; type?: string; deletedAt?: string | null; options?: { name?: string }[] }[] = [];
    try {
      const v = JSON.parse(schema?.properties ?? "[]");
      if (Array.isArray(v)) props = v.filter((p) => p && !p.deletedAt);
    } catch {}
    const choices = props.filter((p) => (p.type === "select" || p.type === "multi_select") && p.options?.length).slice(0, 8);
    return {
      title,
      href: `/docs/${doc.id}`,
      docKind: kind,
      summary: lines([
        head,
        props.length ? `字段：${props.slice(0, 30).map((p) => `${p.name ?? "未命名"}（${p.type ?? "text"}）`).join("、")}` : null,
        choices.length ? `选项：${choices.map((p) => `${p.name ?? "未命名"} = ${(p.options ?? []).slice(0, 12).map((o) => o.name).join(" / ")}`).join("；")}` : null,
        `共 ${count} 条记录${rows.length ? `，前 ${rows.length} 条：${rows.map((x) => x.title || "未命名").join("、")}` : ""}`,
        `结构化操作：docs_get_database_schema 读取完整结构，docs_query_database_rows 按条件筛选，docs_insert_database_rows 批量录入（按字段名填写），docs_update_database_row / docs_delete_database_row 修改或删除记录（databaseId: ${doc.id}）。`,
      ]),
    };
  }
  if (kind === "whiteboard") return { title, href: `/docs/${doc.id}`, docKind: kind, summary: lines([head, "白板画布内容暂不支持读取。"]) };
  const outline = listHeadings(parseContent(doc.content)).slice(0, 40);
  return {
    title,
    href: `/docs/${doc.id}`,
    docKind: kind,
    summary: lines([
      head,
      outline.length ? `大纲：${outline.map((h) => `${"#".repeat(Math.min(3, h.level))} ${h.text}`).join(" / ")}` : null,
      doc.text.trim() ? `正文（节选，共 ${doc.text.length} 字）：\n${doc.text.slice(0, DOC_EXCERPT)}` : "（文档暂无正文）",
    ]),
  };
}

async function resolveSpace(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "docs:view", "docs")) return null;
  const r = await getSpaceAccess(ctx.user, id, ctx.client);
  if (!r || !r.access.canView) return null;
  const recent = await ctx.client.document.findMany({
    where: { spaceId: id, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: { updatedAt: "desc" },
    take: 8,
    select: { id: true, title: true, kind: true, updatedAt: true },
  });
  const name = r.space.ownerId ? "我的个人空间" : r.space.name;
  return {
    title: name,
    href: `/docs?space=${id}`,
    summary: lines([
      `文档空间「${name}」（id: ${id}，${r.access.canEdit ? "可编辑" : "只读"}）`,
      recent.length ? `最近更新：${recent.map((d) => `${d.title || "无标题"}（${d.kind}，id: ${d.id}，${dateText(d.updatedAt)}）`).join("；")}` : "（空间里还没有文档）",
    ]),
  };
}

async function resolveDocsHome(ctx: AiToolContext): Promise<Resolved | null> {
  if (!allowed(ctx, "docs:view", "docs")) return null;
  const recent = await ctx.client.document.findMany({
    where: { deletedAt: null, isTemplate: false, kind: { not: "row" }, space: visibleSpaceWhere(ctx.user) },
    orderBy: { updatedAt: "desc" },
    take: 8,
    select: { id: true, title: true, updatedAt: true, space: { select: { name: true, ownerId: true } } },
  });
  return {
    title: "文档首页",
    href: "/docs",
    summary: lines(["用户正在云文档首页。", recent.length ? `最近编辑：${recent.map((d) => `${d.title || "无标题"}（${d.space.ownerId ? "个人空间" : d.space.name}，id: ${d.id}）`).join("；")}` : null]),
  };
}

async function resolveProject(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "pms:view", "pms")) return null;
  if (!(await canViewProject(ctx.user, id, ctx.client))) return null;
  const p = await ctx.client.project.findUnique({
    where: { id },
    select: { id: true, code: true, name: true, description: true, status: true, ownerId: true, endDate: true, owner: { select: { name: true } }, _count: { select: { members: true } } },
  });
  if (!p) return null;
  const now = new Date();
  const [byStatus, overdue, mine, milestones] = await Promise.all([
    ctx.client.task.groupBy({ by: ["status"], where: { projectId: id }, _count: { _all: true } }),
    ctx.client.task.findMany({
      where: { projectId: id, status: { not: "DONE" }, dueDate: { lt: startOfDay(now) } },
      orderBy: { dueDate: "asc" },
      take: 6,
      select: { id: true, no: true, title: true, dueDate: true, priority: true, assigneeId: true, assignee: { select: { name: true } } },
    }).then((rows) => maskHiddenTaskAssignees(ctx.client, ctx.user, rows)),
    ctx.client.task.findMany({
      where: { projectId: id, assigneeId: ctx.user.id, status: { not: "DONE" } },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }],
      take: 6,
      select: { id: true, no: true, title: true, status: true, dueDate: true },
    }),
    ctx.client.milestone.findMany({ where: { projectId: id, status: { not: "DONE" } }, orderBy: { dueDate: "asc" }, take: 3, select: { name: true, dueDate: true } }),
  ]);
  const personal = isPersonalTodoProject(p);
  const name = personal ? PERSONAL_TODO_PROJECT_NAME : p.name;
  const total = byStatus.reduce((n, s) => n + s._count._all, 0);
  return {
    title: name,
    href: `/pms/projects/${id}`,
    summary: lines([
      `项目「${name}」（id: ${p.id}，编号 ${p.code}，状态：${label(PROJECT_STATUS, p.status)}，负责人：${p.owner.name}，${p._count.members} 位成员${p.endDate ? `，计划结束 ${dateText(p.endDate)}` : ""}）`,
      p.description ? `简介：${clip(p.description, 300)}` : null,
      `任务 ${total} 个：${byStatus.map((s) => `${label(TASK_STATUS, s.status)} ${s._count._all}`).join("、") || "暂无"}`,
      overdue.length
        ? `已逾期 ${overdue.length} 个：${overdue.map((t) => `${p.code}-${t.no}「${t.title}」（截止 ${dateText(t.dueDate)}，${label(TASK_PRIORITY, t.priority)}，${t.assignee?.name ?? "未指派"}，id: ${t.id}）`).join("；")}`
        : "暂无逾期任务",
      mine.length ? `我负责的未完成任务：${mine.map((t) => `${p.code}-${t.no}「${t.title}」（${label(TASK_STATUS, t.status)}${t.dueDate ? `，截止 ${dateText(t.dueDate)}` : ""}，id: ${t.id}）`).join("；")}` : null,
      milestones.length ? `进行中的里程碑：${milestones.map((m) => `${m.name}${m.dueDate ? `（${dateText(m.dueDate)}）` : ""}`).join("、")}` : null,
    ]),
  };
}

async function resolveTask(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "pms:view", "pms") || !(await canViewTask(ctx.client, ctx.user, id))) return null;
  const row = await ctx.client.task.findUnique({
    where: { id },
    select: { id: true, no: true, title: true, description: true, status: true, priority: true, dueDate: true, projectId: true, assigneeId: true, assignee: { select: { name: true } }, project: { select: { id: true, code: true, name: true, ownerId: true } } },
  });
  if (!row) return null;
  const [t] = await maskHiddenTaskAssignees(ctx.client, ctx.user, [row]);
  const project = t.project ? `${isPersonalTodoProject(t.project) ? PERSONAL_TODO_PROJECT_NAME : t.project.name}（id: ${t.project.id}）` : STANDALONE_TASK_LABEL;
  return {
    title: t.title,
    href: getTaskHref(t),
    summary: lines([
      `任务 ${taskCode(t)}「${t.title}」（id: ${t.id}，状态：${label(TASK_STATUS, t.status)}，优先级：${label(TASK_PRIORITY, t.priority)}，负责人：${t.assignee?.name ?? "未指派"}${t.dueDate ? `，截止 ${dateText(t.dueDate)}` : ""}）`,
      `所属项目：${project}`,
      t.description?.trim() ? `描述（节选）：\n${t.description.slice(0, DOC_EXCERPT)}` : "还没有描述",
    ]),
  };
}

async function resolvePmsHome(ctx: AiToolContext): Promise<Resolved | null> {
  if (!allowed(ctx, "pms:view", "pms")) return null;
  const now = new Date();
  const scope = await projectScopeWhere(ctx.client, ctx.user);
  const [projects, mine] = await Promise.all([
    ctx.client.project.findMany({ where: { AND: [scope, { status: { in: ["PLANNING", "ACTIVE"] } }] }, orderBy: { updatedAt: "desc" }, take: 8, select: { id: true, name: true, code: true } }),
    ctx.client.task.findMany({
      where: { AND: [await taskVisibleWhere(ctx.client, ctx.user), { assigneeId: ctx.user.id, status: { not: "DONE" } }] },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }],
      take: 8,
      select: { id: true, title: true, dueDate: true, project: { select: { name: true, code: true, ownerId: true } } },
    }),
  ]);
  return {
    title: "项目管理",
    href: "/pms",
    summary: lines([
      "用户正在项目管理首页。",
      projects.length ? `进行中的可见项目：${projects.map((p) => `${p.name}（${p.code}，id: ${p.id}）`).join("、")}` : null,
      mine.length
        ? `我负责的未完成任务：${mine.map((t) => `「${t.title}」（${t.project ? (isPersonalTodoProject(t.project) ? PERSONAL_TODO_PROJECT_NAME : t.project.name) : STANDALONE_TASK_LABEL}${t.dueDate ? `，截止 ${dateText(t.dueDate)}${t.dueDate < startOfDay(now) ? "，已逾期" : ""}` : ""}）`).join("；")}`
        : "我没有未完成的任务",
    ]),
  };
}

async function resolveCustomer(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "crm:view", "crm")) return null;
  if (!(await canAccessCustomer(ctx.client, ctx.user, id))) return null;
  const c = await ctx.client.customer.findUnique({ where: { id }, include: { owner: { select: { name: true } } } });
  if (!c) return null;
  const [contacts, opps, follows] = await Promise.all([
    ctx.client.contact.findMany({ where: { customerId: id }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], take: 3, select: { name: true, title: true, isPrimary: true } }),
    ctx.client.opportunity.findMany({
      where: { AND: [await opportunityScopeWhere(ctx.client, ctx.user), { customerId: id }] },
      orderBy: { updatedAt: "desc" },
      take: 6,
      select: { id: true, name: true, stage: true, amount: true, probability: true, expectedCloseDate: true },
    }),
    ctx.client.followUp.findMany({
      where: { AND: [await followUpScopeWhere(ctx.client, ctx.user), { customerId: id }] },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { type: true, content: true, createdAt: true, nextAt: true, user: { select: { name: true } } },
    }),
  ]);
  return {
    title: c.name,
    href: `/crm/customers/${id}`,
    summary: lines([
      `客户「${c.name}」（id: ${c.id}，编号 ${c.code}，${label(CUSTOMER_LEVEL, c.level)}，${label(CUSTOMER_STATUS, c.status)}，负责人：${c.owner?.name ?? "无"}${c.industry ? `，行业：${c.industry}` : ""}）`,
      contacts.length ? `联系人：${contacts.map((x) => `${x.name}${x.title ? `（${x.title}）` : ""}${x.isPrimary ? "【主】" : ""}`).join("、")}` : null,
      opps.length
        ? `商机：${opps.map((o) => `「${o.name}」${label(OPPORTUNITY_STAGE, o.stage)} ${formatMoney(o.amount)}，赢率 ${o.probability}%${o.expectedCloseDate ? `，预计 ${dateText(o.expectedCloseDate)} 成交` : ""}（id: ${o.id}）`).join("；")}`
        : "暂无商机",
      follows.length ? `最近跟进：${follows.map((f) => `${dateText(f.createdAt)} ${f.user.name} ${FOLLOWUP_TYPE[f.type] ?? f.type}：${clip(f.content, 80)}`).join("；")}` : "暂无跟进记录",
    ]),
  };
}

async function resolveOpportunity(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "crm:view", "crm")) return null;
  if (!(await canAccessOpportunity(ctx.client, ctx.user, id))) return null;
  const o = await ctx.client.opportunity.findUnique({ where: { id }, include: { customer: { select: { id: true, name: true } }, owner: { select: { name: true } } } });
  if (!o) return null;
  return {
    title: o.name,
    href: `/crm/opportunities/${id}`,
    summary: lines([
      `商机「${o.name}」（id: ${o.id}，客户：${o.customer.name}（id: ${o.customer.id}），${label(OPPORTUNITY_STAGE, o.stage)}，${formatMoney(o.amount)}，赢率 ${o.probability}%，负责人：${o.owner?.name ?? "无"}${o.expectedCloseDate ? `，预计 ${dateText(o.expectedCloseDate)} 成交` : ""}）`,
    ]),
  };
}

async function resolveCrmHome(ctx: AiToolContext): Promise<Resolved | null> {
  if (!allowed(ctx, "crm:view", "crm")) return null;
  const [customers, stages] = await Promise.all([
    ctx.client.customer.count({ where: await customerScopeWhere(ctx.client, ctx.user) }),
    ctx.client.opportunity.groupBy({ by: ["stage"], where: { AND: [await opportunityScopeWhere(ctx.client, ctx.user), { stage: { notIn: ["WON", "LOST"] } }] }, _count: { _all: true }, _sum: { amount: true } }),
  ]);
  return {
    title: "CRM 客户",
    href: "/crm",
    summary: lines([
      `用户正在 CRM 首页；数据范围内客户 ${customers} 个。`,
      stages.length ? `进行中的商机：${stages.map((s) => `${label(OPPORTUNITY_STAGE, s.stage)} ${s._count._all} 个（${formatMoney(s._sum.amount ?? 0)}）`).join("、")}` : "暂无进行中的商机",
    ]),
  };
}

const approvalInclude = {
  flow: { select: { name: true, formSchema: true } },
  applicant: { select: { name: true } },
  tasks: { orderBy: [{ step: "asc" }, { createdAt: "asc" }], select: { approverId: true, stepName: true, status: true, comment: true, approver: { select: { name: true } } } },
} satisfies Prisma.ApprovalInstanceInclude;

async function resolveApproval(ctx: AiToolContext, id: string): Promise<Resolved | null> {
  if (!allowed(ctx, "oa:view", "oa")) return null;
  const inst = await ctx.client.approvalInstance.findUnique({ where: { id }, include: approvalInclude });
  if (!inst || !(await canViewApprovalInstance(ctx.client, ctx.user, inst))) return null;
  let form: Record<string, unknown> = {};
  try {
    const v = JSON.parse(inst.formData || "{}");
    if (v && typeof v === "object") form = approvalFormFor(ctx.user, inst, v);
  } catch {}
  const fields = parseFormSchema(inst.flow.formSchema);
  const userIds = fields.filter((f) => f.type === "user" && typeof form[f.name] === "string").map((f) => String(form[f.name]));
  const users = userIds.length ? await ctx.client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const display = fields
    .filter((f) => form[f.name] !== undefined && form[f.name] !== null && form[f.name] !== "")
    .slice(0, 12)
    .map((f) => `${f.label}：${f.type === "user" ? (users.find((u) => u.id === form[f.name])?.name ?? "成员") : clip(String(form[f.name]), 120)}`);
  const pending = inst.tasks.filter((t) => t.status === "PENDING");
  const mine = pending.some((t) => t.approverId === ctx.user.id);
  return {
    title: inst.title,
    href: `/oa/approvals/${id}`,
    summary: lines([
      `审批单「${inst.title}」（id: ${inst.id}，单号 ${inst.no}，流程：${inst.flow.name}，申请人：${inst.applicant.name}，状态：${label(APPROVAL_STATUS, inst.status)}，提交于 ${timeText(inst.createdAt)}）`,
      display.length ? `表单：${display.join("；")}` : null,
      pending.length ? `当前节点：${pending[0].stepName}（${pending.map((t) => t.approver.name).join("、")}）${mine ? "，正在等待我审批" : ""}` : null,
      inst.tasks.some((t) => t.comment) ? `审批意见：${inst.tasks.filter((t) => t.comment).map((t) => `${t.approver.name}：${clip(t.comment, 60)}`).join("；")}` : null,
    ]),
  };
}

async function resolveApprovals(ctx: AiToolContext): Promise<Resolved | null> {
  if (!allowed(ctx, "oa:view", "oa")) return null;
  const todo = await ctx.client.approvalInstance.findMany({
    where: { status: "PENDING", tasks: { some: { approverId: ctx.user.id, status: "PENDING" } } },
    orderBy: { createdAt: "desc" },
    take: 8,
    select: { id: true, no: true, title: true, createdAt: true, applicant: { select: { name: true } }, flow: { select: { name: true } } },
  });
  return {
    title: "审批中心",
    href: "/oa/approvals",
    summary: lines([
      "用户正在审批中心。",
      todo.length ? `待我审批 ${todo.length} 条：${todo.map((a) => `${a.no}「${a.title}」（${a.flow.name}，${a.applicant.name}，${dateText(a.createdAt)}，id: ${a.id}）`).join("；")}` : "暂无待我审批的单据",
    ]),
  };
}

async function resolveCalendar(ctx: AiToolContext): Promise<Resolved | null> {
  if (!allowed(ctx, "oa:view", "oa")) return null;
  const now = ctx.now ?? new Date();
  const events = await ctx.client.calendarEvent.findMany({
    where: {
      AND: [{ OR: [{ organizerId: ctx.user.id }, { attendees: { some: { userId: ctx.user.id } } }] }, { startAt: { lte: endOfDay(addDays(now, 6)) } }, { endAt: { gte: startOfDay(now) } }],
    },
    orderBy: { startAt: "asc" },
    take: 12,
    select: { id: true, title: true, startAt: true, endAt: true, allDay: true, location: true },
  });
  return {
    title: "我的日程",
    href: "/oa/calendar",
    summary: lines([
      "用户正在日程会议页。",
      events.length ? `未来 7 天的日程：${events.map((e) => `${timeText(e.startAt)}「${e.title}」${e.location ? `@${e.location}` : ""}（id: ${e.id}）`).join("；")}` : "未来 7 天暂无日程",
    ]),
  };
}

async function resolveWorkbench(ctx: AiToolContext): Promise<Resolved | null> {
  const now = ctx.now ?? new Date();
  const parts: string[] = ["用户正在工作台。"];
  if (allowed(ctx, "pms:view", "pms")) {
    const tasks = await ctx.client.task.findMany({
      where: { AND: [await taskVisibleWhere(ctx.client, ctx.user), { assigneeId: ctx.user.id, status: { not: "DONE" } }] },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }],
      take: 6,
      select: { title: true, dueDate: true },
    });
    parts.push(tasks.length ? `我的待办：${tasks.map((t) => `「${t.title}」${t.dueDate ? `（截止 ${dateText(t.dueDate)}）` : ""}`).join("；")}` : "我没有未完成的任务");
  }
  if (allowed(ctx, "oa:view", "oa")) {
    const [todo, events] = await Promise.all([
      ctx.client.approvalInstance.count({ where: { status: "PENDING", tasks: { some: { approverId: ctx.user.id, status: "PENDING" } } } }),
      ctx.client.calendarEvent.findMany({
        where: { AND: [{ OR: [{ organizerId: ctx.user.id }, { attendees: { some: { userId: ctx.user.id } } }] }, { startAt: { lte: endOfDay(now) } }, { endAt: { gte: startOfDay(now) } }] },
        orderBy: { startAt: "asc" },
        take: 6,
        select: { title: true, startAt: true },
      }),
    ]);
    parts.push(`待我审批 ${todo} 条`);
    parts.push(events.length ? `今日日程：${events.map((e) => `${timeText(e.startAt)}「${e.title}」`).join("；")}` : "今天没有日程");
  }
  return { title: "工作台", href: "/work", summary: parts };
}

const RESOLVERS: Record<PageEntityType, (ctx: AiToolContext, id: string) => Promise<Resolved | null>> = {
  doc: resolveDoc,
  space: resolveSpace,
  docs_home: (ctx) => resolveDocsHome(ctx),
  project: resolveProject,
  task: resolveTask,
  pms_home: (ctx) => resolvePmsHome(ctx),
  customer: resolveCustomer,
  opportunity: resolveOpportunity,
  crm_home: (ctx) => resolveCrmHome(ctx),
  approval: resolveApproval,
  approvals: (ctx) => resolveApprovals(ctx),
  calendar: (ctx) => resolveCalendar(ctx),
  workbench: (ctx) => resolveWorkbench(ctx),
};

/**
 * 以 ctx.user 的实时权限解析页面情境；任何失败（无权 / 不存在 / 应用停用 / 查询出错）都返回 null。
 * 返回的 title / summary 全部来自服务端读取，从不使用客户端传来的任何文本。
 */
export async function resolvePageContext(ctx: AiToolContext, pointer: PagePointer): Promise<ResolvedPageContext | null> {
  const fn = RESOLVERS[pointer.entityType];
  if (!fn) return null;
  const needsId = !PAGE_LIST_TYPES.includes(pointer.entityType);
  if (needsId && !pointer.entityId) return null;
  let r: Resolved | null;
  try {
    r = await fn(ctx, pointer.entityId ?? "");
  } catch (e) {
    console.error("[ai] 解析页面情境失败", e instanceof Error ? e.message : e);
    return null;
  }
  if (!r) return null;
  const base = PAGE_ENTITY_META[pointer.entityType];
  const kind = r.docKind ? DOC_KIND_META[r.docKind] : null;
  const emoji = kind?.emoji ?? base.emoji;
  const kindLabel = kind?.kindLabel ?? base.kindLabel;
  const title = clip(r.title, 60);
  let summary = r.summary.join("\n");
  if (summary.length > PAGE_SUMMARY_MAX) summary = summary.slice(0, PAGE_SUMMARY_MAX - 1) + "…";
  return {
    route: pointer.route,
    entityType: pointer.entityType,
    entityId: pointer.entityId,
    emoji,
    kindLabel,
    title,
    label: needsId ? `${emoji} ${kindLabel}：${title}` : `${emoji} ${kindLabel}`,
    href: r.href,
    docKind: r.docKind ?? null,
    summary,
  };
}

/** 客户端可见的情境胶囊（去掉摘要） */
export function toPageContextChip(r: ResolvedPageContext): PageContextChip {
  const { summary: _summary, ...chip } = r;
  void _summary;
  return chip;
}

/** 注入系统提示词的情境段落 */
export function pageContextPrompt(r: ResolvedPageContext): string {
  return (
    `\n\n【当前页面情境】用户正在 AI Studio 侧栏中与你对话，左侧主画布打开的是：${r.label}${r.href ? `（链接 ${r.href}）` : ""}。` +
    "以下摘要由 OA 按提问人当前权限实时读取（可能截断）：\n<<<\n" +
    r.summary +
    "\n>>>\n用户说「当前 / 这个 / 这篇 / 该」文档、项目、客户、审批等时即指该对象；需要更多内容时调用对应的读取工具。执行修改后左侧页面会自动刷新。"
  );
}
