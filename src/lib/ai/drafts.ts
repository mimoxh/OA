/**
 * AI 写操作的「待确认卡片」：模型只能生成草稿（AiActionDraft，PENDING），不直接落库；
 * 草稿发起人本人在卡片上确认后，才以其当前身份（权限点、应用启停、数据范围、空间 / 项目成员角色）执行。
 * 执行失败（如权限已被收回）记为 FAILED 并在卡片上显示原因，补齐权限后可以再次确认。
 * 不依赖 next/*：Server Action、运行时与单元测试共用。
 */
import { addMinutes, endOfDay, format, isValid, startOfDay } from "date-fns";
import type { AiActionDraft } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { customerScopeWhere, opportunityScopeWhere, projectScopeWhere } from "@/lib/auth/data-scope";
import { canAccessCustomer, canAccessOpportunity, canAccessProject } from "@/lib/auth/scope-guard";
import { FOLLOWUP_TYPE } from "@/lib/labels";
import { getTaskHref } from "@/lib/pms/links";
import { nextTaskNo } from "@/lib/pms/task-no";
import { spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { createPersonalSpace, PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import { extractText, type JSONNode } from "@/lib/docs/content";
import { checkDoc, markdownToDoc } from "@/lib/docs/markdown";
import { syncDocumentLinks } from "@/lib/docs/links";
import { parseFormSchema, type FormField } from "@/lib/services/approval";
import { audit, notify } from "@/lib/services/notify";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { appendMessage, buildPlainTiptapDoc, requireMember } from "@/lib/im/service";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import type { Card } from "@/lib/im/types";
import { loadToolContext, ToolDenied, type AiToolContext } from "./tools/context";
import { AI_DRAFT_KIND_LABELS, AI_DRAFT_STATUS_META, isDraftActionable, markdownPreview, type AiDraftKind, type AiDraftStatus } from "./shared";
import {
  executeReminderDraft,
  executeSendMessageDraft,
  type ReminderDraftPayload,
  type SendMessageDraftPayload,
} from "./agent-proactive";
import { aiActionMeta } from "./actions/catalog";
import { publishAiPending } from "./actions/changed";
import { confirmActionDraft, refreshActionCard } from "./actions/gateway";
import type { ConfirmOptions } from "./actions/types";

export const TASK_PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
type TaskPriority = (typeof TASK_PRIORITIES)[number];
const PRIORITY_LABELS: Record<TaskPriority, string> = { LOW: "低", MEDIUM: "中", HIGH: "高", URGENT: "紧急" };

export type DocDraftPayload = { title: string; content: string; spaceId: string | null; spaceName: string };
export type TaskDraftPayload = { title: string; description: string | null; projectId: string | null; projectName: string; priority: TaskPriority; dueDate: string | null };
export type ApprovalDraftPayload = {
  flowKey: string;
  flowName: string;
  title: string;
  formData: Record<string, string>;
  /** 卡片展示用：字段中文名与值 */
  display: { label: string; value: string }[];
  missingRequired: string[];
};
export type EventDraftPayload = {
  title: string;
  /** ISO 时间 */
  startAt: string;
  endAt: string;
  allDay: boolean;
  location: string | null;
  description: string | null;
  attendees: { id: string; name: string }[];
};
export const FOLLOWUP_TYPES = ["call", "visit", "email", "meeting", "wechat"] as const;
type FollowUpType = (typeof FOLLOWUP_TYPES)[number];
export type FollowUpDraftPayload = {
  title: string;
  customerId: string;
  customerName: string;
  opportunityId: string | null;
  opportunityName: string | null;
  type: FollowUpType;
  content: string;
  /** ISO 时间，可空 */
  nextAt: string | null;
};
export type DraftPayload =
  | DocDraftPayload
  | TaskDraftPayload
  | ApprovalDraftPayload
  | EventDraftPayload
  | FollowUpDraftPayload
  | SendMessageDraftPayload
  | ReminderDraftPayload;
export type DraftResult = { title: string; href: string };

/** 确认 / 取消时的业务错误：原因直接展示给用户 */
export class DraftError extends Error {}

const MAX_DOC_CHARS = 20_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

type Args = Record<string, unknown>;
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : typeof v === "number" ? String(v) : "");

function parseJson<T>(json: string | null | undefined): T | null {
  try {
    return json ? (JSON.parse(json) as T) : null;
  } catch {
    return null;
  }
}

function requireModule(ctx: AiToolContext, perm: Permission, app: ModuleKey, label: string, verb: string, E: new (m: string) => Error) {
  if (ctx.disabledApps.has(app)) throw new E(`「${label}」应用已停用`);
  if (!hasPermission(ctx.user.permissions, perm)) throw new E(`你没有「${label}」的${verb}权限`);
}

const names = (list: string[]) => (list.length ? list.join("、") : "无");

// ── 生成草稿（模型调用写操作工具时，以提问人身份校验并解析参数） ──

async function editableSpaces(ctx: AiToolContext) {
  const spaces = await ctx.client.space.findMany({
    where: visibleSpaceWhere(ctx.user),
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, visibility: true, publicReadOnly: true, createdById: true, ownerId: true, members: { select: { userId: true, role: true } } },
  });
  return spaces.filter((s) => spaceAccess(s, ctx.user).canEdit);
}

