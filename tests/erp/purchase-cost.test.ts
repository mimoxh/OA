import "./setup-db";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES, type DataScopeMap } from "@/lib/auth/data-scope";
import { purchaseFormOptions } from "@/lib/erp/options";
import { approvalFormFor, canViewApprovalCost, maskPurchaseApprovalForm } from "@/lib/erp/purchase-cost";
import { getPurchaseDetail, getPurchaseForEdit, getSupplierDetail, listPurchases, purchaseOverview, recentProductPurchases, supplierAmounts } from "@/lib/erp/purchase-read";
import { purchaseSchema, savePurchase, submitPurchase } from "@/lib/erp/purchase-write";
import { resolveRefs } from "@/lib/im/refs";
import { resolvePageContext } from "@/lib/ai/studio/page-context";
import { aiContext, runReadAction, viewer } from "./helpers";

// 成本、单价、金额都取不会与数量、单号、日期撞上的数，泄漏时在序列化结果里一搜就到
const COST = 7321.5;
const PRICE = 8642.25;
const QTY = 3;
const TOTAL = 25926.75;
const SECRETS = [COST, PRICE, TOTAL].flatMap((n) => [String(n), n.toLocaleString("zh-CN", { minimumFractionDigits: 2 })]);

const json = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x instanceof Map ? [...x] : x));
function assertNoCost(v: unknown, what: string) {
  const text = json(v);
  for (const s of SECRETS) assert.ok(!text.includes(s), `${what}泄漏了 ${s}：${text}`);
}

const SELF: DataScopeMap = { ...ALL_DATA_SCOPES, erp: "SELF" };
const id = { admin: "", buyer: "", blind: "", boss: "", other: "", supplier: "", warehouse: "", product: "", product2: "", po: "", inst: "" };
/** 有「查看成本价」 */
const buyer = () => viewer(id.buyer, ["erp:view", "erp:purchase", "erp:cost_view", "oa:view"]);
/** 能管理采购单，但没有「查看成本价」 */
const blind = () => viewer(id.blind, ["erp:view", "erp:purchase", "oa:view", "oa:approval_all"]);
const admin = () => viewer(id.admin, ["admin"]);
const finance = () => viewer(id.other, ["erp:view", "finance:view"]);

const input = (items: { productId: string; quantity: number; price?: number | null }[], extra: object = {}) =>
  purchaseSchema.parse({ supplierId: id.supplier, warehouseId: id.warehouse, expectedDate: null, remark: null, items, ...extra });

