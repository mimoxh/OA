/**
 * AI 写操作的「待确认卡片」：模型只能生成草稿（AiActionDraft，PENDING），不直接落库；
 * 草稿发起人本人在卡片上确认后，才以其当前身份（权限点、应用启停、数据范围、空间 / 项目成员角色）执行。
 * 执行失败（如权限已被收回）记为 FAILED 并在卡片上显示原因，补齐权限后可以再次确认。
 * 不依赖 next/*：Server Action、运行时与单元测试共用。
 */
import type { AiActionDraft } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { canAccessProject } from "@/lib/auth/scope-guard";
import { spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";
import { createPersonalSpace, PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import { extractText, type JSONNode } from "@/lib/docs/content";
import { checkDoc, markdownToDoc } from "@/lib/docs/markdown";
import { syncDocumentLinks } from "@/lib/docs/links";
import { parseFormSchema, type FormField } from "@/lib/services/approval";
import { audit } from "@/lib/services/notify";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { appendMessage, buildPlainTiptapDoc, requireMember } from "@/lib/im/service";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import type { Card } from "@/lib/im/types";
import { loadToolContext, ToolDenied, type AiToolContext } from "./tools/context";
import { AI_DRAFT_KIND_LABELS, AI_DRAFT_STATUS_META, isDraftActionable, markdownPreview, type AiDraftKind, type AiDraftStatus } from "./shared";

export const TASK_PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
type TaskPriority = (typeof TASK_PRIORITIES)[number];
const PRIORITY_LABELS: Record<TaskPriority, string> = { LOW: "低", MEDIUM: "中", HIGH: "高", URGENT: "紧急" };

export type DocDraftPayload = { title: string; content: string; spaceId: string | null; spaceName: string };
export type TaskDraftPayload = { title: string; description: string | null; projectId: string; projectName: string; priority: TaskPriority; dueDate: string | null };
export type ApprovalDraftPayload = {
  flowKey: string;
  flowName: string;
  title: string;
  formData: Record<string, string>;
  /** 卡片展示用：字段中文名与值 */
  display: { label: string; value: string }[];
  missingRequired: string[];
};
export type DraftPayload = DocDraftPayload | TaskDraftPayload | ApprovalDraftPayload;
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
  if (!q) throw new ToolDenied(`请指定任务所属的项目。可选项目：${await candidates()}`);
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

// ── 卡片 ──

const CONFIRMED_LABEL: Record<AiDraftKind, string> = { create_doc: "已创建文档", create_task: "已创建任务", approval_draft: "已保存草稿" };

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
        data: { kind, payload: JSON.stringify(payload), userId: ctx.user.id, conversationId: chat.conversationId, botUserId: chat.botUserId },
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
  return result;
}

async function refreshDraftCard(client: DbClient, draft: AiActionDraft) {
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
    if (!(await canEditProjectTasks(ctx, p.projectId))) throw new DraftError(`只有项目「${p.projectName}」的成员可以创建任务`);
    const agg = await client.task.aggregate({ where: { projectId: p.projectId }, _max: { no: true } });
    const last = await client.task.aggregate({ where: { projectId: p.projectId, status: "TODO", parentId: null }, _max: { sortOrder: true } });
    const task = await client.task.create({
      data: {
        projectId: p.projectId,
        no: (agg._max.no ?? 0) + 1,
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
    return { title: task.title, href: `/pms/projects/${p.projectId}?task=${task.id}` };
  },

  async approval_draft(ctx, draft) {
    requireModule(ctx, "oa:view", "oa", "OA 审批", "使用", DraftError);
    const p = parseJson<ApprovalDraftPayload>(draft.payload)!;
    const flow = await ctx.client.approvalFlow.findUnique({ where: { key: p.flowKey }, select: { enabled: true, system: true } });
    if (!flow || !flow.enabled || flow.system) throw new DraftError(`审批流程「${p.flowName}」不存在或已停用`);
    // 不直接提交审批：打开预填好的申请表，由本人检查后提交
    return { title: p.title, href: `/oa/approvals/new?flow=${encodeURIComponent(p.flowKey)}&aiDraft=${draft.id}` };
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

export async function confirmDraft(client: DbClient, draftId: string, actorId: string): Promise<DraftOutcome> {
  const draft = await requireOwnDraft(client, draftId, actorId);
  const ctx = await loadToolContext(client, actorId);
  if (!ctx) throw new DraftError("当前账号不可用");
  const kindLabel = AI_DRAFT_KIND_LABELS[draft.kind as AiDraftKind] ?? draft.kind;
  let next: AiActionDraft;
  try {
    next = await client.$transaction(async (tx) => {
      // 先占位再执行：并发重复确认只有一个能成功
      const claimed = await tx.aiActionDraft.updateMany({
        where: { id: draft.id, userId: actorId, status: { in: ["PENDING", "FAILED"] } },
        data: { status: "CONFIRMED", error: null, decidedAt: new Date() },
      });
      if (!claimed.count) throw new AlreadyHandled("该草稿已处理");
      const result = await EXECUTORS[draft.kind as AiDraftKind]({ ...ctx, client: tx }, draft);
      await audit(tx, { entityType: "ai_draft", entityId: draft.id, action: "confirmed", detail: `${kindLabel}「${result.title}」`, userId: actorId });
      return tx.aiActionDraft.update({ where: { id: draft.id }, data: { result: JSON.stringify(result) } });
    });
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
  return outcome(next);
}

export async function cancelDraft(client: DbClient, draftId: string, actorId: string): Promise<DraftOutcome> {
  const draft = await requireOwnDraft(client, draftId, actorId);
  const n = await client.aiActionDraft.updateMany({
    where: { id: draft.id, status: { in: ["PENDING", "FAILED"] } },
    data: { status: "CANCELLED", decidedAt: new Date() },
  });
  if (!n.count) throw new DraftError("该草稿已处理");
  await audit(client, { entityType: "ai_draft", entityId: draft.id, action: "cancelled", detail: AI_DRAFT_KIND_LABELS[draft.kind as AiDraftKind] ?? draft.kind, userId: actorId });
  const next = await client.aiActionDraft.findUniqueOrThrow({ where: { id: draft.id } });
  await refreshDraftCard(client, next);
  return outcome(next);
}

/** 发起审批页读取已确认的审批草稿：只能是本人的、同一流程的 */
export async function approvalDraftPrefill(client: DbClient, draftId: string, userId: string, flowKey: string) {
  const d = await client.aiActionDraft.findUnique({ where: { id: draftId } });
  if (!d || d.userId !== userId || d.kind !== "approval_draft" || d.status !== "CONFIRMED") return null;
  const p = parseJson<ApprovalDraftPayload>(d.payload);
  if (!p || p.flowKey !== flowKey) return null;
  return { title: p.title, formData: p.formData };
}