export async function prepareDocDraft(ctx: AiToolContext, args: Args): Promise<DocDraftPayload> {
  requireModule(ctx, "docs:edit", "docs", "云文档", "编辑", ToolDenied);
  const title = str(args.title, 200);
  const content = str(args.content, MAX_DOC_CHARS);
  if (!title) throw new ToolDenied("请提供文档标题");
  if (!content) throw new ToolDenied("请提供文档正文");
  const want = str(args.space, 100);
  if (!want || want === PERSONAL_SPACE_NAME) return { title, content, spaceId: null, spaceName: PERSONAL_SPACE_NAME };
  const spaces = await editableSpaces(ctx);
  const hit = spaces.find((s) => s.name === want) ?? spaces.find((s) => s.name.includes(want));
  if (!hit) throw new ToolDenied(`没有找到你可编辑的空间「${want}」。可选空间：${names(spaces.map((s) => s.name))}；不填则放在「${PERSONAL_SPACE_NAME}」`);
  return { title, content, spaceId: hit.ownerId === ctx.user.id ? null : hit.id, spaceName: hit.name };
}

export async function prepareTaskDraft(ctx: AiToolContext, args: Args): Promise<TaskDraftPayload> {
  requireModule(ctx, "pms:view", "pms", "PMS 项目", "查看", ToolDenied);
  const title = str(args.title, 200);
  if (!title) throw new ToolDenied("请提供任务标题");
  const description = str(args.description, 5000) || null;
  const p = str(args.priority, 10).toUpperCase();
  const priority: TaskPriority = (TASK_PRIORITIES as readonly string[]).includes(p) ? (p as TaskPriority) : "MEDIUM";
  const dueDate = str(args.dueDate, 10) || null;
  if (dueDate && (!DATE_RE.test(dueDate) || Number.isNaN(Date.parse(dueDate)))) throw new ToolDenied("截止日期格式应为 YYYY-MM-DD");
  const scope = await projectScopeWhere(ctx.client, ctx.user);
  const q = str(args.project, 100);
  const candidates = () =>
    ctx.client.project
      .findMany({ where: { AND: [scope, { status: { in: ["PLANNING", "ACTIVE"] } }] }, orderBy: { updatedAt: "desc" }, take: 10, select: { name: true } })
      .then((rows) => names(rows.map((r) => r.name)));
  if (!q) return { title, description, projectId: null, projectName: "独立任务", priority, dueDate };
  const rows = await ctx.client.project.findMany({
    where: { AND: [scope, { OR: [{ id: q }, { code: q }, { name: { contains: q } }] }] },
    take: 6,
    select: { id: true, code: true, name: true },
  });
  const hit = rows.length === 1 ? rows[0] : rows.find((r) => r.id === q || r.code === q || r.name === q);
  if (!hit) {
    if (rows.length > 1) throw new ToolDenied(`匹配到多个项目：${names(rows.map((r) => r.name))}，请指定其中一个`);
    throw new ToolDenied(`没有找到你可见的项目「${q}」。可选项目：${await candidates()}`);
  }
  return { title, description, projectId: hit.id, projectName: hit.name, priority, dueDate };
}

/** 按字段定义规整 AI 填写的值：键可以是字段名或中文名；不合法的值丢弃，由用户在表单中补填 */
export function normalizeApprovalFields(fields: FormField[], raw: unknown) {
  // 部分模型（如 Gemini）只能以 JSON 字符串传对象参数
  if (typeof raw === "string") raw = parseJson<unknown>(raw);
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Args) : {};
  const formData: Record<string, string> = {};
  for (const f of fields) {
    const v = input[f.name] ?? input[f.label];
    const s = str(v, f.type === "textarea" ? 5000 : 500);
    if (!s) continue;
    if (f.type === "number" && !(Number.isFinite(Number(s)) && Number(s) >= 0)) continue;
    if (f.type === "date" && !DATE_RE.test(s)) continue;
    if (f.type === "select" && f.options?.length && !f.options.includes(s)) continue;
    // 成员字段需要用户 id，模型给不出可靠的 id，留给用户在表单中选择
    if (f.type === "user") continue;
    formData[f.name] = s;
  }
  const display = fields.filter((f) => formData[f.name]).map((f) => ({ label: f.label, value: formData[f.name] }));
  const missingRequired = fields.filter((f) => f.required && !formData[f.name]).map((f) => f.label);
  return { formData, display, missingRequired };
}

