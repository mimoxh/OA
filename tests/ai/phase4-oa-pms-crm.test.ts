// #66 Phase 4：OA 公告（L0 / L3）与审批撤回（L2）、PMS 项目 / 里程碑 / 工时、CRM 联系人与转销售单 / 回款（L3 双层硬锁定）
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { DEFAULT_ACCOUNTS } from "@/lib/services/ledger";
import { startApproval } from "@/lib/services/approval";
import { confirmActionDraft, undoActionDraft } from "@/lib/ai/actions/gateway";
import { setTrustPolicy, TrustPolicyError } from "@/lib/ai/actions/trust";
import { confirmDraft } from "@/lib/ai/drafts";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["oa:view", "oa:announcement", "pms:view", "pms:write", "crm:view", "crm:write", "erp:view", "erp:sales", "finance:view", "finance:payment", "ai:use"] },
    { key: "bob", perms: ["oa:view", "pms:view", "crm:view", "crm:write", "ai:use"], scopes: { crm: "SELF" } },
    { key: "carol", perms: ["oa:view", "pms:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  for (const a of DEFAULT_ACCOUNTS) await db.account.create({ data: a as never });
  ids.flow = (await db.approvalFlow.create({ data: { key: "p4_leave", name: "请假", formSchema: JSON.stringify([{ name: "days", label: "天数", type: "number", required: true }]), steps: JSON.stringify([{ name: "主管", approverType: "user", approverId: ids.admin }]) } })).id;
  ids.inst = (await db.$transaction((tx) => startApproval(tx, { flowKey: "p4_leave", title: "carol 的请假", applicantId: ids.carol, formData: { days: 2 } }))).id;
  ids.project = (await db.project.create({ data: { code: "P4", name: "四期项目", ownerId: ids.alice, status: "ACTIVE", members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.carol, role: "member" }] } } })).id;
  ids.myTask = (await db.task.create({ data: { projectId: ids.project, no: 1, title: "接口联调", assigneeId: ids.alice, reporterId: ids.alice } })).id;
  ids.carolTask = (await db.task.create({ data: { projectId: ids.project, no: 2, title: "测试用例", assigneeId: ids.carol, reporterId: ids.alice } })).id;
  ids.cust = (await db.customer.create({ data: { code: "C-P4", name: "华东电子", status: "PROSPECT", ownerId: ids.alice, address: "上海市浦东新区", contacts: { create: { name: "王总", title: "CEO", phone: "13800000000", isPrimary: true } } } })).id;
  ids.bobCust = (await db.customer.create({ data: { code: "C-P4B", name: "鲍勃客户", ownerId: ids.bob } })).id;
  ids.opp = (await db.opportunity.create({ data: { name: "华东电子二期", customerId: ids.cust, amount: 200000, stage: "NEGOTIATION", probability: 80, ownerId: ids.alice } })).id;
  ids.wh = (await db.warehouse.create({ data: { code: "WH-P4", name: "上海仓" } })).id;
  ids.prod = (await db.product.create({ data: { sku: "SKU-P4", name: "工业网关", price: 1500 } })).id;
  ids.inv = (await db.invoice.create({ data: { no: "AR-P4-001", type: "RECEIVABLE", customerId: ids.cust, amount: 10000 } })).id;
  ids.bobInv = (await db.invoice.create({ data: { no: "AR-P4-002", type: "RECEIVABLE", customerId: ids.bobCust, amount: 500 } })).id;
});

after(() => f.close());

