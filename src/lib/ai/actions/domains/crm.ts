/**
 * CRM 客户与商机域动作：客户 360 视图（L0），新建 / 更新客户与商机、推进阶段、记录跟进（L2 字段 Diff 确认）。
 * 数据范围严格复用 customerScopeWhere / assertCustomerAccess / assertOpportunityAccess / assertOwnerInScope（见 @/lib/crm/service）。
 */
import { z } from "zod";
import type { Customer, Opportunity, Prisma } from "@/generated/prisma/client";
import { contactScopeWhere, customerScopeWhere, followUpScopeWhere, opportunityScopeWhere, salesScopeWhere } from "@/lib/auth/data-scope";
import { assertOwnerInScope, canAccessOpportunity } from "@/lib/auth/scope-guard";
import * as crm from "@/lib/crm/service";
import { registerInvoicePayment } from "@/lib/finance/service";
import { CUSTOMER_LEVEL, CUSTOMER_STATUS, FOLLOWUP_TYPE, INVOICE_STATUS, OPPORTUNITY_STAGE, OPPORTUNITY_STAGE_PROBABILITY, SALES_STATUS } from "@/lib/labels";
import { prepareFollowUpDraft, type FollowUpDraftPayload } from "../../drafts";
import { defineReadAction, defineWriteAction, type ActionContext, type DiffRow } from "../types";
import { actorOf, allowed, asDenied, clip, dateInput, dateText, hasReceiptChannel, iso, limitField, limitOf, names, pickOne, requireAccess, resolveUser, timeText, ToolDenied } from "./common";

const canView = (ctx: ActionContext) => allowed(ctx, "crm:view", "crm");
const canWrite = (ctx: ActionContext) => allowed(ctx, "crm:write", "crm");
const viewGuard = (ctx: ActionContext) => requireAccess(ctx, "crm:view", "crm", "CRM 客户");
const writeGuard = (ctx: ActionContext) => requireAccess(ctx, "crm:write", "crm", "CRM 客户", "编辑");
const customerHref = (id: string) => `/crm/customers/${id}`;
const oppHref = (id: string) => `/crm/opportunities/${id}`;
const stageLabel = (s: string) => OPPORTUNITY_STAGE[s as keyof typeof OPPORTUNITY_STAGE]?.label ?? s;
const money = (n: number) => `¥${n.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}`;

async function findCustomer(ctx: ActionContext, q: string) {
  const scope = await customerScopeWhere(ctx.client, ctx.user);
  const rows = await ctx.client.customer.findMany({ where: { AND: [scope, { OR: [{ id: q }, { code: q }, { name: { contains: q } }] }] }, take: 8 });
  if (!rows.length) {
    const recent = await ctx.client.customer.findMany({ where: scope, orderBy: { updatedAt: "desc" }, take: 8, select: { name: true } });
    throw new ToolDenied(`没有找到你数据范围内的客户「${q}」。最近的客户：${names(recent.map((r) => r.name))}`);
  }
  return pickOne(rows, q, "客户");
}

/** 本人负责的客户 */
const ownsCustomer = async (ctx: ActionContext, id: string) => !!(await ctx.client.customer.findFirst({ where: { id, ownerId: ctx.user.id }, select: { id: true } }));
/** 本人负责的商机，客户也由本人负责：赢单会改客户状态 */
const ownsOpportunity = async (ctx: ActionContext, o: { ownerId: string | null; customerId: string }) => o.ownerId === ctx.user.id && (await ownsCustomer(ctx, o.customerId));

async function findOpportunity(ctx: ActionContext, q: string) {
  const scope = await opportunityScopeWhere(ctx.client, ctx.user);
  const rows = await ctx.client.opportunity.findMany({
    where: { AND: [scope, { OR: [{ id: q }, { name: { contains: q } }] }] },
    take: 8,
    include: { customer: { select: { id: true, name: true } }, owner: { select: { name: true } } },
  });
  if (!rows.length) throw new ToolDenied(`没有找到你数据范围内的商机「${q}」`);
  return pickOne(rows, q, "商机");
}

// ── 客户 360 ──

