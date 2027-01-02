import "./setup-db";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { listStock, stockValue } from "@/lib/wms/stock-read";

const COST = 7321.5;
const QTY = 3;
const VALUE = 21964.5;
const blind = { permissions: ["wms:view", "wms:write", "wms:manage"] };
let warehouseId = "";

before(async () => {
  warehouseId = (await db.warehouse.create({ data: { code: "WH1", name: "主仓" } })).id;
  const other = await db.warehouse.create({ data: { code: "WH2", name: "备仓" } });
  const product = await db.product.create({ data: { sku: "P1", name: "电机", unit: "台", price: 9999, cost: COST } });
  await db.inventory.create({ data: { productId: product.id, warehouseId, quantity: QTY } });
  await db.inventory.create({ data: { productId: product.id, warehouseId: other.id, quantity: 1 } });
});
after(() => db.$disconnect());

describe("库存金额", () => {
  it("没有「查看成本价」：拿不到成本与金额，数量照常", async () => {
    const rows = await listStock(db, blind, { warehouseId });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].quantity, QTY);
    assert.equal(rows[0].value, null);
    assert.equal(stockValue(blind, rows), null);
    assert.ok(![COST, VALUE].some((n) => JSON.stringify(rows).includes(String(n))));
    assert.ok(!("cost" in rows[0].product));
  });

  for (const [name, permissions] of [["有权限的成员", ["wms:view", "erp:cost_view"]], ["超级管理员", ["admin"]]] as const) {
    it(`${name}照常看到`, async () => {
      const user = { permissions };
      const rows = await listStock(db, user, { warehouseId });
      assert.equal(rows[0].value, VALUE);
      assert.equal(stockValue(user, await listStock(db, user)), VALUE + COST);
      // 空仓库显示 0，不是没有权限
      assert.equal(stockValue(user, []), 0);
    });
  }

  it("仓储页面不直接读成本价", () => {
    const dir = path.resolve(__dirname, "../../src/app/(app)/wms");
    const pages = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith("page.tsx"));
    assert.ok(pages.length > 6);
    assert.deepEqual(pages.filter((f) => /\bcost\b/.test(readFileSync(path.join(dir, f), "utf8"))), []);
  });
});