before(async () => {
  await db.appSetting.create({ data: { key: "erp", enabled: true } });
  const role = await db.role.create({ data: { key: "staff", name: "成员", permissions: "[]" } });
  for (const key of ["admin", "buyer", "blind", "boss", "other"] as const) {
    id[key] = (await db.user.create({ data: { email: `${key}@erp.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  id.supplier = (await db.supplier.create({ data: { code: "SUP1", name: "华东五金" } })).id;
  id.warehouse = (await db.warehouse.create({ data: { code: "WH1", name: "主仓" } })).id;
  id.product = (await db.product.create({ data: { sku: "P1", name: "电机", unit: "台", price: 9999, cost: COST } })).id;
  id.product2 = (await db.product.create({ data: { sku: "P2", name: "支架", unit: "个", price: 9999, cost: COST } })).id;
  await db.approvalFlow.create({
    data: { key: "purchase_order", name: "采购订单审批", system: true, formSchema: "[]", steps: JSON.stringify([{ name: "审核", approverType: "user", approverId: id.boss }]) },
  });
  id.po = await db.$transaction((tx) => savePurchase(tx, id.buyer, input([{ productId: id.product, quantity: QTY, price: PRICE }])));
  await db.$transaction((tx) => submitPurchase(tx, id.po, id.buyer));
  id.inst = (await db.purchaseOrder.findUniqueOrThrow({ where: { id: id.po } })).approvalInstanceId!;
  await db.invoice.create({
    data: { no: "AP1", type: "PAYABLE", supplierId: id.supplier, purchaseOrderId: id.po, amount: TOTAL, status: "UNPAID" },
  });
});

after(() => db.$disconnect());

describe("无「查看成本价」：采购单读路径不返回单价与金额", () => {
  it("详情", async () => {
    const d = (await getPurchaseDetail(db, blind(), id.po))!;
    assert.equal(d.totalAmount, null);
    assert.equal(d.items[0].price, null);
    assert.equal(d.items[0].quantity, QTY);
    assert.equal(d.payables, null);
    assert.equal(d.invoices[0].no, "AP1");
    assertNoCost(d, "采购单详情");
  });

  it("列表", async () => {
    const { orders } = await listPurchases(db, blind(), {});
    assert.equal(orders.length, 1);
    assert.equal(orders[0].totalAmount, null);
    assertNoCost(orders, "采购单列表");
  });

  it("编辑页与新建页的表单数据", async () => {
    assertNoCost(await getPurchaseForEdit(db, blind(), id.po), "编辑页");
    const opts = await purchaseFormOptions(blind());
    assert.equal(opts.products[0].defaultPrice, null);
    assertNoCost(opts, "产品默认单价");
  });

  it("经营概览、供应商、产品最近采购", async () => {
    const o = await purchaseOverview(db, blind(), new Date(0));
    assert.equal(o.spend, null);
    assert.equal(o.recent.length, 1);
    assertNoCost(o, "经营概览");
    const amounts = await supplierAmounts(db, blind());
    assert.deepEqual(amounts, { purchased: null, payable: null });
    assertNoCost(await getSupplierDetail(db, blind(), id.supplier), "供应商详情");
    const recent = await recentProductPurchases(db, blind(), id.product);
    assert.equal(recent.length, 1);
    assertNoCost(recent, "产品最近采购");
  });

  it("IM 单据卡片", async () => {
    const [ref] = await resolveRefs(blind(), [{ type: "purchase", id: id.po }]);
    assert.ok(ref.ok);
    assertNoCost(ref, "IM 单据卡片");
  });

  it("审批表单：去掉金额与明细单价，保留其余内容", async () => {
    const inst = await db.approvalInstance.findUniqueOrThrow({ where: { id: id.inst }, include: { tasks: true } });
    const form = approvalFormFor(blind(), inst, JSON.parse(inst.formData));
    assertNoCost(form, "审批表单");
    assert.equal(form["金额"], undefined);
    assert.equal(form["明细"], "电机 × 3台");
    assert.equal(form["供应商"], "华东五金");
  });

  it("明细里去不干净的金额整项去掉", () => {
    assert.deepEqual(maskPurchaseApprovalForm({ 金额: "¥1.00", 明细: "电机 单价 ¥1.00", 备注: "急" }), { 备注: "急" });
  });

  it("流程被加上「金额」字段后，AI 读审批详情与页面上下文仍不返回金额", async () => {
    const flow = await db.approvalFlow.findFirstOrThrow({ where: { key: "purchase_order" } });
    await db.approvalFlow.update({ where: { id: flow.id }, data: { formSchema: JSON.stringify(["金额", "明细", "供应商"].map((n) => ({ name: n, label: n, type: "text" }))) } });
    try {
      const page = { route: `/oa/approvals/${id.inst}`, entityType: "approval", entityId: id.inst } as const;
      const masked = await runReadAction(blind(), "oa_get_approval_detail", { instanceId: id.inst });
      assert.match(json(masked), /华东五金/);
      assertNoCost(masked, "AI 审批详情");
      const ctx = await resolvePageContext(aiContext(blind()) as never, page);
      assert.match(json(ctx), /华东五金/);
      assertNoCost(ctx, "AI 页面上下文");
      assert.match(json(await runReadAction(buyer(), "oa_get_approval_detail", { instanceId: id.inst })), /25,926\.75/);
    } finally {
      await db.approvalFlow.update({ where: { id: flow.id }, data: { formSchema: "[]" } });
    }
  });
});

describe("有「查看成本价」的成员与超级管理员照常看到", () => {
  for (const [name, who] of [["采购员", buyer], ["超级管理员", admin]] as const) {
    it(name, async () => {
      const d = (await getPurchaseDetail(db, who(), id.po))!;
      assert.equal(d.totalAmount, TOTAL);
      assert.equal(d.items[0].price, PRICE);
      assert.equal(d.payables?.[0].amount, TOTAL);
      assert.equal((await listPurchases(db, who(), {})).orders[0].totalAmount, TOTAL);
      assert.equal((await getPurchaseForEdit(db, who(), id.po))!.items[0].price, PRICE);
      assert.equal((await purchaseFormOptions(who())).products[0].defaultPrice, COST);
      assert.equal((await recentProductPurchases(db, who(), id.product))[0].price, PRICE);
      const s = (await getSupplierDetail(db, who(), id.supplier))!;
      assert.equal(s.purchaseOrders[0].totalAmount, TOTAL);
      assert.equal(s.payables?.[0].amount, TOTAL);
      const amounts = await supplierAmounts(db, who());
      assert.equal(amounts.purchased?.get(id.supplier), TOTAL);
      assert.equal(amounts.payable?.get(id.supplier), TOTAL);
      const [ref] = await resolveRefs(who(), [{ type: "purchase", id: id.po }]);
      assert.match(json(ref), /25,926\.75/);
    });
  }

  it("财务看得到应付发票，看不到采购单价", async () => {
    const d = (await getPurchaseDetail(db, finance(), id.po))!;
    assert.equal(d.payables?.[0].amount, TOTAL);
    assert.equal(d.totalAmount, null);
    assert.equal(d.items[0].price, null);
  });

  it("该审批单的审批人看得到审批金额", async () => {
    const inst = await db.approvalInstance.findUniqueOrThrow({ where: { id: id.inst }, include: { tasks: true } });
    const boss = viewer(id.boss, ["oa:view"]);
    assert.ok(canViewApprovalCost(boss, inst));
    assert.equal(approvalFormFor(boss, inst, JSON.parse(inst.formData))["金额"], "¥25,926.75");
    // 只在审批单上放开：同一个人读采购单仍然没有
    assert.equal((await getPurchaseDetail(db, viewer(id.boss, ["erp:view"]), id.po))!.totalAmount, null);
  });
});

describe("数据范围", () => {
  it("「仅本人」读不到他人的采购单", async () => {
    const u = viewer(id.blind, ["erp:view", "erp:cost_view"], SELF);
    assert.equal(await getPurchaseDetail(db, u, id.po), null);
    assert.equal(await getPurchaseForEdit(db, u, id.po), null);
    assert.equal((await listPurchases(db, u, {})).orders.length, 0);
  });
});

describe("建单与编辑不回退", () => {
  const itemsOf = (poId: string) => db.purchaseOrderItem.findMany({ where: { orderId: poId }, orderBy: { quantity: "asc" }, select: { productId: true, quantity: true, price: true } });

  it("填了单价按填写的存，包括 0", async () => {
    const po = await db.$transaction((tx) => savePurchase(tx, id.buyer, input([{ productId: id.product, quantity: 1, price: 0 }, { productId: id.product2, quantity: 2, price: 12.5 }])));
    assert.deepEqual((await itemsOf(po)).map((i) => i.price), [0, 12.5]);
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po } })).totalAmount, 25);
  });

  it("没给单价：原有行保留已存的单价，新增行用产品成本", async () => {
    const po = await db.$transaction((tx) => savePurchase(tx, id.buyer, input([{ productId: id.product, quantity: 1, price: PRICE }])));
    await db.$transaction((tx) => savePurchase(tx, id.blind, input([{ productId: id.product, quantity: 2, price: null }, { productId: id.product2, quantity: 5 }], { id: po })));
    assert.deepEqual(await itemsOf(po), [
      { productId: id.product, quantity: 2, price: PRICE },
      { productId: id.product2, quantity: 5, price: COST },
    ]);
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: po } })).totalAmount, 2 * PRICE + 5 * COST);
  });

  it("没有「查看成本价」也能建单并提交审批，审批单里仍是完整金额", async () => {
    const po = await db.$transaction((tx) => savePurchase(tx, id.blind, input([{ productId: id.product, quantity: 1, price: null }], { submit: true })));
    const saved = await db.purchaseOrder.findUniqueOrThrow({ where: { id: po } });
    assert.equal(saved.status, "PENDING_APPROVAL");
    const inst = await db.approvalInstance.findUniqueOrThrow({ where: { id: saved.approvalInstanceId! }, include: { tasks: true } });
    assert.match(inst.formData, /7,321\.50/);
    // 申请人本人也没有成本权限，看到的是去掉金额的表单
    assertNoCost(approvalFormFor(viewer(id.blind, ["oa:view"]), inst, JSON.parse(inst.formData)), "申请人看到的审批表单");
  });

  it("审批中的采购单不能编辑；负数单价被拒绝", async () => {
    await assert.rejects(db.$transaction((tx) => savePurchase(tx, id.buyer, input([{ productId: id.product, quantity: 1, price: 1 }], { id: id.po }))), /只有草稿或已驳回/);
    assert.throws(() => input([{ productId: id.product, quantity: 1, price: -1 }]), /单价不能为负数/);
  });
});

it("ERP 页面只经 @/lib/erp/purchase-read 读采购金额", () => {
  const dir = path.resolve(__dirname, "../../src/app/(app)/erp");
  const pages = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith("page.tsx"));
  assert.ok(pages.length > 8);
  const direct = /\bdb\.(purchaseOrder|purchaseOrderItem|invoice)\.|\b(purchaseItems|purchaseOrders): \{/;
  assert.deepEqual(pages.filter((f) => direct.test(readFileSync(path.join(dir, f), "utf8"))), []);
});