export async function prepareApprovalDraft(ctx: AiToolContext, args: Args): Promise<ApprovalDraftPayload> {
  requireModule(ctx, "oa:view", "oa", "OA 审批", "使用", ToolDenied);
  const flows = await ctx.client.approvalFlow.findMany({
    where: { system: false, enabled: true },
    orderBy: { createdAt: "asc" },
    select: { key: true, name: true, formSchema: true },
  });
  const q = str(args.flow, 100);
  const hit = q ? (flows.find((f) => f.key === q || f.name === q) ?? flows.find((f) => f.name.includes(q) || q.includes(f.name))) : undefined;
  if (!hit) {
    const list = flows.map((f) => `${f.name}（${parseFormSchema(f.formSchema).map((x) => x.label).join("、") || "无字段"}）`);
    throw new ToolDenied(`${q ? `没有找到审批流程「${q}」` : "请指定审批流程"}。可用流程及字段：${names(list)}`);
  }
  const fields = parseFormSchema(hit.formSchema);
  const { formData, display, missingRequired } = normalizeApprovalFields(fields, args.fields);
  const title = str(args.title, 100) || `${ctx.user.name}的${hit.name}`;
  return { flowKey: hit.key, flowName: hit.name, title, formData, display, missingRequired };
}

const DATETIME_RE = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** 解析模型给出的时间：YYYY-MM-DD、YYYY-MM-DD HH:mm、ISO 8601；不带时区时按服务器本地时间 */
export function parseDraftTime(raw: unknown, label: string, E: new (m: string) => Error = ToolDenied): Date | null {
  const s = str(raw, 40);
  if (!s) return null;
  if (!DATETIME_RE.test(s)) throw new E(`${label}格式应为 YYYY-MM-DD HH:mm`);
  const d = DATE_RE.test(s) ? new Date(`${s}T00:00:00`) : new Date(s.replace(" ", "T"));
  if (!isValid(d)) throw new E(`${label}不是有效的时间`);
  return d;
}

export function eventTimeText(start: Date, end: Date, allDay: boolean) {
  if (allDay) {
    const s = format(start, "M月d日");
    const e = format(end, "M月d日");
    return s === e ? `${s} 全天` : `${s} - ${e} 全天`;
  }
  const sameDay = format(start, "yyyy-MM-dd") === format(end, "yyyy-MM-dd");
  return `${format(start, "M月d日 HH:mm")} - ${format(end, sameDay ? "HH:mm" : "M月d日 HH:mm")}`;
}

const eventLink = (id: string, start: Date) => `/oa/calendar?date=${format(start, "yyyy-MM-dd")}&event=${id}`;

const MAX_ATTENDEES = 50;

/** 参与人按姓名匹配在职成员：先精确匹配，再模糊匹配；重名或匹配到多人时要求模型改用更准确的姓名 */
async function resolveAttendees(ctx: AiToolContext, raw: unknown) {
  const list = (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，、\s]+/) : []).map((x) => str(x, 50)).filter(Boolean);
  const wanted = [...new Set(list)].slice(0, MAX_ATTENDEES + 1);
  if (wanted.length > MAX_ATTENDEES) throw new ToolDenied(`参与人最多 ${MAX_ATTENDEES} 位`);
  const out: { id: string; name: string }[] = [];
  for (const name of wanted) {
    const rows = await ctx.client.user.findMany({
      where: { active: true, isBot: false, OR: [{ name }, { name: { contains: name } }] },
      take: 6,
      select: { id: true, name: true, department: { select: { name: true } } },
    });
    const exact = rows.filter((r) => r.name === name);
    const pick = exact.length === 1 ? exact[0] : exact.length === 0 && rows.length === 1 ? rows[0] : null;
    if (!pick) {
      if (!rows.length) throw new ToolDenied(`没有找到参与人「${name}」，请确认姓名`);
      const hint = (exact.length ? exact : rows).map((r) => (r.department ? `${r.name}（${r.department.name}）` : r.name));
      throw new ToolDenied(`参与人「${name}」匹配到多位成员：${names(hint)}，请向用户确认是哪一位`);
    }
    if (pick.id !== ctx.user.id && !out.some((o) => o.id === pick.id)) out.push({ id: pick.id, name: pick.name });
  }
  return out;
}

