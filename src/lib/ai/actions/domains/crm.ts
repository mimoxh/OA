/**
 * CRM 客户与商机域动作：客户 360 视图（L0），新建 / 更新客户与商机、推进阶段、记录跟进（L2 字段 Diff 确认）。
 * 数据范围严格复用 customerScopeWhere / assertCustomerAccess / assertOpportunityAccess / assertOwnerInScope（见 @/lib/crm/service）。
 */
import { z } from "zod";
import type { Customer, Opportunity, Prisma } from "@/generated/prisma/client";
import { customerScopeWhere, followUpScopeWhere, opportunityScopeWhere, salesScopeWhere } from "@/lib/auth/data-scope";
import { assertOwnerInScope, canAccessOpportunity } from "@/lib/auth/scope-guard";
import * as crm from "@/lib/crm/service";
import { CUSTOMER_LEVEL, CUSTOMER_STATUS, FOLLOWUP_TYPE, INVOICE_STATUS, OPPORTUNITY_STAGE, OPPORTUNITY_STAGE_PROBABILITY, SALES_STATUS } from "@/lib/labels";
import { prepareFollowUpDraft, type FollowUpDraftPayload } from "../../drafts";
import { defineReadAction, defineWriteAction, type ActionContext, type DiffRow } from "../types";
import { actorOf, allowed, asDenied, clip, dateInput, dateText, inChat, iso, limitField, limitOf, names, pickOne, requireAccess, resolveUser, timeText, ToolDenied } from "./common";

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
  available: (ctx) => inChat(ctx) && canWrite(ctx),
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
  available: (ctx) => inChat(ctx) && canWrite(ctx),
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
  available: (ctx) => inChat(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const o = await findOpportunity(ctx, input.opportunity.trim());
    if (o.stage === input.stage) throw new ToolDenied(`商机已处于「${stageLabel(o.stage)}」阶段`);
    if (input.stage === "LOST" && !input.reason?.trim()) throw new ToolDenied("输单必须填写原因 reason");
    return {
      risk: "L2",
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
  available: (ctx) => inChat(ctx) && canWrite(ctx),
  guard: writeGuard,
  async prepare(ctx, input) {
    const p = await prepareFollowUpDraft(ctx, input);
    return {
      risk: "L2",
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

export const crmActions = [customer360, upsertCustomer, upsertOpportunity, changeStage, createFollowUp];
