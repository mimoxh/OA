import "./setup-db";
import { renderPage } from "../oa-5tasks/render";
import { all, read, sourceFiles, textOf, type El } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import PurchasePage from "@/app/(app)/erp/purchase/[id]/page";
import SalesPage from "@/app/(app)/erp/sales/[id]/page";
import ApprovalPage from "@/app/(app)/oa/approvals/[id]/page";
import OutboundPage from "@/app/(app)/wms/outbound/[id]/page";
import { setCompanyName } from "@/lib/company";
import { db } from "@/lib/db";
import { purchaseSchema, savePurchase, submitPurchase } from "@/lib/erp/purchase-write";
import { actOnApproval } from "@/lib/services/approval";

const PRICE = 8642.25;
const TOTAL = 25926.75;
const SECRET = /8,?642\.25|25,?926\.75|[¥￥]/;
const COMPANY = "上海星辰科技有限公司";
const ids: Record<string, string> = {};

const ROLES: Record<string, string[]> = {
  buyer: ["erp:view", "erp:purchase", "erp:cost_view", "oa:view"],
  blind: ["erp:view", "erp:purchase", "oa:view"],
  boss: ["oa:view"],
  seller: ["erp:view", "erp:sales"],
  keeper: ["wms:view"],
};

before(async () => {
  for (const key of ["erp", "wms"]) await db.appSetting.create({ data: { key, enabled: true } });
  for (const [key, permissions] of Object.entries(ROLES)) {
    const role = await db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2 } });
    ids[key] = (await db.user.create({ data: { email: `${key}@print.test`, name: `成员${key}`, passwordHash: "x", roleId: role.id } })).id;
  }
  const supplier = await db.supplier.create({ data: { code: "S1", name: "华东五金", contact: "黄经理", phone: "021-5555" } });
  const wh = await db.warehouse.create({ data: { code: "WH1", name: "主仓" } });
  const a = await db.product.create({ data: { sku: "P-A", name: "电机", unit: "台", price: 9999, cost: PRICE } });
  const b = await db.product.create({ data: { sku: "P-B", name: "支架", unit: "个", price: 10, cost: 1 } });
  await db.approvalFlow.create({
    data: {
      key: "purchase_order",
      name: "采购订单审批",
      system: true,
      formSchema: "[]",
      steps: JSON.stringify([{ name: "主管审批", approverType: "user", approverId: ids.boss }, { name: "财务审核", approverType: "user", approverId: ids.boss }]),
    },
  });
  // 由看不到成本的采购员发起，审批人 boss 没有「查看成本价」
  const input = purchaseSchema.parse({ supplierId: supplier.id, warehouseId: wh.id, expectedDate: null, remark: "急用", items: [{ productId: a.id, quantity: 3, price: PRICE }] });
  ids.po = await db.$transaction((tx) => savePurchase(tx, ids.blind, input));
  await db.$transaction((tx) => submitPurchase(tx, ids.po, ids.blind));
  ids.approval = (await db.purchaseOrder.findUniqueOrThrow({ where: { id: ids.po } })).approvalInstanceId!;
  const customer = await db.customer.create({ data: { code: "C1", name: "星辰网络" } });
  const so = await db.salesOrder.create({
    data: {
      no: "SO1", customerId: customer.id, createdById: ids.seller, warehouseId: wh.id, totalAmount: 20018, consignee: "钱总", consigneePhone: "139", shippingAddress: "徐汇区 1 号", status: "CONFIRMED",
      items: { create: [{ productId: a.id, quantity: 2, price: 9999 }, { productId: b.id, quantity: 2, price: 10 }] },
    },
  });
  ids.so = so.id;
  const loc = (code: string) => db.location.create({ data: { warehouseId: wh.id, code } });
  const [far, near] = [await loc("B-09"), await loc("A-01")];
  await db.inventory.create({ data: { productId: a.id, warehouseId: wh.id, quantity: 9, locationId: far.id } });
  await db.inventory.create({ data: { productId: b.id, warehouseId: wh.id, quantity: 9, locationId: near.id } });
  ids.out = (await db.outboundOrder.create({ data: { no: "OUT1", warehouseId: wh.id, salesOrderId: so.id, createdById: ids.seller, items: { create: [{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 2 }] } } })).id;
});
after(() => db.$disconnect());

const PAGES = { po: [PurchasePage, "/erp/purchase/x"], so: [SalesPage, "/erp/sales/x"], approval: [ApprovalPage, "/oa/approvals/x"], out: [OutboundPage, "/wms/outbound/x"] } as const;
const page = (who: string, what: keyof typeof PAGES) => renderPage(ids[who], PAGES[what][0] as never, { pathname: PAGES[what][1], params: { id: ids[what] } });
async function sheet(who: string, what: keyof typeof PAGES): Promise<El> {
  const found = all(await page(who, what), (e) => "data-print-sheet" in e.attrs);
  assert.equal(found.length, 1, `${what} 有且只有一份打印内容`);
  return found[0];
}
const cells = (el: El, tag: "th" | "td") => all(el, (e) => e.tag === "tr").map((r) => all(r, (e) => e.tag === tag).map(textOf)).filter((r) => r.length);

