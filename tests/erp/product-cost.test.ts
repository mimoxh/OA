import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getProductDetail, listProducts, productSchema, writeProduct } from "@/lib/erp/product";

const COST = 7321.5;
const blind = { permissions: ["erp:view", "erp:product"] };
const VIEWERS = { 采购员: { permissions: ["erp:view", "erp:product", "erp:cost_view"] }, 超级管理员: { permissions: ["admin"] } };
const form = (extra: object) => productSchema.parse({ sku: "P1", name: "电机", category: null, unit: "台", spec: null, price: 9999, weight: 1, safetyStock: 0, ...extra });
const costOf = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).cost;
let id = "";
let userId = "";

before(async () => {
  const role = await db.role.create({ data: { key: "staff", name: "成员", permissions: "[]" } });
  userId = (await db.user.create({ data: { email: "a@erp.test", name: "a", passwordHash: "x", roleId: role.id } })).id;
  id = await writeProduct(db, userId, form({ cost: COST }));
});
after(() => db.$disconnect());

describe("产品成本价", () => {
  it("没有「查看成本价」：列表与详情（编辑弹窗的数据来源）都拿不到", async () => {
    const [row] = await listProducts(db, blind, {});
    assert.equal(row.cost, null);
    assert.equal(row.price, 9999);
    const detail = await getProductDetail(db, blind, id);
    assert.equal(detail?.cost, null);
    assert.ok(!JSON.stringify([row, detail]).includes(String(COST)));
  });

  for (const [name, user] of Object.entries(VIEWERS)) {
    it(`${name}照常看到`, async () => {
      assert.equal((await listProducts(db, user, {}))[0].cost, COST);
      assert.equal((await getProductDetail(db, user, id))?.cost, COST);
    });
  }

  it("成本留空保存：保留原成本，其余字段照常更新", async () => {
    for (const cost of [null, undefined]) {
      await writeProduct(db, userId, form({ id, name: "电机 2", cost }));
      assert.equal(await costOf(id), COST);
    }
    assert.equal((await db.product.findUniqueOrThrow({ where: { id } })).name, "电机 2");
  });

  it("填了成本按填写的存，包括 0；新建时留空为 0", async () => {
    await writeProduct(db, userId, form({ id, cost: 0 }));
    assert.equal(await costOf(id), 0);
    await writeProduct(db, userId, form({ id, cost: COST }));
    assert.equal(await costOf(id), COST);
    assert.equal(await costOf(await writeProduct(db, userId, form({ sku: "P2", cost: null }))), 0);
    assert.throws(() => form({ cost: -1 }), /成本不能为负数/);
  });

  it("SKU 重复时拒绝", async () => {
    await assert.rejects(writeProduct(db, userId, form({ cost: 1 })), /已被产品/);
  });
});
