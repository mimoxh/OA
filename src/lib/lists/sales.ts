import type { Prisma, SalesStatus } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { salesScopeWhere } from "@/lib/auth/data-scope";
import { oneOf, str } from "@/lib/erp/params";
import { SALES_STATUS } from "@/lib/labels";
import type { ListDef, ListViewer } from "./define";

export const SALES_STATUSES = Object.keys(SALES_STATUS) as SalesStatus[];

const include = {
  customer: true,
  warehouse: true,
  createdBy: true,
  opportunity: { select: { id: true, name: true } },
  _count: { select: { items: true } },
} satisfies Prisma.SalesOrderInclude;

export type SalesListRow = Prisma.SalesOrderGetPayload<{ include: typeof include }>;
type Filter = { q?: string; status?: SalesStatus };

/** 数据范围加关键词，不含状态；页面上各状态的计数也用它 */
export async function salesSearchWhere(client: DbClient, user: ListViewer, q?: string): Promise<Prisma.SalesOrderWhereInput> {
  const keyword: Prisma.SalesOrderWhereInput = q
    ? { OR: [{ no: { contains: q } }, { customer: { name: { contains: q } } }, { consignee: { contains: q } }, { remark: { contains: q } }] }
    : {};
  return { AND: [await salesScopeWhere(client, user), keyword] };
}

export const salesList: ListDef<SalesListRow, Filter> = {
  id: "erp.sales",
  title: "销售单",
  app: "erp",
  columns: [
    { id: "no", name: "单号", kind: "text", locked: true, value: (o) => o.no },
    { id: "customer", name: "客户", kind: "text", value: (o) => o.customer.name },
    { id: "warehouse", name: "发货仓库", kind: "text", value: (o) => o.warehouse.name },
    { id: "amount", name: "金额", kind: "money", value: (o) => o.totalAmount },
    { id: "status", name: "状态", kind: "text", value: (o) => SALES_STATUS[o.status].label },
    { id: "consignee", name: "收货人", kind: "text", value: (o) => o.consignee },
    { id: "creator", name: "创建人", kind: "text", value: (o) => o.createdBy.name },
    { id: "date", name: "下单日期", kind: "date", value: (o) => o.orderDate },
    { id: "kinds", name: "产品种数", kind: "number", defaultHidden: true, value: (o) => o._count.items },
    { id: "opp", name: "关联商机", kind: "text", defaultHidden: true, value: (o) => o.opportunity?.name },
    { id: "phone", name: "收货电话", kind: "text", defaultHidden: true, value: (o) => o.consigneePhone },
    { id: "address", name: "收货地址", kind: "text", defaultHidden: true, value: (o) => o.shippingAddress },
    { id: "remark", name: "备注", kind: "text", defaultHidden: true, value: (o) => o.remark },
  ],
  parse: (sp) => ({ q: str(sp.q), status: oneOf(str(sp.status), SALES_STATUSES) }),
  async load(client, user, { q, status }, take) {
    return client.salesOrder.findMany({
      where: { ...(await salesSearchWhere(client, user, q)), ...(status ? { status } : {}) },
      include,
      orderBy: [{ orderDate: "desc" }, { createdAt: "desc" }],
      take,
    });
  },
};
