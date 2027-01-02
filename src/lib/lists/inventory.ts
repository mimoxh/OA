import { str } from "@/lib/search-params";
import { listStock } from "@/lib/wms/stock-read";
import type { ListDef } from "./define";

export type StockRow = Awaited<ReturnType<typeof listStock>>[number];
type Filter = { q: string; warehouseId: string; lowOnly: boolean };

export const isLowStock = (r: StockRow) => r.quantity < r.product.safetyStock;

export const inventoryList: ListDef<StockRow, Filter> = {
  id: "wms.inventory",
  title: "库存",
  app: "wms",
  columns: [
    { id: "sku", name: "SKU", kind: "text", locked: true, value: (r) => r.product.sku },
    { id: "name", name: "产品", kind: "text", value: (r) => r.product.name },
    { id: "warehouse", name: "仓库", kind: "text", value: (r) => r.warehouse.name },
    { id: "loc", name: "默认库位", kind: "text", value: (r) => r.location?.code },
    { id: "qty", name: "库存", kind: "number", value: (r) => r.quantity },
    { id: "rsv", name: "预占", kind: "number", value: (r) => r.reservedQty },
    { id: "avail", name: "可用", kind: "number", value: (r) => r.quantity - r.reservedQty },
    { id: "safe", name: "安全库存", kind: "number", value: (r) => r.product.safetyStock },
    { id: "status", name: "状态", kind: "text", value: (r) => (isLowStock(r) ? "低于安全库存" : "正常") },
    { id: "cost", name: "成本价", kind: "money", requires: "erp:cost_view", value: (r) => r.cost },
    { id: "value", name: "库存金额", kind: "money", requires: "erp:cost_view", value: (r) => r.value },
    { id: "cat", name: "分类", kind: "text", defaultHidden: true, value: (r) => r.product.category },
  ],
  parse: (sp) => ({ q: str(sp.q).trim(), warehouseId: str(sp.warehouse), lowOnly: str(sp.low) === "1" }),
  // 低库存要比较两张表的列，数据库里筛不了；take 只在不筛时生效
  async load(client, user, { q, warehouseId, lowOnly }, take) {
    const rows = await listStock(
      client,
      user,
      {
        ...(warehouseId ? { warehouseId } : {}),
        ...(q ? { product: { OR: [{ sku: { contains: q } }, { name: { contains: q } }, { category: { contains: q } }] } } : {}),
      },
      lowOnly ? undefined : take,
    );
    return lowOnly ? rows.filter(isLowStock) : rows;
  },
};
