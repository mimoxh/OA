/**
 * OA 审批域动作：列出流程模板与表单定义、查询审批详情、提交审批（L2）、撤回审批与处理待我审批（L3 强确认）。
 * 提交 / 撤回 / 同意 / 驳回直接复用 @/lib/services/approval（审批节点推进、通知、IM 卡片刷新与 approvalHooks 业务回调）。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { Tx } from "@/lib/db";
import { approvalScopeWhere } from "@/lib/auth/data-scope";
import { approvalFormFor } from "@/lib/erp/purchase-cost";
import { APPROVAL_STATUS, APPROVAL_TASK_STATUS } from "@/lib/labels";
import { announcementAudience, announcementExcerpt, listAnnouncements, saveAnnouncement } from "@/lib/oa/announcement-service";
import { validateFormData } from "@/lib/oa/form";
import { ANNOUNCEMENT_CATEGORIES } from "@/lib/oa/types";
import { canSeeAllApprovals, canViewApprovalInstance } from "@/lib/oa/visibility";
import { actOnApproval, parseFormSchema, parseSteps, startApproval, withdrawApproval, type FormField } from "@/lib/services/approval";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { allowed, asDenied, clip, hasReceiptChannel, iso, limitField, limitOf, names, requireAccess, resolveUser, timeText, ToolDenied } from "./common";

const canUse = (ctx: ActionContext) => allowed(ctx, "oa:view", "oa");
const guard = (ctx: ActionContext) => requireAccess(ctx, "oa:view", "oa", "OA 审批", "使用");
const STATUSES = ["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"] as const;
const approvalHref = (id: string) => `/oa/approvals/${id}`;
/** mode = tx 的动作在网关事务内执行：ctx.client 就是事务 */
const txOf = (ctx: ActionContext) => ctx.client as Tx;

const instanceInclude = {
  flow: { select: { key: true, name: true, formSchema: true, steps: true } },
  applicant: { select: { id: true, name: true } },
  tasks: { orderBy: [{ step: "asc" }, { createdAt: "asc" }], include: { approver: { select: { id: true, name: true } } } },
} satisfies Prisma.ApprovalInstanceInclude;

/** 审批单引用：id 或单号；不存在与无权查看返回同一结果 */
async function findInstance(ctx: ActionContext, ref: string) {
  const q = ref.trim();
  const inst = q ? await ctx.client.approvalInstance.findFirst({ where: { OR: [{ id: q }, { no: q }] }, include: instanceInclude }) : null;
  if (!inst || !(await canViewApprovalInstance(ctx.client, ctx.user, inst))) throw new ToolDenied("审批单不存在或当前用户无权查看");
  return inst;
}

/** 表单展示：成员字段显示姓名 */
async function formDisplay(ctx: ActionContext, fields: FormField[], data: Record<string, unknown>) {
  const userIds = fields.filter((f) => f.type === "user" && typeof data[f.name] === "string").map((f) => String(data[f.name]));
  const users = userIds.length ? await ctx.client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  return fields
    .filter((f) => data[f.name] !== undefined && data[f.name] !== null && data[f.name] !== "")
    .map((f) => ({ label: f.label, value: f.type === "user" ? (users.find((u) => u.id === data[f.name])?.name ?? String(data[f.name])) : String(data[f.name]) }));
}

