// WF-V2-104：工作流的 OA 写动作不依赖 AI 助手与 ai:use，回执与待办走收件箱。
// 本文件里没有任何 AI 助手与模型服务，除 withAi 外没有人有 ai:use。
import "./setup-db";
import { renderPage, setSessionUser } from "../oa-5tasks/render";
import { textOf, type El } from "../oa-5tasks/support";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import InboxPage from "@/app/(app)/inbox/page";
import { cancelAiDraftAction, confirmAiDraftAction, undoAiActionAction } from "@/app/(app)/messages/ai-actions";
import { runActionCall, undoActionDraft } from "@/lib/ai/actions/gateway";
import { receiptSinkOf } from "@/lib/ai/actions/receipt-sink";
import { AUTO_RUN_LIMITS } from "@/lib/ai/actions/unattended";
import { cancelDraft, confirmDraft } from "@/lib/ai/drafts";
import { loadToolContext } from "@/lib/ai/tools/context";
import { SUPER_ADMIN_ROLE_KEY } from "@/lib/auth/access";
import { db } from "@/lib/db";
import { markAllNotificationsRead } from "@/lib/inbox/service";
import { loadWorkflowReceipts } from "@/lib/inbox/workflow";
import { workflowHref } from "@/lib/workflow/href";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { DRAFT_TIMEOUT_MS } from "@/lib/workflow/server/nodes/oa-write";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { startTrialRun } from "@/lib/workflow/server/runs";
import { action, def, each, end, raw, set, start, str, type RawNode } from "./core/helpers";

const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "pms:view", "oa:view", "oa:announcement", "docs:view", "docs:edit"];
const MIN = 60_000;

