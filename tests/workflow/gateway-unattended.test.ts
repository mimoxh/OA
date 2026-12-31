/* eslint-disable @typescript-eslint/no-explicit-any -- 断言动作返回的任意 JSON */
// PRJ001-31 B1：无人值守（定时 / 事件触发）的工作流经网关写业务数据的规则。
// 标了 unattendedL1 的 L1 自动执行且可撤销；L2 / L3、信息不全、超过频控、熔断后一律只生成待拍板卡。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { AI_ACTION_DEFS, aiActionMeta, type AiActionMeta, type AiActionName } from "@/lib/ai/actions/catalog";
import { markdownJson } from "@/lib/ai/actions/domains/docs";
import { runActionCall, undoActionDraft } from "@/lib/ai/actions/gateway";
import { actionDef } from "@/lib/ai/actions/registry";
import { activeTrustRule, setTrustPolicy } from "@/lib/ai/actions/trust";
import type { WriteActionDef } from "@/lib/ai/actions/types";
import { confirmDraft } from "@/lib/ai/drafts";
import { ToolDenied, type AiToolContext } from "@/lib/ai/tools/context";
import { db } from "@/lib/db";
import { extractText } from "@/lib/docs/content";
import { createPersonalSpace } from "@/lib/docs/personal";
import { createGroup } from "@/lib/im/service";
import { UNATTENDED_RULES } from "@/lib/workflow/publish-shared";
import { setWorkflowEnabled } from "@/lib/workflow/server/definitions";
import { summarizeVersionSideEffects } from "@/lib/workflow/server/publish";

type Run = NonNullable<AiToolContext["workflowRun"]>;
type Args = Record<string, unknown>;

let f: Fixture;
const ids: Record<string, string> = {};
let seq = 0;

before(async () => {
  const perms = ["pms:view", "docs:view", "docs:edit", "oa:view", "crm:view", "crm:write", "ai:use"];
  f = await setupGateway([
    { key: "alice", perms, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "bob", perms, scopes: { pms: "SELF", crm: "SELF", oa: "SELF" } },
    { key: "owner", perms: ["workflow:view", "workflow:edit", "workflow:publish"] },
  ]);
  Object.assign(ids, f.ids);
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  ids.space = await createPersonalSpace(db, ids.alice);
  ids.team = (await db.space.create({ data: { name: "团队空间", visibility: "PUBLIC", createdById: ids.admin } })).id;
  ids.teamDoc = (await db.document.create({ data: { spaceId: ids.team, title: "需求说明", content: "{}", createdById: ids.admin } })).id;
  ids.project = (await db.project.create({ data: { code: "WFG", name: "网关项目", ownerId: ids.bob, status: "ACTIVE", members: { create: [{ userId: ids.bob, role: "owner" }, { userId: ids.alice, role: "member" }] } } })).id;
  ids.group = (await db.$transaction((tx) => createGroup(tx, ids.alice, "周报群", [ids.bob]))).id;
  ids.customer = (await db.customer.create({ data: { code: "CUS-W1", name: "流程客户", ownerId: ids.alice } })).id;
  const flow = await db.approvalFlow.create({ data: { key: "wf_exp", name: "报销", formSchema: "[]", steps: "[]" } });
  ids.approval = (await db.approvalInstance.create({ data: { no: "EXP-W1", flowId: flow.id, title: "报销", applicantId: ids.bob, formData: "{}", tasks: { create: [{ step: 0, stepName: "主管", approverId: ids.alice }] } } })).id;
});
after(() => f.close());

beforeEach(async () => {
  await db.aiActionDraft.deleteMany();
  await db.auditLog.deleteMany();
  await db.notification.deleteMany();
  await db.aiTrustPolicy.deleteMany();
});

// ───────────── 工具 ─────────────

