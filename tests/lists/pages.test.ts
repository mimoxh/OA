import "./setup-db";
import { loadCurrentUser, renderPage } from "../oa-5tasks/render";
import { all, textOf } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import CustomersPage from "@/app/(app)/crm/customers/page";
import SalesPage from "@/app/(app)/erp/sales/page";
import InvoicesPage from "@/app/(app)/finance/invoices/page";
import InventoryPage from "@/app/(app)/wms/inventory/page";
import { db } from "@/lib/db";
import { customerList, customerListRows } from "@/lib/lists/customers";
import { loadColumns, saveColumnPrefs } from "@/lib/lists/prefs";
import { listById } from "@/lib/lists/registry";
import { COST, ids, seed } from "./fixture";

const PAGES = { "crm.customers": CustomersPage, "erp.sales": SalesPage, "finance.invoices": InvoicesPage, "wms.inventory": InventoryPage };
type ListId = keyof typeof PAGES;

before(seed);
after(() => db.$disconnect());

const render = (key: string, id: ListId, search: Record<string, string> = {}) => renderPage(ids[key], PAGES[id] as never, { pathname: "/", search });
const dump = (e: unknown) => JSON.stringify(e, (k, v: unknown) => (k === "parent" ? undefined : v));
const heads = async (...a: Parameters<typeof render>) => all(await render(...a), (e) => e.tag === "th").map(textOf).filter(Boolean);

describe("列表页按个人列设置渲染", () => {
  for (const id of Object.keys(PAGES) as ListId[]) {
    it(`${id}：表头、单元格数量与列设置一致`, async () => {
      const def = listById(id)!;
      const user = (await loadCurrentUser(ids.boss))!;
      const extra = def.columns.filter((c) => c.defaultHidden).map((c) => c.id);
      const order = [...extra, ...def.columns.map((c) => c.id).filter((x) => !extra.includes(x))];
      const main = def.columns.find((c) => c.locked)!.id;
      await saveColumnPrefs(db, user, def, { order, hidden: def.columns.map((c) => c.id).filter((x) => !extra.includes(x) && x !== main) });
      const names = [...extra, main].map((x) => def.columns.find((c) => c.id === x)!.name);
      const page = await render("boss", id);
      const ths = all(page, (e) => e.tag === "th").map(textOf).filter((t) => t && t !== "操作");
      assert.deepEqual(ths, names);
      const rows = all(page, (e) => e.tag === "tr").slice(1);
      assert.ok(rows.length > 0);
      for (const r of rows) assert.equal(all(r, (e) => e.tag === "td").length, all(page, (e) => e.tag === "th").length);
      await db.baseView.deleteMany({});
    });
  }

  it("有导出权限才有「导出 CSV」按钮", async () => {
    for (const id of Object.keys(PAGES) as ListId[]) {
      assert.match(textOf(await render("boss", id)), /导出 CSV/);
      const text = textOf(await render("reader", id));
      assert.ok(!text.includes("导出 CSV") && text.includes("列设置"), id);
    }
  });

  it("库存页：没有「查看成本价」时没有成本列，也没有任何金额", async () => {
    assert.ok((await heads("boss", "wms.inventory")).includes("库存金额"));
    assert.ok(textOf(await render("boss", "wms.inventory")).includes("7,321.50"));
    const text = dump(await render("keeper", "wms.inventory"));
    assert.ok(!/成本|金额|¥/.test(text) && !text.includes(String(COST)) && !text.includes("7,321"));
  });

  it("客户页：没显示的可选列不下发到浏览器", async () => {
    const user = (await loadCurrentUser(ids.boss))!;
    const columns = await loadColumns(db, user, customerList, {});
    const rows = await customerList.load(db, user, {});
    assert.ok(!dump(customerListRows(rows, columns)).includes("HYPERLINK"));
    assert.ok(dump(customerListRows(rows, columns.map((c) => ({ ...c, visible: true })))).includes("HYPERLINK"));
  });
});
