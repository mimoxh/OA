"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { hasPermission } from "@/lib/permissions";
import { audit, notify } from "@/lib/services/notify";
import { createSalesOrderFromOpportunity } from "@/lib/services/flows";
import { parseInput } from "@/lib/crm/validate";
import {
  assertContactAccess,
  assertCustomerAccess,
  assertFollowUpAccess,
  assertOpportunityAccess,
} from "@/lib/auth/scope-guard";
import * as crmService from "@/lib/crm/service";
import type { ContactInput } from "@/lib/crm/service";

const optStr = (max = 500) =>
  z
    .string()
    .trim()
    .max(max, `内容不能超过 ${max} 个字符`)
    .nullish()
    .transform((v) => (v ? v : null));

export type { CustomerInput, ContactInput, FollowUpInput, OpportunityInput, OpportunityPatchInput } from "@/lib/crm/service";

function revalidateCrm() {
  revalidatePath("/crm", "layout");
}

// ───────────── 客户 ─────────────

export async function createCustomer(input: crmService.CustomerInput) {
  return runAction("crm:write", async (user) => {
    const customer = await db.$transaction((tx) => crmService.createCustomer(tx, user, input));
    revalidateCrm();
    return { id: customer.id };
  });
}
export async function updateCustomer(id: string, input: Partial<crmService.CustomerInput>) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.updateCustomer(tx, user, id, input));
    revalidateCrm();
  });
}
export async function deleteCustomer(id: string) {
  return runAction("crm:manage", async (user) => {
    const c = await db.customer.findUnique({ where: { id }, include: { _count: { select: { salesOrders: true } } } });
    if (!c) throw new Error("客户不存在");
    await assertCustomerAccess(db, user, id);
    if (c._count.salesOrders > 0) throw new Error(`客户「${c.name}」已有 ${c._count.salesOrders} 张销售订单，不能删除`);
    await db.$transaction(async (tx) => {
      await tx.customer.delete({ where: { id } });
      await audit(tx, { entityType: "customer", entityId: id, action: "deleted", detail: c.name, userId: user.id });
    });
    revalidateCrm();
  });
}

// ───────────── 联系人 ─────────────

const contactSchema = z.object({
  name: z.string().trim().min(1, "请填写联系人姓名").max(50),
  title: optStr(50),
  phone: optStr(50),
  email: optStr(100).refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "邮箱格式不正确"),
  isPrimary: z.boolean().optional(),
});

export async function createContact(customerId: string, input: ContactInput) {
  return runAction("crm:write", async (user) => {
    const data = parseInput(contactSchema, input);
    await assertCustomerAccess(db, user, customerId);
    await db.$transaction(async (tx) => {
      const count = await tx.contact.count({ where: { customerId } });
      const isPrimary = data.isPrimary || count === 0;
      if (isPrimary) await tx.contact.updateMany({ where: { customerId }, data: { isPrimary: false } });
      await tx.contact.create({ data: { ...data, customerId, isPrimary } });
    });
    revalidateCrm();
  });
}

export async function updateContact(id: string, input: ContactInput) {
  return runAction("crm:write", async (user) => {
    const data = parseInput(contactSchema, input);
    await assertContactAccess(db, user, id);
    await db.$transaction(async (tx) => {
      const c = await tx.contact.findUnique({ where: { id } });
      if (!c) throw new Error("联系人不存在");
      if (data.isPrimary) await tx.contact.updateMany({ where: { customerId: c.customerId }, data: { isPrimary: false } });
      await tx.contact.update({ where: { id }, data: { ...data, isPrimary: data.isPrimary ?? c.isPrimary } });
    });
    revalidateCrm();
  });
}

export async function setPrimaryContact(id: string) {
  return runAction("crm:write", async (user) => {
    await assertContactAccess(db, user, id);
    await db.$transaction(async (tx) => {
      const c = await tx.contact.findUnique({ where: { id } });
      if (!c) throw new Error("联系人不存在");
      await tx.contact.updateMany({ where: { customerId: c.customerId }, data: { isPrimary: false } });
      await tx.contact.update({ where: { id }, data: { isPrimary: true } });
    });
    revalidateCrm();
  });
}

export async function deleteContact(id: string) {
  return runAction("crm:manage", async (user) => {
    await assertContactAccess(db, user, id);
    await db.$transaction(async (tx) => {
      const c = await tx.contact.delete({ where: { id } });
      if (c.isPrimary) {
        const next = await tx.contact.findFirst({ where: { customerId: c.customerId }, orderBy: { createdAt: "asc" } });
        if (next) await tx.contact.update({ where: { id: next.id }, data: { isPrimary: true } });
      }
    });
    revalidateCrm();
  });
}