/** 一个已发布、已启用的流程的一次运行 */
async function newRun(trigger: Run["trigger"] = "schedule"): Promise<Run> {
  const n = ++seq;
  const wf = await db.workflow.create({ data: { name: `流程${n}`, ownerId: ids.owner, enabled: true } });
  const version = await publish(wf.id);
  return { runId: `run-${n}`, nodeRunId: `node-${n}`, workflowId: wf.id, versionId: version, name: wf.name, trigger };
}
async function publish(workflowId: string): Promise<string> {
  const version = (await db.workflowVersion.count({ where: { workflowId } })) + 1;
  const v = await db.workflowVersion.create({ data: { workflowId, version, definitionJson: "{}", contentHash: "h", runAsUserId: ids.alice, status: "APPROVED", submittedById: ids.owner } });
  await db.workflow.update({ where: { id: workflowId }, data: { publishedVersionId: v.id } });
  return v.id;
}
const TRIGGER_KIND: Record<Run["trigger"], string> = { manual: "MANUAL", schedule: "SCHEDULE", event: "EVENT" };
/** 落库一次新的节点执行，和执行器一样；触发方式或版本不同就是另一次运行 */
async function newNodeRun(run: Partial<Run>): Promise<Partial<Run>> {
  if (!run.nodeRunId) return run;
  const nodeRunId = `node-${++seq}`;
  if (!run.runId || !run.workflowId || !run.trigger) return { ...run, nodeRunId };
  const runId = [run.runId, run.trigger, run.versionId].join("_");
  const data = { workflowId: run.workflowId, versionId: run.versionId, definitionJson: "{}", mode: run.versionId ? "LIVE" : "TRIAL", triggerKind: TRIGGER_KIND[run.trigger] ?? run.trigger, runAsUserId: ids.alice };
  await db.workflowRun.upsert({ where: { id: runId }, create: { id: runId, ...data }, update: {} });
  await db.workflowNodeRun.create({ data: { id: nodeRunId, runId, nodeId: nodeRunId, status: "RUNNING" } });
  return { ...run, runId, nodeRunId };
}
/** 以给定的节点执行调用；同一个 nodeRunId 再调一次就是恢复后重复执行 */
async function callAs(run: Partial<Run> | undefined, name: AiActionName, args: Args, who = "alice"): Promise<any> {
  const ctx = await f.ctx(who);
  ctx.source = "workflow";
  if (run) ctx.workflowRun = run as Run;
  return runActionCall(ctx, name, args);
}
/** 每次调用都是一次新的节点执行 */
const call = async (run: Partial<Run> | undefined, name: AiActionName, args: Args, who?: string) => callAs(run && (await newNodeRun(run)), name, args, who);
/** 送审单上对这个动作的说明 */
const handlingOf = (name: AiActionName) => summarizeVersionSideEffects({ nodes: [{ id: "n", name: "", type: "action", config: { actionKey: name, args: [] } }], edges: [] } as never, [])[0].handling;
const todo = (run: Partial<Run> | undefined, who?: string) => call(run, "pms_create_task", { title: `待办${++seq}` }, who);
const draftOf = (id: string) => db.aiActionDraft.findUniqueOrThrow({ where: { id } });
const noticeOf = async (draftId: string) => (await f.card(draftId)).draft!.action!.notice ?? "";
const ageDrafts = (ms: number) => db.aiActionDraft.updateMany({ data: { createdAt: new Date(Date.now() - ms) } });
const auditCount = (action: string) => db.auditLog.count({ where: { action } });
const ownerNotices = () => db.notification.count({ where: { userId: ids.owner, title: { contains: "暂停自动执行" } } });

async function assertPending(r: any, risk = "L1") {
  assert.equal(r.status, "pending_confirmation", JSON.stringify(r));
  assert.equal(r.risk, risk);
  const d = await draftOf(r.draftId);
  assert.deepEqual([d.status, d.source, d.executionMode, d.autoApproved], ["PENDING", "workflow", risk === "L3" ? "strong" : "confirm", false]);
  return d;
}

async function failing<T>(name: AiActionName, fn: () => Promise<T>): Promise<T> {
  const m = mock.method(actionDef(name) as WriteActionDef, "execute", async () => {
    throw new ToolDenied("模拟执行失败");
  });
  try {
    return await fn();
  } finally {
    m.mock.restore();
  }
}