export async function prepareEventDraft(ctx: AiToolContext, args: Args): Promise<EventDraftPayload> {
  requireModule(ctx, "oa:view", "oa", "OA 日程", "使用", ToolDenied);
  const title = str(args.title, 100);
  if (!title) throw new ToolDenied("请提供日程标题");
  const allDay = args.allDay === true || args.allDay === "true";
  let start = parseDraftTime(args.startAt, "开始时间");
  if (!start) throw new ToolDenied("请提供开始时间（YYYY-MM-DD HH:mm）");
  let end = parseDraftTime(args.endAt, "结束时间");
  if (allDay) {
    start = startOfDay(start);
    end = endOfDay(end ?? start);
  } else if (!end) {
    const minutes = Number(args.durationMinutes);
    end = addMinutes(start, Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 24 * 60) : 60);
  }
  if (end < start) throw new ToolDenied("结束时间不能早于开始时间");
  const attendees = await resolveAttendees(ctx, args.attendees);
  return {
    title,
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    allDay,
    location: str(args.location, 100) || null,
    description: str(args.description, 2000) || null,
    attendees,
  };
}

function followUpTypeOf(raw: unknown): FollowUpType {
  const s = str(raw, 20).toLowerCase();
  if ((FOLLOWUP_TYPES as readonly string[]).includes(s)) return s as FollowUpType;
  const byLabel = FOLLOWUP_TYPES.find((k) => FOLLOWUP_TYPE[k] && s.includes(FOLLOWUP_TYPE[k]));
  if (byLabel) return byLabel;
  if (/微信|wechat/i.test(s)) return "wechat";
  if (/会|meeting/i.test(s)) return "meeting";
  if (/拜访|上门|visit/i.test(s)) return "visit";
  if (/邮件|mail/i.test(s)) return "email";
  return "call";
}

export async function prepareFollowUpDraft(ctx: AiToolContext, args: Args): Promise<FollowUpDraftPayload> {
  requireModule(ctx, "crm:write", "crm", "CRM 客户", "编辑", ToolDenied);
  const content = str(args.content, 2000);
  if (!content) throw new ToolDenied("请提供跟进内容");
  const q = str(args.customer, 100);
  const scope = await customerScopeWhere(ctx.client, ctx.user);
  const candidates = () =>
    ctx.client.customer
      .findMany({ where: scope, orderBy: { updatedAt: "desc" }, take: 10, select: { name: true } })
      .then((rows) => names(rows.map((r) => r.name)));
  if (!q) throw new ToolDenied(`请指定客户。你负责范围内最近的客户：${await candidates()}`);
  const rows = await ctx.client.customer.findMany({
    where: { AND: [scope, { OR: [{ id: q }, { code: q }, { name: { contains: q } }] }] },
    take: 6,
    select: { id: true, code: true, name: true },
  });
  const customer = rows.length === 1 ? rows[0] : rows.find((r) => r.id === q || r.code === q || r.name === q);
  if (!customer) {
    if (rows.length > 1) throw new ToolDenied(`匹配到多个客户：${names(rows.map((r) => r.name))}，请指定其中一个`);
    throw new ToolDenied(`没有找到你数据范围内的客户「${q}」。可选客户：${await candidates()}`);
  }
  let opportunity: { id: string; name: string } | null = null;
  const oq = str(args.opportunity, 100);
  if (oq) {
    const opps = await ctx.client.opportunity.findMany({
      where: { AND: [await opportunityScopeWhere(ctx.client, ctx.user), { customerId: customer.id }, { OR: [{ id: oq }, { name: { contains: oq } }] }] },
      take: 6,
      select: { id: true, name: true },
    });
    opportunity = opps.length === 1 ? opps[0] : (opps.find((o) => o.id === oq || o.name === oq) ?? null);
    if (!opportunity) {
      if (opps.length > 1) throw new ToolDenied(`客户「${customer.name}」下匹配到多个商机：${names(opps.map((o) => o.name))}，请指定其中一个`);
      throw new ToolDenied(`客户「${customer.name}」下没有你可见的商机「${oq}」；不关联商机可以不填`);
    }
  }
  const nextAt = parseDraftTime(args.nextAt, "下次跟进时间");
  return {
    title: `跟进 · ${customer.name}`,
    customerId: customer.id,
    customerName: customer.name,
    opportunityId: opportunity?.id ?? null,
    opportunityName: opportunity?.name ?? null,
    type: followUpTypeOf(args.type),
    content,
    nextAt: nextAt ? nextAt.toISOString() : null,
  };
}

// ── 卡片 ──

const CONFIRMED_LABEL: Record<AiDraftKind, string> = {
  create_doc: "已创建文档",
  create_task: "已创建任务",
  approval_draft: "已保存草稿",
  create_event: "已创建日程",
  crm_followup: "已记录跟进",
  send_message: "已发送",
  create_reminder: "已创建定时任务",
};

const clip = (s: string, n = 160) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const shortTime = (iso: string) => format(new Date(iso), "yyyy-MM-dd HH:mm");