async function addUser(id: string, perms: readonly string[], key = `k-${id}`) {
  await db.role.create({ data: { id: `role-${id}`, key, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}
const setPerms = (id: string, perms: readonly string[]) => db.role.update({ where: { id: `role-${id}` }, data: { permissions: JSON.stringify(perms) } });

before(async () => {
  await addUser("boss", ["admin"], SUPER_ADMIN_ROLE_KEY);
  await addUser("editor", EDITOR);
  await addUser("other", EDITOR);
  await db.project.create({ data: { code: "RS", name: "回执项目", ownerId: "editor", status: "ACTIVE", members: { create: [{ userId: "editor", role: "owner" }] } } });
});
beforeEach(async () => {
  await setPerms("editor", EDITOR);
  await db.workflow.deleteMany();
  await db.aiActionDraft.deleteMany();
  await db.task.deleteMany();
  await db.announcement.deleteMany();
  await db.message.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
});

const kv = (args: Record<string, string>) => Object.entries(args).map(([key, value]) => ({ key, value }));
const SECRET = "机密标题";
const L1 = action("w", "pms_create_task", kv({ title: `"${SECRET}"` }));
const L2 = action("w", "pms_create_task", kv({ title: `"${SECRET}"`, project: '"回执项目"' }));
const L3 = action("w", "oa_publish_announcement", kv({ title: `"${SECRET}"`, content: '"正文"' }));
type Definition = ReturnType<typeof def>;
const flow = (w: RawNode) => def([start([]), w, set("ok"), set("no"), end()], ["start>w", "w>ok", "ok>end", "w:rejected>no", "no>end"]);

async function addFlow(definition: Definition) {
  const wf = await db.workflow.create({ data: { name: "周报流程", ownerId: "editor", enabled: true, draftJson: JSON.stringify(definition) } });
  const { dependencies } = await previewWorkflowPublish(db, "editor", wf.id, { baseRevision: 0 });
  const v = await db.workflowVersion.create({ data: { workflowId: wf.id, version: 1, status: "APPROVED", definitionJson: JSON.stringify(definition), contentHash: definitionHash(definition), dependenciesJson: JSON.stringify(dependencies), runAsUserId: "editor", submittedById: "editor" } });
  await db.workflow.update({ where: { id: wf.id }, data: { publishedVersionId: v.id } });
  return { workflowId: wf.id, versionId: v.id, definitionJson: JSON.stringify(definition) };
}
async function inspect(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const w = row.nodeRuns.find((n) => n.nodeId === "w");
  return { id, status: row.status, w, output: JSON.parse(w?.outputJson ?? "null"), error: parseNodeError(w?.error ?? null), at: (...ids: string[]) => ids.map((x) => row.nodeRuns.find((n) => n.nodeId === x)?.status ?? null), why: JSON.stringify(row.nodeRuns.map((n) => [n.nodeId, n.status, n.error])) };
}
async function runFlow(f: Awaited<ReturnType<typeof addFlow>>, triggerKind = "SCHEDULE", input: unknown = {}) {
  const { id } = await createWorkflowRun(db, { ...f, mode: "LIVE", triggerKind, runAsUserId: "editor", startedById: triggerKind === "MANUAL" ? "editor" : null, input });
  return later(id, 0);
}
const run = async (definition: Definition, triggerKind?: string, input?: unknown) => runFlow(await addFlow(definition), triggerKind, input);
async function later(id: string, ms: number) {
  await runWorkflowTick(db, new Date(Date.now() + ms));
  return inspect(id);
}
async function theDraft() {
  const drafts = await db.aiActionDraft.findMany();
  assert.equal(drafts.length, 1);
  return drafts[0];
}
const notices = (userId = "editor") => db.notification.findMany({ where: { userId, type: "workflow" }, orderBy: { createdAt: "asc" } });
async function as<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  setSessionUser(userId);
  try {
    return await fn();
  } finally {
    setSessionUser(null);
  }
}

describe("没有 ai:use、也没有任何 AI 助手", () => {
  it("L1 自动执行，留下工作流回执，不新建助手私聊；本人可以撤销", async () => {
    const r = await run(flow(L1));
    assert.deepEqual([r.status, r.output?.status, r.at("ok", "no"), await db.task.count()], ["SUCCEEDED", "executed", ["SUCCEEDED", "SKIPPED"], 1], r.why);
    const draft = await theDraft();
    assert.deepEqual([draft.userId, draft.source, draft.executionMode, draft.workflowNodeRunId], ["editor", "workflow", "direct", r.w!.id]);
    assert.deepEqual([draft.conversationId, draft.botUserId, draft.messageId, draft.agentId], [null, null, null, null]);
    assert.equal(await db.user.count({ where: { isBot: true } }), 0);
    const [notice, ...rest] = await notices();
    assert.deepEqual([rest.length, notice.link], [0, "/inbox?filter=workflow"]);
    assert.match(notice.title, /^工作流「周报流程」/);

    const undone = await as("editor", () => undoAiActionAction({ draftId: draft.id }));
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.equal((await theDraft()).status, "UNDONE");
    assert.equal(await db.task.count(), 0);
  });

  it("手动运行的 L1 直接执行；协同类动作同样留下回执", async () => {
    assert.equal((await run(flow(L1), "MANUAL")).output?.status, "executed");
    await db.aiActionDraft.deleteMany();
    await db.notification.deleteMany();
    const space = await db.space.create({ data: { name: "我的", ownerId: "editor", createdById: "editor", visibility: "PRIVATE" } });
    const doc = await db.document.create({ data: { spaceId: space.id, title: "笔记", content: '{"type":"doc","content":[]}', createdById: "editor" } });
    const r = await run(flow(action("w", "docs_patch_content", kv({ documentId: `"${doc.id}"`, mode: '"append"', content: '"新增一段"' }))));
    assert.equal(r.output?.status, "executed", r.why);
    assert.equal((await theDraft()).messageId, null);
    assert.equal((await notices()).length, 1);
  });

  for (const [risk, node, count] of [["L2", L2, () => db.task.count()], ["L3", L3, () => db.announcement.count()]] as const) {
    it(`${risk} 进入待我处理，本人确认后立即唤醒并继续`, async () => {
      const r = await run(flow(node));
      const draft = await theDraft();
      assert.deepEqual([r.status, r.w?.waitKind, r.w?.waitRefId, draft.riskLevel, draft.status, draft.conversationId, await count()], ["WAITING", "ai_draft", draft.id, risk, "PENDING", null, 0], r.why);
      const [notice, ...rest] = await notices();
      assert.deepEqual([rest.length, notice.link, notice.read], [0, "/inbox?filter=todo", false]);
      assert.equal((await later(r.id, 2 * MIN)).status, "WAITING");
      assert.equal((await notices()).length, 1, "轮询不重复提醒");

      if (risk === "L3") {
        const weak = await as("editor", () => confirmAiDraftAction({ draftId: draft.id }));
        assert.match(weak.ok ? "" : weak.error, /二次确认/);
      }
      const ok = await as("editor", () => confirmAiDraftAction({ draftId: draft.id, strong: true }));
      assert.equal(ok.ok, true, JSON.stringify(ok));
      const done = await later(r.id, 0);
      assert.deepEqual([done.status, done.output?.status, done.at("ok", "no"), await count()], ["SUCCEEDED", "executed", ["SUCCEEDED", "SKIPPED"], 1], done.why);
    });
  }

  it("取消后立即唤醒，走「未通过」", async () => {
    const r = await run(flow(L2));
    const { id } = await theDraft();
    assert.equal((await as("editor", () => cancelAiDraftAction({ draftId: id }))).ok, true);
    const done = await later(r.id, 0);
    assert.deepEqual([done.status, done.output?.reason, done.at("ok", "no"), await db.task.count()], ["SUCCEEDED", "cancelled", ["SKIPPED", "SUCCEEDED"], 0], done.why);
  });

  it("满 7 天没有处理按取消继续，之后不能再确认", async () => {
    const r = await run(flow(L2));
    assert.equal((await later(r.id, DRAFT_TIMEOUT_MS - 5 * MIN)).status, "WAITING");
    const done = await later(r.id, DRAFT_TIMEOUT_MS + MIN);
    assert.deepEqual([done.status, done.output?.reason, done.at("ok", "no")], ["SUCCEEDED", "timeout", ["SKIPPED", "SUCCEEDED"]], done.why);
    await assert.rejects(confirmDraft(db, (await theDraft()).id, "editor", { strong: true }), /已处理/);
  });

  it("试运行只模拟，不留草稿与通知", async () => {
    const f = await addFlow(flow(L3));
    const { id } = await startTrialRun(db, "editor", f.workflowId, { input: {}, baseRevision: 0, step: false });
    const t = await later(id, 0);
    assert.deepEqual([t.status, t.output?.simulated, await db.aiActionDraft.count(), await db.notification.count()], ["SUCCEEDED", true, 0, 0], t.why);
  });
});

describe("待办只属于本人", () => {
  it("他人与超级管理员不能确认、取消或撤销", async () => {
    const r = await run(flow(L2));
    const { id } = await theDraft();
    for (const who of ["other", "boss"]) {
      for (const act of [() => confirmAiDraftAction({ draftId: id, strong: true }), () => cancelAiDraftAction({ draftId: id })]) {
        const denied = await as(who, act);
        assert.match(denied.ok ? "" : denied.error, /本人/, who);
      }
    }
    assert.deepEqual([(await theDraft()).status, (await later(r.id, 0)).status, await db.task.count()], ["PENDING", "WAITING", 0]);

    await db.aiActionDraft.deleteMany();
    await run(flow(L1));
    const receipt = await theDraft();
    for (const who of ["other", "boss"]) {
      const denied = await as(who, () => undoAiActionAction({ draftId: receipt.id }));
      assert.match(denied.ok ? "" : denied.error, /本人/, who);
    }
    assert.equal((await theDraft()).status, "CONFIRMED");
  });

  it("同时确认两次只执行一次；确认与取消同时到只有一个生效", async () => {
    const r = await run(flow(L2));
    const { id } = await theDraft();
    const twice = await Promise.allSettled([confirmDraft(db, id, "editor"), confirmDraft(db, id, "editor")]);
    assert.deepEqual(twice.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(await db.task.count(), 1);
    assert.equal((await later(r.id, 0)).status, "SUCCEEDED");

    await db.aiActionDraft.deleteMany();
    await db.task.deleteMany();
    await run(flow(L2));
    const next = await theDraft();
    const mixed = await Promise.allSettled([cancelDraft(db, next.id, "editor"), confirmDraft(db, next.id, "editor")]);
    assert.equal(mixed.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(await db.task.count(), (await theDraft()).status === "CONFIRMED" ? 1 : 0);
  });

  it("确认时已失去权限：不写入、待办保留，恢复权限后可以再确认", async () => {
    const r = await run(flow(L3));
    const { id } = await theDraft();
    await setPerms("editor", EDITOR.filter((p) => p !== "oa:announcement"));
    assert.equal((await confirmDraft(db, id, "editor", { strong: true })).status, "FAILED");
    assert.deepEqual([(await later(r.id, 2 * MIN)).status, await db.announcement.count()], ["WAITING", 0]);
    await setPerms("editor", EDITOR);
    assert.equal((await confirmDraft(db, id, "editor", { strong: true })).status, "CONFIRMED");
    assert.equal((await later(r.id, 5 * MIN)).status, "SUCCEEDED");
  });
});

describe("撤销时限、限频与熔断", () => {
  it("超过 10 分钟不能撤销", async () => {
    await run(flow(L1));
    const { id } = await theDraft();
    await assert.rejects(undoActionDraft(db, id, "editor", new Date(Date.now() + 11 * MIN)), /10 分钟/);
    assert.equal(await db.task.count(), 1);
  });

  it("一分钟内超过上限转为待办；同一次运行只提醒一次回执", async () => {
    const max = AUTO_RUN_LIMITS.workflowPerMinute;
    const d = def([start([{ key: "rows", type: { type: "array", items: str } }]), each("l", "nodes.start.rows"), { ...L1, parentId: "l" }, end()], ["start>l", "l>end"]);
    const r = await run(d, "SCHEDULE", { rows: Array.from({ length: max + 1 }, (_, i) => String(i)) });
    assert.equal(r.status, "WAITING", r.why);
    assert.equal(await db.task.count(), max);
    const held = await db.aiActionDraft.findFirstOrThrow({ where: { status: "PENDING" } });
    assert.match(held.diffJson!, /每分钟最多自动执行/);
    assert.deepEqual((await notices()).map((n) => n.link).sort(), ["/inbox?filter=todo", "/inbox?filter=workflow"]);
  });

  it("多次撤销后熔断：之后的 L1 转为待办，并通知流程负责人", async () => {
    const f = await addFlow(flow(L1));
    for (let i = 0; i < 3; i++) {
      await runFlow(f);
      const d = await db.aiActionDraft.findFirstOrThrow({ where: { status: "CONFIRMED" } });
      await undoActionDraft(db, d.id, "editor");
    }
    assert.equal((await notices()).filter((n) => /已暂停自动执行/.test(n.title)).length, 1);
    assert.equal((await runFlow(f)).status, "WAITING");
    assert.match((await db.aiActionDraft.findFirstOrThrow({ where: { status: "PENDING" } })).diffJson!, /已暂停自动执行/);
    assert.equal(await db.task.count(), 0);
  });
});

describe("发布检查与通道选择", () => {
  it("没有助手也能发布；提交人没有动作权限或应用已停用时拒绝", async () => {
    await addFlow(flow(L3));
    await setPerms("editor", EDITOR.filter((p) => p !== "oa:announcement"));
    await assert.rejects(addFlow(flow(L3)), /权限/);
    await setPerms("editor", EDITOR);
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: false }, update: { enabled: false } });
    try {
      await assert.rejects(addFlow(flow(L1)), /停用/);
    } finally {
      await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
    }
    await assert.rejects(addFlow(flow(raw("w", "action", { actionKey: "pms_create_task", args: [] }))), /title/);
  });

  it("既不在聊天里、也不是工作流时，仍然不能写", async () => {
    const ctx = (await loadToolContext(db, "editor"))!;
    assert.equal(receiptSinkOf(ctx), null);
    assert.equal(receiptSinkOf({ ...ctx, source: "schedule" }), null);
    await assert.rejects(runActionCall({ ...ctx, source: "mcp" }, "pms_create_task", { title: "x" }), /只能在聊天中/);
    assert.equal(await db.aiActionDraft.count(), 0);
  });
});

describe("收件箱", () => {
  async function page(userId: string, filter?: string) {
    const root = await renderPage(userId, InboxPage, { pathname: "/inbox", search: filter ? { filter } : {} });
    const has = (el: El, attr: string): boolean => attr in el.attrs || el.children.some((c) => typeof c !== "string" && has(c, attr));
    return { text: textOf(root), has: (attr: string) => has(root, attr) };
  }

  it("通知不带业务内容，只写流程与动作名称", async () => {
    await run(flow(L1));
    await run(flow(L2));
    const rows = await db.notification.findMany();
    assert.equal(rows.length, 2);
    for (const n of rows) assert.ok(!`${n.title}${n.body}`.includes(SECRET), n.title);
    const cards = await db.message.findMany({ select: { content: true, text: true } });
    for (const m of cards) assert.ok(!`${m.content}${m.text}`.includes(SECRET));
  });

  it("待我处理：本人看到可操作的卡片，他人与超级管理员看不到", async () => {
    await run(flow(L3));
    const mine = await page("editor", "todo");
    assert.ok(mine.has("data-ai-action"), mine.text);
    for (const part of [SECRET, "周报流程"]) assert.ok(mine.text.includes(part), part);
    for (const attr of ["data-ai-confirm", "data-ai-cancel", "data-ai-strong-ack"]) assert.ok(mine.has(attr), attr);
    for (const who of ["other", "boss"]) {
      const theirs = await page(who, "todo");
      assert.ok(!theirs.has("data-ai-action") && !theirs.text.includes(SECRET), who);
      assert.match(theirs.text, /没有待你处理的事项/);
    }
  });

  it("页签常驻，已执行与工作流通知里都能撤销；处理完的不留在待办", async () => {
    await run(flow(L1));
    const all = await page("editor");
    for (const tab of ["待我处理", "未读通知", "全部通知", "已执行"]) assert.ok(all.text.includes(tab), tab);
    assert.ok((await page("editor", "done")).has("data-activity-undo"));
    const notes = await page("editor", "workflow");
    assert.ok(notes.text.includes("工作流通知"), "旧通知链到的页签仍能打开");
    assert.ok(notes.has("data-ai-undo"));
    assert.ok(notes.has("data-inbox-row"));
    assert.ok(!(await page("editor", "todo")).has("data-ai-action"));
    assert.ok(!(await page("boss", "workflow")).text.includes(SECRET));
  });

  it("还能撤销的回执全部列出，其余只留最近几条", async () => {
    const receipt = (i: number, undoable: boolean) => ({ kind: "pms_create_task", actionName: "pms_create_task", payload: "{}", diffJson: JSON.stringify({ title: `回执${i}` }), result: "{}", userId: "editor", source: "workflow", riskLevel: "L1", executionMode: "direct", status: "CONFIRMED", undoJson: undoable ? "{}" : null, decidedAt: new Date(Date.now() - i * 1000) });
    await db.aiActionDraft.createMany({ data: Array.from({ length: 60 }, (_, i) => receipt(i, i >= 20)) });
    const items = await loadWorkflowReceipts(db, "editor");
    assert.equal(items.filter((x) => x.card.draft!.action!.undoUntil).length, 40);
    assert.equal(items.length, 46);
    assert.deepEqual(items.map((x) => x.at), items.map((x) => x.at).sort().reverse());
    assert.equal((await loadWorkflowReceipts(db, "editor", new Date(Date.now() + 11 * MIN))).length, 6);
  });

  it("旧类型的流程通知也归入工作流通知，全部已读时一并处理，不影响其他通知", async () => {
    const row = (type: string, link: string | null, title: string) => db.notification.create({ data: { userId: "editor", type, link, title } });
    await row("system", "/studio/workflows", "流程运行失败");
    await row("system", workflowHref("w1", "r1"), "新地址的运行失败");
    await row("workflow", "/inbox?filter=workflow", "流程回执");
    await row("system", null, "别的系统通知");
    const text = (await page("editor", "workflow")).text;
    assert.ok(text.includes("流程运行失败") && text.includes("新地址的运行失败") && text.includes("流程回执") && !text.includes("别的系统通知"));
    assert.equal((await markAllNotificationsRead(db, "editor", "workflow")).ids.length, 3);
    assert.deepEqual((await db.notification.findMany({ where: { read: false } })).map((n) => n.title), ["别的系统通知"]);
  });
});