const customer360 = defineReadAction({
  name: "crm_get_customer_360",
  access: "read",
  schema: z
    .object({
      customer: z.string().max(100).optional().describe("客户名称 / 编号 / id：返回该客户的 360 视图；不填则按 entity 列出"),
      entity: z.enum(["customers", "opportunities", "followups"]).optional().describe("列表类型，默认 customers"),
      keyword: z.string().max(100).optional().describe("列表按客户 / 商机名称过滤"),
      limit: limitField(10),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    viewGuard(ctx);
    const { client, user } = ctx;
    const take = limitOf(input.limit);
    if (input.customer) {
      const c = await findCustomer(ctx, input.customer.trim());
      const [owner, contacts, opps, followUps] = await Promise.all([
        c.ownerId ? client.user.findUnique({ where: { id: c.ownerId }, select: { name: true } }) : null,
        client.contact.findMany({ where: { customerId: c.id }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], take: 20 }),
        client.opportunity.findMany({
          where: { AND: [await opportunityScopeWhere(client, user), { customerId: c.id }] },
          orderBy: { updatedAt: "desc" },
          take: 20,
          include: { owner: { select: { name: true } } },
        }),
        client.followUp.findMany({
          where: { AND: [await followUpScopeWhere(client, user), { customerId: c.id }] },
          orderBy: { createdAt: "desc" },
          take: 10,
          include: { user: { select: { name: true } }, opportunity: { select: { name: true } } },
        }),
      ]);
      const out: Record<string, unknown> = {
        id: c.id,
        code: c.code,
        name: c.name,
        industry: c.industry,
        level: CUSTOMER_LEVEL[c.level as keyof typeof CUSTOMER_LEVEL]?.label ?? c.level,
        status: CUSTOMER_STATUS[c.status]?.label ?? c.status,
        source: c.source,
        phone: c.phone,
        email: c.email,
        address: c.address,
        remark: c.remark ? clip(c.remark, 300) : null,
        owner: owner?.name ?? null,
        contacts: contacts.map((x) => ({ name: x.name, title: x.title, phone: x.phone, email: x.email, primary: x.isPrimary })),
        opportunities: opps.map((o) => ({ id: o.id, name: o.name, amount: o.amount, stage: stageLabel(o.stage), probability: o.probability, expectedCloseDate: dateText(o.expectedCloseDate), owner: o.owner?.name ?? null, href: oppHref(o.id) })),
        recentFollowUps: followUps.map((f) => ({ type: FOLLOWUP_TYPE[f.type] ?? f.type, content: clip(f.content, 300), by: f.user.name, opportunity: f.opportunity?.name ?? null, createdAt: iso(f.createdAt), nextAt: iso(f.nextAt) })),
        href: customerHref(c.id),
      };
      // 关联订单 / 发票：只在具备对应模块权限时返回
      if (allowed(ctx, "erp:view", "erp")) {
        const orders = await client.salesOrder.findMany({
          where: { AND: [await salesScopeWhere(client, user), { customerId: c.id }] },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { id: true, no: true, status: true, totalAmount: true, createdAt: true },
        });
        out.salesOrders = orders.map((o) => ({ no: o.no, status: SALES_STATUS[o.status]?.label ?? o.status, totalAmount: o.totalAmount, createdAt: iso(o.createdAt), href: `/erp/sales/${o.id}` }));
      }
      if (allowed(ctx, "finance:view", "finance")) {
        const invoices = await client.invoice.findMany({
          where: { customerId: c.id, type: "RECEIVABLE" },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { no: true, amount: true, paidAmount: true, status: true, dueDate: true },
        });
        out.receivables = invoices.map((i) => ({ no: i.no, amount: i.amount, paidAmount: i.paidAmount, status: INVOICE_STATUS[i.status]?.label ?? i.status, dueDate: dateText(i.dueDate) }));
      }
      return out;
    }
    const kw = input.keyword?.trim();
    if (input.entity === "opportunities") {
      const where: Prisma.OpportunityWhereInput = { AND: [await opportunityScopeWhere(client, user), ...(kw ? [{ OR: [{ name: { contains: kw } }, { customer: { name: { contains: kw } } }] }] : [])] };
      const [count, rows] = await Promise.all([
        client.opportunity.count({ where }),
        client.opportunity.findMany({ where, orderBy: { updatedAt: "desc" }, take, include: { customer: { select: { name: true } }, owner: { select: { name: true } } } }),
      ]);
      return {
        count,
        items: rows.map((o) => ({ id: o.id, name: o.name, customer: o.customer.name, amount: o.amount, stage: o.stage, stageLabel: stageLabel(o.stage), probability: o.probability, expectedCloseDate: dateText(o.expectedCloseDate), owner: o.owner?.name ?? null, href: oppHref(o.id) })),
      };
    }
    if (input.entity === "followups") {
      const where: Prisma.FollowUpWhereInput = { AND: [await followUpScopeWhere(client, user), ...(kw ? [{ customer: { name: { contains: kw } } }] : [])] };
      const rows = await client.followUp.findMany({ where, orderBy: { createdAt: "desc" }, take, include: { customer: { select: { name: true } }, user: { select: { name: true } } } });
      return { count: rows.length, items: rows.map((f) => ({ customer: f.customer.name, type: f.type, content: clip(f.content, 300), by: f.user.name, createdAt: iso(f.createdAt), nextAt: iso(f.nextAt) })) };
    }
    const where: Prisma.CustomerWhereInput = { AND: [await customerScopeWhere(client, user), ...(kw ? [{ OR: [{ name: { contains: kw } }, { code: { contains: kw } }] }] : [])] };
    const [count, rows] = await Promise.all([
      client.customer.count({ where }),
      client.customer.findMany({ where, orderBy: { updatedAt: "desc" }, take, include: { owner: { select: { name: true } } } }),
    ]);
    return {
      count,
      items: rows.map((c) => ({ id: c.id, code: c.code, name: c.name, industry: c.industry, level: c.level, status: c.status, owner: c.owner?.name ?? null, href: customerHref(c.id) })),
    };
  },
});

// ── 新建 / 更新客户 ──

const CUSTOMER_FIELDS = [
  ["name", "客户名称"],
  ["industry", "行业"],
  ["level", "等级"],
  ["status", "状态"],
  ["source", "来源"],
  ["phone", "电话"],
  ["email", "邮箱"],
  ["address", "地址"],
  ["remark", "备注"],
] as const;

type CustomerPayload = { customerId: string | null; name: string; patch: Partial<crm.CustomerInput>; contact: crm.ContactInput | null };

const fieldText = (k: string, v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  if (k === "level") return CUSTOMER_LEVEL[v as keyof typeof CUSTOMER_LEVEL]?.label ?? String(v);
  if (k === "status") return CUSTOMER_STATUS[v as keyof typeof CUSTOMER_STATUS]?.label ?? String(v);
  return clip(String(v), 80);
};

