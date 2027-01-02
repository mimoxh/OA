import { PrintFields, PrintSheet, PrintSignatures, PrintTable } from "@/components/print/print-sheet";
import type { Prisma } from "@/generated/prisma/client";
import { OUTBOUND_STATUS, OUTBOUND_TYPE } from "@/lib/labels";

type Order = Prisma.OutboundOrderGetPayload<{
  include: {
    warehouse: true;
    salesOrder: { include: { customer: { select: { name: true } } } };
    items: { include: { product: { select: { sku: true; name: true; unit: true } } } };
  };
}>;

/** locations：产品 id → 库位编号。按库位排序，方便沿货架拣货 */
export function PickList({ order, locations, company }: { order: Order; locations: Map<string, string>; company: string | null }) {
  const at = (productId: string) => locations.get(productId) ?? "";
  const items = [...order.items].sort((a, b) => at(a.productId).localeCompare(at(b.productId)));
  return (
    <PrintSheet
      company={company}
      title="拣货单"
      subtitle={
        <>
          {order.warehouse.name}（<span className="font-mono">{order.warehouse.code}</span>）
        </>
      }
      no={order.no}
    >
      <PrintFields
        items={[
          { label: "类型", value: OUTBOUND_TYPE[order.type].label },
          { label: "状态", value: OUTBOUND_STATUS[order.status].label },
          { label: "关联销售单", value: order.salesOrder?.no, mono: true },
          { label: "客户", value: order.salesOrder?.customer.name },
          { label: "收货地址", value: order.salesOrder?.shippingAddress, wide: true },
          { label: "备注", value: order.remark, wide: true },
        ]}
      />
      <PrintTable
        columns={[
          { name: "序号", width: "w-10" },
          { name: "库位", mono: true },
          { name: "SKU", mono: true },
          { name: "产品" },
          { name: "数量", numeric: true },
          { name: "单位" },
          { name: "实拣", width: "w-16" },
          { name: "签字", width: "w-20" },
        ]}
        rows={items.map((i, n) => [n + 1, at(i.productId), i.product.sku, i.product.name, i.quantity, i.product.unit, "", ""])}
      />
      <PrintSignatures names={["拣货人", "复核人", "日期"]} />
    </PrintSheet>
  );
}
