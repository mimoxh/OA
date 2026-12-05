"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/lib/db";
import { runAction } from "@/lib/action";
import { hasPermission } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";
import {
  assertContactAccess,
  assertCustomerAccess,
  assertFollowUpAccess,
  assertOpportunityAccess,
} from "@/lib/auth/scope-guard";
import * as crmService from "@/lib/crm/service";
import type { ContactInput } from "@/lib/crm/service";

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

export async function createContact(customerId: string, input: ContactInput) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.createContact(tx, user, customerId, input));
    revalidateCrm();
  });
}

export async function updateContact(id: string, input: ContactInput) {
  return runAction("crm:write", async (user) => {
    await db.$transaction((tx) => crmService.updateContact(tx, user, id, input));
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

export type ConvertInput = crmService.ConvertInput;

export async function convertOpportunityToOrder(input: ConvertInput) {
  return runAction("erp:sales", async (user) => {
    const order = await db.$transaction((tx) => crmService.convertOpportunityToOrder(tx, user, input));
    revalidateCrm();
    revalidatePath("/erp", "layout");
    return { id: order.id, no: order.no };
  });
}