// ───────────── 目录契约：每个 unattendedL1 动作真实执行一遍 ─────────────

const newTask = (data: object = {}) => db.task.create({ data: { projectId: ids.project, no: ++seq, title: `任务${seq}`, reporterId: ids.bob, assigneeId: ids.alice, ...data } });
async function newDoc(data: object = {}) {
  const json = markdownJson("# 笔记\n\n原文");
  return db.document.create({ data: { spaceId: ids.space, title: `笔记${++seq}`, content: JSON.stringify(json), text: extractText(json), createdById: ids.alice, ...data } });
}
async function newTable() {
  const d = await newDoc({ kind: "database", content: "{}", text: "" });
  await db.databaseSchema.create({ data: { documentId: d.id, views: "[]", properties: JSON.stringify([{ id: "t", name: "名称", type: "title" }, { id: "n", name: "数量", type: "number" }]) } });
  const row = await newDoc({ kind: "row", parentId: d.id, title: "第一行", properties: JSON.stringify({ n: 1 }), content: "{}", text: "" });
  return { id: d.id, rowId: row.id };
}
const docState = async (id: string) => {
  const d = await db.document.findUniqueOrThrow({ where: { id } });
  return [d.text, d.parentId, !!d.deletedAt];
};
const liveDocs = (where: object) => db.document.count({ where: { ...where, deletedAt: null } });

/** 每个动作一个判为 L1 的调用；state 在执行后必须变化，撤销后必须复原。notifies：会通知的人 */
const CASES: Partial<Record<AiActionName, () => Promise<{ args: Args; state: () => Promise<unknown>; notifies?: string }>>> = {
  im_update_conversation_pref: async () => ({
    args: { conversation: ids.group, muted: true },
    state: async () => (await db.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: ids.group, userId: ids.alice } } })).muted,
  }),
  docs_create_page: async () => ({ args: { title: "自动周报", content: "正文" }, state: () => liveDocs({ title: "自动周报" }) }),
  docs_patch_content: async () => {
    const { id } = await newDoc();
    return { args: { documentId: id, mode: "append", content: "新增一段" }, state: () => docState(id) };
  },
  docs_insert_database_rows: async () => {
    const t = await newTable();
    return { args: { databaseId: t.id, rows: [{ 名称: "第二行", 数量: 2 }] }, state: () => liveDocs({ parentId: t.id }) };
  },
  docs_update_database_row: async () => {
    const t = await newTable();
    return { args: { databaseId: t.id, row: t.rowId, values: { 数量: 9 } }, state: async () => JSON.parse((await db.document.findUniqueOrThrow({ where: { id: t.rowId } })).properties ?? "{}").n };
  },
  docs_move_document: async () => {
    const [a, b] = [await newDoc(), await newDoc()];
    return { args: { documentId: a.id, parentId: b.id }, state: () => docState(a.id) };
  },
  docs_trash_document: async () => {
    const { id } = await newDoc();
    return { args: { documentId: id }, state: () => docState(id) };
  },
  docs_restore_document: async () => {
    const { id } = await newDoc({ deletedAt: new Date() });
    return { args: { documentId: id }, state: () => docState(id) };
  },
  docs_add_comment: async () => {
    const { id } = await newDoc();
    return { args: { documentId: id, content: "备注" }, state: () => db.comment.count() };
  },
  calendar_respond_event: async () => {
    const startAt = new Date(Date.now() + 86_400_000);
    const ev = await db.calendarEvent.create({ data: { title: "评审会", startAt, endAt: new Date(startAt.getTime() + 3600_000), organizerId: ids.bob, attendees: { create: { userId: ids.alice } } } });
    return { args: { eventId: ev.id, status: "accepted" }, state: async () => (await db.eventAttendee.findFirstOrThrow({ where: { eventId: ev.id, userId: ids.alice } })).status, notifies: "bob" };
  },
  pms_create_task: async () => ({ args: { title: "自动待办" }, state: () => db.task.count({ where: { title: "自动待办" } }) }),
  pms_update_task: async () => {
    const { id } = await newTask();
    return { args: { taskId: id, status: "DONE" }, state: async () => (await db.task.findUniqueOrThrow({ where: { id } })).status, notifies: "bob" };
  },
  pms_log_work_hours: async () => {
    const { id } = await newTask();
    return { args: { taskId: id, hours: 2 }, state: () => db.timeLog.count({ where: { taskId: id } }) };
  },
  pms_add_task_comment: async () => {
    const { id } = await newTask();
    return { args: { taskId: id, content: "进展正常" }, state: () => db.comment.count({ where: { targetId: id } }), notifies: "bob" };
  },
  pms_add_task_attachments: async () => {
    const { id } = await newTask();
    return { args: { taskId: id, docIds: [ids.teamDoc] }, state: () => db.taskAttachment.count({ where: { taskId: id } }) };
  },
  inbox_triage_notifications: async () => {
    const n = await db.notification.create({ data: { userId: ids.alice, type: "system", title: "旧通知" } });
    return { args: { action: "mark_read", ids: [n.id] }, state: async () => (await db.notification.findUniqueOrThrow({ where: { id: n.id } })).read };
  },
};