const parseForm = (json: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(json || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
};

const listFlows = defineReadAction({
  name: "oa_list_approval_flows",
  access: "read",
  schema: z.object({ keyword: z.string().max(100).optional().describe("按流程名称过滤") }).strict(),
  available: canUse,
  async run(ctx, input) {
    guard(ctx);
    const kw = input.keyword?.trim();
    const flows = await ctx.client.approvalFlow.findMany({
      where: { enabled: true, system: false, ...(kw ? { name: { contains: kw } } : {}) },
      orderBy: { createdAt: "asc" },
      select: { key: true, name: true, category: true, description: true, formSchema: true, steps: true },
    });
    return {
      count: flows.length,
      items: flows.map((f) => ({
        key: f.key,
        name: f.name,
        category: f.category,
        description: f.description,
        fields: parseFormSchema(f.formSchema).map((x) => ({ name: x.name, label: x.label, type: x.type, required: !!x.required, ...(x.options?.length ? { options: x.options } : {}) })),
        steps: parseSteps(f.steps).map((s) => s.name),
      })),
      note: "提交审批时 formData 的键用字段 name（或中文 label）；成员字段填同事姓名；日期 YYYY-MM-DD",
    };
  },
});

const approvalDetail = defineReadAction({
  name: "oa_get_approval_detail",
  access: "read",
  schema: z
    .object({
      instanceId: z.string().max(100).optional().describe("审批单 id 或单号：返回该单的表单、审批步骤与评论；不填则按条件列出"),
      scope: z.enum(["todo", "applied", "visible"]).optional().describe("todo=待我审批，applied=我发起的，visible=我可见的全部（默认）"),
      status: z.enum(STATUSES).optional(),
      keyword: z.string().max(100).optional().describe("按标题或单号过滤"),
      limit: limitField(10),
    })
    .strict(),
  available: canUse,
  async run(ctx, input) {
    guard(ctx);
    const { client, user } = ctx;
    if (input.instanceId) {
      const inst = await findInstance(ctx, input.instanceId);
      const fields = parseFormSchema(inst.flow.formSchema);
      const comments = await client.comment.findMany({
        where: { targetType: "approval", targetId: inst.id },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: { content: true, createdAt: true, author: { select: { name: true } } },
      });
      return {
        id: inst.id,
        no: inst.no,
        title: inst.title,
        flow: inst.flow.name,
        status: inst.status,
        statusLabel: APPROVAL_STATUS[inst.status].label,
        applicant: inst.applicant.name,
        createdAt: iso(inst.createdAt),
        finishedAt: iso(inst.finishedAt),
        form: await formDisplay(ctx, fields, approvalFormFor(ctx.user, inst, parseForm(inst.formData))),
        steps: inst.tasks.map((t) => ({ step: t.step + 1, name: t.stepName, approver: t.approver.name, status: APPROVAL_TASK_STATUS[t.status].label, comment: t.comment, actedAt: iso(t.actedAt) })),
        awaitingMyDecision: inst.status === "PENDING" && inst.tasks.some((t) => t.approverId === user.id && t.status === "PENDING"),
        canWithdraw: inst.status === "PENDING" && inst.applicantId === user.id,
        comments: comments.map((c) => ({ author: c.author.name, content: clip(c.content, 500), createdAt: iso(c.createdAt) })),
        href: approvalHref(inst.id),
      };
    }
    const and: Prisma.ApprovalInstanceWhereInput[] = [await approvalScopeWhere(client, user, { all: canSeeAllApprovals(user) })];
    if (input.scope === "todo") and.push({ status: "PENDING", tasks: { some: { approverId: user.id, status: "PENDING" } } });
    if (input.scope === "applied") and.push({ applicantId: user.id });
    if (input.status) and.push({ status: input.status });
    const kw = input.keyword?.trim();
    if (kw) and.push({ OR: [{ title: { contains: kw } }, { no: { contains: kw } }] });
    const where = { AND: and };
    const [count, rows] = await Promise.all([
      client.approvalInstance.count({ where }),
      client.approvalInstance.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: limitOf(input.limit),
        select: { id: true, no: true, title: true, status: true, createdAt: true, flow: { select: { name: true } }, applicant: { select: { name: true } } },
      }),
    ]);
    return {
      count,
      items: rows.map((a) => ({ id: a.id, no: a.no, title: a.title, status: a.status, flow: a.flow.name, applicant: a.applicant.name, createdAt: iso(a.createdAt), href: approvalHref(a.id) })),
    };
  },
});

// ── 提交审批 ──

export type SubmitApprovalPayload = {
  mode: "submit" | "prefill";
  flowKey: string;
  flowName: string;
  title: string;
  formData: Record<string, string | number>;
  display: { label: string; value: string }[];
  missing: string[];
};

