/**
 * 财务收付款业务服务（不依赖 next/*，参数传入 DbClient）：财务页的 Server Action 与 AI 动作（CRM 回款登记，L3 强确认）共用。
 * 金额、未结余额与凭证由 flows.recordPayment 处理；这里统一收付款日期校验、凭证日期对齐与审计。须在事务中调用。
 */
import { z } from "zod";
import type { Payment } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import { parseInput } from "@/lib/erp/validate";
import { parseDateInput } from "@/lib/format";
import { hasPermission } from "@/lib/permissions";
import { recordPayment } from "@/lib/services/flows";
import { audit } from "@/lib/services/notify";

export const paymentSchema = z.object({
  invoiceId: z.string().min(1),
  amount: z.number({ error: "金额必须是数字" }).positive("金额必须大于 0"),
  method: z.string().trim().min(1, "请选择收付款方式").max(20),
  paidAt: z.string().nullish(),
  memo: z
    .string()
    .trim()
    .max(200, "备注不能超过 200 个字")
    .nullish()
    .transform((v) => v || undefined),
});
export type PaymentInput = z.input<typeof paymentSchema>;

/** 登记发票收款 / 付款：需要 finance:payment；日期不能晚于今天，凭证日期与实际收付款日期一致 */
export async function registerInvoicePayment(client: DbClient, user: { id: string; permissions: readonly string[] }, input: PaymentInput): Promise<Payment> {
  if (!hasPermission(user.permissions, "finance:payment")) throw new Error("没有登记收付款的权限");
  const v = parseInput(paymentSchema, input);
  const paidAt = parseDateInput(v.paidAt);
  if (paidAt && paidAt.getTime() > Date.now() + 864e5) throw new Error("收付款日期不能晚于今天");
  const p = await recordPayment(client as Tx, { invoiceId: v.invoiceId, amount: v.amount, method: v.method, memo: v.memo, paidAt: paidAt ?? undefined, userId: user.id });
  if (paidAt) await client.journalEntry.updateMany({ where: { sourceType: "payment", sourceId: p.id }, data: { date: paidAt } });
  await audit(client, { entityType: "invoice", entityId: v.invoiceId, action: "payment", detail: `${p.no} ${p.amount}`, userId: user.id });
  return p;
}
