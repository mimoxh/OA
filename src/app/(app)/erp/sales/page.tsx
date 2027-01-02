import Link from "next/link";
import { Plus } from "lucide-react";
import type { SalesStatus } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { salesScopeWhere } from "@/lib/auth/data-scope";
import { formatDate, formatMoney } from "@/lib/format";
import { SALES_STATUS } from "@/lib/labels";
import { displayValue } from "@/lib/lists/define";
import { loadColumns } from "@/lib/lists/prefs";
import { SALES_STATUSES, salesList, salesSearchWhere } from "@/lib/lists/sales";
import { StatusBadge } from "@/components/ui/badge";
import { LinkButton } from "@/components/ui/button";
import { UserChip } from "@/components/ui/avatar";
import { FilterPills, SearchInput } from "@/components/ui/common";
import { EmptyState, Page, PageHeader, TopBar } from "@/components/ui/page";
import { Table, TBody, TD, TEmpty, THead, TR } from "@/components/ui/table";
import { MobileCard, MobileList } from "@/components/mobile/mobile-list";
import { ListCells, ListHead } from "@/components/lists/list-cells";
import { ListTools } from "@/components/lists/list-tools";

export default async function SalesListPage({ searchParams }: PageProps<"/erp/sales">) {
  const user = await requireUser();
  const canEdit = can(user, "erp:sales");
  const filter = salesList.parse(await searchParams);
  const [orders, columns, groups, total] = await Promise.all([
    salesList.load(db, user, filter),
    loadColumns(db, user, salesList, filter),
    db.salesOrder.groupBy({ by: ["status"], where: await salesSearchWhere(db, user, filter.q), _count: { _all: true } }),
    db.salesOrder.count({ where: await salesScopeWhere(db, user) }),
  ]);
  const shown = columns.filter((c) => c.visible);
  const plain = new Map(salesList.columns.map((c) => [c.id, c]));
  const counts = Object.fromEntries(groups.map((g) => [g.status, g._count._all])) as Partial<Record<SalesStatus, number>>;

  return (
    <>
      <TopBar
        crumbs={[{ label: "ERP 企业资源", href: "/erp" }, { label: "销售订单" }]}
        actions={
          canEdit && (
            <LinkButton href="/erp/sales/new" variant="primary">
              <Plus className="size-3.5" />
              新建销售单
            </LinkButton>
          )
        }
      />
      <Page wide>
        <PageHeader icon="🧾" title="销售订单" description="草稿 → 确认预占库存 → 仓库发货 → 运输签收生成应收 → 收款完成" />
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <FilterPills options={SALES_STATUSES.filter((s) => counts[s]).map((s) => ({ value: s, label: SALES_STATUS[s].label, count: counts[s] }))} />
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput placeholder="搜索单号、客户、收货人…" />
            <ListTools listId={salesList.id} columns={columns} canExport={can(user, "erp:export")} />
          </div>
        </div>
        {total === 0 ? (
          <EmptyState
            icon="🧾"
            title="还没有销售订单"
            description="可在 CRM 商机中转化，或直接新建销售订单"
            action={canEdit && <LinkButton href="/erp/sales/new" variant="primary">新建销售单</LinkButton>}
          />
        ) : (
          <>
          <MobileList empty="没有符合条件的销售订单">
            {orders.map((o) => (
              <MobileCard
                key={o.id}
                href={`/erp/sales/${o.id}`}
                title={o.customer.name}
                badge={<StatusBadge map={SALES_STATUS} value={o.status} />}
                subtitle={`${o.no} · ${o._count.items} 种产品${o.opportunity ? ` · 商机：${o.opportunity.name}` : ""}`}
                meta={
                  <>
                    <UserChip name={o.createdBy.name} color={o.createdBy.avatarColor} />
                    <span>{formatDate(o.orderDate)}</span>
                    <span className="text-ink-3">{o.warehouse.name}</span>
                  </>
                }
                aside={formatMoney(o.totalAmount)}
              />
            ))}
          </MobileList>
          <Table className="max-md:hidden">
            <THead>
              <TR>
                <ListHead columns={shown} />
              </TR>
            </THead>
            <TBody>
              {orders.length === 0 && <TEmpty colSpan={shown.length}>没有符合条件的销售订单</TEmpty>}
              {orders.map((o) => (
                <TR key={o.id}>
                  <ListCells
                    columns={shown}
                    plain={(id) => displayValue(plain.get(id)!.kind, plain.get(id)!.value(o))}
                    cells={{
                      no: () => (
                        <TD>
                          <Link href={`/erp/sales/${o.id}`} className="font-medium hover:underline font-mono">
                            {o.no}
                          </Link>
                          <div className="max-w-56 truncate text-xs text-ink-3">
                            {o._count.items} 种产品{o.opportunity && ` · 商机：${o.opportunity.name}`}
                          </div>
                        </TD>
                      ),
                      customer: () => (
                        <TD>
                          <Link href={`/crm/customers/${o.customerId}`} className="hover:underline">
                            {o.customer.name}
                          </Link>
                        </TD>
                      ),
                      warehouse: () => <TD className="text-ink-2">{o.warehouse.name}</TD>,
                      amount: () => <TD className="text-right font-medium tabular-nums">{formatMoney(o.totalAmount)}</TD>,
                      status: () => (
                        <TD>
                          <StatusBadge map={SALES_STATUS} value={o.status} />
                        </TD>
                      ),
                      consignee: () => <TD className="text-ink-2">{o.consignee ?? "—"}</TD>,
                      creator: () => (
                        <TD>
                          <UserChip name={o.createdBy.name} color={o.createdBy.avatarColor} />
                        </TD>
                      ),
                      date: () => <TD className="text-ink-2">{formatDate(o.orderDate)}</TD>,
                    }}
                  />
                </TR>
              ))}
            </TBody>
          </Table>
          </>
        )}
      </Page>
    </>
  );
}