describe("采购单", () => {
  it("有「查看成本价」：单价、小计、合计齐全", async () => {
    const s = await sheet("buyer", "po");
    assert.deepEqual(cells(s, "th"), [["序号", "SKU", "产品", "订购数量", "已收数量", "单价", "小计"]]);
    assert.deepEqual(cells(s, "td"), [["1", "P-A", "电机", "3 台", "0", "¥8,642.25", "¥25,926.75"]]);
    const text = textOf(s);
    for (const t of ["采购单", "华东五金", "黄经理", "021-5555", "主仓", "急用", "合计", "¥25,926.75", "采购经办人", "供应商确认"]) assert.ok(text.includes(t), t);
    assert.ok(!text.includes("不含单价"));
  });

  it("没有「查看成本价」：整页都没有金额，打印件注明", async () => {
    const s = await sheet("blind", "po");
    assert.deepEqual(cells(s, "th"), [["序号", "SKU", "产品", "订购数量", "已收数量"]]);
    assert.match(textOf(s), /本打印件不含单价与金额/);
    assert.ok(!SECRET.test(textOf(await page("blind", "po"))));
  });
});

describe("审批单", () => {
  it("含表单、每个节点的处理结果与签字栏；等待中的节点也列出", async () => {
    const s = await sheet("boss", "approval");
    assert.deepEqual(cells(s, "th"), [["节点", "审批人", "结果", "处理时间", "审批意见", "签字"]]);
    assert.deepEqual(cells(s, "td").map((r) => r.slice(0, 3)), [["发起申请", "成员blind", "已提交"], ["主管审批", "成员boss", "待处理"], ["财务审核", "成员boss", "待审批"]]);
    const text = textOf(s);
    for (const t of ["审批单", "采购订单审批", "审批中", "供应商", "华东五金", "申请人", "主管审批", "财务审核"]) assert.ok(text.includes(t), t);
  });

  it("审批人看得到金额；没有「查看成本价」的申请人看不到", async () => {
    assert.ok(textOf(await sheet("boss", "approval")).includes("¥25,926.75"));
    const blind = textOf(await sheet("blind", "approval"));
    assert.ok(!SECRET.test(blind));
    assert.match(blind, /本打印件不含单价与金额/);
    assert.ok(!SECRET.test(textOf(await page("blind", "approval"))));
  });

  it("驳回后显示意见与最终状态，未走到的节点写未执行", async () => {
    const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: ids.approval, status: "PENDING" } });
    await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: ids.boss, action: "REJECT", comment: "超预算" }));
    const s = await sheet("boss", "approval");
    const rows = cells(s, "td");
    assert.deepEqual([rows[1][2], rows[1][4], rows[2][2]], ["驳回", "超预算", "未执行"]);
    assert.ok(textOf(s).includes("已驳回"));
  });
});

describe("销售单与拣货单", () => {
  it("销售单：售价与合计照常，不受「查看成本价」限制", async () => {
    const s = await sheet("seller", "so");
    assert.deepEqual(cells(s, "th"), [["序号", "SKU", "产品", "数量", "已发货", "单价", "小计"]]);
    assert.equal(cells(s, "td").length, 2);
    const text = textOf(s);
    for (const t of ["星辰网络", "钱总", "徐汇区 1 号", "¥20,018.00", "客户签收"]) assert.ok(text.includes(t), t);
  });

  it("拣货单：沿用原来的 8 列，按库位排序，签名栏不变", async () => {
    const s = await sheet("keeper", "out");
    assert.deepEqual(cells(s, "th"), [["序号", "库位", "SKU", "产品", "数量", "单位", "实拣", "签字"]]);
    assert.deepEqual(cells(s, "td"), [["1", "A-01", "P-B", "支架", "2", "个", "", ""], ["2", "B-09", "P-A", "电机", "2", "台", "", ""]]);
    const text = textOf(s);
    for (const t of ["拣货单", "主仓（WH1）", "OUT1", "SO1", "星辰网络", "拣货人", "复核人", "日期"]) assert.ok(text.includes(t), t);
  });
});

describe("共用版式", () => {
  it("设置了公司名称时四种单据都印在抬头，没设置时不留这一行", async () => {
    const cases = [["buyer", "po"], ["boss", "approval"], ["seller", "so"], ["keeper", "out"]] as const;
    const company = async ([who, what]: (typeof cases)[number]) => all(await sheet(who, what), (e) => "data-print-company" in e.attrs).map(textOf);
    for (const c of cases) assert.deepEqual(await company(c), [], c[1]);
    await setCompanyName(db, ids.boss, COMPANY);
    try {
      for (const c of cases) assert.deepEqual(await company(c), [COMPANY], c[1]);
    } finally {
      await setCompanyName(db, ids.boss, "");
    }
  });

  it("表头用 thead，打印件不用断点类名，页面不再自带打印样式", async () => {
    assert.equal(all(await sheet("keeper", "out"), (e) => e.tag === "thead").length, 1);
    const files = sourceFiles("src/components/print");
    assert.ok(files.length > 0);
    // A4 去掉页边距约 688px，md: 不会生效
    for (const f of files) assert.ok(!/["\s](max-)?(sm|md|lg):/.test(read(f)), f);
    for (const f of sourceFiles("src")) assert.ok(f.startsWith("src/components/print/") || !/@media print|@page/.test(read(f)), f);
  });
});

it("合计与金额一致", () => assert.equal(3 * PRICE, TOTAL));