export function buildDraftCard(d: Pick<AiActionDraft, "id" | "kind" | "status" | "payload" | "result" | "error" | "userId">, ownerName: string): Card {
  const kind = d.kind as AiDraftKind;
  const status = d.status as AiDraftStatus;
  const result = parseJson<DraftResult>(d.result);
  const meta = AI_DRAFT_STATUS_META[status] ?? AI_DRAFT_STATUS_META.PENDING;
  let title = "";
  let body: string | null = null;
  let fields: { label: string; value: string }[] = [];
  if (kind === "create_doc") {
    const p = parseJson<DocDraftPayload>(d.payload)!;
    title = p.title;
    const preview = markdownPreview(p.content);
    body = preview.length > 160 ? preview.slice(0, 159) + "…" : preview;
    fields = [{ label: "位置", value: p.spaceName }];
  } else if (kind === "create_task") {
    const p = parseJson<TaskDraftPayload>(d.payload)!;
    title = p.title;
    body = p.description ? (p.description.length > 160 ? p.description.slice(0, 159) + "…" : p.description) : null;
    fields = [
      { label: "项目", value: p.projectName },
      { label: "优先级", value: PRIORITY_LABELS[p.priority] ?? p.priority },
      { label: "负责人", value: ownerName },
      ...(p.dueDate ? [{ label: "截止日期", value: p.dueDate }] : []),
    ];
  } else if (kind === "create_event") {
    const p = parseJson<EventDraftPayload>(d.payload)!;
    title = p.title;
    body = p.description ? clip(p.description) : null;
    fields = [
      { label: "时间", value: eventTimeText(new Date(p.startAt), new Date(p.endAt), p.allDay) },
      ...(p.location ? [{ label: "地点", value: p.location }] : []),
      { label: "组织者", value: ownerName },
      { label: "参与人", value: p.attendees.length ? clip(p.attendees.map((a) => a.name).join("、"), 60) : "仅自己" },
    ];
  } else if (kind === "send_message") {
    const p = parseJson<SendMessageDraftPayload>(d.payload)!;
    title = p.title;
    body = clip(markdownPreview(p.content));
    fields = [
      { label: "发送到", value: p.targetLabel },
      { label: "发送身份", value: p.agentName },
      ...(p.messageTitle ? [{ label: "标题", value: p.messageTitle }] : []),
      { label: "发起人", value: ownerName },
    ];
  } else if (kind === "create_reminder") {
    const p = parseJson<ReminderDraftPayload>(d.payload)!;
    title = p.title;
    const modeLabel = p.input.mode === "TEXT" ? "固定文本" : "让助手生成";
    body = clip(p.input.mode === "TEXT" ? markdownPreview(p.input.prompt) : p.input.prompt);
    fields = [
      { label: "执行助手", value: p.agentName },
      { label: "发送到", value: p.targetLabel },
      { label: "执行规则", value: p.scheduleText },
      { label: "内容方式", value: modeLabel },
      ...(p.input.title ? [{ label: "消息标题", value: p.input.title }] : []),
      { label: "发起人", value: ownerName },
    ];
  } else if (kind === "crm_followup") {
    const p = parseJson<FollowUpDraftPayload>(d.payload)!;
    title = p.title;
    body = clip(p.content);
    fields = [
      { label: "客户", value: p.customerName },
      ...(p.opportunityName ? [{ label: "商机", value: p.opportunityName }] : []),
      { label: "跟进方式", value: FOLLOWUP_TYPE[p.type] ?? p.type },
      { label: "下次跟进", value: p.nextAt ? shortTime(p.nextAt) : "未设置" },
      { label: "记录人", value: ownerName },
    ];
  } else {
    const p = parseJson<ApprovalDraftPayload>(d.payload)!;
    title = p.title;
    fields = [{ label: "审批流程", value: p.flowName }, ...p.display.slice(0, 5)];
    if (p.missingRequired.length) body = `待补充：${p.missingRequired.join("、")}`;
  }
  return {
    template: "ai_draft",
    title,
    body,
    fields,
    link: status === "CONFIRMED" ? (result?.href ?? null) : null,
    status: { label: status === "CONFIRMED" ? CONFIRMED_LABEL[kind] : meta.label, color: meta.color },
    draft: { id: d.id, kind, kindLabel: AI_DRAFT_KIND_LABELS[kind] ?? kind, ownerId: d.userId, ownerName, status, error: status === "FAILED" ? d.error : null },
  };
}

const cardText = (card: Card) => [`[${card.draft?.kindLabel ?? "AI 草稿"}] ${card.title}`, card.body].filter(Boolean).join("\n").slice(0, 5000);

