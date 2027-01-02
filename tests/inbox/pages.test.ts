// 收件箱、AI 权限页与旧 /studio 地址：用真实页面渲染，登录态、权限与查询都走真实代码。
import "./setup-db";
import { drainAfterTasks, renderNode, renderPage, setSessionUser } from "../oa-5tasks/render";
import { byAttr, textOf } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import InboxPage from "@/app/(app)/inbox/page";
import AiSettingsPage from "@/app/(app)/settings/ai/page";
import { applyInspectionTemplateAction } from "@/app/(app)/settings/ai/proactive-actions";
import { resetTrustPoliciesAction, setTrustPolicyAction } from "@/app/(app)/settings/ai/trust-actions";
import LegacyStudioPage from "@/app/(app)/studio/page";
import { GET as inboxSummary } from "@/app/api/inbox/summary/route";
import { MobileTabBar } from "@/components/mobile/mobile-tab-bar";
import { TRUST_SCOPES } from "@/lib/ai/actions/trust-shared";
import { INSPECTION_TEMPLATES } from "@/lib/ai/studio/center-shared";
import { studioRedirect } from "@/lib/ai/studio/legacy-route";
import { db } from "@/lib/db";
import { startApproval } from "@/lib/services/approval";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let f: Fixture;
let approvalId: string;
const PERMS = ["oa:view", "ai:use", "crm:view", "crm:write", "pms:view", "docs:view", "docs:edit", "workflow:view", "workflow:edit"];

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: PERMS },
    { key: "bob", perms: ["oa:view"] },
    { key: "ops", perms: ["settings:ai"] },
  ]);
  await db.approvalFlow.create({
    data: {
      key: "pages_flow",
      name: "费用报销",
      formSchema: JSON.stringify([{ name: "amount", label: "金额", type: "number" }]),
      steps: JSON.stringify([{ name: "直属主管审批", approverType: "user", approverId: f.ids.alice }]),
    },
  });
  approvalId = (await db.$transaction((tx) => startApproval(tx, { flowKey: "pages_flow", title: "杭州客户拜访", applicantId: f.ids.bob, formData: { amount: 1280 } }))).id;
});
after(async () => {
  setSessionUser(null);
  await drainAfterTasks();
  await f.close();
});

const inbox = (who: string, search: Record<string, string>) => renderPage(f.ids[who], InboxPage, { pathname: "/inbox", search });
const trustPage = (who: string) => renderPage(f.ids[who], AiSettingsPage, { pathname: "/settings/ai", search: { tab: "trust" } });
const redirectOf = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch (e) {
    const [kind, , to, status] = String((e as { digest?: string }).digest).split(";");
    assert.equal(kind, "NEXT_REDIRECT");
    return { to, status };
  }
  throw new Error("没有跳转");
};

describe("待我处理", () => {
  it("审批单列出内容，可以直接同意或驳回；别人看不到", async () => {
    const root = await inbox("alice", { filter: "todo" });
    assert.equal(byAttr(root, "data-pending-approval").length, 1);
    for (const attr of ["data-pending-approve", "data-pending-reject"]) assert.equal(byAttr(root, attr).length, 1, attr);
    const text = textOf(root);
    for (const part of ["杭州客户拜访", "bob", "直属主管审批", "金额", "1280"]) assert.ok(text.includes(part), part);
    assert.match(textOf(await inbox("bob", { filter: "todo" })), /没有待你处理的事项/);
  });

  it("AI 的建议并进审批单，不单独列出", async () => {
    await f.call(await f.ctx("alice"), "oa_decide_approval", { instanceId: approvalId, decision: "approve", comment: "标准以内" });
    const root = await inbox("alice", { filter: "todo" });
    assert.equal(byAttr(root, "data-pending-item").length, 1);
    assert.match(textOf(byAttr(root, "data-pending-suggestion")[0]), /建议同意：标准以内/);
  });

  it("按来源筛选；旧地址里的具体来源归在 AI 助手下", async () => {
    await f.call(await f.ctx("alice"), "crm_upsert_customer", { name: "新客户" });
    const pressed = (root: Awaited<ReturnType<typeof inbox>>) => byAttr(root, "data-pending-source").filter((e) => e.attrs["aria-pressed"] === "true").map((e) => e.attrs["data-pending-source"]);
    const all = await inbox("alice", { filter: "todo" });
    assert.deepEqual([byAttr(all, "data-pending-item").length, pressed(all)], [2, ["all"]]);
    const approvals = await inbox("alice", { filter: "todo", source: "approval" });
    assert.deepEqual([byAttr(approvals, "data-pending-item").length, pressed(approvals)], [1, ["approval"]]);
    const im = await inbox("alice", { filter: "todo", source: "im", module: "crm" });
    assert.deepEqual([byAttr(im, "data-pending-item").length, pressed(im)], [1, ["assistant"]]);
  });

  it("已执行：列出执行记录，时限内可以撤销", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_create_task", { title: "整理投标材料" });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    const root = await inbox("alice", { filter: "done" });
    assert.equal(byAttr(root, "data-activity-undo").length, 1);
    assert.ok(textOf(root).includes("整理投标材料"));
  });

  it("角标接口与手机「工作」标签用同一个数；未登录返回 401", async () => {
    setSessionUser(f.ids.alice);
    const body = await (await inboxSummary()).json();
    assert.equal(body.pending, 2);
    assert.equal(body.total, body.pending + body.otherUnread);
    const bar = renderNode(createElement(MobileTabBar, { imUnread: 0, inboxCount: body.total }), "/work");
    assert.ok(textOf(bar).includes(String(body.total)));
    setSessionUser(null);
    assert.equal((await inboxSummary()).status, 401);
  });
});