describe("目录契约", () => {
  const metas = AI_ACTION_DEFS as readonly AiActionMeta[];
  it("能判为 L1 的写动作除操作工作流的以外全部标记，且没有标在别的动作上", () => {
    const canBeL1 = metas.filter((d) => d.access === "write" && d.domain !== "workflow" && (d.risk === "L1" || d.riskRange?.includes("L1"))).map((d) => d.name);
    const marked = metas.filter((d) => d.unattendedL1).map((d) => d.name);
    assert.deepEqual(marked, canBeL1);
    assert.deepEqual([...marked].sort(), Object.keys(CASES).sort(), "新标记的动作必须在 CASES 里补一个真实执行的用例");
  });

  for (const [name, setup] of Object.entries(CASES) as [AiActionName, NonNullable<(typeof CASES)[AiActionName]>][]) {
    it(`${name}：定时运行自动执行，返回撤销信息，撤销后复原`, async () => {
      const { args, state, notifies } = await setup();
      const run = await newRun();
      const was = await state();
      const r = await call(run, name, args);
      assert.equal(r.status, "executed", JSON.stringify(r));
      assert.equal(r.risk, "L1");
      assert.ok(r.undoableUntil, "必须可撤销");
      assert.notDeepEqual(await state(), was);
      const d = await draftOf(r.draftId);
      assert.deepEqual([d.status, d.source, d.executionMode, d.riskLevel, d.autoApproved, d.userId], ["CONFIRMED", "workflow", "direct", "L1", false, ids.alice]);
      assert.ok(d.undoJson);
      assert.match(handlingOf(name), /自动执行，10 分钟内可撤销|L1 自动执行，其余进入待拍板/, "送审单的说明与实际一致");
      if (notifies) assert.equal(await db.notification.count({ where: { userId: ids[notifies] } }), 1, "会通知他人的动作同样自动执行");
      await undoActionDraft(db, d.id, ids.alice);
      assert.deepEqual(await state(), was);
    });
  }
});

// ───────────── 自动执行的条件 ─────────────

