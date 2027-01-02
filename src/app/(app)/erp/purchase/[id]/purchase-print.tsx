import { PrintFields, PrintNote, PrintSheet, PrintSignatures, PrintTable, PrintTotal } from "@/components/print/print-sheet";
import type { PurchaseDetail } from "@/lib/erp/purchase-read";
import { formatDate, formatDateTime, formatMoney, formatNumber } from "@/lib/format";
import { PURCHASE_STATUS } from "@/lib/labels";

/** po 来自 getPurchaseDetail：看不到成本的人拿到的单价与总额都是 null */
export function PurchasePrint({ po, company, approvalNo }: { po: PurchaseDetail; company: string | null; approvalNo?: string }) {
  const showCost = po.totalAmount !== null;
  return (
    <PrintSheet company={company} title="采购单" subtitle={`状态：${PURCHASE_STATUS[po.status].label}`} no={po.no}>
      <PrintFields
        items={[
          { label: "供应商", value: po.supplier.name },
          { label: "联系人", value: [po.supplier.contact, po.supplier.phone].filter(Boolean).join(" ") || "—" },
          { label: "入库仓库", value: po.warehouse.name },
          { label: "预计到货", value: formatDate(po.expectedDate), mono: true },
          { label: "创建人", value: po.createdBy.name },
          { label: "创建时间", value: formatDateTime(po.createdAt), mono: true },
          { label: "审批单", value: approvalNo ?? "未提交", mono: !!approvalNo, wide: true },
          { label: "备注", value: po.remark, wide: true },
        ]}
      />
      <PrintTable
        columns={[
          { name: "序号", width: "w-10" },
          { name: "SKU", mono: true },
          { name: "产品" },
          { name: "订购数量", numeric: true },
          { name: "已收数量", numeric: true },
          ...(showCost ? [{ name: "单价", numeric: true }, { name: "小计", numeric: true }] : []),
        ]}
        rows={po.items.map((i, n) => [
          n + 1,
          i.product.sku,
          i.product.name,
          `${formatNumber(i.quantity)} ${i.product.unit}`,
          formatNumber(i.receivedQty),
          ...(i.price !== null ? [formatMoney(i.price), formatMoney(i.quantity * i.price)] : []),
        ])}
      />
      {po.totalAmount !== null ? <PrintTotal value={formatMoney(po.totalAmount)} /> : <PrintNote>本打印件不含单价与金额。</PrintNote>}
      <PrintSignatures names={["采购经办人", "部门主管", "供应商确认"]} />
    </PrintSheet>
  );
}