describe("OA 公告与审批撤回", () => {
  it("oa_list_announcements（L0）列出公告与本人已读状态，可读取单条正文", async () => {
    const a = await db.announcement.create({ data: { title: "年会通知", content: "## 时间\n12 月 20 日", category: "活动", authorId: ids.admin } });
    const r = await f.call(await f.ctx("carol"), "oa_list_announcements", { keyword: "年会" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.deepEqual([r.result.count, r.result.items[0].read, r.result.items[0].category], [1, false, "活动"]);
    const one = await f.call(await f.ctx("carol"), "oa_list_announcements", { announcementId: a.id });
    assert.match(one.result.content, /12 月 20 日/);
  });

  it("oa_publish_announcement 永久 L3：无公告管理权限时不可用；未二次确认服务端拒绝；确认后全员可见并通知全员", async () => {
    const carol = await f.call(await f.ctx("carol"), "oa_publish_announcement", { title: "x", content: "y" });
    assert.equal(carol.ok, false);
    const r = await f.call(await f.ctx("alice"), "oa_publish_announcement", { title: "放假安排", content: "元旦放假 3 天", category: "通知", pinned: true });
    assert.equal(r.result.risk, "L3", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.mode, "strong");
    assert.match(card.draft!.action!.warning!, /防止误发全员通知/);
    assert.equal(await db.announcement.count({ where: { title: "放假安排" } }), 0);
    await assert.rejects(confirmDraft(db, r.result.draftId, ids.alice), /二次确认/);
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice, { strong: true })).status, "CONFIRMED");
    const a = await db.announcement.findFirstOrThrow({ where: { title: "放假安排" } });
    assert.equal(a.pinned, true);
    assert.equal(await db.notification.count({ where: { type: "announcement", link: `/oa/announcements/${a.id}` } }), 3, "通知除本人外的全部在职真人成员（不含机器人）");
  });

  it("个人信任策略不能为 L3 公告 / 转单 / 回款开启免确认；撤回审批会影响审批人，也没有开关", async () => {
    for (const n of ["oa_publish_announcement", "crm_convert_opportunity_to_order", "crm_record_payment"]) {
      await assert.rejects(setTrustPolicy(db, ids.alice, { actionName: n, autoApprove: true }), (e: unknown) => e instanceof TrustPolicyError && /L3 高危动作/.test((e as Error).message));
    }
    await assert.rejects(setTrustPolicy(db, ids.carol, { actionName: "oa_withdraw_approval", autoApprove: true }), /总会涉及他人/);
    const r = await f.call(await f.ctx("carol"), "oa_withdraw_approval", { instanceId: ids.inst });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    await confirmDraft(db, r.result.draftId, ids.carol);
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.inst } })).status, "WITHDRAWN");
  });
});

describe("PMS 项目、里程碑与工时", () => {
  it("pms_create_project 判 L2：需要「新建项目」权限；确认后带成员与默认任务类型", async () => {
    const carol = await f.call(await f.ctx("carol"), "pms_create_project", { name: "x" });
    assert.equal(carol.ok, false);
    const r = await f.call(await f.ctx("alice"), "pms_create_project", { name: "数据中台", members: ["carol"], status: "ACTIVE", startDate: "2026-12-01", endDate: "2027-03-31" });
    assert.equal(r.result.risk, "L2", JSON.stringify(r.result));
    await confirmDraft(db, r.result.draftId, ids.alice);
    const p = await db.project.findFirstOrThrow({ where: { name: "数据中台" }, include: { members: true, taskTypes: true } });
    assert.deepEqual(p.members.map((m) => m.role).sort(), ["member", "owner"]);
    assert.ok(p.taskTypes.length > 0);
    const bad = await f.call(await f.ctx("alice"), "pms_create_project", { name: "y", startDate: "2027-01-02", endDate: "2027-01-01" });
    assert.match(bad.result.error, /结束日期不能早于开始日期/);
  });

  it("里程碑只限项目负责人 / 管理员：新建与更新（字段 Diff、状态中文）", async () => {
    const carol = await f.call(await f.ctx("carol"), "pms_create_milestone", { project: "四期项目", name: "x" });
    assert.match(carol.result.error, /负责人或项目管理员/);
    const r = await f.call(await f.ctx("alice"), "pms_create_milestone", { project: "四期项目", name: "Beta 发布", dueDate: "2026-12-31" });
    assert.equal(r.result.risk, "L2");
    await confirmDraft(db, r.result.draftId, ids.alice);
    const u = await f.call(await f.ctx("alice"), "pms_update_milestone", { milestone: "Beta 发布", dueDate: "2027-01-15", status: "DONE" });
    assert.deepEqual((await f.card(u.result.draftId)).draft!.action!.diff!.map((d) => [d.label, d.before, d.after]), [["截止日期", "2026-12-31", "2027-01-15"], ["状态", "进行中", "已达成"]]);
    await confirmDraft(db, u.result.draftId, ids.alice);
    assert.equal((await db.milestone.findFirstOrThrow({ where: { name: "Beta 发布" } })).status, "DONE");
  });

  it("pms_log_work_hours：本人负责的任务 L1 直执 + 撤销删除工时；他人任务 L2；非成员拒绝", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_log_work_hours", { taskId: "P4-1", hours: 2.5, note: "联调登录接口" });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L1");
    const log = await db.timeLog.findUniqueOrThrow({ where: { id: r.result.data.timeLogId } });
    assert.deepEqual([log.hours, log.userId, log.note], [2.5, ids.alice, "联调登录接口"]);
    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(await db.timeLog.count({ where: { id: log.id } }), 0);
    const other = await f.call(await f.ctx("alice"), "pms_log_work_hours", { taskId: ids.carolTask, hours: 1 });
    assert.equal(other.result.risk, "L2");
    const future = await f.call(await f.ctx("alice"), "pms_log_work_hours", { taskId: ids.myTask, hours: 1, date: "2099-01-01" });
    assert.match(future.result.error, /不能晚于今天/);
    const bob = await f.call(await f.ctx("bob"), "pms_log_work_hours", { taskId: ids.myTask, hours: 1 });
    assert.equal(bob.ok, false);
  });
});