describe("无人值守的工作流", () => {
  it("事件触发同样自动执行：回执卡写明来自哪个流程，审计可查到运行", async () => {
    const run = await newRun("event");
    const r = await todo(run);
    assert.equal(r.status, "executed");
    const card = await f.card(r.draftId);
    assert.equal(card.status!.label, "已执行");
    assert.ok(card.draft!.action!.undoUntil);
    assert.match(await noticeOf(r.draftId), new RegExp(`工作流「${run.name}」.*自动执行`));
    const log = await db.auditLog.findFirstOrThrow({ where: { entityType: "ai_draft", entityId: r.draftId } });
    assert.equal(log.action, "workflow_executed");
    assert.match(log.detail!, new RegExp(`无人值守.*事件触发.*${run.runId}`));
  });

  it("L2 与 L3 只生成待拍板卡，业务数据不变；提示来自工作流而不是定时巡检", async () => {
    const run = await newRun();
    const opp = await db.opportunity.create({ data: { name: "商机甲", customerId: ids.customer, stage: "PROPOSAL", ownerId: ids.alice } });
    const l2 = await call(run, "crm_change_opportunity_stage", { opportunity: opp.id, stage: "NEGOTIATION" });
    await assertPending(l2, "L2");
    assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: opp.id } })).stage, "PROPOSAL");
    assert.match(await noticeOf(l2.draftId), /工作流「/);
    assert.doesNotMatch((await noticeOf(l2.draftId)) + l2.note, /巡检/);

    const l3 = await call(run, "oa_decide_approval", { instanceId: ids.approval, decision: "approve", comment: "同意" });
    await assertPending(l3, "L3");
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: ids.approval } })).status, "PENDING");
  });

  it("动态动作按目标判为 L2 时不自动执行，即使动作标了 unattendedL1", async () => {
    const task = await newTask({ assigneeId: ids.bob, reporterId: ids.alice });
    await assertPending(await call(await newRun(), "pms_update_task", { taskId: task.id, priority: "HIGH" }), "L2");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).priority, task.priority);
  });

  it("没有标记 unattendedL1 的 L1 退回待拍板", async () => {
    const meta = aiActionMeta("pms_create_task") as { unattendedL1?: boolean };
    meta.unattendedL1 = false;
    try {
      await assertPending(await todo(await newRun()));
      assert.match(handlingOf("pms_create_task"), /^进入待拍板/, "送审单不能写成自动执行");
    } finally {
      meta.unattendedL1 = true;
    }
  });

  it("送审单的说明逐个动作与网关规则一致", () => {
    for (const meta of AI_ACTION_DEFS as readonly AiActionMeta[]) {
      if (meta.access !== "write" || meta.name === "propose_action_plan") continue;
      assert.equal(/自动执行/.test(handlingOf(meta.name as AiActionName)), meta.unattendedL1 === true, meta.name);
    }
    assert.match(UNATTENDED_RULES[0], /开放自动执行的 L1.*暂停时，改为待拍板/);
    assert.match(UNATTENDED_RULES[1], /其余 L1 与全部 L2、L3.*待拍板/);
  });

  it("缺少运行信息或信息不全时，L1 也退回待拍板；确认后才执行，且可撤销", async () => {
    const run = await newRun();
    await assertPending(await todo(undefined));
    for (const key of ["runId", "nodeRunId", "workflowId", "trigger"] as const) {
      await assertPending(await todo({ ...run, [key]: undefined }));
      await assertPending(await todo({ ...run, trigger: "manual", [key]: undefined }));
    }
    await assertPending(await todo({ ...run, trigger: "cron" as never }));
    const r = await todo({ ...run, versionId: null });
    const d = await assertPending(r);
    assert.equal((await confirmDraft(db, d.id, ids.alice)).status, "CONFIRMED");
    assert.equal((await undoActionDraft(db, d.id, ids.alice)).status, "UNDONE");
  });

  it("定时巡检不受影响：L1 仍只生成待拍板卡，带上工作流信息也不例外", async () => {
    const run = await newRun();
    for (const extra of [{ source: "schedule" as const }, { source: "workflow" as const, workflowRun: run }]) {
      const ctx = { ...(await f.ctx("alice")), proactiveRun: { taskId: "t1", created: 0, name: "每日巡检" }, ...extra };
      const r = (await runActionCall(ctx, "pms_create_task", { title: "巡检待办" })) as any;
      assert.equal(r.status, "pending_confirmation");
      assert.match(await noticeOf(r.draftId), /来自定时巡检「每日巡检」/);
    }
    assert.equal(await db.task.count({ where: { title: "巡检待办" } }), 0);
  });

  it("不提供复合计划", async () => {
    const steps = [{ action: "pms_create_task", args: { title: "a" } }, { action: "pms_create_task", args: { title: "b" } }];
    for (const run of [await newRun(), await newRun("manual")]) await assert.rejects(call(run, "propose_action_plan", { title: "计划", steps }), /工作流不能提交复合计划/);
    assert.equal(await db.aiActionPlan.count(), 0);
  });
});

