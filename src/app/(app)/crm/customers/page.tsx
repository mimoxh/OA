import Link from "next/link";
import { Plus } from "lucide-react";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { customerScopeWhere } from "@/lib/auth/data-scope";
import { TopBar, Page, PageHeader, EmptyState } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/common";
import { CUSTOMER_LEVEL, CUSTOMER_STATUS } from "@/lib/labels";
import { getActiveUsers } from "@/lib/members";
import { UrlSelect } from "@/components/crm/url-select";
import { CustomerDialog } from "@/components/crm/customer-dialog";
import { CustomerList } from "@/components/crm/customer-list";
import { ListTools } from "@/components/lists/list-tools";
import { customerList, customerListRows } from "@/lib/lists/customers";
import { loadColumns } from "@/lib/lists/prefs";

export default async function CustomersPage({ searchParams }: PageProps<"/crm/customers">) {
  const user = await requireUser();
  const canEdit = can(user, "crm:write");
  const filter = customerList.parse(await searchParams);
  const [rows, columns, total, users] = await Promise.all([
    customerList.load(db, user, filter),
    loadColumns(db, user, customerList, filter),
    db.customer.count({ where: await customerScopeWhere(db, user) }),
    getActiveUsers(),
  ]);
  const filtered = !!(filter.q || filter.status || filter.level || filter.owner);

  return (
    <>
      <TopBar
        crumbs={[{ label: "CRM 客户", href: "/crm" }, { label: "客户" }]}
        actions={
          canEdit && (
            <CustomerDialog
              users={users}
              defaultOwnerId={user.id}
              trigger={
                <Button variant="primary">
                  <Plus className="size-3.5" />
                  新建客户
                </Button>
              }
            />
          )
        }
      />
      <Page wide>
        <PageHeader icon="🏢" title="客户" description={`共 ${total} 个客户，管理联系人、商机与跟进`} />
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <SearchInput placeholder="搜索名称、编码、电话、行业" className="w-64" />
          <UrlSelect param="status" placeholder="全部状态" options={Object.entries(CUSTOMER_STATUS).map(([k, v]) => ({ value: k, label: v.label }))} />
          <UrlSelect param="level" placeholder="全部等级" options={Object.entries(CUSTOMER_LEVEL).map(([k, v]) => ({ value: k, label: v.label }))} />
          <UrlSelect param="owner" placeholder="全部负责人" options={[...users.map((u) => ({ value: u.id, label: u.name })), { value: "none", label: "未分配" }]} />
          {filtered && (
            <Link href="/crm/customers" className="text-[13px] text-ink-2 hover:text-accent">
              清除筛选
            </Link>
          )}
          <span className="ml-auto text-xs text-ink-3">{rows.length} 条结果</span>
          <ListTools listId={customerList.id} columns={columns} canExport={can(user, "crm:export")} />
        </div>
        {total === 0 ? (
          <EmptyState icon="🏢" title="还没有客户" description="从新建第一个客户开始，记录联系人和跟进情况。" />
        ) : (
          <CustomerList rows={customerListRows(rows, columns)} columns={columns.filter((c) => c.visible)} />
        )}
      </Page>
    </>
  );
}