describe("CRM 联系人、转销售单与回款", () => {
  it("联系人新建 / 更新判 L2（字段 Diff）；数据范围外的客户不可见", async () => {
    const r = await f.call(await f.ctx("alice"), "crm_create_contact", { customer: "华东电子", name: "李工", title: "CTO", phone: "13900000000" });
    assert.equal(r.result.risk, "L2", JSON.stringify(r.result));
    await confirmDraft(db, r.result.draftId, ids.alice);
    const u = await f.call(await f.ctx("alice"), "crm_update_contact", { contact: "李工", phone: "13911111111", isPrimary: true });
    assert.deepEqual((await f.card(u.result.draftId)).draft!.action!.diff!.map((d) => d.label), ["电话", "主联系人"]);
    await confirmDraft(db, u.result.draftId, ids.alice);
    const contacts = await db.contact.findMany({ where: { customerId: ids.cust }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(contacts.map((c) => [c.name, c.isPrimary]), [["王总", false], ["李工", true]]);
    const bob = await f.call(await f.ctx("bob"), "crm_create_contact", { customer: "华东电子", name: "x" });
    assert.match(bob.result.error, /没有找到你数据范围内的客户/);
  });

  it("crm_convert_opportunity_to_order 永久 L3：需要销售订单权限；强确认后生成草稿订单、商机赢单、客户成交", async () => {
    const bob = await f.call(await f.ctx("bob"), "crm_convert_opportunity_to_order", { opportunity: "华东电子二期", items: [{ product: "工业网关", quantity: 1 }] });
    assert.equal(bob.ok, false, "没有 erp:sales 不提供该动作");
    const r = await f.call(await f.ctx("alice"), "crm_convert_opportunity_to_order", { opportunity: "华东电子二期", items: [{ product: "SKU-P4", quantity: 10 }] });
    assert.equal(r.result.risk, "L3", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.equal(card.draft!.action!.mode, "strong");
    assert.match(JSON.stringify(card.fields), /工业网关（SKU-P4）× 10件 @ ¥1,500 = ¥15,000/);
    assert.equal(await db.salesOrder.count(), 0, "未确认不生成订单");
    await assert.rejects(confirmDraft(db, r.result.draftId, ids.alice, { strong: false }), /二次确认/);
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } });
    await assert.rejects(confirmActionDraft(db, d, ids.alice, {}), /二次确认/, "网关层同样硬校验");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice, { strong: true })).status, "CONFIRMED");
    const so = await db.salesOrder.findFirstOrThrow({ include: { items: true } });
    assert.deepEqual([so.status, so.totalAmount, so.items[0].quantity, so.warehouseId], ["DRAFT", 15000, 10, ids.wh]);
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: ids.opp } })).stage, "WON");
    assert.equal((await db.customer.findUniqueOrThrow({ where: { id: ids.cust } })).status, "CUSTOMER");
  });

  it("转销售单校验：已输单商机、重复产品、多仓库未指定发货仓库均拒绝", async () => {
    const lost = (await db.opportunity.create({ data: { name: "已输单项目", customerId: ids.cust, amount: 1, stage: "LOST", ownerId: ids.alice } })).id;
    const ctx = await f.ctx("alice");
    const r1 = await f.call(ctx, "crm_convert_opportunity_to_order", { opportunity: lost, items: [{ product: "SKU-P4", quantity: 1 }] });
    assert.match(r1.result.error, /已输单/);
    const open = (await db.opportunity.create({ data: { name: "新签单", customerId: ids.cust, amount: 1, stage: "PROPOSAL", ownerId: ids.alice } })).id;
    const r2 = await f.call(ctx, "crm_convert_opportunity_to_order", { opportunity: open, items: [{ product: "SKU-P4", quantity: 1 }, { product: "工业网关", quantity: 2 }] });
    assert.match(r2.result.error, /重复/);
    await db.warehouse.create({ data: { code: "WH-P4B", name: "广州仓" } });
    const r3 = await f.call(ctx, "crm_convert_opportunity_to_order", { opportunity: open, items: [{ product: "SKU-P4", quantity: 1 }] });
    assert.match(r3.result.error, /请指定发货仓库.*上海仓/);
  });

  it("回款登记的权限与数据范围：没有收付款权限时不提供动作；已结清 / 范围外的发票找不到", async () => {
    const bob = await f.call(await f.ctx("bob"), "crm_record_payment", { invoice: "AR-P4-002" });
    assert.equal(bob.ok, false, "bob 没有 finance:payment");
    await db.invoice.create({ data: { no: "AR-P4-PAID", type: "RECEIVABLE", customerId: ids.cust, amount: 100, paidAmount: 100, status: "PAID" } });
    const paid = await f.call(await f.ctx("alice"), "crm_record_payment", { invoice: "AR-P4-PAID" });
    assert.match(paid.result.error, /未结清的应收发票/);
    const none = await f.call(await f.ctx("alice"), "crm_record_payment", {});
    assert.match(none.result.error, /请提供应收发票号/);
  });

  it("crm_record_payment 永久 L3：只限数据范围内的应收发票；金额不超过未结余额；强确认后入账生成凭证；卡片生成后已有新收款则失败", async () => {
    const over = await f.call(await f.ctx("alice"), "crm_record_payment", { invoice: "AR-P4-001", amount: 20000 });
    assert.match(over.result.error, /不能超过未结清余额/);
    const r = await f.call(await f.ctx("alice"), "crm_record_payment", { invoice: "AR-P4-001", amount: 4000, method: "银行转账" });
    assert.equal(r.result.risk, "L3", JSON.stringify(r.result));
    assert.deepEqual((await f.card(r.result.draftId)).draft!.action!.diff!.map((x) => [x.before, x.after]), [["¥0", "¥4,000"], ["未结清", "部分结清"]]);
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice, { strong: true })).status, "CONFIRMED");
    const inv = await db.invoice.findUniqueOrThrow({ where: { id: ids.inv }, include: { payments: true } });
    assert.deepEqual([inv.paidAmount, inv.status, inv.payments.length], [4000, "PARTIAL", 1]);
    assert.equal(await db.journalEntry.count({ where: { sourceType: "payment", sourceId: inv.payments[0].id } }), 1, "自动生成收款凭证");
    const stale = await f.call(await f.ctx("alice"), "crm_record_payment", { invoice: ids.inv });
    await db.invoice.update({ where: { id: ids.inv }, data: { paidAmount: 5000 } });
    const out = await confirmDraft(db, stale.result.draftId, ids.alice, { strong: true });
    assert.equal(out.status, "FAILED");
    assert.match(out.error!, /已有新的收款记录/);
    const unattended = await f.ctx("alice");
    unattended.source = "schedule";
    const sched = await f.call(unattended, "crm_record_payment", { invoice: "AR-P4-002", amount: 100 });
    assert.equal(sched.result.status, "pending_confirmation", "无人值守也只生成待拍板卡");
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: sched.result.draftId } })).executionMode, "strong");
  });
});