describe("个人信任策略与手动运行", () => {
  it("开了 L2 免确认也不生效，手动运行也一样", async () => {
    await setTrustPolicy(db, ids.alice, { actionName: "crm_change_opportunity_stage", autoApprove: true });
    for (const trigger of ["manual", "schedule", "event"] as const) {
      const opp = await db.opportunity.create({ data: { name: `商机${trigger}`, customerId: ids.customer, stage: "PROPOSAL", ownerId: ids.alice } });
      const run = await newRun(trigger);
      assert.equal(await activeTrustRule({ ...(await f.ctx("alice")), source: "workflow", workflowRun: run }, "crm_change_opportunity_stage"), null);
      await assertPending(await call(run, "crm_change_opportunity_stage", { opportunity: opp.id, stage: "NEGOTIATION" }), "L2");
      assert.equal((await db.opportunity.findUniqueOrThrow({ where: { id: opp.id } })).stage, "PROPOSAL");
    }
  });

  it("手动运行的 L1 直接执行，不占无人值守的额度；发消息不走助手白名单直发", async () => {
    const run = await newRun("manual");
    for (let i = 0; i < 12; i++) assert.equal((await todo(run)).status, "executed");
    assert.equal(await auditCount("workflow_executed"), 0);
    assert.equal((await todo({ ...run, trigger: "schedule" })).status, "executed");
    await assertPending(await call(run, "im_send_message", { target: "周报群", content: "大家好" }), "L2");
  });
});

// ───────────── 恢复后防重复执行 ─────────────

describe("同一次节点执行最多产生一条草稿", () => {
  const patch = async () => ({ documentId: (await newDoc()).id, mode: "append", content: "新增一段" });

  it("自动执行、手动运行与协同写入：重复调用返回原来的结果，不再写入，也不占额度", async () => {
    for (const trigger of ["schedule", "event", "manual"] as const) {
      const run = await newNodeRun(await newRun(trigger));
      const title = `只建一次${++seq}`;
      const first = await callAs(run, "pms_create_task", { title });
      const again = await callAs(run, "pms_create_task", { title });
      assert.deepEqual([first.status, again.status, again.replayed, again.draftId, again.href], ["executed", "executed", true, first.draftId, first.href]);
      assert.equal(await db.task.count({ where: { title } }), 1);
      assert.equal((await draftOf(first.draftId)).workflowNodeRunId, run.nodeRunId);

      const doc = await newNodeRun(await newRun(trigger));
      const args = await patch();
      await callAs(doc, "docs_patch_content", args);
      const text = (await docState(args.documentId))[0];
      assert.equal((await callAs(doc, "docs_patch_content", args)).replayed, true);
      assert.equal((await docState(args.documentId))[0], text);
    }
    assert.equal(await db.aiActionDraft.count(), 6);
  });

  it("并发重复调用只执行一次，且不计为失败", async () => {
    const run = await newNodeRun(await newRun());
    const title = `并发只建一次${++seq}`;
    const rs = await Promise.all([1, 2, 3].map(() => callAs(run, "pms_create_task", { title })));
    assert.deepEqual(rs.map((r) => r.status), ["executed", "executed", "executed"]);
    assert.equal(new Set(rs.map((r) => r.draftId)).size, 1);
    assert.equal(await db.task.count({ where: { title } }), 1);
    assert.equal(await auditCount("auto_failed"), 0);
  });

  it("待拍板卡不重复生成；确认、取消、撤销之后再来也不重新执行", async () => {
    const run = await newNodeRun({ ...(await newRun()), versionId: null });
    const title = `拍板${++seq}`;
    const again = () => callAs(run, "pms_create_task", { title });
    const first = await again();
    assert.deepEqual([(await again()).status, (await again()).draftId], ["pending_confirmation", first.draftId]);
    await confirmDraft(db, first.draftId, ids.alice);
    assert.equal((await again()).status, "executed");
    await undoActionDraft(db, first.draftId, ids.alice);
    assert.equal((await again()).status, "undone");
    await db.aiActionDraft.update({ where: { id: first.draftId }, data: { status: "CANCELLED" } });
    assert.equal((await again()).status, "cancelled");
    assert.equal(await db.aiActionDraft.count(), 1);
    assert.equal(await db.task.count({ where: { title } }), 0);
  });

  it("协同写入中途中断：占位还在但没有结果，恢复后拒绝重做", async () => {
    for (const trigger of ["schedule", "manual"] as const) {
      const run = await newNodeRun(await newRun(trigger));
      const args = await patch();
      const r = await callAs(run, "docs_patch_content", args);
      await db.aiActionDraft.update({ where: { id: r.draftId }, data: { result: null, undoJson: null } });
      const before = await docState(args.documentId);
      await assert.rejects(callAs(run, "docs_patch_content", args), /结果不明/);
      assert.deepEqual(await docState(args.documentId), before);
    }
  });

  it("执行失败没有写入，可以用同一次节点执行重来；换成别的动作或别人则拒绝", async () => {
    const run = await newNodeRun(await newRun());
    await failing("pms_create_task", () => assert.rejects(callAs(run, "pms_create_task", { title: "a" }), /模拟执行失败/));
    assert.equal((await callAs(run, "pms_create_task", { title: "a" })).status, "executed");
    await assert.rejects(callAs(run, "docs_create_page", { title: "b", content: "c" }), /已经执行过另一个动作/);
    await assert.rejects(callAs(run, "pms_create_task", { title: "a" }, "bob"), /已经执行过另一个动作/);
  });
});

