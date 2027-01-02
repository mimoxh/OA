import Link from "next/link";
import { History } from "lucide-react";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { formatMoney, formatNumber } from "@/lib/format";
import { displayValue } from "@/lib/lists/define";
import { inventoryList, isLowStock } from "@/lib/lists/inventory";
import { loadColumns } from "@/lib/lists/prefs";
import { stockValue } from "@/lib/wms/stock-read";
import { Badge } from "@/components/ui/badge";
import { SearchInput } from "@/components/ui/common";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { Table, TBody, TD, TEmpty, TH, THead, TR } from "@/components/ui/table";
import { AdjustButton, TransferButton } from "@/components/wms/inventory-actions";
import { ClearFilters, UrlSelect, UrlToggle } from "@/components/wms/url-filters";
import { cn } from "@/lib/utils";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { ListCells, ListHead } from "@/components/lists/list-cells";
import { ListTools } from "@/components/lists/list-tools";

export default async function InventoryPage({ searchParams }: PageProps<"/wms/inventory">) {
  const user = await requireUser();
  const canEdit = can(user, "wms:write");
  const filter = inventoryList.parse(await searchParams);
  const { q, warehouseId, lowOnly } = filter;

  // 低库存计数不受「只看低库存」影响，所以先取全部再筛
  const [rows, columns, warehouses] = await Promise.all([
    inventoryList.load(db, user, { ...filter, lowOnly: false }),
    loadColumns(db, user, inventoryList, filter),
    db.warehouse.findMany({ where: { active: true }, orderBy: { code: "asc" }, select: { id: true, name: true } }),
  ]);
  const list = lowOnly ? rows.filter(isLowStock) : rows;
  const lowTotal = rows.filter(isLowStock).length;
  const shown = columns.filter((c) => c.visible);
  const plain = new Map(inventoryList.columns.map((c) => [c.id, c]));
  const sumQty = list.reduce((s, r) => s + r.quantity, 0);
  const sumValue = stockValue(user, list);

  return (
    <>
      <TopBar crumbs={[{ label: "WMS 仓储", href: "/wms" }, { label: "库存" }]} />
      <Page wide>
        <PageHeader
          icon="📦"
          title="库存"
          description="按产品 × 仓库查看实时库存，可用 = 库存 − 已预占"
          meta={
            <>
              <span className="text-ink-2">
                记录 <span className="font-medium tabular-nums text-ink">{list.length}</span>
              </span>
              <span className="text-ink-2">
                库存合计 <span className="font-medium tabular-nums text-ink">{formatNumber(sumQty)}</span>
              </span>
              {sumValue !== null && (
                <span className="text-ink-2">
                  库存金额 <span className="font-medium tabular-nums text-ink">{formatMoney(sumValue)}</span>
                </span>
              )}
              <span className="text-ink-2">
                低于安全库存 <span className={cn("font-medium tabular-nums", lowTotal ? "text-danger" : "text-ink")}>{lowTotal}</span>
              </span>
            </>
          }
        />
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput placeholder="搜索 SKU / 产品名称 / 分类" className="w-64" />
          <UrlSelect param="warehouse" placeholder="全部仓库" options={warehouses.map((w) => ({ value: w.id, label: w.name }))} />
          <UrlToggle param="low" label="只看低库存" />
          <ClearFilters keys={["q", "warehouse", "low"]} />
          <div className="ml-auto">
            <ListTools listId={inventoryList.id} columns={columns} canExport={can(user, "wms:export")} />
          </div>
        </div>
        <MobileList empty={q || warehouseId || lowOnly ? "没有符合条件的库存" : "暂无库存记录"}>
          {list.map((r) => {
            const low = isLowStock(r);
            const available = r.quantity - r.reservedQty;
            const row = {
              productId: r.product.id,
              productName: r.product.name,
              sku: r.product.sku,
              unit: r.product.unit,
              warehouseId: r.warehouse.id,
              warehouseName: r.warehouse.name,
              quantity: r.quantity,
              reservedQty: r.reservedQty,
            };
            return (
              <MobileCard
                key={r.id}
                className={cn(low && "border-tag-red-ink/20 bg-tag-red/25")}
                title={r.product.name}
                badge={low ? <Badge color="red">低库存</Badge> : <Badge color="green">正常</Badge>}
                subtitle={[r.product.sku, r.warehouse.name, r.location?.code].filter(Boolean).join(" · ")}
                meta={
                  <>
                    <MobileField label="可用">{formatNumber(available)}</MobileField>
                    <MobileField label="预占">{r.reservedQty ? formatNumber(r.reservedQty) : "—"}</MobileField>
                    <MobileField label="安全">{formatNumber(r.product.safetyStock)}</MobileField>
                  </>
                }
                aside={
                  <span className={cn(low && "text-danger")}>
                    {formatNumber(r.quantity)} <span className="text-xs font-normal text-ink-3">{r.product.unit}</span>
                  </span>
                }
              >
                <div className="mt-2 flex items-center justify-end gap-1 border-t border-line pt-2">
                  {canEdit && (
                    <>
                      <TransferButton row={row} warehouses={warehouses} />
                      <AdjustButton row={row} />
                    </>
                  )}
                  <Link
                    href={`/wms/movements?product=${r.product.id}&warehouse=${r.warehouse.id}`}
                    className="inline-flex h-7 items-center gap-1 rounded px-2 text-[13px] text-ink-2 active:bg-hover"
                  >
                    <History className="size-3.5" />
                    流水
                  </Link>
                </div>
              </MobileCard>
            );
          })}
        </MobileList>
        <Table className="max-md:hidden">
          <THead>
            <TR>
              <ListHead columns={shown} />
              <TH className="text-right">操作</TH>
            </TR>
          </THead>
          <TBody>
            {list.length === 0 && <TEmpty colSpan={shown.length + 1}>{q || warehouseId || lowOnly ? "没有符合条件的库存" : "暂无库存记录"}</TEmpty>}
            {list.map((r) => {
              const low = isLowStock(r);
              const available = r.quantity - r.reservedQty;
              return (
                <TR key={r.id} className={cn(low && "bg-tag-red/25")}>
                  <ListCells
                    columns={shown}
                    plain={(id) => displayValue(plain.get(id)!.kind, plain.get(id)!.value(r))}
                    cells={{
                      sku: () => <TD className="font-mono text-xs text-ink-2">{r.product.sku}</TD>,
                      name: () => (
                        <TD>
                          <div className="font-medium">{r.product.name}</div>
                          {r.product.category && <div className="text-xs text-ink-3">{r.product.category}</div>}
                        </TD>
                      ),
                      warehouse: () => (
                        <TD className="whitespace-nowrap">
                          <Link href={`/wms/warehouses/${r.warehouse.id}`} className="hover:underline">
                            {r.warehouse.name}
                          </Link>
                        </TD>
                      ),
                      loc: () => <TD className="font-mono text-xs">{r.location?.code ?? <span className="text-ink-3">—</span>}</TD>,
                      qty: () => (
                        <TD className={cn("text-right font-medium tabular-nums", low && "text-danger")}>
                          {formatNumber(r.quantity)} <span className="text-xs font-normal text-ink-3">{r.product.unit}</span>
                        </TD>
                      ),
                      rsv: () => <TD className="text-right tabular-nums text-ink-2">{r.reservedQty ? formatNumber(r.reservedQty) : "—"}</TD>,
                      avail: () => <TD className="text-right tabular-nums">{formatNumber(available)}</TD>,
                      safe: () => <TD className="text-right tabular-nums text-ink-2">{formatNumber(r.product.safetyStock)}</TD>,
                      status: () => <TD>{low ? <Badge color="red">低于安全库存</Badge> : <Badge color="green">正常</Badge>}</TD>,
                    }}
                  />
                  <TD>
                    <div className="flex items-center justify-end gap-0.5">
                      {canEdit && (
                        <>
                          <TransferButton
                            row={{
                              productId: r.product.id,
                              productName: r.product.name,
                              sku: r.product.sku,
                              unit: r.product.unit,
                              warehouseId: r.warehouse.id,
                              warehouseName: r.warehouse.name,
                              quantity: r.quantity,
                              reservedQty: r.reservedQty,
                            }}
                            warehouses={warehouses}
                          />
                          <AdjustButton
                            row={{
                              productId: r.product.id,
                              productName: r.product.name,
                              sku: r.product.sku,
                              unit: r.product.unit,
                              warehouseId: r.warehouse.id,
                              warehouseName: r.warehouse.name,
                              quantity: r.quantity,
                              reservedQty: r.reservedQty,
                            }}
                          />
                        </>
                      )}
                      <Link
                        href={`/wms/movements?product=${r.product.id}&warehouse=${r.warehouse.id}`}
                        className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-ink-2 hover:bg-hover hover:text-ink"
                      >
                        <History className="size-3.5" />
                        流水
                      </Link>
                    </div>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Page>
    </>
  );
}
