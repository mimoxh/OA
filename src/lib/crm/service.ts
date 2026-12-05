import { z } from "zod";
import type { Contact, Customer, FollowUp, Opportunity } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { assertCustomerAccess, assertOpportunityAccess, assertOwnerInScope } from "@/lib/auth/scope-guard";
import { OPPORTUNITY_STAGE, OPPORTUNITY_STAGE_PROBABILITY } from "@/lib/labels";
import { parseDateInput } from "@/lib/format";
import { parseInput, pickProvided } from "@/lib/crm/validate";
import { nextCode } from "@/lib/sequence";
import { audit, notify } from "@/lib/services/notify";

export type ServiceActor = ScopeSubject & { name: string; permissions: readonly string[] };

const optStr = (max = 500) =>
  z
    .string()
    .trim()
    .max(max, `内容不能超过 ${max} 个字符`)
    .nullish()
    .transform((v) => (v ? v : null));

const optDate = z
  .string()
  .nullish()
  .transform((v) => parseDateInput(v ?? null));

export const STAGES = ["QUALIFY", "NEEDS", "PROPOSAL", "NEGOTIATION", "WON", "LOST"] as const;
export const FOLLOWUP_TYPES = ["call", "visit", "email", "meeting", "wechat"] as const;

export const customerSchema = z.object({
  name: z.string().trim().min(1, "请填写客户名称").max(100, "客户名称过长"),
  industry: optStr(50),
  level: z.enum(["A", "B", "C"], { error: "请选择客户等级" }),
  status: z.enum(["LEAD", "PROSPECT", "CUSTOMER", "LOST"], { error: "请选择客户状态" }),
  source: optStr(50),
  phone: optStr(50),
  email: optStr(100).refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "邮箱格式不正确"),
  address: optStr(200),
  remark: optStr(2000),
  ownerId: optStr(50),
});
export type CustomerInput = z.input<typeof customerSchema>;

export const contactSchema = z.object({
  name: z.string().trim().min(1, "请填写联系人姓名").max(50),
  title: optStr(50),
  phone: optStr(50),
  email: optStr(100).refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "邮箱格式不正确"),
  isPrimary: z.boolean().optional(),
});
export type ContactInput = z.input<typeof contactSchema>;

export const followUpSchema = z.object({
  customerId: z.string().min(1, "请选择客户"),
  opportunityId: optStr(50),
  type: z.enum(FOLLOWUP_TYPES, { error: "请选择跟进方式" }),
  content: z.string().trim().min(1, "请填写跟进内容").max(2000, "跟进内容过长"),
  nextAt: optDate,
});
export type FollowUpInput = z.input<typeof followUpSchema>;

export const opportunitySchema = z.object({
  name: z.string().trim().min(1, "请填写商机名称").max(100),
  customerId: z.string().min(1, "请选择客户"),
  amount: z.coerce.number({ error: "请输入正确的金额" }).min(0, "金额不能为负数"),
  stage: z.enum(STAGES),
  expectedCloseDate: optDate,
  ownerId: optStr(50),
});
export type OpportunityInput = z.input<typeof opportunitySchema>;

export const opportunityPatchSchema = opportunitySchema.omit({ stage: true }).partial().extend({
  probability: z.coerce.number().int().min(0, "赢率范围 0-100").max(100, "赢率范围 0-100").optional(),
});
export type OpportunityPatchInput = z.input<typeof opportunityPatchSchema>;

export async function createCustomer(client: DbClient, user: ServiceActor, input: CustomerInput): Promise<Customer> {
  const data = parseInput(customerSchema, input);
  await assertOwnerInScope(client, user, "crm", data.ownerId);
  const exists = await client.customer.findFirst({ where: { name: data.name } });
  if (exists) throw new Error(`客户「${data.name}」已存在（${exists.code}）`);
  const code = await nextCode(client, "CUS");
  const c = await client.customer.create({ data: { ...data, code } });
  await audit(client, { entityType: "customer", entityId: c.id, action: "created", detail: c.name, userId: user.id });
  await notify(client, {
    userIds: [c.ownerId],
    actorId: user.id,
    type: "system",
    title: `${user.name} 将客户「${c.name}」指派给你`,
    link: `/crm/customers/${c.id}`,
  });
  return c;
}

export async function updateCustomer(client: DbClient, user: ServiceActor, id: string, input: Partial<CustomerInput>): Promise<{ before: Customer; after: Customer }> {
  const data = parseInput(customerSchema.partial(), input);
  const before = await client.customer.findUnique({ where: { id } });
  if (!before) throw new Error("客户不存在");
  await assertCustomerAccess(client, user, id);
  const patch = pickProvided(data, input);
  if ("ownerId" in patch && patch.ownerId !== before.ownerId) await assertOwnerInScope(client, user, "crm", patch.ownerId);
  const after = await client.customer.update({ where: { id }, data: patch });
  await audit(client, { entityType: "customer", entityId: id, action: "updated", detail: Object.keys(patch).join(","), userId: user.id });
  if (patch.ownerId && patch.ownerId !== before.ownerId) {
    await notify(client, {
      userIds: [after.ownerId],
      actorId: user.id,
      type: "system",
      title: `${user.name} 将客户「${after.name}」指派给你`,
      link: `/crm/customers/${after.id}`,
    });
  }
  return { before, after };
}

