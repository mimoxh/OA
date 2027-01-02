import type { Prisma } from "@/generated/prisma/client";
import { customerScopeWhere } from "@/lib/auth/data-scope";
import { CUSTOMER_LEVEL, CUSTOMER_STATUS } from "@/lib/labels";
import { str, type SearchParamsRecord } from "@/lib/search-params";
import { displayValue, type ColumnState, type ListDef } from "./define";

const include = {
  owner: { select: { name: true, avatarColor: true } },
  followUps: { orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } },
  _count: { select: { opportunities: true, contacts: true } },
} satisfies Prisma.CustomerInclude;

type Row = Prisma.CustomerGetPayload<{ include: typeof include }>;
type Filter = { q?: string; status?: string; level?: string; owner?: string };

export const customerList: ListDef<Row, Filter> = {
  id: "crm.customers",
  title: "客户",
  app: "crm",
  columns: [
    { id: "code", name: "编码", kind: "text", value: (c) => c.code },
    { id: "name", name: "客户名称", kind: "text", locked: true, value: (c) => c.name },
    { id: "industry", name: "行业", kind: "text", value: (c) => c.industry },
    { id: "level", name: "等级", kind: "text", value: (c) => CUSTOMER_LEVEL[c.level as keyof typeof CUSTOMER_LEVEL]?.label ?? c.level },
    { id: "status", name: "状态", kind: "text", value: (c) => CUSTOMER_STATUS[c.status].label },
    { id: "owner", name: "负责人", kind: "text", value: (c) => c.owner?.name },
    { id: "phone", name: "电话", kind: "text", value: (c) => c.phone },
    { id: "opps", name: "商机", kind: "number", value: (c) => c._count.opportunities },
    { id: "last", name: "最近跟进", kind: "date", value: (c) => c.followUps[0]?.createdAt },
    { id: "source", name: "来源", kind: "text", defaultHidden: true, value: (c) => c.source },
    { id: "email", name: "邮箱", kind: "text", defaultHidden: true, value: (c) => c.email },
    { id: "address", name: "地址", kind: "text", defaultHidden: true, value: (c) => c.address },
    { id: "contacts", name: "联系人", kind: "number", defaultHidden: true, value: (c) => c._count.contacts },
    { id: "remark", name: "备注", kind: "text", defaultHidden: true, value: (c) => c.remark },
    { id: "created", name: "创建时间", kind: "date", defaultHidden: true, value: (c) => c.createdAt },
  ],
  parse: (sp: SearchParamsRecord) => ({ q: str(sp.q).trim(), status: str(sp.status), level: str(sp.level), owner: str(sp.owner) }),
  async load(client, user, { q, status, level, owner }, take) {
    return client.customer.findMany({
      where: {
        AND: [await customerScopeWhere(client, user)],
        ...(q ? { OR: [{ name: { contains: q } }, { code: { contains: q } }, { phone: { contains: q } }, { industry: { contains: q } }] } : {}),
        ...(status && status in CUSTOMER_STATUS ? { status: status as keyof typeof CUSTOMER_STATUS } : {}),
        ...(level ? { level } : {}),
        ...(owner === "none" ? { ownerId: null } : owner ? { ownerId: owner } : {}),
      },
      orderBy: [{ code: "desc" }],
      include,
      take,
    });
  },
};

export type CustomerListRow = {
  id: string;
  code: string;
  name: string;
  industry: string | null;
  level: keyof typeof CUSTOMER_LEVEL;
  status: keyof typeof CUSTOMER_STATUS;
  phone: string | null;
  owner: { name: string; avatarColor: string } | null;
  opportunityCount: number;
  lastFollowUpAt: string | null;
  /** 正在显示的可选列；没显示的不发给浏览器 */
  extra: Record<string, string>;
};

/** 客户列表是客户端组件，行数据会进浏览器 */
export function customerListRows(rows: readonly Row[], columns: readonly ColumnState[]): CustomerListRow[] {
  const shown = new Set(columns.filter((c) => c.visible && c.defaultHidden).map((c) => c.id));
  const extra = customerList.columns.filter((c) => shown.has(c.id));
  return rows.map((c) => ({
    id: c.id,
    code: c.code,
    name: c.name,
    industry: c.industry,
    level: c.level as keyof typeof CUSTOMER_LEVEL,
    status: c.status,
    phone: c.phone,
    owner: c.owner,
    opportunityCount: c._count.opportunities,
    lastFollowUpAt: c.followUps[0] ? c.followUps[0].createdAt.toISOString() : null,
    extra: Object.fromEntries(extra.map((x) => [x.id, displayValue(x.kind, x.value(c))])),
  }));
}
