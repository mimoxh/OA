import { PrintFields, PrintSheet, PrintSignatures, PrintTable, PrintTotal } from "@/components/print/print-sheet";
import type { Prisma } from "@/generated/prisma/client";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { SALES_STATUS } from "@/lib/labels";

type SalesOrder = Prisma.SalesOrderGetPayload<{ include: { customer: true; warehouse: true; createdBy: true; items: { include: { product: true } } } }>;

export function SalesPrint({ so, company }: { so: SalesOrder; company: string | null }) {
  return (
    <PrintSheet company={company} title="销售单" subtitle={`状态：${SALES_STATUS[so.status].label}`} no={so.no}>
      <PrintFields
        items={[
          { label: "客户", value: so.customer.name },
          { label: "下单日期", value: formatDate(so.orderDate), mono: true },
          { label: "收货人", value: [so.consignee, so.consigneePhone].filter(Boolean).join(" ") || "—" },
          { label: "发货仓库", value: so.warehouse.name },
          { label: "收货地址", value: so.shippingAddress, wide: true },
          { label: "创建人", value: so.createdBy.name, wide: true },
          { label: "备注", value: so.remark, wide: true },
        ]}
      />
      <PrintTable
        columns={[
          { name: "序号", width: "w-10" },
          { name: "SKU", mono: true },
          { name: "产品" },
          { name: "数量", numeric: true },
          { name: "已发货", numeric: true },
          { name: "单价", numeric: true },
          { name: "小计", numeric: true },
        ]}
        rows={so.items.map((i, n) => [
          n + 1,
          i.product.sku,
          i.product.name,
          `${formatNumber(i.quantity)} ${i.product.unit}`,
          formatNumber(i.shippedQty),
          formatMoney(i.price),
          formatMoney(i.quantity * i.price),
        ])}
      />
      <PrintTotal value={formatMoney(so.totalAmount)} />
      <PrintSignatures names={["制单人", "仓库发货", "客户签收"]} />
    </PrintSheet>
  );
}
