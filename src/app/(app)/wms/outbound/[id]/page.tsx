import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { getCompanyName } from "@/lib/company";
import { formatDateTime, formatNumber } from "@/lib/format";
import { OUTBOUND_STATUS, OUTBOUND_TYPE, SALES_STATUS, TRANSPORT_STATUS } from "@/lib/labels";
import { StatusBadge } from "@/components/ui/badge";
import { UserChip } from "@/components/ui/avatar";
import { Page, PageHeader, Properties, Property, Section, TopBar } from "@/components/ui/page";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { MovementTable, movementInclude } from "@/components/wms/movement-table";
import { OutboundActions } from "@/components/wms/outbound-forms";
import { Steps } from "@/components/wms/steps";
import { cn } from "@/lib/utils";
import { PickList } from "./pick-list";

export default async function OutboundDetailPage({ params }: PageProps<"/wms/outbound/[id]">) {
  const { id } = await params;
  const user = await requireUser();
  const canEdit = can(user, "wms:write");
  const order = await db.outboundOrder.findUnique({
    where: { id },
    include: {
      warehouse: true,
      salesOrder: { include: { customer: { select: { id: true, name: true } } } },
      createdBy: { select: { name: true, avatarColor: true } },
      items: { include: { product: { select: { id: true, sku: true, name: true, unit: true, weight: true } } } },
      transportOrders: { orderBy: { createdAt: "desc" }, select: { id: true, no: true, status: true, destination: true } },
    },
  });
  if (!order) notFound();

  const [inventories, movements, company] = await Promise.all([
    db.inventory.findMany({
      where: { warehouseId: order.warehouseId, productId: { in: order.items.map((i) => i.productId) } },
      include: { location: { select: { code: true, zone: true } } },
    }),
    db.stockMovement.findMany({ where: { refType: "outbound", refId: order.id }, orderBy: { createdAt: "asc" }, include: movementInclude }),
    getCompanyName(db),
  ]);
  const invMap = new Map(inventories.map((i) => [i.productId, i]));
  const open = order.status === "PENDING" || order.status === "PICKING";
  const current = order.status === "PENDING" ? 0 : order.status === "PICKING" ? 1 : 3;
  const totalQty = order.items.reduce((s, i) => s + i.quantity, 0);
  const totalWeight = order.items.reduce((s, i) => s + i.quantity * i.product.weight, 0);

  return (
    <>
      <TopBar
        crumbs={[{ label: "WMS 仓储", href: "/wms" }, { label: "出库单", href: "/wms/outbound" }, { label: order.no }]}
        actions={<OutboundActions id={order.id} status={order.status} type={order.type} canEdit={canEdit} />}
      />
      <PickList order={order} locations={new Map(inventories.map((i) => [i.productId, i.location?.code ?? ""]))} company={company} />
      <Page>
        <PageHeader
          icon="📤"
          title={order.no}
          description={order.remark ?? undefined}
          meta={
            <>
              <StatusBadge map={OUTBOUND_STATUS} value={order.status} />
              <StatusBadge map={OUTBOUND_TYPE} value={order.type} />
            </>
          }
        />
        <Steps
          steps={[
            { label: "待拣货", hint: formatDateTime(order.createdAt) },
            { label: "拣货中" },
            { label: order.status === "CANCELLED" ? "已取消" : "已发货", hint: order.shippedAt ? formatDateTime(order.shippedAt) : undefined },
          ]}
          current={current}
          cancelled={order.status === "CANCELLED"}
        />

        {order.transportOrders.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-tag-blue/40 px-4 py-2.5 text-sm">
            🚚 已生成运输单
            {order.transportOrders.map((t) => (
              <Link key={t.id} href={`/tms/orders/${t.id}`} className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline font-mono">
                {t.no}
                <StatusBadge map={TRANSPORT_STATUS} value={t.status} />
              </Link>
            ))}
            <span className="text-ink-2">→ {order.transportOrders[0].destination}</span>
          </div>
        )}

        <Section title="基本信息">
          <Properties>
            <Property label="出库仓库">
              <Link href={`/wms/warehouses/${order.warehouse.id}`} className="hover:underline">
                {order.warehouse.name}
              </Link>
              <span className="ml-2 text-xs text-ink-3">{order.warehouse.address}</span>
            </Property>
            <Property label="关联销售单">
              {order.salesOrder ? (
                <span className="flex flex-wrap items-center gap-2">
                  <Link href={`/erp/sales/${order.salesOrder.id}`} className="text-accent hover:underline font-mono">
                    {order.salesOrder.no}
                  </Link>
                  <StatusBadge map={SALES_STATUS} value={order.salesOrder.status} />
                  <Link href={`/crm/customers/${order.salesOrder.customer.id}`} className="text-ink-2 hover:underline">
                    {order.salesOrder.customer.name}
                  </Link>
                </span>
              ) : (
                <span className="text-ink-3">无（手工出库）</span>
              )}
            </Property>
            {order.salesOrder && (
              <Property label="收货信息">
                {order.salesOrder.consignee ?? "—"} {order.salesOrder.consigneePhone ?? ""}
                <span className="ml-2 text-ink-2">{order.salesOrder.shippingAddress}</span>
              </Property>
            )}
            <Property label="合计">
              {formatNumber(totalQty)} 件 · 约 {formatNumber(totalWeight, 1)} kg
            </Property>
            <Property label="发货时间">{formatDateTime(order.shippedAt)}</Property>
            <Property label="创建人">
              <UserChip name={order.createdBy.name} color={order.createdBy.avatarColor} />
            </Property>
            <Property label="创建时间">{formatDateTime(order.createdAt)}</Property>
          </Properties>
          {order.type === "SALES" && open && (
            <p className="text-xs text-ink-3">销售出库单不能在仓库直接取消，如需取消请在销售订单中操作。</p>
          )}
        </Section>

        <Section title="出库明细">
          <Table>
            <THead>
              <TR>
                <TH>产品</TH>
                <TH className="text-right">出库数量</TH>
                {open ? <TH className="text-right">当前库存 / 可用</TH> : <TH className="text-right">已拣数量</TH>}
                <TH>库位</TH>
                <TH className="text-right">重量</TH>
              </TR>
            </THead>
            <TBody>
              {order.items.map((i) => {
                const inv = invMap.get(i.productId);
                const avail = inv ? inv.quantity - inv.reservedQty : 0;
                // 销售出库已预占本单数量，可用量需加回本单预占后再判断是否足够
                const enough = order.type === "SALES" ? (inv?.quantity ?? 0) >= i.quantity : avail >= i.quantity;
                return (
                  <TR key={i.id}>
                    <TD>
                      <div>{i.product.name}</div>
                      <div className="text-xs text-ink-3 font-mono">{i.product.sku}</div>
                    </TD>
                    <TD className="text-right font-medium tabular-nums">
                      {i.quantity} {i.product.unit}
                    </TD>
                    {open ? (
                      <TD className={cn("text-right tabular-nums", !enough && "text-danger")}>
                        {inv?.quantity ?? 0} / {avail}
                        {!enough && <div className="text-xs">库存不足</div>}
                      </TD>
                    ) : (
                      <TD className="text-right tabular-nums">{order.status === "SHIPPED" ? i.pickedQty : "—"}</TD>
                    )}
                    <TD className="font-mono text-xs">{inv?.location?.code ?? "—"}</TD>
                    <TD className="text-right tabular-nums text-ink-2">{formatNumber(i.quantity * i.product.weight, 1)} kg</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </Section>

        {movements.length > 0 && (
          <Section title="库存流水">
            <MovementTable rows={movements} hideWarehouse />
          </Section>
        )}
      </Page>
    </>
  );
}
