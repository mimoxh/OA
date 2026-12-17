// OA 简化第一轮 #05「CRM 客户 / 商机详情页按应用开关隐藏依赖业务套件的部分」（.scratch/oa-simplify-r1/issues/05-crm-app-switch.md）：
// ERP 停用时不显示销售订单页签、订单金额统计、新建销售订单入口和商机页的关联销售订单；财务停用时不显示应收账款页签和未结应收统计；
// TMS 停用时不显示运输页签；停用模块的页签地址直接打开时回到概览。启用时一切照旧。
// 页面照常渲染：只把登录态换成测试用户，应用开关、权限判断和查询都走真实代码。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import type { CurrentUser } from "@/lib/auth/dal";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";

type CustomerPage = (typeof import("@/app/(app)/crm/customers/[id]/page"))["default"];
type OpportunityPage = (typeof import("@/app/(app)/crm/opportunities/[id]/page"))["default"];

const SUITE = ["erp", "finance", "wms", "tms"] as const;
const TODO = { todo: "#05 CRM 详情页按应用开关隐藏依赖业务套件的部分" };

let viewer: CurrentUser;
let customerPage: CustomerPage;
let opportunityPage: OpportunityPage;
let customerId = "";
let opportunityId = "";

const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {}, bfcacheId: "" };

function render(el: ReactNode, pathname: string, search: Record<string, string>): string {
  return renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: router as never },
      createElement(
        PathnameContext.Provider,
        { value: pathname },
        createElement(SearchParamsContext.Provider, { value: new URLSearchParams(search) }, el),
      ),
    ),
  );
}

async function renderCustomer(search: Record<string, string> = {}): Promise<string> {
  const el = await customerPage({ params: Promise.resolve({ id: customerId }), searchParams: Promise.resolve(search) } as Parameters<CustomerPage>[0]);
  return render(el, `/crm/customers/${customerId}`, search);
}

async function renderOpportunity(): Promise<string> {
  const el = await opportunityPage({ params: Promise.resolve({ id: opportunityId }) } as Parameters<OpportunityPage>[0]);
  return render(el, `/crm/opportunities/${opportunityId}`, {});
}

/** 明确写入四个业务套件应用的开关：on 里的启用，其余停用（不依赖默认值） */
async function setSuite(on: readonly (typeof SUITE)[number][]): Promise<void> {
  await db.appSetting.deleteMany({ where: { key: { in: [...SUITE] } } });
  for (const key of SUITE) await db.appSetting.create({ data: { key, enabled: on.includes(key) } });
}

const has = (html: string, s: string) => html.includes(s);

before(async () => {
  const dalFile = require.resolve("@/lib/auth/dal");
  const realDal = await import("@/lib/auth/dal");
  require.cache[dalFile]!.exports = { ...realDal, getCurrentUser: async () => viewer, requireUser: async () => viewer };
  customerPage = (await import("@/app/(app)/crm/customers/[id]/page")).default;
  opportunityPage = (await import("@/app/(app)/crm/opportunities/[id]/page")).default;

  const role = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const user = await db.user.create({ data: { email: "admin@simplify.test", name: "管理员", passwordHash: "h", roleId: role.id } });
  viewer = {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    title: null,
    roleKey: role.key,
    roleName: role.name,
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions: ["admin"],
    dataScopes: ALL_DATA_SCOPES,
    superAdmin: true,
    railPins: [],
    railOrder: [],
  };
  customerId = (await db.customer.create({ data: { code: "C-SR1-001", name: "简化验收客户" } })).id;
  opportunityId = (await db.opportunity.create({ data: { name: "简化验收商机", customerId } })).id;
});

describe("#05 CRM 客户 / 商机详情页按应用开关隐藏依赖业务套件的部分", () => {
  it("四个应用都启用：客户页有销售订单、应收账款、运输页签，订单金额与未结应收统计，以及新建销售订单入口", async () => {
    await setSuite(SUITE);
    const html = await renderCustomer();
    for (const tab of ["orders", "receivables", "transport", "contacts", "projects"]) assert.ok(has(html, `tab=${tab}`), tab);
    assert.ok(has(html, "累计订单金额") && has(html, "未结应收"));
    assert.ok(has(html, "/erp/sales/new"));
  });

  it("四个应用都停用：客户页没有销售订单、应收账款、运输页签，没有订单金额、未结应收统计和新建销售订单入口，其余页签照旧", TODO, async () => {
    await setSuite([]);
    const html = await renderCustomer();
    for (const tab of ["orders", "receivables", "transport"]) assert.ok(!has(html, `tab=${tab}`), tab);
    assert.ok(!has(html, "累计订单金额") && !has(html, "未结应收"));
    assert.ok(!has(html, "/erp/sales/new"));
    for (const tab of ["contacts", "opportunities", "followups", "projects"]) assert.ok(has(html, `tab=${tab}`), tab);
    assert.ok(has(html, "进行中商机"));
  });

  it("只停用 ERP：销售订单页签、订单金额统计和新建销售订单入口隐藏，应收账款和运输照常", TODO, async () => {
    await setSuite(["finance", "wms", "tms"]);
    const html = await renderCustomer();
    assert.ok(!has(html, "tab=orders") && !has(html, "累计订单金额") && !has(html, "/erp/sales/new"));
    assert.ok(has(html, "tab=receivables") && has(html, "tab=transport") && has(html, "未结应收"));
  });

  it("停用时直接打开销售订单、应收账款、运输页签的地址，回到概览", TODO, async () => {
    await setSuite([]);
    for (const tab of ["orders", "receivables", "transport"]) {
      const html = await renderCustomer({ tab });
      assert.ok(has(html, "进行中商机"), `${tab} 应显示概览`);
      assert.ok(!has(html, "暂无销售订单") && !has(html, "暂无应收账款"), `${tab} 不应显示停用模块的内容`);
    }
  });

  it("商机页：ERP 启用时显示关联销售订单", async () => {
    await setSuite(SUITE);
    assert.ok(has(await renderOpportunity(), "关联销售订单"));
  });

  it("商机页：ERP 停用时不显示关联销售订单", TODO, async () => {
    await setSuite(["finance", "wms", "tms"]);
    assert.ok(!has(await renderOpportunity(), "关联销售订单"));
  });
});