// ───────────── 频控 ─────────────

describe("频控", () => {
  it("同一流程每分钟 10 次，超出转待拍板并说明原因；其他流程不受影响，一分钟后恢复", async () => {
    const run = await newRun();
    for (let i = 0; i < 10; i++) assert.equal((await todo(run)).status, "executed");
    const r = await todo(run);
    await assertPending(r);
    assert.match(await noticeOf(r.draftId), /每分钟.*10 次/);
    assert.equal((await todo(await newRun())).status, "executed");
    await ageDrafts(61_000);
    assert.equal((await todo(run)).status, "executed");
  });

  it("并发执行不会突破上限", async () => {
    const run = await newRun();
    for (let i = 0; i < 9; i++) await todo(run);
    const rs = await Promise.all([todo(run), todo(run), todo(run)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), ["executed", "pending_confirmation", "pending_confirmation"]);
  });

  it("同一运行身份每分钟 20 次，跨流程累计；其他人不受影响", async () => {
    const runs = [await newRun(), await newRun(), await newRun()];
    for (let i = 0; i < 20; i++) assert.equal((await todo(runs[i % 3])).status, "executed");
    const r = await todo(runs[2]);
    await assertPending(r);
    assert.match(await noticeOf(r.draftId), /每分钟.*20 次/);
    assert.equal((await todo(await newRun(), "bob")).status, "executed");
  });

  it("同一运行身份每天 200 次，满 24 小时后恢复；协同写入的动作也计入", async () => {
    const run = await newRun();
    const row: Record<string, unknown> = { ...(await draftOf((await todo(run)).draftId)) };
    delete row.id;
    const { runId } = await db.workflowNodeRun.findUniqueOrThrow({ where: { id: row.workflowNodeRunId as string } });
    const nodeIds = Array.from({ length: 199 }, () => `node-${++seq}`);
    await db.workflowNodeRun.createMany({ data: nodeIds.map((id) => ({ id, runId, nodeId: id })) });
    await db.aiActionDraft.createMany({ data: nodeIds.map((workflowNodeRunId) => ({ ...row, workflowNodeRunId }) as never) });
    await ageDrafts(3600_000);
    const { id } = await newDoc();
    const r = await call(run, "docs_patch_content", { documentId: id, mode: "append", content: "新增一段" });
    await assertPending(r);
    assert.match(await noticeOf(r.draftId), /每天.*200 次/);
    assert.equal((await docState(id))[0], (await newDoc()).text, "文档没有被改动");
    await ageDrafts(86_400_000 + 1000);
    assert.equal((await todo(run)).status, "executed");
  });
});