const upsertCustomer = defineWriteAction({
  name: "crm_upsert_customer",
  access: "write",
  schema: z
    .object({
      customerId: z.string().max(100).optional().describe("要更新的客户 id / 编号 / 名称；不填则新建（同名客户已在你的数据范围内时改为更新）"),
      name: z.string().trim().min(1).max(100).optional().describe("客户名称（新建必填）"),
      industry: z.string().max(50).optional(),
      level: z.enum(["A", "B", "C"]).optional().describe("客户等级，新建默认 C"),
      status: z.enum(["LEAD", "PROSPECT", "CUSTOMER", "LOST"]).optional().describe("新建默认 LEAD"),
      source: z.string().max(50).optional(),
      phone: z.string().max(50).optional(),
      email: z.string().max(100).optional(),
      address: z.string().max(200).optional(),
      remark: z.string().max(2000).optional(),
      owner: z.string().max(100).optional().describe("负责人姓名；新建默认自己"),
      contact: z
        .object({ name: z.string().trim().min(1).max(50), title: z.string().max(50).optional(), phone: z.string().max(50).optional(), email: z.string().max(100).optional() })
        .strict()
        .optional()
        .describe("主联系人（新建或更新现有主联系人）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    let existing: Customer | null = null;
    if (input.customerId) existing = await findCustomer(ctx, input.customerId.trim());
    else if (input.name) {
      const scope = await customerScopeWhere(ctx.client, ctx.user);
      existing = await ctx.client.customer.findFirst({ where: { AND: [scope, { name: input.name.trim() }] } });
    }
    const patch: Partial<crm.CustomerInput> = {};
    const diff: DiffRow[] = [];
    for (const [k, label] of CUSTOMER_FIELDS) {
      const v = input[k];
      if (v === undefined) continue;
      const next = typeof v === "string" ? v.trim() || null : v;
      const before = existing ? (existing[k] as string | null) : null;
      if (existing && (before ?? null) === (next ?? null)) continue;
      (patch as Record<string, unknown>)[k] = next;
      diff.push({ label, before: existing ? fieldText(k, before) : null, after: fieldText(k, next) });
    }
    if (input.owner !== undefined) {
      const who = await resolveUser(ctx, input.owner, "负责人");
      await asDenied(() => assertOwnerInScope(ctx.client, ctx.user, "crm", who.id));
      if (!existing || existing.ownerId !== who.id) {
        const before = existing?.ownerId ? await ctx.client.user.findUnique({ where: { id: existing.ownerId }, select: { name: true } }) : null;
        patch.ownerId = who.id;
        diff.push({ label: "负责人", before: existing ? (before?.name ?? "无") : null, after: who.name });
      }
    }
    if (!existing) {
      if (!patch.name) throw new ToolDenied("新建客户请提供客户名称 name");
      patch.level ??= "C";
      patch.status ??= "LEAD";
      if (!patch.ownerId) {
        patch.ownerId = ctx.user.id;
        diff.push({ label: "负责人", before: null, after: ctx.user.name });
      }
      for (const [k, label] of [["level", "等级"], ["status", "状态"]] as const) {
        if (!diff.some((d) => d.label === label)) diff.push({ label, before: null, after: fieldText(k, patch[k]) });
      }
    }
    let contact: crm.ContactInput | null = null;
    if (input.contact) {
      contact = { name: input.contact.name.trim(), title: input.contact.title?.trim() || null, phone: input.contact.phone?.trim() || null, email: input.contact.email?.trim() || null, isPrimary: true };
      const primary = existing ? await ctx.client.contact.findFirst({ where: { customerId: existing.id, isPrimary: true } }) : null;
      const fmt = (x: { name: string; title?: string | null; phone?: string | null } | null) => (x ? [x.name, x.title, x.phone].filter(Boolean).join(" · ") : null);
      diff.push({ label: "主联系人", before: existing ? (fmt(primary) ?? "无") : null, after: fmt(contact) });
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    const name = patch.name ?? existing?.name ?? "";
    return {
      risk: "L2",
      ownTarget: (!existing || existing.ownerId === ctx.user.id) && (patch.ownerId ?? ctx.user.id) === ctx.user.id,
      payload: { customerId: existing?.id ?? null, name, patch, contact } satisfies CustomerPayload,
      preview: {
        title: existing ? `更新客户「${existing.name}」` : `新建客户「${name}」`,
        summary: existing ? `${existing.code}` : null,
        diff,
        href: existing ? customerHref(existing.id) : null,
        confirmLabel: existing ? "确认更新" : "确认新建",
      },
      context: { entityType: "customer", entityId: existing?.id ?? null },
    };
  },
  async execute(ctx, p: CustomerPayload) {
    const actor = actorOf(ctx);
    let c: Customer;
    if (p.customerId) c = Object.keys(p.patch).length ? (await crm.updateCustomer(ctx.client, actor, p.customerId, p.patch)).after : await ctx.client.customer.findUniqueOrThrow({ where: { id: p.customerId } });
    else c = await crm.createCustomer(ctx.client, actor, p.patch as crm.CustomerInput);
    if (p.contact) await crm.upsertPrimaryContact(ctx.client, actor, c.id, p.contact);
    return { result: { title: c.name, href: customerHref(c.id), summary: p.customerId ? "已更新客户" : `已新建客户 ${c.code}`, data: { id: c.id, customerId: c.id, code: c.code } } };
  },
});

// ── 新建 / 更新商机 ──

type OppPayload = { opportunityId: string | null; name: string; create: crm.OpportunityInput | null; patch: crm.OpportunityPatchInput };

const upsertOpportunity = defineWriteAction({
  name: "crm_upsert_opportunity",
  access: "write",
  schema: z
    .object({
      opportunityId: z.string().max(100).optional().describe("要更新的商机 id 或名称；不填则新建"),
      name: z.string().trim().min(1).max(100).optional().describe("商机名称（新建必填）"),
      customer: z.string().max(100).optional().describe("关联客户名称 / 编号 / id（新建必填）"),
      amount: z.number().min(0).optional().describe("金额（元）"),
      expectedCloseDate: z.string().max(10).optional().describe("预计成交日期 YYYY-MM-DD；空字符串清除"),
      probability: z.number().int().min(0).max(100).optional().describe("赢率 0-100（仅更新时可改）"),
      owner: z.string().max(100).optional().describe("负责人姓名；新建默认自己"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const diff: DiffRow[] = [];
    const customer = input.customer ? await findCustomer(ctx, input.customer.trim()) : null;
    const owner = input.owner ? await resolveUser(ctx, input.owner, "负责人") : null;
    if (owner) await asDenied(() => assertOwnerInScope(ctx.client, ctx.user, "crm", owner.id));
    const close = dateInput(input.expectedCloseDate, "预计成交日期");
    if (!input.opportunityId) {
      if (!input.name) throw new ToolDenied("新建商机请提供名称 name");
      if (!customer) throw new ToolDenied("新建商机请提供关联客户 customer");
      if (input.amount === undefined) throw new ToolDenied("新建商机请提供金额 amount");
      const create: crm.OpportunityInput = { name: input.name.trim(), customerId: customer.id, amount: input.amount, stage: "QUALIFY", expectedCloseDate: close ?? null, ownerId: owner?.id ?? ctx.user.id };
      diff.push(
        { label: "商机名称", before: null, after: create.name },
        { label: "客户", before: null, after: customer.name },
        { label: "金额", before: null, after: money(input.amount) },
        { label: "阶段", before: null, after: stageLabel("QUALIFY") },
        { label: "负责人", before: null, after: owner?.name ?? ctx.user.name },
        ...(close ? [{ label: "预计成交", before: null, after: close }] : []),
      );
      return {
        risk: "L2",
        ownTarget: await ownsOpportunity(ctx, { ownerId: create.ownerId ?? null, customerId: customer.id }),
        payload: { opportunityId: null, name: create.name, create, patch: {} } satisfies OppPayload,
        preview: { title: `新建商机「${create.name}」`, summary: customer.name, diff, confirmLabel: "确认新建" },
        context: { entityType: "customer", entityId: customer.id },
      };
    }
    const o: Opportunity & { customer: { name: string }; owner: { name: string } | null } = await findOpportunity(ctx, input.opportunityId.trim());
    const patch: crm.OpportunityPatchInput = {};
    if (input.name && input.name.trim() !== o.name) {
      patch.name = input.name.trim();
      diff.push({ label: "商机名称", before: o.name, after: patch.name });
    }
    if (customer && customer.id !== o.customerId) {
      patch.customerId = customer.id;
      diff.push({ label: "客户", before: o.customer.name, after: customer.name });
    }
    if (input.amount !== undefined && input.amount !== o.amount) {
      patch.amount = input.amount;
      diff.push({ label: "金额", before: money(o.amount), after: money(input.amount) });
    }
    if (close !== undefined && (close ?? null) !== dateText(o.expectedCloseDate)) {
      patch.expectedCloseDate = close;
      diff.push({ label: "预计成交", before: dateText(o.expectedCloseDate) ?? "未设置", after: close ?? "未设置" });
    }
    if (input.probability !== undefined && input.probability !== o.probability) {
      patch.probability = input.probability;
      diff.push({ label: "赢率", before: `${o.probability}%`, after: `${input.probability}%` });
    }
    if (owner && owner.id !== o.ownerId) {
      patch.ownerId = owner.id;
      diff.push({ label: "负责人", before: o.owner?.name ?? "无", after: owner.name });
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    return {
      risk: "L2",
      ownTarget: !patch.ownerId && (await ownsOpportunity(ctx, o)) && (!patch.customerId || (await ownsCustomer(ctx, patch.customerId))),
      payload: { opportunityId: o.id, name: o.name, create: null, patch } satisfies OppPayload,
      preview: { title: `更新商机「${o.name}」`, summary: `${o.customer.name} · ${stageLabel(o.stage)}`, diff, href: oppHref(o.id), confirmLabel: "确认更新" },
      context: { entityType: "opportunity", entityId: o.id },
    };
  },
  async execute(ctx, p: OppPayload) {
    const actor = actorOf(ctx);
    const o = p.create ? await crm.createOpportunity(ctx.client, actor, p.create) : (await crm.updateOpportunity(ctx.client, actor, p.opportunityId!, p.patch)).after;
    return { result: { title: o.name, href: oppHref(o.id), summary: p.create ? "已新建商机" : "已更新商机", data: { id: o.id, opportunityId: o.id, customerId: o.customerId } } };
  },
});

// ── 推进商机阶段 ──

const changeStage = defineWriteAction({
  name: "crm_change_opportunity_stage",
  access: "write",
  schema: z
    .object({
      opportunity: z.string().min(1).max(100).describe("商机 id 或名称"),
      stage: z.enum(crm.STAGES).describe("QUALIFY 初步接洽 / NEEDS 需求确认 / PROPOSAL 方案报价 / NEGOTIATION 商务谈判 / WON 赢单 / LOST 输单"),
      reason: z.string().max(500).optional().describe("赢输单说明；输单（LOST）必填"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const o = await findOpportunity(ctx, input.opportunity.trim());
    if (o.stage === input.stage) throw new ToolDenied(`商机已处于「${stageLabel(o.stage)}」阶段`);
    if (input.stage === "LOST" && !input.reason?.trim()) throw new ToolDenied("输单必须填写原因 reason");
    return {
      risk: "L2",
      ownTarget: await ownsOpportunity(ctx, o),
      payload: { opportunityId: o.id, name: o.name, stage: input.stage, reason: input.reason?.trim() || null },
      preview: {
        title: `推进商机「${o.name}」`,
        summary: `${o.customer.name} · ${money(o.amount)}`,
        diff: [
          { label: "阶段", before: stageLabel(o.stage), after: stageLabel(input.stage) },
          { label: "赢率", before: `${o.probability}%`, after: `${OPPORTUNITY_STAGE_PROBABILITY[input.stage]}%` },
          ...(input.reason?.trim() ? [{ label: input.stage === "LOST" ? "输单原因" : "说明", before: null, after: clip(input.reason, 120) }] : []),
        ],
        warning: input.stage === "WON" ? "赢单后客户状态将更新为「成交客户」" : input.stage === "LOST" ? "输单后商机关闭" : null,
        href: oppHref(o.id),
        confirmLabel: "确认推进",
      },
      context: { entityType: "opportunity", entityId: o.id },
    };
  },
  async execute(ctx, p: { opportunityId: string; name: string; stage: (typeof crm.STAGES)[number]; reason: string | null }) {
    const customer = await ctx.client.opportunity.findUnique({ where: { id: p.opportunityId }, select: { customer: { select: { id: true, status: true } } } });
    const r = await crm.changeOpportunityStage(ctx.client, actorOf(ctx), p.opportunityId, p.stage, p.reason);
    if (!r) throw new ToolDenied(`商机已处于「${stageLabel(p.stage)}」阶段`);
    const won = p.stage === "WON" && customer && customer.customer.status !== "CUSTOMER";
    return {
      result: {
        title: p.name,
        href: oppHref(p.opportunityId),
        summary: `${stageLabel(r.before.stage)} → ${stageLabel(r.after.stage)}`,
        data: { id: p.opportunityId, opportunityId: p.opportunityId, customerId: r.after.customerId, stage: r.after.stage },
      },
      // 只有直接执行（个人信任策略免确认）的回执才会记录撤销信息；人工确认的 L2 不可撤销
      undo: {
        type: "opportunity_stage",
        opportunityId: p.opportunityId,
        before: { stage: r.before.stage, probability: r.before.probability, lostReason: r.before.lostReason },
        after: { stage: r.after.stage },
        customer: won ? { id: customer.customer.id, before: customer.customer.status, after: "CUSTOMER" } : null,
      },
    };
  },
});

// ── 记录跟进 ──

const createFollowUp = defineWriteAction({
  name: "crm_create_followup",
  access: "write",
  schema: z
    .object({
      customer: z.string().min(1).max(100).describe("客户名称 / 编号（必须在你的 CRM 数据范围内）"),
      opportunity: z.string().max(100).optional().describe("关联商机名称（可选，须属于该客户）"),
      type: z.enum(crm.FOLLOWUP_TYPES).optional().describe("call 电话 / visit 拜访 / email 邮件 / meeting 会议 / wechat 微信"),
      content: z.string().trim().min(1).max(2000).describe("跟进内容"),
      nextAt: z.string().max(40).optional().describe("下次跟进时间 YYYY-MM-DD HH:mm（可选）"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const p = await prepareFollowUpDraft(ctx, input);
    return {
      risk: "L2",
      ownTarget: await ownsCustomer(ctx, p.customerId),
      payload: p,
      preview: {
        title: p.title,
        summary: clip(p.content, 200),
        fields: [
          { label: "客户", value: p.customerName },
          ...(p.opportunityName ? [{ label: "商机", value: p.opportunityName }] : []),
          { label: "跟进方式", value: FOLLOWUP_TYPE[p.type] ?? p.type },
          { label: "下次跟进", value: p.nextAt ? (timeText(new Date(p.nextAt)) ?? "") : "未设置" },
        ],
        confirmLabel: "确认记录",
      },
      context: { entityType: "customer", entityId: p.customerId },
    };
  },
  async execute(ctx, p: FollowUpDraftPayload) {
    if (p.opportunityId && !(await canAccessOpportunity(ctx.client, ctx.user, p.opportunityId))) throw new ToolDenied(`商机「${p.opportunityName}」已不在你的数据范围内`);
    const f = await crm.createFollowUp(ctx.client, actorOf(ctx), { customerId: p.customerId, opportunityId: p.opportunityId, type: p.type, content: p.content, nextAt: p.nextAt });
    return {
      result: { title: p.title, href: customerHref(p.customerId), summary: "已记录跟进", data: { id: f.id, followUpId: f.id, customerId: p.customerId, opportunityId: p.opportunityId } },
    };
  },
});

// ── 联系人（L2 字段 Diff 确认） ──

const CONTACT_FIELDS = [
  ["name", "姓名"],
  ["title", "职位"],
  ["phone", "电话"],
  ["email", "邮箱"],
] as const;

const contactSchemaFields = {
  name: z.string().trim().min(1).max(50),
  title: z.string().max(50).optional().describe("职位"),
  phone: z.string().max(50).optional(),
  email: z.string().max(100).optional(),
  isPrimary: z.boolean().optional().describe("设为主联系人"),
};

const createContact = defineWriteAction({
  name: "crm_create_contact",
  access: "write",
  schema: z
    .object({
      customer: z.string().min(1).max(100).describe("客户名称 / 编号 / id（须在你的 CRM 数据范围内）"),
      ...contactSchemaFields,
      name: contactSchemaFields.name.describe("联系人姓名"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const c = await findCustomer(ctx, input.customer.trim());
    const data: crm.ContactInput = { name: input.name.trim(), title: input.title?.trim() || null, phone: input.phone?.trim() || null, email: input.email?.trim() || null, isPrimary: !!input.isPrimary };
    const count = await ctx.client.contact.count({ where: { customerId: c.id } });
    const primary = data.isPrimary || count === 0;
    return {
      risk: "L2",
      ownTarget: c.ownerId === ctx.user.id,
      payload: { customerId: c.id, customerName: c.name, contact: data },
      preview: {
        title: `新建联系人「${data.name}」`,
        summary: c.name,
        diff: [
          ...CONTACT_FIELDS.filter(([k]) => data[k]).map(([k, label]) => ({ label, before: null, after: String(data[k]) })),
          { label: "主联系人", before: null, after: primary ? "是" : "否" },
        ],
        href: customerHref(c.id),
        confirmLabel: "确认新建",
      },
      context: { entityType: "customer", entityId: c.id },
    };
  },
  async execute(ctx, p: { customerId: string; customerName: string; contact: crm.ContactInput }) {
    const x = await asDenied(() => crm.createContact(ctx.client, actorOf(ctx), p.customerId, p.contact));
    return { result: { title: `联系人「${x.name}」`, href: customerHref(p.customerId), summary: `已添加到「${p.customerName}」`, data: { id: x.id, contactId: x.id, customerId: p.customerId } } };
  },
});

const updateContact = defineWriteAction({
  name: "crm_update_contact",
  access: "write",
  schema: z
    .object({
      contact: z.string().min(1).max(100).describe("联系人 id 或姓名"),
      customer: z.string().max(100).optional().describe("所属客户（联系人重名时用于区分）"),
      name: z.string().trim().min(1).max(50).optional().describe("新的姓名"),
      title: contactSchemaFields.title,
      phone: contactSchemaFields.phone,
      email: contactSchemaFields.email,
      isPrimary: contactSchemaFields.isPrimary,
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const q = input.contact.trim();
    const customer = input.customer ? await findCustomer(ctx, input.customer.trim()) : null;
    const rows = await ctx.client.contact.findMany({
      where: { AND: [await contactScopeWhere(ctx.client, ctx.user), customer ? { customerId: customer.id } : {}, { OR: [{ id: q }, { name: { contains: q } }] }] },
      take: 8,
      include: { customer: { select: { name: true } } },
    });
    const ct = pickOne(rows, q, "联系人", "可用 customer 参数指定所属客户");
    const next: crm.ContactInput = { name: ct.name, title: ct.title, phone: ct.phone, email: ct.email, isPrimary: ct.isPrimary };
    const diff: DiffRow[] = [];
    for (const [k, label] of CONTACT_FIELDS) {
      const v = input[k];
      if (v === undefined) continue;
      const val = v.trim() || null;
      if (k === "name" && !val) continue;
      if ((ct[k] ?? null) === val) continue;
      (next as Record<string, unknown>)[k] = val;
      diff.push({ label, before: ct[k] ?? "无", after: val ?? "（清除）" });
    }
    if (input.isPrimary !== undefined && input.isPrimary !== ct.isPrimary) {
      if (!input.isPrimary) throw new ToolDenied("请把另一位联系人设为主联系人来替换当前主联系人");
      next.isPrimary = true;
      diff.push({ label: "主联系人", before: "否", after: "是" });
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    return {
      risk: "L2",
      ownTarget: await ownsCustomer(ctx, ct.customerId),
      payload: { contactId: ct.id, customerId: ct.customerId, before: { name: ct.name, title: ct.title, phone: ct.phone, email: ct.email }, contact: next },
      preview: { title: `更新联系人「${ct.name}」`, summary: ct.customer.name, diff, href: customerHref(ct.customerId), confirmLabel: "确认更新" },
      context: { entityType: "customer", entityId: ct.customerId },
    };
  },
  async execute(ctx, p: { contactId: string; customerId: string; before: { name: string; title: string | null; phone: string | null; email: string | null }; contact: crm.ContactInput }) {
    const cur = await ctx.client.contact.findUnique({ where: { id: p.contactId } });
    if (!cur) throw new ToolDenied("联系人不存在或已删除");
    if (cur.name !== p.before.name || cur.title !== p.before.title || cur.phone !== p.before.phone || cur.email !== p.before.email) throw new ToolDenied("联系人在生成卡片后已被修改，请重新生成");
    const { after } = await asDenied(() => crm.updateContact(ctx.client, actorOf(ctx), p.contactId, p.contact));
    return { result: { title: `联系人「${after.name}」`, href: customerHref(p.customerId), summary: "已更新联系人", data: { id: after.id, contactId: after.id, customerId: p.customerId } } };
  },
});

// ── 商机转销售单（L3 永久强确认） ──

const canSell = (ctx: ActionContext) => allowed(ctx, "erp:sales", "erp") && allowed(ctx, "crm:view", "crm");
const sellGuard = (ctx: ActionContext) => {
  requireAccess(ctx, "crm:view", "crm", "CRM 客户");
  requireAccess(ctx, "erp:sales", "erp", "ERP 销售订单", "新建");
};

type ConvertPayload = { input: crm.ConvertInput; opportunity: string; customer: string; total: number };

const convertToOrder = defineWriteAction({
  name: "crm_convert_opportunity_to_order",
  access: "write",
  schema: z
    .object({
      opportunity: z.string().min(1).max(100).describe("商机 id 或名称"),
      items: z
        .array(
          z
            .object({
              product: z.string().min(1).max(100).describe("产品名称 / SKU / id"),
              quantity: z.number().int().positive().max(1_000_000).describe("数量"),
              price: z.number().min(0).optional().describe("单价（元），默认产品售价"),
            })
            .strict(),
        )
        .min(1)
        .max(20)
        .describe("订单明细（1~20 行，同一产品合并为一行）"),
      warehouse: z.string().max(100).optional().describe("发货仓库名称 / 编码；只有一个可用仓库时可不填"),
      shippingAddress: z.string().max(200).optional().describe("收货地址，默认客户地址"),
      consignee: z.string().max(50).optional().describe("收货人，默认主联系人"),
      consigneePhone: z.string().max(50).optional(),
      remark: z.string().max(500).optional(),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canSell(ctx),
  guard: sellGuard,
  async prepare(ctx, input) {
    sellGuard(ctx);
    const o = await findOpportunity(ctx, input.opportunity.trim());
    if (o.stage === "LOST") throw new ToolDenied("已输单的商机不能转销售订单");
    const warehouses = await ctx.client.warehouse.findMany({ where: { active: true }, select: { id: true, name: true, code: true } });
    const wq = input.warehouse?.trim();
    const wh = wq ? pickOne(warehouses.filter((w) => w.id === wq || w.code === wq || w.name.includes(wq)), wq, "仓库") : warehouses.length === 1 ? warehouses[0] : null;
    if (!wh) throw new ToolDenied(`请指定发货仓库 warehouse：${names(warehouses.map((w) => w.name))}`);
    const items: { productId: string; quantity: number; price: number; label: string }[] = [];
    for (const it of input.items) {
      const q = it.product.trim();
      const rows = await ctx.client.product.findMany({ where: { active: true, OR: [{ id: q }, { sku: q }, { name: { contains: q } }] }, take: 8, select: { id: true, name: true, sku: true, price: true, unit: true } });
      const p = pickOne(rows.map((r) => ({ ...r, code: r.sku })), q, "在售产品");
      if (items.some((x) => x.productId === p.id)) throw new ToolDenied(`产品「${p.name}」重复，请合并为一行`);
      const price = it.price ?? p.price;
      items.push({ productId: p.id, quantity: it.quantity, price, label: `${p.name}（${p.sku}）× ${it.quantity}${p.unit} @ ${money(price)} = ${money(price * it.quantity)}` });
    }
    const total = Math.round(items.reduce((n, i) => n + i.quantity * i.price, 0) * 100) / 100;
    const existing = await ctx.client.salesOrder.count({ where: { opportunityId: o.id, status: { not: "CANCELLED" } } });
    const data: crm.ConvertInput = {
      opportunityId: o.id,
      warehouseId: wh.id,
      items: items.map(({ productId, quantity, price }) => ({ productId, quantity, price })),
      shippingAddress: input.shippingAddress?.trim() || null,
      consignee: input.consignee?.trim() || null,
      consigneePhone: input.consigneePhone?.trim() || null,
      remark: input.remark?.trim() || null,
    };
    return {
      risk: "L3",
      payload: { input: data, opportunity: o.name, customer: o.customer.name, total } satisfies ConvertPayload,
      preview: {
        title: `商机「${o.name}」转销售订单`,
        summary: `${o.customer.name} · 订单总额 ${money(total)}`,
        fields: [
          { label: "客户", value: o.customer.name },
          { label: "商机", value: `${o.name}（${stageLabel(o.stage)}，${money(o.amount)}）` },
          { label: "发货仓库", value: wh.name },
          ...items.map((i, n) => ({ label: `明细 ${n + 1}`, value: i.label })),
          { label: "订单总额", value: money(total) },
          ...(data.shippingAddress ? [{ label: "收货地址", value: data.shippingAddress }] : []),
          ...(data.consignee ? [{ label: "收货人", value: `${data.consignee}${data.consigneePhone ? ` ${data.consigneePhone}` : ""}` }] : []),
        ],
        warning: `高风险：将正式生成销售订单（草稿），商机记为赢单、客户转为成交客户${existing ? `；该商机已有 ${existing} 张销售订单，请确认不是重复下单` : ""}。请逐项核对产品、数量与单价后二次确认。`,
        confirmLabel: "确认生成销售订单",
        href: oppHref(o.id),
      },
      context: { entityType: "opportunity", entityId: o.id },
    };
  },
  async execute(ctx, p: ConvertPayload) {
    const order = await asDenied(() => crm.convertOpportunityToOrder(ctx.client, actorOf(ctx), p.input));
    return {
      result: { title: `销售订单 ${order.no}`, href: `/erp/sales/${order.id}`, summary: `「${p.opportunity}」已转为销售订单，总额 ${money(order.totalAmount)}`, data: { id: order.id, salesOrderId: order.id, no: order.no, opportunityId: p.input.opportunityId, customerId: order.customerId } },
    };
  },
});

// ── 登记回款（L3 永久强确认） ──

const canCollect = (ctx: ActionContext) => allowed(ctx, "finance:payment", "finance");
const collectGuard = (ctx: ActionContext) => requireAccess(ctx, "finance:payment", "finance", "财务收付款", "登记");

type PaymentPayload = { invoiceId: string; invoiceNo: string; customer: string; amount: number; method: string; paidAt: string | null; memo: string | null; paidBefore: number };

const recordPayment = defineWriteAction({
  name: "crm_record_payment",
  access: "write",
  schema: z
    .object({
      invoice: z.string().max(100).optional().describe("应收发票号或 id"),
      salesOrder: z.string().max(100).optional().describe("销售订单号（按订单找未结清的应收发票）"),
      customer: z.string().max(100).optional().describe("客户名称（该客户只有一张未结清应收发票时可只填客户）"),
      amount: z.number().positive().optional().describe("本次收款金额（元），默认未结清余额"),
      method: z.string().max(20).optional().describe("收款方式，默认「银行转账」"),
      paidAt: z.string().max(10).optional().describe("收款日期 YYYY-MM-DD，默认今天"),
      memo: z.string().max(200).optional().describe("备注"),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canCollect(ctx),
  guard: collectGuard,
  async prepare(ctx, input) {
    collectGuard(ctx);
    const scope = await customerScopeWhere(ctx.client, ctx.user);
    const and: Prisma.InvoiceWhereInput[] = [{ type: "RECEIVABLE", status: { in: ["UNPAID", "PARTIAL"] }, customer: scope }];
    if (input.invoice) and.push({ OR: [{ id: input.invoice.trim() }, { no: input.invoice.trim() }] });
    if (input.salesOrder) and.push({ salesOrder: { no: input.salesOrder.trim() } });
    if (input.customer) and.push({ customer: { OR: [{ id: input.customer.trim() }, { name: { contains: input.customer.trim() } }] } });
    if (and.length === 1) throw new ToolDenied("请提供应收发票号 invoice、销售订单号 salesOrder 或客户 customer");
    const rows = await ctx.client.invoice.findMany({ where: { AND: and }, take: 8, orderBy: { createdAt: "asc" }, include: { customer: { select: { name: true } }, salesOrder: { select: { no: true } } } });
    if (!rows.length) throw new ToolDenied("没有找到你数据范围内未结清的应收发票（已结清 / 已作废的发票不能登记回款）");
    if (rows.length > 1) throw new ToolDenied(`匹配到多张未结清的应收发票：${names(rows.map((r) => `${r.no}（${r.customer?.name ?? ""}，未收 ${money(r.amount - r.paidAmount)}）`))}，请指定发票号`);
    const inv = rows[0];
    const remaining = Math.round((inv.amount - inv.paidAmount) * 100) / 100;
    const amount = Math.round((input.amount ?? remaining) * 100) / 100;
    if (amount > remaining) throw new ToolDenied(`收款金额不能超过未结清余额 ${money(remaining)}`);
    const paidAt = dateInput(input.paidAt, "收款日期") ?? null;
    const today = new Date().toISOString().slice(0, 10);
    if (paidAt && paidAt > today) throw new ToolDenied("收款日期不能晚于今天");
    const after = Math.round((inv.paidAmount + amount) * 100) / 100;
    return {
      risk: "L3",
      payload: { invoiceId: inv.id, invoiceNo: inv.no, customer: inv.customer?.name ?? "", amount, method: input.method?.trim() || "银行转账", paidAt, memo: input.memo?.trim() || null, paidBefore: inv.paidAmount } satisfies PaymentPayload,
      preview: {
        title: `登记回款 ${money(amount)}`,
        summary: `${inv.customer?.name ?? ""} · 发票 ${inv.no}`,
        fields: [
          { label: "应收发票", value: inv.no },
          { label: "客户", value: inv.customer?.name ?? "—" },
          ...(inv.salesOrder ? [{ label: "销售订单", value: inv.salesOrder.no }] : []),
          { label: "发票金额", value: money(inv.amount) },
          { label: "收款方式", value: input.method?.trim() || "银行转账" },
          { label: "收款日期", value: paidAt ?? today },
        ],
        diff: [
          { label: "已收金额", before: money(inv.paidAmount), after: money(after) },
          { label: "发票状态", before: INVOICE_STATUS[inv.status]?.label ?? inv.status, after: after >= inv.amount ? (INVOICE_STATUS.PAID?.label ?? "已结清") : (INVOICE_STATUS.PARTIAL?.label ?? "部分收款") },
        ],
        warning: "高风险：资金入账后自动生成收款凭证（借：银行存款，贷：应收账款），登记后不可撤销，如有误需财务手工冲销。请核对金额与发票后二次确认。",
        confirmLabel: "确认登记回款",
      },
      context: { entityType: "invoice", entityId: inv.id },
    };
  },
  async execute(ctx, p: PaymentPayload) {
    const inv = await ctx.client.invoice.findUnique({ where: { id: p.invoiceId }, select: { paidAmount: true, customerId: true } });
    if (!inv) throw new ToolDenied("发票不存在");
    if (inv.paidAmount !== p.paidBefore) throw new ToolDenied("发票在生成卡片后已有新的收款记录，请重新生成");
    if (!inv.customerId || !(await ctx.client.customer.count({ where: { AND: [{ id: inv.customerId }, await customerScopeWhere(ctx.client, ctx.user)] } }))) throw new ToolDenied("该发票的客户已不在你的数据范围内");
    const pay = await asDenied(() => registerInvoicePayment(ctx.client, ctx.user, { invoiceId: p.invoiceId, amount: p.amount, method: p.method, paidAt: p.paidAt, memo: p.memo }));
    return {
      result: { title: `已登记回款 ${money(pay.amount)}`, href: `/finance/invoices/${p.invoiceId}`, summary: `${p.customer} · ${p.invoiceNo} · 收款单 ${pay.no}`, data: { id: pay.id, paymentId: pay.id, no: pay.no, invoiceId: p.invoiceId } },
    };
  },
});

export const crmActions = [customer360, upsertCustomer, upsertOpportunity, changeStage, createFollowUp, createContact, updateContact, convertToOrder, recordPayment];