describe("权限与免确认", () => {
  it("三层规则与判断依据都在，只给仍然有效的动作开关", async () => {
    await db.aiTrustPolicy.create({ data: { userId: f.ids.alice, actionName: "pms_update_task", autoApprove: true } });
    const root = await trustPage("alice");
    assert.deepEqual(byAttr(root, "data-trust-layer").map((e) => e.attrs["data-trust-layer"]), ["red", "others", "own"]);
    assert.match(textOf(byAttr(root, "data-trust-layer")[0]), /处理待我审批/);
    assert.match(textOf(byAttr(root, "data-trust-why")[0]), /为什么需要确认/);
    const names = byAttr(root, "data-trust-action").map((e) => e.attrs["data-trust-action"]);
    assert.ok(names.includes("im_send_message") && names.includes("crm_create_followup"));
    for (const n of names) assert.ok(n in TRUST_SCOPES, n);
    assert.match(textOf(byAttr(root, "data-trust-retired")[0]), /1\s*项不再使用/);
  });

  it("没有 ai:use 时不能打开，也看不到这个页签", async () => {
    assert.match((await redirectOf(() => trustPage("ops"))).to, /^\/forbidden/);
    const root = await renderPage(f.ids.ops, AiSettingsPage, { pathname: "/settings/ai", search: { tab: "providers" } });
    assert.ok(!textOf(root).includes("权限与免确认"));
  });

  it("开关只作用于本人，红线与没有开关的动作由服务端拒绝", async () => {
    setSessionUser(f.ids.alice);
    const on = await setTrustPolicyAction({ actionName: "crm_create_followup", autoApprove: true });
    assert.ok(on.ok && on.data.autoApprove);
    for (const actionName of ["oa_decide_approval", "pms_update_task"]) assert.equal((await setTrustPolicyAction({ actionName, autoApprove: true })).ok, false, actionName);
    setSessionUser(f.ids.bob);
    assert.equal((await setTrustPolicyAction({ actionName: "crm_create_followup", autoApprove: true })).ok, false);
    setSessionUser(f.ids.alice);
    const reset = await resetTrustPoliciesAction();
    assert.ok(reset.ok);
    assert.equal(await db.aiTrustPolicy.count({ where: { autoApprove: true } }), 0);
  });
});

describe("巡检模板", () => {
  it("四个模板都能添加成本人的定时任务，只发到本人私聊", async () => {
    setSessionUser(f.ids.alice);
    for (const t of INSPECTION_TEMPLATES) {
      const r = await applyInspectionTemplateAction(f.agentId, t.key);
      assert.ok(r.ok, r.ok ? "" : r.error);
    }
    const tasks = await db.aiAgentProactiveTask.findMany({ where: { ownerId: f.ids.alice } });
    assert.deepEqual(tasks.map((t) => t.name).sort(), INSPECTION_TEMPLATES.map((t) => t.name).sort());
    assert.ok(tasks.every((t) => t.targetKind === "SELF" && t.mode === "PROMPT" && t.enabled));
    assert.equal((await applyInspectionTemplateAction(f.agentId, "nope")).ok, false);
    setSessionUser(f.ids.bob);
    assert.equal((await applyInspectionTemplateAction(f.agentId, "overdue_tasks")).ok, false);
  });
});

describe("旧 /studio 地址", () => {
  it("逐条跳到新页面，筛选参数保留", () => {
    const cases: [Record<string, string>, string][] = [
      [{}, "/inbox?filter=todo"],
      [{ tab: "inbox" }, "/inbox?filter=todo"],
      [{ tab: "乱写" }, "/inbox?filter=todo"],
      [{ source: "schedule" }, "/inbox?filter=todo&source=schedule"],
      [{ tab: "inbox", source: "mcp", module: "crm", status: "x" }, "/inbox?filter=todo&source=mcp&module=crm"],
      [{ tab: "activity", source: "im", status: "undone" }, "/inbox?filter=done&source=im&status=undone"],
      [{ tab: "trust" }, "/settings/ai?tab=trust"],
      [{ tab: "agents" }, "/settings/bots?kind=ai"],
    ];
    for (const [query, to] of cases) assert.equal(studioRedirect(query), to);
  });

  it("没有 ai:use 也能跳转，用临时跳转", async () => {
    setSessionUser(f.ids.bob);
    const props = { params: Promise.resolve({}), searchParams: Promise.resolve({ tab: "activity" }) } as unknown as Parameters<typeof LegacyStudioPage>[0];
    assert.deepEqual(await redirectOf(() => LegacyStudioPage(props)), { to: "/inbox?filter=done", status: "307" });
  });
});