/** 新建主联系人或更新现有主联系人（AI 用）；数据范围校验同 createContact */
export async function upsertPrimaryContact(client: DbClient, user: ServiceActor, customerId: string, input: ContactInput): Promise<Contact> {
  const data = parseInput(contactSchema, input);
  await assertCustomerAccess(client, user, customerId);
  const primary = await client.contact.findFirst({ where: { customerId, isPrimary: true } });
  if (primary) return client.contact.update({ where: { id: primary.id }, data: { ...data, isPrimary: true } });
  const count = await client.contact.count({ where: { customerId } });
  const isPrimary = data.isPrimary || count === 0;
  if (isPrimary) await client.contact.updateMany({ where: { customerId }, data: { isPrimary: false } });
  return client.contact.create({ data: { ...data, customerId, isPrimary } });
}

export async function createFollowUp(client: DbClient, user: ServiceActor, input: FollowUpInput): Promise<FollowUp> {
  const data = parseInput(followUpSchema, input);
  const customer = await client.customer.findUnique({ where: { id: data.customerId } });
  if (!customer) throw new Error("客户不存在");
  await assertCustomerAccess(client, user, customer.id);
  if (data.opportunityId) {
    const opp = await client.opportunity.findUnique({ where: { id: data.opportunityId } });
    if (!opp || opp.customerId !== customer.id) throw new Error("关联商机不属于该客户");
  }
  const followUp = await client.followUp.create({ data: { ...data, userId: user.id } });
  if (customer.status === "LEAD") await client.customer.update({ where: { id: customer.id }, data: { status: "PROSPECT" } });
  await client.customer.update({ where: { id: customer.id }, data: { updatedAt: new Date() } });
  return followUp;
}

export async function createOpportunity(client: DbClient, user: ServiceActor, input: OpportunityInput): Promise<Opportunity> {
  const data = parseInput(opportunitySchema, input);
  if (data.stage === "LOST") throw new Error("新建商机不能直接为输单状态");
  await assertCustomerAccess(client, user, data.customerId);
  await assertOwnerInScope(client, user, "crm", data.ownerId);
  const max = await client.opportunity.aggregate({ where: { stage: data.stage }, _max: { sortOrder: true } });
  const o = await client.opportunity.create({
    data: { ...data, probability: OPPORTUNITY_STAGE_PROBABILITY[data.stage], sortOrder: (max._max.sortOrder ?? 0) + 1 },
  });
  await client.customer.updateMany({ where: { id: data.customerId, status: "LEAD" }, data: { status: "PROSPECT" } });
  await audit(client, { entityType: "opportunity", entityId: o.id, action: "created", detail: o.name, userId: user.id });
  await notify(client, {
    userIds: [o.ownerId],
    actorId: user.id,
    type: "system",
    title: `${user.name} 将商机「${o.name}」指派给你`,
    link: `/crm/opportunities/${o.id}`,
  });
  return o;
}

export async function updateOpportunity(client: DbClient, user: ServiceActor, id: string, input: OpportunityPatchInput): Promise<{ before: Opportunity; after: Opportunity }> {
  const data = parseInput(opportunityPatchSchema, input);
  const patch = pickProvided(data, input);
  await assertOpportunityAccess(client, user, id);
  const before = await client.opportunity.findUnique({ where: { id } });
  if (!before) throw new Error("商机不存在");
  if (patch.customerId) await assertCustomerAccess(client, user, patch.customerId);
  if ("ownerId" in patch) await assertOwnerInScope(client, user, "crm", patch.ownerId);
  const after = await client.opportunity.update({ where: { id }, data: patch });
  await audit(client, { entityType: "opportunity", entityId: id, action: "updated", detail: Object.keys(patch).join(","), userId: user.id });
  return { before, after };
}

/** 阶段未变化返回 null；LOST 必须填原因；WON 时原因写入审计详情 */
export async function changeOpportunityStage(client: DbClient, user: ServiceActor, id: string, stage: (typeof STAGES)[number], reason?: string | null): Promise<{ before: Opportunity; after: Opportunity } | null> {
  const s = parseInput(z.enum(STAGES), stage);
  await assertOpportunityAccess(client, user, id);
  const text = (reason ?? "").trim();
  if (s === "LOST" && !text) throw new Error("请填写输单原因");
  const before = await client.opportunity.findUnique({ where: { id } });
  if (!before) throw new Error("商机不存在");
  if (before.stage === s) return null;
  const max = await client.opportunity.aggregate({ where: { stage: s }, _max: { sortOrder: true } });
  const after = await client.opportunity.update({
    where: { id },
    data: {
      stage: s,
      probability: OPPORTUNITY_STAGE_PROBABILITY[s],
      lostReason: s === "LOST" ? text : null,
      sortOrder: (max._max.sortOrder ?? 0) + 1,
    },
  });
  if (s === "WON") await client.customer.update({ where: { id: before.customerId }, data: { status: "CUSTOMER" } });
  await audit(client, {
    entityType: "opportunity",
    entityId: id,
    action: "stage_changed",
    detail: `${OPPORTUNITY_STAGE[before.stage].label} → ${OPPORTUNITY_STAGE[s].label}${text ? `：${text}` : ""}`,
    userId: user.id,
  });
  if (before.ownerId && before.ownerId !== user.id) {
    await notify(client, {
      userIds: [before.ownerId],
      actorId: user.id,
      type: "system",
      title: `商机「${before.name}」阶段变更为「${OPPORTUNITY_STAGE[s].label}」`,
      link: `/crm/opportunities/${before.id}`,
    });
  }
  return { before, after };
}
