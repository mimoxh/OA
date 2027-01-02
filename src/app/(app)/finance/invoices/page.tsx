import Link from "next/link";
import type { InvoiceType } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { formatDate, formatMoney } from "@/lib/format";
import { INVOICE_STATUS } from "@/lib/labels";
import { round2 } from "@/lib/erp/params";
import { displayValue } from "@/lib/lists/define";
import { invoiceList, invoiceWhere } from "@/lib/lists/invoices";
import { loadColumns } from "@/lib/lists/prefs";
import { StatusBadge } from "@/components/ui/badge";
import { FilterPills, SearchInput } from "@/components/ui/common";
import { Page, PageHeader, TopBar } from "@/components/ui/page";
import { Table, TBody, TD, TEmpty, THead, TR } from "@/components/ui/table";
import { QueryTabs } from "@/components/finance/query-tabs";
import { MobileCard, MobileField, MobileList } from "@/components/mobile/mobile-list";
import { ListCells, ListHead } from "@/components/lists/list-cells";
import { ListTools } from "@/components/lists/list-tools";

export default async function InvoicesPage({ searchParams }: PageProps<"/finance/invoices">) {
  const user = await requireUser();
  const filter = invoiceList.parse(await searchParams);
  const { type, status } = filter;

  const [invoices, columns, typeCounts, sums] = await Promise.all([
    invoiceList.load(db, user, filter),
    loadColumns(db, user, invoiceList, filter),
    db.invoice.groupBy({ by: ["type"], where: { status: { in: ["UNPAID", "PARTIAL"] } }, _count: { _all: true } }),
    db.invoice.aggregate({
      where: { AND: [invoiceWhere(filter), { status: { not: "VOID" } }] },
      _sum: { amount: true, paidAmount: true },
    }),
  ]);
  const shown = columns.filter((c) => c.visible);
  const plain = new Map(invoiceList.columns.map((c) => [c.id, c]));
  const openCount = Object.fromEntries(typeCounts.map((t) => [t.type, t._count._all]));
  const keep = (t: InvoiceType) => {
    const p = new URLSearchParams();
    p.set("type", t);
    if (status) p.set("status", status);
    return `/finance/invoices?${p}`;
  };
  const receivable = type === "RECEIVABLE";
  const total = round2(sums._sum.amount ?? 0);
  const paid = round2(sums._sum.paidAmount ?? 0);

  return (
    <>
      <TopBar crumbs={[{ label: "财务", href: "/finance" }, { label: "应收应付" }]} />
      <Page wide>
        <PageHeader icon="📑" title="应收应付" description="应收由销售签收自动生成，应付由采购入库自动生成" />
        <QueryTabs
          className="mb-4"
          items={[
            { href: keep("RECEIVABLE"), label: "应收账款", count: openCount.RECEIVABLE ?? 0, active: receivable },
            { href: keep("PAYABLE"), label: "应付账款", count: openCount.PAYABLE ?? 0, active: !receivable },
          ]}
        />
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <FilterPills
            options={[
              { value: "open", label: "未结清" },
              { value: "overdue", label: "已逾期" },
              { value: "PARTIAL", label: "部分结清" },
              { value: "PAID", label: "已结清" },
              { value: "VOID", label: "已作废" },
            ]}
          />
          <div className="flex items-center gap-4 max-md:w-full max-md:flex-col-reverse max-md:items-stretch max-md:gap-2">
            <span className="text-[13px] text-ink-2">
              合计 <span className="font-medium text-ink tabular-nums">{formatMoney(total)}</span>
              <span className="mx-2 text-ink-3">·</span>
              {receivable ? "已收" : "已付"} <span className="tabular-nums">{formatMoney(paid)}</span>
              <span className="mx-2 text-ink-3">·</span>
              未结 <span className="font-medium text-ink tabular-nums">{formatMoney(total - paid)}</span>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput placeholder="搜索发票号、往来单位、单据…" />
              <ListTools listId={invoiceList.id} columns={columns} canExport={can(user, "finance:export")} />
            </div>
          </div>
        </div>
        <MobileList empty="没有符合条件的发票">
          {invoices.map((i) => {
            const overdue = i.overdueDays !== null;
            return (
              <MobileCard
                key={i.id}
                href={`/finance/invoices/${i.id}`}
                title={i.customer?.name ?? i.supplier?.name ?? "—"}
                badge={<StatusBadge map={INVOICE_STATUS} value={i.status} />}
                subtitle={[i.no, i.salesOrder?.no ?? i.purchaseOrder?.no].filter(Boolean).join(" · ")}
                meta={
                  <>
                    <span className={overdue ? "font-medium text-danger" : undefined}>
                      到期 {formatDate(i.dueDate)}
                      {overdue && ` · 逾期 ${i.overdueDays} 天`}
                    </span>
                    <MobileField label={receivable ? "已收" : "已付"}>{formatMoney(i.paidAmount)}</MobileField>
                  </>
                }
                aside={
                  <span className="flex flex-col items-end">
                    <span>{formatMoney(i.amount)}</span>
                    {i.status !== "VOID" && i.amount - i.paidAmount > 0 && (
                      <span className="text-xs font-normal text-ink-3">未结 {formatMoney(i.amount - i.paidAmount)}</span>
                    )}
                  </span>
                }
              />
            );
          })}
        </MobileList>
        <Table className="max-md:hidden">
          <THead>
            <TR>
              <ListHead columns={shown} />
            </TR>
          </THead>
          <TBody>
            {invoices.length === 0 && <TEmpty colSpan={shown.length}>没有符合条件的发票</TEmpty>}
            {invoices.map((i) => {
              const overdue = i.overdueDays !== null;
              return (
                <TR key={i.id}>
                  <ListCells
                    columns={shown}
                    plain={(id) => displayValue(plain.get(id)!.kind, plain.get(id)!.value(i))}
                    cells={{
                      no: () => (
                        <TD>
                          <Link href={`/finance/invoices/${i.id}`} className="font-medium hover:underline font-mono">
                            {i.no}
                          </Link>
                          <div className="text-xs text-ink-3">开票 {formatDate(i.createdAt)}</div>
                        </TD>
                      ),
                      party: () => (
                        <TD className="max-w-56 truncate">
                          {i.customer ? (
                            <Link href={`/crm/customers/${i.customer.id}`} className="hover:underline">
                              {i.customer.name}
                            </Link>
                          ) : i.supplier ? (
                            <Link href={`/erp/suppliers/${i.supplier.id}`} className="hover:underline">
                              {i.supplier.name}
                            </Link>
                          ) : (
                            "—"
                          )}
                        </TD>
                      ),
                      ref: () => (
                        <TD>
                          {i.salesOrder ? (
                            <Link href={`/erp/sales/${i.salesOrder.id}`} className="text-accent hover:underline font-mono">
                              {i.salesOrder.no}
                            </Link>
                          ) : i.purchaseOrder ? (
                            <Link href={`/erp/purchase/${i.purchaseOrder.id}`} className="text-accent hover:underline font-mono">
                              {i.purchaseOrder.no}
                            </Link>
                          ) : (
                            <span className="text-ink-3">—</span>
                          )}
                        </TD>
                      ),
                      amount: () => <TD className="text-right tabular-nums">{formatMoney(i.amount)}</TD>,
                      paid: () => <TD className="text-right tabular-nums text-ink-2">{formatMoney(i.paidAmount)}</TD>,
                      open: () => <TD className="text-right font-medium tabular-nums">{i.open === null ? "—" : formatMoney(i.open)}</TD>,
                      due: () => (
                        <TD className={overdue ? "font-medium text-danger" : "text-ink-2"}>
                          {formatDate(i.dueDate)}
                          {overdue && <div className="text-xs">已逾期 {i.overdueDays} 天</div>}
                        </TD>
                      ),
                      status: () => (
                        <TD>
                          <StatusBadge map={INVOICE_STATUS} value={i.status} />
                        </TD>
                      ),
                    }}
                  />
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Page>
    </>
  );
}
