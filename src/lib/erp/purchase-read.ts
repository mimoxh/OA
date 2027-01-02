/**
 * 采购单的读取入口：ERP 页面、供应商与产品页里的采购数据都从这里取，按 ./purchase-cost 的规则遮蔽后返回。
 * 看不到的金额为 null；数据范围按 purchaseScopeWhere。
 */
import type { Prisma, PurchaseStatus } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { purchaseScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { round2 } from "@/lib/erp/params";
import { canViewPayables, canViewPurchaseCost } from "@/lib/erp/purchase-cost";

export type PurchaseViewer = ScopeSubject & { permissions: readonly string[] };

const withTotal = <T extends { totalAmount: number }>(row: T, show: boolean) => ({ ...row, totalAmount: show ? row.totalAmount : null });
const withPrice = <T extends { price: number }>(row: T, show: boolean) => ({ ...row, price: show ? row.price : null });

const productBrief = { select: { sku: true, name: true, unit: true } } as const;

export async function listPurchases(client: DbClient, user: PurchaseViewer, filter: { q?: string; status?: PurchaseStatus | null }) {
  const { q, status } = filter;
  const scope = await purchaseScopeWhere(client, user);
  const keyword: Prisma.PurchaseOrderWhereInput = q ? { OR: [{ no: { contains: q } }, { supplier: { name: { contains: q } } }, { remark: { contains: q } }] } : {};
  const search: Prisma.PurchaseOrderWhereInput = { AND: [scope, keyword] };
  const [rows, groups, total] = await Promise.all([
    client.purchaseOrder.findMany({
      where: { ...search, ...(status ? { status } : {}) },
      include: { supplier: true, warehouse: true, createdBy: true, _count: { select: { items: true } } },
      orderBy: { createdAt: "desc" },
    }),
    client.purchaseOrder.groupBy({ by: ["status"], where: search, _count: { _all: true } }),
    client.purchaseOrder.count({ where: scope }),
  ]);
  const show = canViewPurchaseCost(user);
  const counts = Object.fromEntries(groups.map((g) => [g.status, g._count._all])) as Partial<Record<PurchaseStatus, number>>;
  return { orders: rows.map((o) => withTotal(o, show)), counts, total };
}

/** 采购单详情；不存在或不在数据范围内返回 null。invoices 只有单号与状态，金额和付款记录在 payables 里 */
export async function getPurchaseDetail(client: DbClient, user: PurchaseViewer, id: string) {
  const po = await client.purchaseOrder.findFirst({
    where: { AND: [{ id }, await purchaseScopeWhere(client, user)] },
    include: {
      supplier: true,
      warehouse: true,
      createdBy: true,
      items: { include: { product: productBrief }, orderBy: { id: "asc" } },
      inboundOrders: { include: { items: true }, orderBy: { createdAt: "asc" } },
      invoices: { include: { payments: { include: { createdBy: true }, orderBy: { paidAt: "desc" } } }, orderBy: { createdAt: "asc" } },
    },
  });
  if (!po) return null;
  const show = canViewPurchaseCost(user);
  const { invoices, items, ...rest } = po;
  return {
    ...withTotal(rest, show),
    items: items.map((i) => withPrice(i, show)),
    invoices: invoices.map(invoiceBrief),
    payables: canViewPayables(user) ? invoices : null,
  };
}

const invoiceBrief = <I extends { id: string; no: string; status: unknown; dueDate: Date | null }>(i: I) => ({
  id: i.id,
  no: i.no,
  status: i.status as I["status"],
  dueDate: i.dueDate,
});

/** 编辑页的初始内容：看不到的单价为 null，原样提交回来时 savePurchase 保留已存的单价 */
export async function getPurchaseForEdit(client: DbClient, user: PurchaseViewer, id: string) {
  const po = await client.purchaseOrder.findFirst({
    where: { AND: [{ id }, await purchaseScopeWhere(client, user)] },
    select: {
      id: true,
      no: true,
      status: true,
      supplierId: true,
      warehouseId: true,
      expectedDate: true,
      remark: true,
      items: { select: { productId: true, quantity: true, price: true }, orderBy: { id: "asc" } },
    },
  });
  if (!po) return null;
  const show = canViewPurchaseCost(user);
  return { ...po, items: po.items.map((i) => withPrice(i, show)) };
}

/** 经营概览：from 之后已审批采购单的金额（看不到时为 null）、各状态数量与最近 5 张 */
export async function purchaseOverview(client: DbClient, user: PurchaseViewer, from: Date) {
  const scope = await purchaseScopeWhere(client, user);
  const show = canViewPurchaseCost(user);
  const [spend, groups, recent] = await Promise.all([
    show
      ? client.purchaseOrder.findMany({
          where: { AND: [scope, { status: { notIn: ["DRAFT", "CANCELLED", "REJECTED", "PENDING_APPROVAL"] }, createdAt: { gte: from } }] },
          select: { createdAt: true, totalAmount: true },
        })
      : null,
    client.purchaseOrder.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    client.purchaseOrder.findMany({ where: scope, orderBy: { createdAt: "desc" }, take: 5, include: { supplier: { select: { name: true } } } }),
  ]);
  const counts = Object.fromEntries(groups.map((g) => [g.status, g._count._all])) as Partial<Record<PurchaseStatus, number>>;
  return { spend, counts, recent: recent.map((o) => withTotal(o, show)) };
}

/** 供应商列表的汇总：供应商 id → 累计采购额 / 应付未付；看不到的一项为 null */
export async function supplierAmounts(client: DbClient, user: PurchaseViewer) {
  const [payables, orders] = await Promise.all([
    canViewPayables(user)
      ? client.invoice.groupBy({ by: ["supplierId"], where: { type: "PAYABLE", status: { in: ["UNPAID", "PARTIAL"] } }, _sum: { amount: true, paidAmount: true } })
      : null,
    canViewPurchaseCost(user)
      ? client.purchaseOrder.groupBy({ by: ["supplierId"], where: { status: { notIn: ["DRAFT", "CANCELLED", "REJECTED"] } }, _sum: { totalAmount: true } })
      : null,
  ]);
  return {
    purchased: orders && new Map(orders.map((p) => [p.supplierId, p._sum.totalAmount ?? 0])),
    payable: payables && new Map(payables.map((p) => [p.supplierId, round2((p._sum.amount ?? 0) - (p._sum.paidAmount ?? 0))])),
  };
}

export async function getSupplierDetail(client: DbClient, user: PurchaseViewer, id: string) {
  const supplier = await client.supplier.findUnique({
    where: { id },
    include: {
      purchaseOrders: { include: { warehouse: true, createdBy: true }, orderBy: { createdAt: "desc" } },
      invoices: { include: { purchaseOrder: { select: { id: true, no: true } } }, orderBy: { createdAt: "desc" } },
    },
  });
  if (!supplier) return null;
  const { purchaseOrders, invoices, ...rest } = supplier;
  const show = canViewPurchaseCost(user);
  return {
    supplier: rest,
    purchaseOrders: purchaseOrders.map((p) => withTotal(p, show)),
    invoices: invoices.map((i) => ({ ...invoiceBrief(i), purchaseOrder: i.purchaseOrder })),
    payables: canViewPayables(user) ? invoices : null,
  };
}

export async function recentProductPurchases(client: DbClient, user: PurchaseViewer, productId: string) {
  const rows = await client.purchaseOrderItem.findMany({
    where: { productId },
    select: {
      id: true,
      quantity: true,
      price: true,
      order: { select: { id: true, no: true, status: true, createdAt: true, supplier: { select: { name: true } } } },
    },
    orderBy: { order: { createdAt: "desc" } },
    take: 8,
  });
  const show = canViewPurchaseCost(user);
  return rows.map((i) => withPrice(i, show));
}

export type PurchaseDetail = NonNullable<Awaited<ReturnType<typeof getPurchaseDetail>>>;
