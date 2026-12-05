import { KanbanSquare, List, Plus } from "lucide-react";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { can, requireUser } from "@/lib/auth/dal";
import { customerScopeWhere, opportunityScopeWhere } from "@/lib/auth/data-scope";
import { TopBar, Page, PageHeader } from "@/components/ui/page";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/common";
import { OPPORTUNITY_STAGE } from "@/lib/labels";
import { formatMoney } from "@/lib/format";
import { getActiveUsers } from "@/lib/crm/queries";
import { UrlSelect } from "@/components/crm/url-select";
import { OpportunityBoard } from "@/components/crm/opportunity-board";
import { OpportunityDialog } from "@/components/crm/opportunity-dialog";
import { OpportunityList } from "@/components/crm/opportunity-list";
import { ViewSwitch, hrefWith } from "@/components/crm/view-switch";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

export default async function OpportunitiesPage({ searchParams }: PageProps<"/crm/opportunities">) {
  const user = await requireUser();
  const canEdit = can(user, "crm:write");
  const sp = await searchParams;
  const view = str(sp.view) === "list" ? "list" : "board";
  const q = str(sp.q).trim();
  const owner = str(sp.owner);
  const stage = str(sp.stage);

  const [ow, cw] = await Promise.all([opportunityScopeWhere(db, user), customerScopeWhere(db, user)]);
  const where: Prisma.OpportunityWhereInput = {
    AND: [ow],
    ...(q ? { OR: [{ name: { contains: q } }, { customer: { name: { contains: q } } }] } : {}),
    ...(owner === "mine" ? { ownerId: user.id } : owner ? { ownerId: owner } : {}),
    ...(view === "list" && stage in OPPORTUNITY_STAGE ? { stage: stage as keyof typeof OPPORTUNITY_STAGE } : {}),
  };
  const [rows, users, customers] = await Promise.all([
    db.opportunity.findMany({
      where,
      orderBy: [{ sortOrder: "asc" }, { updatedAt: "desc" }],
      include: { customer: { select: { id: true, name: true } }, owner: { select: { name: true, avatarColor: true } } },
    }),
    getActiveUsers(),
    db.customer.findMany({ where: cw, select: { id: true, name: true }, orderBy: { code: "asc" } }),
  ]);
  const open = rows.filter((o) => o.stage !== "WON" && o.stage !== "LOST");
  const path = "/crm/opportunities";

  return (
    <>
      <TopBar
        crumbs={[{ label: "CRM 客户", href: "/crm" }, { label: "商机" }]}
        actions={
          canEdit && (
            <OpportunityDialog
              customers={customers}
              users={users}
              defaultOwnerId={user.id}
              trigger={
                <Button variant="primary">
                  <Plus className="size-3.5" />
                  新建商机
                </Button>
              }
            />
          )
        }
      />
      <Page wide>
        <PageHeader
          icon="💡"
          title="商机"
          description={`进行中 ${open.length} 个，合计 ${formatMoney(open.reduce((s, o) => s + o.amount, 0))}${canEdit && view === "board" ? "，拖动卡片即可变更阶段" : ""}`}
        />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <ViewSwitch
            items={[
              { href: hrefWith(path, sp, { view: null, stage: null }), label: "看板", icon: <KanbanSquare />, active: view === "board" },
              { href: hrefWith(path, sp, { view: "list" }), label: "列表", icon: <List />, active: view === "list" },
            ]}
          />
          <SearchInput placeholder="搜索商机或客户" />
          <UrlSelect
            param="owner"
            placeholder="全部负责人"
            options={[{ value: "mine", label: "我负责的" }, ...users.map((u) => ({ value: u.id, label: u.name }))]}
          />
          {view === "list" && (
            <UrlSelect param="stage" placeholder="全部阶段" options={Object.entries(OPPORTUNITY_STAGE).map(([k, v]) => ({ value: k, label: v.label }))} />
          )}
        </div>

        {view === "board" ? (
          <OpportunityBoard items={rows} canEdit={canEdit} customers={customers} users={users} currentUserId={user.id} />
        ) : (
          <OpportunityList
            canEdit={canEdit}
            rows={rows.map((o) => ({
              id: o.id,
              name: o.name,
              amount: o.amount,
              stage: o.stage,
              probability: o.probability,
              expectedCloseDate: o.expectedCloseDate ? o.expectedCloseDate.toISOString() : null,
              updatedAt: o.updatedAt.toISOString(),
              customer: o.customer,
              owner: o.owner,
            }))}
          />
        )}
      </Page>
    </>
  );
}