const submitApproval = defineWriteAction({
  name: "oa_submit_approval",
  access: "write",
  schema: z
    .object({
      flow: z.string().min(1).max(100).describe("审批流程名称或 key（先用 oa_list_approval_flows 查看）"),
      title: z.string().max(100).optional().describe("审批标题；不填为「姓名的流程名」"),
      formData: z.record(z.string(), z.union([z.string(), z.number()])).optional().describe("表单字段：键为字段 name 或中文名，值为填写内容（日期 YYYY-MM-DD，成员字段填姓名）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const flows = await ctx.client.approvalFlow.findMany({ where: { system: false, enabled: true }, orderBy: { createdAt: "asc" }, select: { key: true, name: true, formSchema: true, steps: true } });
    const q = input.flow.trim();
    const flow = flows.find((f) => f.key === q || f.name === q) ?? flows.find((f) => f.name.includes(q) || q.includes(f.name));
    if (!flow) throw new ToolDenied(`没有找到审批流程「${q}」。可用流程：${names(flows.map((f) => f.name))}`);
    const fields = parseFormSchema(flow.formSchema);
    const input0 = input.formData ?? {};
    const raw: Record<string, unknown> = {};
    const resolveErrors: string[] = [];
    for (const f of fields) {
      const v = input0[f.name] ?? input0[f.label];
      if (v === undefined || v === "") continue;
      if (f.type === "user") {
        try {
          raw[f.name] = (await resolveUser(ctx, String(v), f.label)).id;
        } catch (e) {
          resolveErrors.push(e instanceof Error ? e.message : `「${f.label}」无效`);
        }
      } else raw[f.name] = typeof v === "number" ? v : String(v).trim();
    }
    const { data, errors } = validateFormData(fields, raw);
    const missing = [...resolveErrors, ...Object.values(errors)];
    const title = (input.title?.trim() || `${ctx.user.name}的${flow.name}`).slice(0, 100);
    const display = await formDisplay(ctx, fields, data);
    const mode = missing.length ? "prefill" : "submit";
    const payload: SubmitApprovalPayload = { mode, flowKey: flow.key, flowName: flow.name, title, formData: data, display, missing };
    const steps = parseSteps(flow.steps).map((s) => s.name);
    return {
      risk: "L2",
      payload,
      preview: {
        title,
        summary: mode === "prefill" ? `待补充：${missing.join("；")}` : null,
        fields: [{ label: "审批流程", value: flow.name }, ...display.slice(0, 8), ...(steps.length && mode === "submit" ? [{ label: "审批节点", value: steps.join(" → ") }] : [])],
        warning: mode === "prefill" ? "表单还不完整：确认后打开预填好的申请表，补充后由你本人提交" : null,
        confirmLabel: mode === "prefill" ? "确认并填写" : "确认提交",
      },
      context: { entityType: "approval_flow", entityId: flow.key },
    };
  },
  async execute(ctx, p: SubmitApprovalPayload, opts) {
    const flow = await ctx.client.approvalFlow.findUnique({ where: { key: p.flowKey } });
    if (!flow || !flow.enabled || flow.system) throw new ToolDenied(`审批流程「${p.flowName}」不存在或已停用`);
    if (p.mode === "prefill") {
      return { result: { title: p.title, href: `/oa/approvals/new?flow=${encodeURIComponent(p.flowKey)}&aiDraft=${opts.draftId}`, summary: "请在申请表中补充后提交" } };
    }
    const fields = parseFormSchema(flow.formSchema);
    const { data, errors } = validateFormData(fields, p.formData);
    const first = Object.values(errors)[0];
    if (first) throw new ToolDenied(`${first}（审批表单已变更，请重新生成）`);
    const userIds = fields.filter((f) => f.type === "user" && data[f.name]).map((f) => String(data[f.name]));
    if (userIds.length && (await ctx.client.user.count({ where: { id: { in: userIds }, active: true } })) !== new Set(userIds).size) throw new ToolDenied("表单中所选成员不存在或已停用");
    const inst = await startApproval(txOf(ctx), { flowKey: flow.key, title: p.title, applicantId: ctx.user.id, formData: data });
    return { result: { title: p.title, href: approvalHref(inst.id), summary: `已提交，单号 ${inst.no}`, data: { id: inst.id, instanceId: inst.id, no: inst.no } } };
  },
});

// ── 撤回（L2：申请人本人、仍在审批中） ──

const withdraw = defineWriteAction({
  name: "oa_withdraw_approval",
  access: "write",
  schema: z
    .object({
      instanceId: z.string().min(1).max(100).describe("审批单 id 或单号"),
      reason: z.string().max(500).optional().describe("撤回原因（可选，记入审计）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const inst = await findInstance(ctx, input.instanceId);
    if (inst.applicantId !== ctx.user.id) throw new ToolDenied("只有申请人本人可以撤回");
    if (inst.status !== "PENDING") throw new ToolDenied(`审批单${APPROVAL_STATUS[inst.status].label}，无法撤回`);
    const current = inst.tasks.filter((t) => t.status === "PENDING");
    return {
      risk: "L2",
      payload: { instanceId: inst.id, title: inst.title, no: inst.no, reason: input.reason?.trim() || null },
      preview: {
        title: inst.title,
        fields: [
          { label: "单号", value: inst.no },
          { label: "流程", value: inst.flow.name },
          { label: "当前节点", value: current.length ? `${current[0].stepName}（${names(current.map((t) => t.approver.name))}）` : "—" },
          { label: "提交时间", value: timeText(inst.createdAt) ?? "" },
        ],
        warning: "撤回后审批流程立即终止，已处理的审批记录保留；如需继续须重新发起",
        confirmLabel: "确认撤回",
        href: approvalHref(inst.id),
      },
      context: { entityType: "approval", entityId: inst.id },
    };
  },
  async execute(ctx, p: { instanceId: string; title: string; no: string; reason: string | null }) {
    await withdrawApproval(txOf(ctx), { instanceId: p.instanceId, userId: ctx.user.id });
    return { result: { title: p.title, href: approvalHref(p.instanceId), summary: `已撤回 ${p.no}`, data: { id: p.instanceId, instanceId: p.instanceId, no: p.no } } };
  },
});

// ── 处理待我审批（L3） ──

type DecidePayload = { instanceId: string; title: string; no: string; decision: "approve" | "reject"; comment: string | null };

const decide = defineWriteAction({
  name: "oa_decide_approval",
  access: "write",
  schema: z
    .object({
      instanceId: z.string().min(1).max(100).describe("审批单 id 或单号（先用 oa_get_approval_detail 查看）"),
      decision: z.enum(["approve", "reject"]).describe("approve 同意 / reject 驳回（驳回必须填写理由）"),
      comment: z.string().max(1000).optional().describe("审批意见；驳回时必填"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canUse(ctx),
  guard,
  async prepare(ctx, input) {
    const inst = await findInstance(ctx, input.instanceId);
    if (inst.status !== "PENDING") throw new ToolDenied(`审批单${APPROVAL_STATUS[inst.status].label}，无需处理`);
    const mine = inst.tasks.find((t) => t.approverId === ctx.user.id && t.status === "PENDING");
    if (!mine) throw new ToolDenied("该审批单当前没有待你处理的审批任务");
    const fields = parseFormSchema(inst.flow.formSchema);
    const form = await formDisplay(ctx, fields, approvalFormFor(ctx.user, inst, parseForm(inst.formData)));
    return {
      risk: "L3",
      payload: { instanceId: inst.id, title: inst.title, no: inst.no, decision: input.decision, comment: input.comment?.trim() || null } satisfies DecidePayload,
      preview: {
        title: inst.title,
        summary: input.comment?.trim() ? `AI 建议意见：${clip(input.comment, 200)}` : null,
        fields: [
          { label: "单号", value: inst.no },
          { label: "申请人", value: inst.applicant.name },
          { label: "流程", value: inst.flow.name },
          { label: "当前节点", value: mine.stepName },
          ...form.slice(0, 6),
        ],
        warning: "审批决定提交后不可撤销：同意将推进到下一节点或直接通过并触发后续业务；驳回立即结束流程并通知申请人",
        decision: { suggested: input.decision },
        confirmLabel: input.decision === "approve" ? "确认同意" : "确认驳回",
        href: approvalHref(inst.id),
      },
      context: { entityType: "approval", entityId: inst.id },
    };
  },
  async execute(ctx, p: DecidePayload, opts) {
    const decision = opts.decision ?? p.decision;
    const comment = (opts.reason ?? p.comment ?? "").trim();
    if (decision === "reject" && !comment) throw new ToolDenied("驳回必须填写理由");
    // 确认时再次校验当前确实轮到本人审批（可能已被其他审批人处理或流程已结束）
    const task = await ctx.client.approvalTask.findFirst({ where: { instanceId: p.instanceId, approverId: ctx.user.id, status: "PENDING", instance: { status: "PENDING" } } });
    if (!task) throw new ToolDenied("你没有待处理的审批任务，可能已被其他审批人处理或流程已结束");
    const inst = await actOnApproval(txOf(ctx), { taskId: task.id, userId: ctx.user.id, action: decision === "approve" ? "APPROVE" : "REJECT", comment: comment || undefined });
    return {
      result: {
        title: p.title,
        href: approvalHref(p.instanceId),
        summary: `${decision === "approve" ? "已同意" : "已驳回"}（当前状态：${APPROVAL_STATUS[inst.status].label}）`,
        data: { id: p.instanceId, instanceId: p.instanceId, no: p.no },
      },
    };
  },
});

// ── 公告：查询（L0）与发布（L3） ──

const announcementHref = (id: string) => `/oa/announcements/${id}`;
const canPublish = (ctx: ActionContext) => allowed(ctx, "oa:announcement", "oa");
const publishGuard = (ctx: ActionContext) => requireAccess(ctx, "oa:announcement", "oa", "公告管理", "发布");

const listAnnouncementsAction = defineReadAction({
  name: "oa_list_announcements",
  access: "read",
  schema: z
    .object({
      announcementId: z.string().max(100).optional().describe("公告 id：返回该公告正文与已读情况；不填则按条件列出"),
      keyword: z.string().max(100).optional().describe("按标题或正文过滤"),
      category: z.string().max(20).optional().describe(`分类：${ANNOUNCEMENT_CATEGORIES.join(" / ")}`),
      unreadOnly: z.boolean().optional().describe("只看我未读的公告"),
      limit: limitField(10),
    })
    .strict(),
  available: canUse,
  async run(ctx, input) {
    guard(ctx);
    if (input.announcementId) {
      const a = await ctx.client.announcement.findUnique({
        where: { id: input.announcementId.trim() },
        include: { author: { select: { name: true } }, reads: { where: { userId: ctx.user.id }, select: { id: true } }, _count: { select: { reads: true } } },
      });
      if (!a) throw new ToolDenied("公告不存在");
      const total = await ctx.client.user.count({ where: { active: true, isBot: false } });
      return { id: a.id, title: a.title, category: a.category, pinned: a.pinned, author: a.author.name, publishedAt: iso(a.publishedAt), read: a.reads.length > 0, readCount: a._count.reads, audience: total, content: clip(a.content, 6000), href: announcementHref(a.id) };
    }
    const { total, rows } = await listAnnouncements(ctx.client, ctx.user.id, { keyword: input.keyword, category: input.category, unreadOnly: input.unreadOnly, limit: limitOf(input.limit) });
    return {
      count: total,
      items: rows.map((a) => ({ id: a.id, title: a.title, category: a.category, pinned: a.pinned, author: a.author.name, publishedAt: iso(a.publishedAt), read: a.reads.length > 0, readCount: a._count.reads, excerpt: announcementExcerpt(a.content, 120), href: announcementHref(a.id) })),
    };
  },
});

type PublishPayload = { id: string | null; title: string; content: string; category: string; pinned: boolean; notifyAll: boolean };

const publishAnnouncement = defineWriteAction({
  name: "oa_publish_announcement",
  access: "write",
  schema: z
    .object({
      title: z.string().trim().min(1).max(100).describe("公告标题"),
      content: z.string().trim().min(1).max(20000).describe("公告正文（Markdown）"),
      category: z.string().trim().max(20).optional().describe(`分类，默认「通知」：${ANNOUNCEMENT_CATEGORIES.join(" / ")}`),
      pinned: z.boolean().optional().describe("是否置顶，默认否"),
      notifyAll: z.boolean().optional().describe("是否给全体在职成员发站内通知，默认是"),
      announcementId: z.string().max(100).optional().describe("更新已有公告时填公告 id"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canPublish(ctx),
  guard: publishGuard,
  async prepare(ctx, input) {
    publishGuard(ctx);
    const existing = input.announcementId ? await ctx.client.announcement.findUnique({ where: { id: input.announcementId.trim() } }) : null;
    if (input.announcementId && !existing) throw new ToolDenied("要更新的公告不存在");
    const p: PublishPayload = {
      id: existing?.id ?? null,
      title: input.title.trim(),
      content: input.content.trim(),
      category: input.category?.trim() || existing?.category || "通知",
      pinned: input.pinned ?? existing?.pinned ?? false,
      notifyAll: input.notifyAll ?? true,
    };
    const audience = (await announcementAudience(ctx.client)).filter((u) => u.id !== ctx.user.id).length;
    const diff = existing
      ? [
          ...(existing.title !== p.title ? [{ label: "标题", before: existing.title, after: p.title }] : []),
          ...(existing.category !== p.category ? [{ label: "分类", before: existing.category, after: p.category }] : []),
          ...(existing.pinned !== p.pinned ? [{ label: "置顶", before: existing.pinned ? "是" : "否", after: p.pinned ? "是" : "否" }] : []),
          ...(existing.content !== p.content ? [{ label: "正文", before: clip(existing.content, 120), after: clip(p.content, 120) }] : []),
        ]
      : [];
    if (existing && !diff.length && !p.notifyAll) throw new ToolDenied("公告内容没有变化");
    return {
      risk: "L3",
      payload: p,
      preview: {
        title: existing ? `更新公告「${existing.title}」` : `发布公告「${p.title}」`,
        summary: clip(p.content, 300),
        fields: [
          { label: "分类", value: p.category },
          { label: "置顶", value: p.pinned ? "是" : "否" },
          { label: "可见范围", value: "全体成员（公告没有草稿，保存即发布）" },
          { label: "站内通知", value: p.notifyAll ? `通知全体在职成员（${audience} 人）` : "不发送通知" },
        ],
        diff,
        warning: `高风险：公告${existing ? "更新" : "发布"}后立即对全体成员可见${p.notifyAll ? `，并向 ${audience} 位同事发送站内通知` : ""}。请核对标题、正文与通知范围后二次确认，防止误发全员通知。`,
        confirmLabel: existing ? "确认更新公告" : "确认发布公告",
        href: existing ? announcementHref(existing.id) : null,
      },
      context: { entityType: "announcement", entityId: existing?.id ?? null },
    };
  },
  async execute(ctx, p: PublishPayload) {
    const r = await asDenied(() => saveAnnouncement(ctx.client, ctx.user, { id: p.id ?? undefined, title: p.title, content: p.content, category: p.category, pinned: p.pinned, notifyAll: p.notifyAll }));
    return {
      result: { title: p.title, href: announcementHref(r.id), summary: `${r.created ? "已发布" : "已更新"}${r.notified ? `，已通知 ${r.notified} 人` : ""}`, data: { id: r.id, announcementId: r.id } },
    };
  },
});

export const oaActions = [listFlows, approvalDetail, submitApproval, withdraw, decide, listAnnouncementsAction, publishAnnouncement];