/** 写操作工具：创建 PENDING 草稿并在当前会话发出待确认卡片（同一事务） */
export async function createDraftCard(ctx: AiToolContext, kind: AiDraftKind, payload: DraftPayload) {
  const chat = ctx.chat;
  if (!chat) throw new ToolDenied("只能在聊天中生成待确认卡片");
  const { result, flush } = await withRealtimeBuffer(() =>
    ctx.client.$transaction(async (tx) => {
      await requireMember(tx, chat.conversationId, chat.botUserId);
      const draft = await tx.aiActionDraft.create({
        data: {
          kind,
          payload: JSON.stringify(payload),
          userId: ctx.user.id,
          conversationId: chat.conversationId,
          botUserId: chat.botUserId,
          source: ctx.source ?? "im",
          agentId: ctx.agentId ?? null,
          reminderId: ctx.proactiveRun?.taskId ?? null,
        },
      });
      const card = buildDraftCard(draft, ctx.user.name);
      const { message } = await appendMessage(tx, {
        conversationId: chat.conversationId,
        senderId: chat.botUserId,
        type: "CARD",
        content: card,
        text: cardText(card),
        replyToId: chat.replyToId,
        threadRootId: chat.threadRootId,
        // 回复生成完成后统一提醒一次
        silentPush: true,
      });
      return tx.aiActionDraft.update({ where: { id: draft.id }, data: { messageId: message.id } });
    }),
  );
  await flush();
  await publishAiPending(ctx.user.id);
  return result;
}

async function refreshDraftCard(client: DbClient, draft: AiActionDraft) {
  if (draft.actionName) return refreshActionCard(client, draft);
  if (!draft.messageId) return;
  try {
    const owner = await client.user.findUnique({ where: { id: draft.userId }, select: { name: true } });
    const card = buildDraftCard(draft, owner?.name ?? "");
    const updated = await client.message.update({
      where: { id: draft.messageId },
      data: { content: JSON.stringify(card), text: cardText(card) },
      include: { sender: { select: userLiteSelect } },
    });
    const dto = await toMessageDTO(client, updated);
    await publish([{ userIds: await conversationUserIds(client, updated.conversationId), event: { type: "message.updated", conversationId: updated.conversationId, message: dto } }]);
  } catch (e) {
    console.error("[ai] 刷新草稿卡片失败", e instanceof Error ? e.message : e);
  }
}

// ── 确认执行（以确认人的当前身份） ──

async function canEditProjectTasks(ctx: AiToolContext, projectId: string) {
  const { client, user } = ctx;
  const [project, member] = await Promise.all([
    client.project.findUnique({ where: { id: projectId }, select: { ownerId: true } }),
    client.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: user.id } }, select: { role: true } }),
  ]);
  if (!project) throw new DraftError("项目不存在或已删除");
  if (project.ownerId === user.id || (member && member.role !== "viewer")) return true;
  return hasPermission(user.permissions, "pms:manage") && (await canAccessProject(client, user, projectId));
}

