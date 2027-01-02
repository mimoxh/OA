// 四张业务列表共用的数据：两名销售各有客户与销售单，库存里有一行「可用」为负
import { db } from "@/lib/db";

export const COST = 7321.5;
/** 库存 3、预占 5 */
export const AVAILABLE = -2;

export const ids: Record<string, string> = {};

const ROLES: Record<string, { permissions: string[]; dataScopes?: object; permVersion?: number }> = {
  admin: { permissions: ["admin"] },
  boss: { permissions: ["crm:view", "crm:export", "erp:view", "erp:export", "erp:cost_view", "finance:view", "finance:export", "wms:view", "wms:export"] },
  rep: { permissions: ["crm:view", "crm:export", "erp:view", "erp:export"], dataScopes: { crm: "SELF", erp: "SELF" } },
  keeper: { permissions: ["wms:view", "wms:export"] },
  reader: { permissions: ["crm:view", "erp:view", "finance:view", "wms:view"] },
  outsider: { permissions: ["docs:view"] },
};

export async function seed() {
  for (const key of ["crm", "erp", "finance", "wms"]) await db.appSetting.create({ data: { key, enabled: true } });
  for (const [key, r] of Object.entries(ROLES)) {
    const role = await db.role.create({ data: { key, name: key, permissions: JSON.stringify(r.permissions), permVersion: 2, dataScopes: JSON.stringify(r.dataScopes ?? {}) } });
    ids[key] = (await db.user.create({ data: { email: `${key}@lists.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  const customer = (code: string, name: string, ownerId: string, extra: object = {}) => db.customer.create({ data: { code, name, ownerId, ...extra } });
  const own = await customer("C1", "星辰网络", ids.rep, { phone: "+86 13900000002", remark: '=HYPERLINK("x","点我")', industry: "互联网", status: "CUSTOMER", address: "上海, 徐汇\n1 号" });
  ids.own = own.id;
  const other = await customer("C2", "@远航教育", ids.boss, { remark: "-暂缓", status: "LEAD" });
  const wh = await db.warehouse.create({ data: { code: "WH1", name: "主仓" } });
  ids.warehouse = wh.id;
  const product = await db.product.create({ data: { sku: "NB-1", name: "笔记本", unit: "台", price: 9999, cost: COST, safetyStock: 5, category: "电脑" } });
  const plenty = await db.product.create({ data: { sku: "KB-1", name: "键盘", unit: "把", price: 99, cost: 11, safetyStock: 1 } });
  await db.inventory.create({ data: { productId: product.id, warehouseId: wh.id, quantity: 3, reservedQty: 5 } });
  await db.inventory.create({ data: { productId: plenty.id, warehouseId: wh.id, quantity: 90 } });
  const order = (no: string, customerId: string, createdById: string, totalAmount: number) =>
    db.salesOrder.create({ data: { no, customerId, createdById, warehouseId: wh.id, totalAmount, orderDate: new Date(2027, 0, 2, 12), items: { create: [{ productId: product.id, quantity: 1, price: totalAmount }] } } });
  await order("SO1", own.id, ids.rep, 1234.5);
  await order("SO2", other.id, ids.boss, 88);
  const invoice = (no: string, data: object) => db.invoice.create({ data: { no, type: "RECEIVABLE", customerId: own.id, amount: 100, status: "UNPAID", ...data } });
  await invoice("AR1", { paidAmount: 30, status: "PARTIAL", dueDate: new Date(2020, 0, 1, 12) });
  await invoice("AR2", { status: "VOID" });
  const supplier = await db.supplier.create({ data: { code: "S1", name: "华东五金" } });
  await invoice("AP1", { type: "PAYABLE", customerId: null, supplierId: supplier.id });
}
