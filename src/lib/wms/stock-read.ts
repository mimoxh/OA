/** 库存行的读取入口：仓储概览、库存、仓库列表与仓库详情都从这里取。成本价与按它计算的库存金额需要 erp:cost_view，看不到时为 null */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { canViewPurchaseCost } from "@/lib/erp/purchase-cost";

export async function listStock(client: DbClient, user: { permissions: readonly string[] }, where: Prisma.InventoryWhereInput = {}, take?: number) {
  const rows = await client.inventory.findMany({
    where,
    include: {
      product: { select: { id: true, sku: true, name: true, unit: true, safetyStock: true, cost: true, category: true } },
      warehouse: { select: { id: true, name: true } },
      location: { select: { code: true } },
    },
    orderBy: [{ product: { sku: "asc" } }, { warehouse: { code: "asc" } }],
    take,
  });
  const show = canViewPurchaseCost(user);
  return rows.map(({ product: { cost, ...product }, ...row }) => ({ ...row, product, cost: show ? cost : null, value: show ? row.quantity * cost : null }));
}

/** 库存金额合计；看不到金额时为 null。没有库存行时也要按权限判断，所以不能只看行 */
export function stockValue(user: { permissions: readonly string[] }, rows: readonly { value: number | null }[]): number | null {
  return canViewPurchaseCost(user) ? rows.reduce((s, r) => s + (r.value ?? 0), 0) : null;
}
