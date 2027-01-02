/** 产品的读取与保存。成本价需要 erp:cost_view（「查看成本价」），看不到时为 null；调用方负责 erp:view / erp:product */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { money, optText } from "@/lib/erp/lines";
import { canViewPurchaseCost } from "@/lib/erp/purchase-cost";
import { audit } from "@/lib/services/notify";

type Viewer = { permissions: readonly string[] };

const withCost = <T extends { cost: number }>(row: T, user: Viewer) => ({ ...row, cost: canViewPurchaseCost(user) ? row.cost : null });

export async function listProducts(client: DbClient, user: Viewer, where: Prisma.ProductWhereInput) {
  const rows = await client.product.findMany({ where, orderBy: [{ active: "desc" }, { sku: "asc" }] });
  return rows.map((p) => withCost(p, user));
}

export async function getProductDetail(client: DbClient, user: Viewer, id: string) {
  const product = await client.product.findUnique({
    where: { id },
    include: {
      inventories: { include: { warehouse: true, location: true }, orderBy: { warehouse: { code: "asc" } } },
      stockMovements: { include: { warehouse: true, user: true }, orderBy: { createdAt: "desc" }, take: 20 },
      salesItems: { include: { order: { include: { customer: true } } }, orderBy: { order: { orderDate: "desc" } }, take: 8 },
    },
  });
  return product && withCost(product, user);
}

export const productSchema = z.object({
  id: z.string().optional(),
  sku: z.string().trim().min(1, "请填写 SKU").max(40, "SKU 不能超过 40 个字符"),
  name: z.string().trim().min(1, "请填写产品名称").max(100, "名称不能超过 100 个字"),
  category: optText(40),
  unit: z.string().trim().min(1, "请填写单位").max(10, "单位不能超过 10 个字"),
  spec: optText(200),
  price: money("售价"),
  /** 为空表示没有填（没有「查看成本价」的成员看不到成本）：编辑时保留原值，新建时为 0，入库后按加权平均更新 */
  cost: money("成本").nullish(),
  weight: z.number({ error: "重量必须是数字" }).min(0, "重量不能为负数"),
  safetyStock: z.number({ error: "安全库存必须是数字" }).int("安全库存必须为整数").min(0, "安全库存不能为负数"),
});

export async function writeProduct(client: DbClient, userId: string, v: z.output<typeof productSchema>): Promise<string> {
  const dup = await client.product.findFirst({ where: { sku: v.sku, ...(v.id ? { id: { not: v.id } } : {}) } });
  if (dup) throw new Error(`SKU「${v.sku}」已被产品「${dup.name}」使用`);
  const { id, cost, ...rest } = v;
  const data = { ...rest, ...(cost == null ? {} : { cost }) };
  const product = id ? await client.product.update({ where: { id }, data }) : await client.product.create({ data });
  await audit(client, { entityType: "product", entityId: product.id, action: id ? "updated" : "created", userId });
  return product.id;
}
