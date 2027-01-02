import "./setup-db";
import { loadCurrentUser, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DELETE, PUT } from "@/app/api/lists/[listId]/prefs/route";
import { TABLE_KINDS } from "@/lib/base/core/types";
import { db } from "@/lib/db";
import { LISTS, listById } from "@/lib/lists/registry";
import { loadColumns, saveColumnPrefs } from "@/lib/lists/prefs";
import { ids, seed } from "./fixture";

const customers = listById("crm.customers")!;
const inventory = listById("wms.inventory")!;
type Def = typeof customers;

before(seed);
after(() => db.$disconnect());

const columns = async (key: string, def: Def, filter: Record<string, string> = {}) => loadColumns(db, (await loadCurrentUser(ids[key]))!, def, def.parse(filter));
const shown = async (key: string, def: Def, filter?: Record<string, string>) => (await columns(key, def, filter)).filter((c) => c.visible).map((c) => c.name);
const save = async (key: string, def: Def, raw: unknown) => saveColumnPrefs(db, (await loadCurrentUser(ids[key]))!, def, raw);
const put = async (key: string | null, listId: string, body: unknown) => {
  setSessionUser(key && ids[key]);
  return PUT(new Request("http://oa.test", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ listId }) });
};

describe("默认列", () => {
  it("与改造前的页面一致，库存对有「查看成本价」的人多两列", async () => {
    assert.deepEqual(LISTS.map((l) => l.id), ["crm.customers", "erp.sales", "finance.invoices", "wms.inventory"]);
    assert.deepEqual(await shown("boss", customers), ["编码", "客户名称", "行业", "等级", "状态", "负责人", "电话", "商机", "最近跟进"]);
    assert.deepEqual(await shown("boss", listById("erp.sales")!), ["单号", "客户", "发货仓库", "金额", "状态", "收货人", "创建人", "下单日期"]);
    assert.deepEqual(await shown("boss", listById("finance.invoices")!), ["发票号", "客户", "关联单据", "金额", "已收", "未结", "到期日", "状态"]);
    assert.deepEqual(await shown("boss", listById("finance.invoices")!, { type: "PAYABLE" }), ["发票号", "供应商", "关联单据", "金额", "已付", "未结", "到期日", "状态"]);
    const base = ["SKU", "产品", "仓库", "默认库位", "库存", "预占", "可用", "安全库存", "状态"];
    assert.deepEqual(await shown("boss", inventory), [...base, "成本价", "库存金额"]);
    assert.deepEqual(await shown("keeper", inventory), base);
  });

  it("没有「查看成本价」时，列设置里也没有这两列", async () => {
    assert.ok(!(await columns("keeper", inventory)).some((c) => /成本|金额/.test(c.name)));
  });
});

describe("保存个人列设置", () => {
  it("显隐与顺序保存后读回一致，只影响本人；恢复默认删除该行", async () => {
    const all = (await columns("boss", customers)).map((c) => c.id);
    const order = ["phone", ...all.filter((x) => x !== "phone")];
    assert.equal((await put("boss", customers.id, { order, hidden: all.filter((x) => !["phone", "code", "name", "remark"].includes(x)) })).status, 200);
    assert.deepEqual(await shown("boss", customers), ["电话", "编码", "客户名称", "备注"]);
    assert.equal((await shown("rep", customers)).length, 9);
    const row = await db.baseView.findUniqueOrThrow({ where: { id: `prefs:list:crm.customers:${ids.boss}` } });
    assert.deepEqual([row.tableKind, row.tableRef, row.scope, row.ownerId], ["list", "crm.customers", "prefs", ids.boss]);
    setSessionUser(ids.boss);
    assert.equal((await DELETE(new Request("http://oa.test"), { params: Promise.resolve({ listId: customers.id }) })).status, 200);
    assert.equal(await db.baseView.count({ where: { ownerId: ids.boss } }), 0);
    assert.equal((await shown("boss", customers)).length, 9);
  });

  it("保存之后新增的列：排在默认顺序的前一列后面，显隐按该列默认值", async () => {
    await save("rep", customers, { order: ["phone", "status", "name", "code"], hidden: ["code"] });
    const cols = await columns("rep", customers);
    const names = cols.map((c) => c.id);
    assert.equal(names[names.indexOf("status") + 1], "owner");
    assert.equal(cols.find((c) => c.id === "owner")!.visible, true);
    assert.equal(cols.find((c) => c.id === "remark")!.visible, false);
    assert.equal(cols.find((c) => c.id === "code")!.visible, false);
  });

  it("库里的内容损坏时用默认列", async () => {
    await db.baseView.update({ where: { id: `prefs:list:crm.customers:${ids.rep}` }, data: { config: "{坏" } });
    assert.equal((await shown("rep", customers)).length, 9);
  });

  it("未知列、重复列、隐藏主列、形状不对都是 422；缺权限、未登录、没有这张表", async () => {
    for (const body of [{ order: ["nope"], hidden: [] }, { order: ["code", "code"], hidden: [] }, { order: ["name"], hidden: ["name"] }, { order: "code", hidden: [] }, { order: [], hidden: [1] }, null]) {
      assert.equal((await put("boss", customers.id, body)).status, 422, JSON.stringify(body));
    }
    // 成本列对没有权限的人等同不存在
    assert.equal((await put("keeper", inventory.id, { order: ["sku", "cost"], hidden: [] })).status, 422);
    assert.equal((await put("outsider", customers.id, { order: [], hidden: [] })).status, 403);
    assert.equal((await put(null, customers.id, { order: [], hidden: [] })).status, 401);
    assert.equal((await put("boss", "crm.nope", { order: [], hidden: [] })).status, 404);
  });

  it("同一人并发首次保存：都成功，只留一行", async () => {
    await Promise.all(Array.from({ length: 5 }, () => save("reader", customers, { order: ["name", "code"], hidden: [] })));
    assert.equal(await db.baseView.count({ where: { ownerId: ids.reader } }), 1);
  });

  it("失去再恢复「查看成本价」，成本列的位置与显隐不丢", async () => {
    const all = (await columns("boss", inventory)).map((c) => c.id).filter((x) => x !== "value");
    await save("boss", inventory, { order: ["sku", "value", ...all.slice(1)], hidden: ["cost"] });
    const user = (await loadCurrentUser(ids.boss))!;
    const blind = { ...user, permissions: user.permissions.filter((p) => p !== "erp:cost_view") };
    const before = (await loadColumns(db, blind, inventory, inventory.parse({}))).map((c) => c.id);
    assert.ok(!before.includes("value") && !before.includes("cost"));
    await saveColumnPrefs(db, blind, inventory, { order: before, hidden: ["loc"] });
    const cols = await columns("boss", inventory);
    assert.deepEqual(cols.slice(0, 2).map((c) => [c.id, c.visible]), [["sku", true], ["value", true]]);
    assert.deepEqual(cols.filter((c) => ["cost", "loc"].includes(c.id)).map((c) => c.visible), [false, false]);
  });

  it("不会被当成多维表格", () => {
    assert.ok(!(TABLE_KINDS as readonly string[]).includes("list"));
  });
});