async function nextDocSortOrder(client: DbClient, spaceId: string) {
  const last = await client.document.findFirst({
    where: { spaceId, parentId: null, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  return (last?.sortOrder ?? -1) + 1;
}

function markdownJson(md: string): JSONNode {
  try {
    const { json } = markdownToDoc(md);
    checkDoc(json);
    return json;
  } catch {
    return buildPlainTiptapDoc(md) as JSONNode;
  }
}

const EXECUTORS: Record<AiDraftKind, (ctx: AiToolContext, draft: AiActionDraft) => Promise<DraftResult>> = {
  async create_doc(ctx, draft) {
    requireModule(ctx, "docs:edit", "docs", "云文档", "编辑", DraftError);
    const p = parseJson<DocDraftPayload>(draft.payload)!;
    const { client, user } = ctx;
    let spaceId = p.spaceId;
    if (spaceId) {
      const space = await client.space.findUnique({ where: { id: spaceId }, include: { members: { select: { userId: true, role: true } } } });
      if (!space) throw new DraftError("目标空间不存在或已删除");
      if (!spaceAccess(space, user).canEdit) throw new DraftError(`你没有在空间「${space.name}」中编辑的权限`);
    } else {
      spaceId = await createPersonalSpace(client, user.id);
    }
    const json = markdownJson(p.content);
    const content = JSON.stringify(json);
    const doc = await client.document.create({
      data: { spaceId, parentId: null, title: p.title, content, text: extractText(json), sortOrder: await nextDocSortOrder(client, spaceId), createdById: user.id, updatedById: user.id },
    });
    await syncDocumentLinks(client, doc.id, json, { isTemplate: false });
    return { title: doc.title, href: `/docs/${doc.id}` };
  },

  async create_task(ctx, draft) {
    requireModule(ctx, "pms:view", "pms", "PMS 项目", "查看", DraftError);
    const p = parseJson<TaskDraftPayload>(draft.payload)!;
    const { client, user } = ctx;
    if (p.projectId && !(await canEditProjectTasks(ctx, p.projectId))) throw new DraftError(`只有项目「${p.projectName}」的成员可以创建任务`);
    const no = await nextTaskNo(client, p.projectId);
    const last = await client.task.aggregate({ where: { projectId: p.projectId, status: "TODO", parentId: null }, _max: { sortOrder: true } });
    const task = await client.task.create({
      data: {
        projectId: p.projectId,
        no,
        title: p.title,
        description: p.description,
        status: "TODO",
        priority: p.priority,
        dueDate: p.dueDate ? new Date(`${p.dueDate}T00:00:00`) : null,
        assigneeId: user.id,
        reporterId: user.id,
        sortOrder: (last._max.sortOrder ?? 0) + 1000,
      },
    });
    await audit(client, { entityType: "task", entityId: task.id, action: "created", detail: "通过 AI 草稿创建了任务", userId: user.id });
    return { title: task.title, href: getTaskHref(task) };
  },

  async approval_draft(ctx, draft) {
    requireModule(ctx, "oa:view", "oa", "OA 审批", "使用", DraftError);
    const p = parseJson<ApprovalDraftPayload>(draft.payload)!;
    const flow = await ctx.client.approvalFlow.findUnique({ where: { key: p.flowKey }, select: { enabled: true, system: true } });
    if (!flow || !flow.enabled || flow.system) throw new DraftError(`审批流程「${p.flowName}」不存在或已停用`);
    // 不直接提交审批：打开预填好的申请表，由本人检查后提交
    return { title: p.title, href: `/oa/approvals/new?flow=${encodeURIComponent(p.flowKey)}&aiDraft=${draft.id}` };
  },

  async create_event(ctx, draft) {
    requireModule(ctx, "oa:view", "oa", "OA 日程", "使用", DraftError);
    const p = parseJson<EventDraftPayload>(draft.payload)!;
    const { client, user } = ctx;
    const start = new Date(p.startAt);
    const end = new Date(p.endAt);
    const attendeeIds = p.attendees.map((a) => a.id).filter((id) => id !== user.id);
    if (attendeeIds.length) {
      const active = await client.user.findMany({ where: { id: { in: attendeeIds }, active: true, isBot: false }, select: { id: true } });
      const gone = p.attendees.filter((a) => !active.some((x) => x.id === a.id));
      if (gone.length) throw new DraftError(`参与人 ${names(gone.map((a) => a.name))} 已停用，请重新生成日程`);
    }
    const ev = await client.calendarEvent.create({
      data: {
        title: p.title,
        description: p.description,
        location: p.location,
        startAt: start,
        endAt: end,
        allDay: p.allDay,
        organizerId: user.id,
        attendees: { create: attendeeIds.map((userId) => ({ userId })) },
      },
    });
    const link = eventLink(ev.id, start);
    await notify(client, {
      userIds: attendeeIds,
      actorId: user.id,
      type: "event",
      title: `${user.name} 邀请你参加「${ev.title}」`,
      body: [eventTimeText(start, end, p.allDay), ev.location].filter(Boolean).join(" · "),
      link,
    });
    return { title: ev.title, href: link };
  },

  async send_message(ctx, draft) {
    return executeSendMessageDraft(ctx, parseJson<SendMessageDraftPayload>(draft.payload)!);
  },

  async create_reminder(ctx, draft) {
    return executeReminderDraft(ctx, parseJson<ReminderDraftPayload>(draft.payload)!, draft.conversationId);
  },

  async crm_followup(ctx, draft) {
    requireModule(ctx, "crm:write", "crm", "CRM 客户", "编辑", DraftError);
    const p = parseJson<FollowUpDraftPayload>(draft.payload)!;
    const { client, user } = ctx;
    const customer = await client.customer.findUnique({ where: { id: p.customerId }, select: { id: true, status: true } });
    if (!customer) throw new DraftError("客户不存在或已删除");
    if (!(await canAccessCustomer(client, user, customer.id))) throw new DraftError(`客户「${p.customerName}」已不在你的数据范围内`);
    if (p.opportunityId) {
      const opp = await client.opportunity.findUnique({ where: { id: p.opportunityId }, select: { customerId: true } });
      if (!opp || opp.customerId !== customer.id) throw new DraftError("关联商机不存在或不属于该客户");
      if (!(await canAccessOpportunity(client, user, p.opportunityId))) throw new DraftError(`商机「${p.opportunityName}」已不在你的数据范围内`);
    }
    await client.followUp.create({
      data: { customerId: customer.id, opportunityId: p.opportunityId, type: p.type, content: p.content, nextAt: p.nextAt ? new Date(p.nextAt) : null, userId: user.id },
    });
    await client.customer.update({ where: { id: customer.id }, data: customer.status === "LEAD" ? { status: "PROSPECT" } : { updatedAt: new Date() } });
    return { title: p.title, href: `/crm/customers/${customer.id}` };
  },
};

async function requireOwnDraft(client: DbClient, draftId: string, actorId: string) {
  const draft = await client.aiActionDraft.findUnique({ where: { id: draftId } });
  if (!draft) throw new DraftError("草稿不存在");
  if (draft.userId !== actorId) throw new DraftError("只有草稿发起人本人可以确认或取消");
  if (!isDraftActionable(draft.status)) throw new DraftError("该草稿已处理");
  return draft;
}

export type DraftOutcome = { status: AiDraftStatus; error: string | null; result: DraftResult | null };

const outcome = (d: AiActionDraft): DraftOutcome => ({ status: d.status as AiDraftStatus, error: d.error, result: parseJson<DraftResult>(d.result) });

class AlreadyHandled extends DraftError {}

/** 确认卡片；Unified Action Gateway 的动作草稿交给网关（L3 须带卡片上的二次确认 opts.strong） */
export async function confirmDraft(client: DbClient, draftId: string, actorId: string, opts: ConfirmOptions = {}): Promise<DraftOutcome> {
  const draft = await requireOwnDraft(client, draftId, actorId);
  if (draft.actionName) return outcome(await confirmActionDraft(client, draft, actorId, opts));
  const ctx = await loadToolContext(client, actorId);
  if (!ctx) throw new DraftError("当前账号不可用");
  const kindLabel = AI_DRAFT_KIND_LABELS[draft.kind as AiDraftKind] ?? draft.kind;
  let next: AiActionDraft;
  try {
    // 执行器里的通知等实时事件只在事务提交后下发
    const { result, flush } = await withRealtimeBuffer(() => client.$transaction(async (tx) => {
      // 先占位再执行：并发重复确认只有一个能成功
      const claimed = await tx.aiActionDraft.updateMany({
        where: { id: draft.id, userId: actorId, status: { in: ["PENDING", "FAILED"] } },
        data: { status: "CONFIRMED", error: null, decidedAt: new Date() },
      });
      if (!claimed.count) throw new AlreadyHandled("该草稿已处理");
      const result = await EXECUTORS[draft.kind as AiDraftKind]({ ...ctx, client: tx }, draft);
      await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "confirmed", detail: `${kindLabel}「${result.title}」`, userId: actorId });
      return tx.aiActionDraft.update({ where: { id: draft.id }, data: { result: JSON.stringify(result) } });
    }));
    next = result;
    await flush();
  } catch (e) {
    if (e instanceof AlreadyHandled) throw e;
    const known = e instanceof DraftError || e instanceof ToolDenied;
    if (!known) console.error("[ai] 执行 AI 草稿失败", e instanceof Error ? e.message : e);
    const error = known ? (e as Error).message : "执行失败，请稍后重试";
    await client.aiActionDraft.updateMany({ where: { id: draft.id, status: { in: ["PENDING", "FAILED"] } }, data: { status: "FAILED", error } });
    await audit(client, { entityType: "ai_draft", entityId: draft.id, action: "failed", detail: `${kindLabel}：${error}`, userId: actorId });
    next = await client.aiActionDraft.findUniqueOrThrow({ where: { id: draft.id } });
  }
  await refreshDraftCard(client, next);
  await publishAiPending(actorId);
  return outcome(next);
}

export async function cancelDraft(client: DbClient, draftId: string, actorId: string): Promise<DraftOutcome> {
  const draft = await requireOwnDraft(client, draftId, actorId);
  const n = await client.aiActionDraft.updateMany({
    where: { id: draft.id, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "CANCELLED", decidedAt: new Date() },
  });
  if (!n.count) throw new DraftError("该草稿已处理");
  const kindLabel = AI_DRAFT_KIND_LABELS[draft.kind as AiDraftKind] ?? aiActionMeta(draft.kind)?.label ?? draft.kind;
  await audit(client, { entityType: "ai_draft", entityId: draft.id, action: "cancelled", detail: kindLabel, userId: actorId });
  const next = await client.aiActionDraft.findUniqueOrThrow({ where: { id: draft.id } });
  await refreshDraftCard(client, next);
  await publishAiPending(actorId);
  return outcome(next);
}

/** 发起审批页读取已确认的审批草稿（旧审批草稿，或网关 oa_submit_approval 的预填卡）：只能是本人的、同一流程的 */
export async function approvalDraftPrefill(client: DbClient, draftId: string, userId: string, flowKey: string) {
  const d = await client.aiActionDraft.findUnique({ where: { id: draftId } });
  if (!d || d.userId !== userId || d.status !== "CONFIRMED") return null;
  if (d.kind !== "approval_draft" && d.actionName !== "oa_submit_approval") return null;
  const p = parseJson<{ flowKey: string; title: string; formData: Record<string, string | number> }>(d.payload);
  if (!p || p.flowKey !== flowKey) return null;
  return { title: p.title, formData: Object.fromEntries(Object.entries(p.formData ?? {}).map(([k, v]) => [k, String(v)])) };
}
