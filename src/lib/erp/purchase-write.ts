/** 采购单的保存与提交审批；调用方负责权限（erp:purchase）与数据范围（assertPurchaseAccess） */
import { z } from "zod";
import type { Tx } from "@/lib/db";
import { formatDate, formatMoney, parseDateInput } from "@/lib/format";
import { nextNo } from "@/lib/sequence";
import { startApproval } from "@/lib/services/approval";
import { calcTotal } from "@/lib/services/flows";
import { audit } from "@/lib/services/notify";
import { assertProducts, linesSchema, money, optText } from "@/lib/erp/lines";
import { PURCHASE_BIZ_TYPE } from "@/lib/erp/purchase-cost";

export const purchaseSchema = z.object({
  id: z.string().optional(),
  supplierId: z.string().min(1, "请选择供应商"),
  warehouseId: z.string().min(1, "请选择入库仓库"),
  expectedDate: z.string().nullish(),
  remark: optText(500),
  /** 单价为空表示没有填（没有「查看成本价」的成员看不到单价），见 withPrices */
  items: linesSchema(money("单价").nullish()),
  submit: z.boolean().optional(),
});

type PurchaseInput = z.output<typeof purchaseSchema>;

/** 没填单价的行：订单里原有的产品保留已存单价，其余用产品当前成本（与有权限时表单默认带出的相同） */
async function withPrices(tx: Tx, items: PurchaseInput["items"], orderId: string | null) {
  const missing = items.filter((i) => i.price == null).map((i) => i.productId);
  const [products, stored] = await Promise.all([
    missing.length ? tx.product.findMany({ where: { id: { in: missing } }, select: { id: true, cost: true } }) : [],
    missing.length && orderId ? tx.purchaseOrderItem.findMany({ where: { orderId, productId: { in: missing } }, select: { productId: true, price: true } }) : [],
  ]);
  const fallback = new Map([...products.map((p) => [p.id, p.cost] as const), ...stored.map((i) => [i.productId, i.price] as const)]);
  return items.map(({ productId, quantity, price }) => {
    const value = price ?? fallback.get(productId);
    if (value === undefined) throw new Error("明细中有不存在的产品");
    return { productId, quantity, price: value };
  });
}

export async function savePurchase(tx: Tx, userId: string, v: PurchaseInput): Promise<string> {
  await assertProducts(tx, v.items.map((i) => i.productId));
  const cur = v.id ? await tx.purchaseOrder.findUnique({ where: { id: v.id } }) : null;
  if (v.id && !cur) throw new Error("采购单不存在");
  if (cur && cur.status !== "DRAFT" && cur.status !== "REJECTED") throw new Error("只有草稿或已驳回的采购单可以编辑");
  const items = await withPrices(tx, v.items, cur?.id ?? null);
  const data = {
    supplierId: v.supplierId,
    warehouseId: v.warehouseId,
    expectedDate: parseDateInput(v.expectedDate),
    remark: v.remark,
    totalAmount: calcTotal(items),
  };
  let id: string;
  if (cur) {
    id = cur.id;
    await tx.purchaseOrderItem.deleteMany({ where: { orderId: id } });
    await tx.purchaseOrder.update({ where: { id }, data: { ...data, status: "DRAFT", items: { create: items } } });
  } else {
    id = (await tx.purchaseOrder.create({ data: { ...data, no: await nextNo(tx, "PO"), createdById: userId, items: { create: items } } })).id;
  }
  await audit(tx, { entityType: "purchase_order", entityId: id, action: cur ? "updated" : "created", userId });
  if (v.submit) await submitPurchase(tx, id, userId);
  return id;
}

export async function submitPurchase(tx: Tx, id: string, userId: string) {
  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    include: { items: { include: { product: true } }, supplier: true, warehouse: true },
  });
  if (!po) throw new Error("采购单不存在");
  if (po.status !== "DRAFT" && po.status !== "REJECTED") throw new Error("只有草稿或已驳回的采购单可以提交审批");
  if (!po.items.length) throw new Error("采购单没有明细");
  const resubmit = po.status === "REJECTED" || !!po.approvalInstanceId;
  // 先置为审批中：若流程没有审批节点，startApproval 会立即触发通过回调把状态改为 APPROVED
  await tx.purchaseOrder.update({ where: { id }, data: { status: "PENDING_APPROVAL" } });
  const instance = await startApproval(tx, {
    flowKey: "purchase_order",
    title: `采购订单 ${po.no}（${po.supplier.name}）`,
    applicantId: userId,
    bizType: PURCHASE_BIZ_TYPE,
    bizId: po.id,
    // 「金额」与明细里的单价按 maskPurchaseApprovalForm 遮蔽：改键名或格式时一起改
    formData: {
      采购单号: po.no,
      供应商: po.supplier.name,
      入库仓库: po.warehouse.name,
      金额: formatMoney(po.totalAmount),
      预计到货: formatDate(po.expectedDate),
      明细: po.items.map((i) => `${i.product.name} × ${i.quantity}${i.product.unit} @ ${formatMoney(i.price)}`).join("；"),
      备注: po.remark ?? "",
    },
  });
  await tx.purchaseOrder.update({ where: { id }, data: { approvalInstanceId: instance.id } });
  await audit(tx, { entityType: "purchase_order", entityId: id, action: resubmit ? "resubmitted" : "submitted", userId });
}