// ───────────── 熔断 ─────────────

describe("熔断", () => {
  const undo = async (r: any) => undoActionDraft(db, r.draftId, ids.alice);
  const undoThree = async (run: Run) => {
    for (let i = 0; i < 3; i++) await undo(await todo(run));
  };
  const failOnce = (run: Run) => failing("pms_create_task", () => assert.rejects(todo(run), /模拟执行失败/));

  it("1 小时内 3 次被撤销后退回待拍板，通知所有者一次；超过 1 小时也不会自动恢复", async () => {
    const run = await newRun();
    const rs = [await todo(run), await todo(run), await todo(run), await todo(run)];
    await undo(rs[0]);
    await undo(rs[1]);
    assert.equal((await todo(run)).status, "executed");
    assert.equal(await ownerNotices(), 0);
    await undo(rs[2]);
    const r = await todo(run);
    await assertPending(r);
    assert.match(await noticeOf(r.draftId), /暂停自动执行/);
    await undo(rs[3]);
    assert.equal(await ownerNotices(), 1);
    assert.equal(await auditCount("auto_suspended"), 1);

    await db.aiActionDraft.updateMany({ where: { status: "UNDONE" }, data: { undoneAt: new Date(Date.now() - 2 * 3600_000) } });
    await assertPending(await todo(run));
    assert.equal((await todo(await newRun())).status, "executed", "只影响这个流程");
  });

  it("撤销分散在 1 小时以外不熔断；手动运行与确认后执行的撤销不计", async () => {
    const run = await newRun();
    await undo(await todo(run));
    await undo(await todo(run));
    await db.aiActionDraft.updateMany({ where: { status: "UNDONE" }, data: { undoneAt: new Date(Date.now() - 3601_000) } });
    await undo(await todo(run));
    for (let i = 0; i < 3; i++) await undo(await todo({ ...run, trigger: "manual" }));
    assert.equal((await todo(run)).status, "executed");
  });

  it("协同写入的动作被撤销同样计入", async () => {
    const run = await newRun();
    for (let i = 0; i < 3; i++) await undo(await call(run, "docs_patch_content", { documentId: (await newDoc()).id, mode: "append", content: "新增" }));
    await assertPending(await todo(run));
  });

  it("连续 5 次执行失败后退回待拍板；中间成功一次重新计数，失败时不留执行记录", async () => {
    const run = await newRun();
    for (let i = 0; i < 4; i++) await failOnce(run);
    assert.equal(await db.aiActionDraft.count(), 0);
    assert.equal((await todo(run)).status, "executed");
    for (let i = 0; i < 4; i++) await failOnce(run);
    assert.equal(await ownerNotices(), 0);
    const { id } = await newDoc();
    await failing("docs_patch_content", () => assert.rejects(call(run, "docs_patch_content", { documentId: id, mode: "append", content: "x" }), /模拟执行失败/));
    await assertPending(await todo(run));
    assert.equal(await ownerNotices(), 1);
    assert.equal(await db.aiActionDraft.count({ where: { status: "CONFIRMED" } }), 1, "协同动作失败后占位已删除");
  });

  it("重新启用触发或发布新版本后恢复，并重新计数", async () => {
    const run = await newRun();
    await undoThree(run);
    await assertPending(await todo(run));
    await setWorkflowEnabled(db, ids.owner, run.workflowId, false);
    await assertPending(await todo(run));
    await setWorkflowEnabled(db, ids.owner, run.workflowId, true);
    assert.equal((await todo(run)).status, "executed");

    await undoThree(run);
    await assertPending(await todo(run));
    const next = { ...run, versionId: await publish(run.workflowId) };
    assert.equal((await todo(next)).status, "executed");
    await assertPending(await todo(run));
  });
});