// ───────────── 跟进记录 ─────────────


export async function createFollowUp(input: crmService.FollowUpInput) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.createFollowUp(tx, user, input));
    revalidateCrm();
  });
}
export async function deleteFollowUp(id: string) {
  return runAction("crm:write", async (user) => {
    const f = await db.followUp.findUnique({ where: { id } });
    if (!f) throw new Error("跟进记录不存在");
    if (f.userId !== user.id) {
      if (!hasPermission(user.permissions, "crm:manage")) throw new Error("只能删除自己的跟进记录");
      await assertFollowUpAccess(db, user, id);
    }
    await db.followUp.delete({ where: { id } });
    revalidateCrm();
  });
}

// ───────────── 商机 ─────────────


export async function createOpportunity(input: crmService.OpportunityInput) {
  return runAction("crm:write", async (user) => {
    const opp = await db.$transaction((tx) => crmService.createOpportunity(tx, user, input));
    revalidateCrm();
    return { id: opp.id };
  });
}
export async function updateOpportunity(id: string, input: crmService.OpportunityPatchInput) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.updateOpportunity(tx, user, id, input));
    revalidateCrm();
  });
}
export async function changeOpportunityStage(id: string, stage: (typeof crmService.STAGES)[number], lostReason?: string) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.changeOpportunityStage(tx, user, id, stage, lostReason));
    revalidateCrm();
  });
}
export async function deleteOpportunity(id: string) {
  return runAction("crm:manage", async (user) => {
    const opp = await db.opportunity.findUnique({ where: { id }, include: { _count: { select: { salesOrders: true } } } });
    if (!opp) throw new Error("商机不存在");
    await assertOpportunityAccess(db, user, id);
    if (opp._count.salesOrders > 0) throw new Error("该商机已转化销售订单，不能删除");
    await db.$transaction(async (tx) => {
      await tx.opportunity.delete({ where: { id } });
      await audit(tx, { entityType: "opportunity", entityId: id, action: "deleted", detail: opp.name, userId: user.id });
    });
    revalidateCrm();
  });
}

const convertSchema = z.object({
  opportunityId: z.string().min(1),
  warehouseId: z.string().min(1, "请选择发货仓库"),
  items: z
    .array(
      z.object({
        productId: z.string().min(1, "请选择产品"),
        quantity: z.coerce.number().int("数量必须为整数").positive("数量必须大于 0"),
        price: z.coerce.number().min(0, "单价不能为负数"),
      }),
    )
    .min(1, "请至少添加一个产品"),
  shippingAddress: optStr(200),
  consignee: optStr(50),
  consigneePhone: optStr(50),
  remark: optStr(500),
});
export type ConvertInput = z.input<typeof convertSchema>;

export async function convertOpportunityToOrder(input: ConvertInput) {
  return runAction("erp:sales", async (user) => {
    if (!hasPermission(user.permissions, "crm:view")) throw new Error("没有权限执行该操作");
    const data = parseInput(convertSchema, input);
    await assertOpportunityAccess(db, user, data.opportunityId);
    const ids = data.items.map((i) => i.productId);
    if (new Set(ids).size !== ids.length) throw new Error("同一产品请合并为一行");
    const warehouse = await db.warehouse.findUnique({ where: { id: data.warehouseId } });
    if (!warehouse || !warehouse.active) throw new Error("发货仓库不可用");
    const order = await db.$transaction(async (tx) => {
      const o = await createSalesOrderFromOpportunity(tx, {
        opportunityId: data.opportunityId,
        warehouseId: data.warehouseId,
        userId: user.id,
        items: data.items,
        shippingAddress: data.shippingAddress ?? undefined,
        consignee: data.consignee ?? undefined,
        consigneePhone: data.consigneePhone ?? undefined,
        remark: data.remark ?? undefined,
      });
      await notify(tx, {
        userIds: [(await tx.opportunity.findUnique({ where: { id: data.opportunityId } }))?.ownerId],
        actorId: user.id,
        type: "order",
        title: `商机已转为销售订单 ${o.no}`,
        link: `/erp/sales/${o.id}`,
      });
      return o;
    });
    revalidateCrm();
    revalidatePath("/erp", "layout");
    return { id: order.id, no: order.no };
  });
}
