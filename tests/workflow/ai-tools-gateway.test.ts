/* eslint-disable @typescript-eslint/no-explicit-any -- 断言动作返回的任意 JSON */
// 工单 203：AI 经统一动作网关操作工作流。分级、撤销、与流程自身的隔离，以及不该出现在模型与卡片里的内容
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { AI_ACTION_DEFS, AI_PLAN_ACTION, AI_PLAN_STEP_ACTIONS, WORKFLOW_TOOL_ACTIONS, aiActionMeta, type AiActionMeta, type AiActionName } from "@/lib/ai/actions/catalog";
import * as domain from "@/lib/ai/actions/domains/workflow";
import { runActionCall, undoActionDraft } from "@/lib/ai/actions/gateway";
import { actionParameters } from "@/lib/ai/actions/registry";
import { isTrustLockedAction } from "@/lib/ai/actions/trust-shared";
import { confirmDraft } from "@/lib/ai/drafts";
import { ToolDenied } from "@/lib/ai/tools/context";
import { db } from "@/lib/db";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import { NODE_ADAPTERS, workflowActionCatalog, workflowActionOptions } from "@/lib/workflow/server/nodes";
import { isReadAction } from "@/lib/workflow/server/nodes/oa-read";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { raw, action, ai, def, end, set, start, type RawNode } from "./core/helpers";

const PERMS = ["ai:use", "workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const WF = "wf1";
const REV = 3;
const PROMPT = "PROMPTTEXT-原提示词";
const SECRET = "sk-abcdefghijklmnop1234";
/** 原草稿里既有提示词，也有写死的凭据 */
const DRAFT = def([start(), { ...ai("p", PROMPT), config: { ...(ai("p", PROMPT) as any).config, system: `key ${SECRET}` } } as RawNode, set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>p", "p>a", "a>end"]);
const RENAME = [{ op: "update_node", id: "a", set: { name: "加一" } }];

let f: Fixture;
let ids: Record<string, string>;

before(async () => {
  f = await setupGateway([
    ...["alice", "bob", "outsider"].map((key) => ({ key, perms: PERMS })),
    { key: "noai", perms: PERMS.filter((p) => p !== "ai:use") },
    { key: "noflow", perms: ["ai:use"] },
    { key: "manager", perms: ["ai:use", "workflow:view", "workflow:manage"] },
  ]);
  ids = f.ids;
});
after(() => f.close());

beforeEach(async () => {
  await db.aiActionDraft.deleteMany();
  await db.workflow.deleteMany();
  await db.workflow.create({ data: { id: WF, name: "周报汇总", ownerId: ids.alice, draftJson: JSON.stringify(DRAFT), draftRevision: REV } });
});

const row = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const share = (role = "EDITOR", who = "bob") => db.workflowMember.create({ data: { workflowId: WF, userId: ids[who], role } });
const call = async (name: AiActionName, args: Record<string, unknown> = {}, who = "alice") => f.call(await f.ctx(who), name, args);
const ok = async (...a: Parameters<typeof call>) => {
  const r = await call(...a);
  assert.ok(r.ok, JSON.stringify(r.result));
  return r.result;
};
const denied = async (...a: Parameters<typeof call>) => {
  const r = await call(...a);
  assert.equal(r.ok, false, JSON.stringify(r.result));
  return r.result.error as string;
};
const patch = (who = "alice", ops: unknown = RENAME, baseRevision = REV) => ok("workflow_patch_draft", { workflowId: WF, baseRevision, ops }, who);
const draftOf = (id: string) => db.aiActionDraft.findUniqueOrThrow({ where: { id } });

async function pending(r: any, risk: "L2" | "L3") {
  assert.deepEqual([r.status, r.risk], ["pending_confirmation", risk], JSON.stringify(r));
  const d = await draftOf(r.draftId);
  assert.deepEqual([d.status, d.riskLevel, d.executionMode], ["PENDING", risk, risk === "L3" ? "strong" : "confirm"]);
  return d;
}

const LIVE = def([{ ...start(), config: { fields: [{ key: "topic", label: "主题", type: { type: "string" }, required: true }] } } as RawNode, end("nodes.start.topic")], ["start>end"]);
async function publishVersion(version = 1) {
  const v = await db.workflowVersion.create({ data: { workflowId: WF, version, definitionJson: JSON.stringify(LIVE), contentHash: definitionHash(LIVE as never), runAsUserId: ids.alice, submittedById: ids.alice, status: "APPROVED" } });
  await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: v.id, enabled: true } });
}

// ───────────── 隔离 ─────────────

describe("与流程自身、复合计划、自动执行隔离", () => {
  const tools = WORKFLOW_TOOL_ACTIONS as readonly string[];
  const metas = AI_ACTION_DEFS as readonly AiActionMeta[];

  it("清单完整：目录里 workflow 域的全部动作，读写与等级符合约定", () => {
    assert.equal(domain.WORKFLOW_TOOL_ACTIONS, WORKFLOW_TOOL_ACTIONS);
    assert.deepEqual([...tools].sort(), domain.workflowActions.map((a) => a.name).sort());
    assert.deepEqual(
      Object.fromEntries(tools.map((n) => [n, aiActionMeta(n)!.riskRange?.join("/") ?? aiActionMeta(n)!.risk])),
      {
        workflow_list: "L0",
        workflow_get_summary: "L0",
        workflow_get_node: "L0",
        workflow_validate_draft: "L0",
        workflow_list_runs: "L0",
        workflow_get_run: "L0",
        workflow_create_draft: "L2",
        workflow_patch_draft: "L1/L2",
        workflow_submit_version: "L3",
        workflow_start_run: "L3",
      },
    );
    for (const n of ["workflow_submit_version", "workflow_start_run"]) assert.ok(isTrustLockedAction(n), `${n} 不能开启免确认`);
  });

  it("与动作节点目录、复合计划步骤、unattendedL1 都没有交集", () => {
    assert.ok(tools.length > 0);
    const sets: Record<string, Iterable<string>> = {
      动作节点目录: workflowActionCatalog().keys(),
      动作节点选项: workflowActionOptions().map((o) => o.key),
      复合计划步骤: AI_PLAN_STEP_ACTIONS,
      复合计划参数: (actionParameters(AI_PLAN_ACTION) as any).properties.steps.items.properties.action.enum,
      自动执行: metas.filter((d) => d.unattendedL1).map((d) => d.name),
    };
    for (const [name, items] of Object.entries(sets)) assert.deepEqual([...items].filter((n) => tools.includes(n)), [], name);
  });

  it("写进动作节点：校验不通过，适配器也拒绝执行", async () => {
    for (const name of tools) {
      const node = action("w", name);
      const { issues } = validateDefinition(def([start(), node, end()], ["start>w", "w>end"]), { mode: "publish", actions: workflowActionCatalog() });
      assert.ok(issues.some((i) => i.code === "unknown_action"), name);
      assert.equal(isReadAction(name), false, name);
      assert.ok(NODE_ADAPTERS.action!.validate(node as never), name);
      const x = { client: db, node, input: { workflowId: WF }, identity: { userId: ids.alice }, run: { id: "r", mode: "LIVE", workflowId: WF, versionId: "v", workflowName: "x", triggerKind: "MANUAL" }, nodeRunId: "n", now: () => new Date() };
      await assert.rejects(Promise.resolve(NODE_ADAPTERS.action!.execute(x as never)), (e: any) => e.code === "node_not_available", name);
    }
  });

  it("强行以工作流的执行上下文调用网关：读写都拒绝，不留草稿", async () => {
    const args: Partial<Record<string, object>> = { workflow_patch_draft: { baseRevision: REV, ops: RENAME }, workflow_get_node: { nodeId: "a" }, workflow_get_run: { runId: "r" }, workflow_create_draft: { name: "x" } };
    for (const trigger of ["manual", "schedule", "event"] as const) {
      for (const name of WORKFLOW_TOOL_ACTIONS) {
        const run = { runId: "r", nodeRunId: "n", workflowId: WF, versionId: "v", name: "x", trigger };
        const base = await f.ctx("alice");
        for (const ctx of [{ ...base, source: "workflow" as const, workflowRun: run }, { ...base, source: "workflow" as const }, { ...base, workflowRun: run }]) {
          await assert.rejects(runActionCall(ctx, name, { ...(/list$|create/.test(name) ? {} : { workflowId: WF }), ...args[name] }), (e) => e instanceof ToolDenied && /工作流的步骤不能/.test(e.message), name);
        }
      }
    }
    assert.equal(await db.aiActionDraft.count(), 0);
    assert.equal((await row()).draftRevision, REV);
  });

  it("来自工作流的待拍板卡即使已经存在，确认时也拒绝", async () => {
    await share();
    const d = await pending(await patch(), "L2");
    await db.aiActionDraft.update({ where: { id: d.id }, data: { source: "workflow" } });
    await assert.rejects(confirmDraft(db, d.id, ids.alice), /工作流的步骤不能/);
    assert.equal((await row()).draftRevision, REV);
  });

  it("复合计划不能编排", async () => {
    const step = { action: "workflow_patch_draft", args: { workflowId: WF, baseRevision: REV, ops: RENAME } };
    assert.match(await denied(AI_PLAN_ACTION, { title: "改流程", steps: [step, step] }), /参数不合法/);
    assert.equal(await db.aiActionPlan.count(), 0);
  });

  it("定时巡检：独占草稿的修改也只生成待拍板卡，确认后才改，之后仍可撤销", async () => {
    const ctx = { ...(await f.ctx("alice")), source: "schedule" as const, proactiveRun: { taskId: "t", created: 0, name: "巡检" } };
    const r: any = await runActionCall(ctx, "workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME });
    assert.deepEqual([r.status, r.risk], ["pending_confirmation", "L1"]);
    assert.equal((await row()).draftRevision, REV);
    await confirmDraft(db, r.draftId, ids.alice);
    assert.equal((await row()).draftRevision, REV + 1);
    await undoActionDraft(db, r.draftId, ids.alice);
    assert.deepEqual(JSON.parse((await row()).draftJson), DRAFT);
  });
});

// ───────────── 分级与撤销 ─────────────

describe("修改草稿", () => {
  it("本人独占 = L1：直接执行，撤销后原草稿一字不差", async () => {
    const r = await patch();
    assert.deepEqual([r.status, r.risk, r.data.draftRevision], ["executed", "L1", String(REV + 1)], JSON.stringify(r));
    assert.ok(r.undoableUntil);
    assert.equal(JSON.parse((await row()).draftJson).nodes.find((n: any) => n.id === "a").name, "加一");
    await undoActionDraft(db, r.draftId, ids.alice);
    const now = await row();
    assert.deepEqual([JSON.parse(now.draftJson), now.draftRevision], [DRAFT, REV + 2]);
    await assert.rejects(undoActionDraft(db, r.draftId, ids.alice), /已撤销/);
  });

  it("执行后草稿又被改过：拒绝撤销，不覆盖后来的内容", async () => {
    const r = await patch();
    await share();
    const later = def([start(), end()], ["start>end"]);
    await saveWorkflowDraft(db, ids.bob, WF, { definition: later, baseRevision: REV + 1 });
    await assert.rejects(undoActionDraft(db, r.draftId, ids.alice), /又被改动过，无法撤销/);
    assert.deepEqual(JSON.parse((await row()).draftJson), later);
    assert.equal((await draftOf(r.draftId)).status, "CONFIRMED", "撤销失败不改变回执状态");
  });

  it("有其他成员 = L2：所有者与成员改都要先拍板，确认后执行且不可撤销", async () => {
    await share();
    for (const who of ["alice", "bob"]) {
      const { draftRevision } = await row();
      const d = await pending(await patch(who, [{ op: "update_node", id: "a", set: { name: who } }], draftRevision), "L2");
      assert.equal((await row()).draftRevision, draftRevision, "拍板前不写入");
      await confirmDraft(db, d.id, ids[who]);
      assert.equal((await row()).draftRevision, draftRevision + 1);
      assert.equal((await draftOf(d.id)).undoJson, null);
    }
  });

  it("只读成员也算共享；拍板前草稿被改过时确认失败，不覆盖", async () => {
    await share("VIEWER");
    const d = await pending(await patch(), "L2");
    await saveWorkflowDraft(db, ids.alice, WF, { definition: DRAFT, baseRevision: REV });
    await confirmDraft(db, d.id, ids.alice);
    const after = await draftOf(d.id);
    assert.equal(after.status, "FAILED");
    assert.match(after.error!, /草稿已被/);
    assert.equal((await row()).draftRevision, REV + 1);
  });

  it("判为 L1 之后才加了成员：不直接执行", async () => {
    const { actionDef } = await import("@/lib/ai/actions/registry");
    const w = actionDef("workflow_patch_draft") as any;
    const ctx = await f.ctx("alice");
    const plan = await w.prepare(ctx, { workflowId: WF, baseRevision: REV, ops: RENAME });
    assert.equal(plan.risk, "L1");
    await share();
    await assert.rejects(db.$transaction((tx) => w.execute({ ...ctx, client: tx }, plan.payload, { draftId: "" })), /刚刚加入了其他成员/);
    assert.equal((await row()).draftRevision, REV);
  });

  it("修订号不符、补丁不成立、写回遮住或截断的内容：说明原因，不写入也不生成卡片", async () => {
    const bad = (ops: unknown, baseRevision = REV) => denied("workflow_patch_draft", { workflowId: WF, baseRevision, ops });
    assert.match(await bad(RENAME, 1), /重新读取.*draft_conflict/);
    assert.match(await bad([{ op: "remove_edge", id: "zz" }]), /第 1 步.*zz/);
    assert.match(await bad([{ op: "update_node", id: "p", set: { config: { system: "key [已隐藏]" } } }]), /第 1 步.*遮住/);
    assert.match(await bad([{ op: "update_node", id: "p", set: { config: { prompt: `开头${domain.CUT}` } } }]), /第 1 步.*截断/);
    assert.equal(await db.aiActionDraft.count(), 0);
    assert.equal((await row()).draftRevision, REV);
  });
});

describe("新建草稿 = L2", () => {
  it("拍板前没有流程；确认后属于本人", async () => {
    const d = await pending(await ok("workflow_create_draft", { name: "新流程", description: "说明" }), "L2");
    assert.equal(await db.workflow.count({ where: { name: "新流程" } }), 0);
    await confirmDraft(db, d.id, ids.alice);
    const w = await db.workflow.findFirstOrThrow({ where: { name: "新流程" } });
    assert.deepEqual([w.ownerId, w.description, JSON.parse((await draftOf(d.id)).result!).data.workflowId], [ids.alice, "说明", w.id]);
  });
});

describe("送审与正式运行 = L3", () => {
  const strong = { strong: true };

  it("送审：强确认后才提交，仍走流程自己的发布审批", async () => {
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(LIVE), members: { create: { userId: ids.bob, role: "VIEWER" } } } });
    const d = await pending(await ok("workflow_submit_version", { workflowId: WF, note: "首次" }), "L3");
    assert.match(d.diffJson!, /需要审批的原因.*流程还有其他成员/);
    await assert.rejects(confirmDraft(db, d.id, ids.alice), /二次确认/);
    assert.equal(await db.workflowVersion.count(), 0);
    await confirmDraft(db, d.id, ids.alice, strong);
    const v = await db.workflowVersion.findFirstOrThrow({ where: { workflowId: WF } });
    assert.deepEqual([v.status, v.submittedById], ["PENDING", ids.alice]);
    assert.equal((await db.approvalInstance.findUniqueOrThrow({ where: { id: v.approvalInstanceId! } })).status, "PENDING");
    assert.equal((await row()).publishedVersionId, null, "拍板不等于发布");
  });

  it("免审的流程同样要强确认，确认后立即生效；卡片生成后变成必审就失败", async () => {
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(LIVE) } });
    const stale = await pending(await ok("workflow_submit_version", { workflowId: WF }), "L3");
    assert.match(stale.diffJson!, /直接发布工作流.*免审依据/);
    await db.workflowMember.create({ data: { workflowId: WF, userId: ids.bob, role: "VIEWER" } });
    await confirmDraft(db, stale.id, ids.alice, strong);
    assert.equal((await draftOf(stale.id)).status, "FAILED");
    assert.equal(await db.workflowVersion.count(), 0);
    await db.workflowMember.deleteMany({ where: { workflowId: WF, userId: ids.bob } });
    const d = await pending(await ok("workflow_submit_version", { workflowId: WF }), "L3");
    await confirmDraft(db, d.id, ids.alice, strong);
    const v = await db.workflowVersion.findFirstOrThrow({ where: { workflowId: WF } });
    assert.deepEqual([v.status, v.approvalInstanceId, (await row()).publishedVersionId], ["APPROVED", null, v.id]);
  });

  it("送审卡片写明 OA 动作所属的模块，旧节点写「OA 动作」", async () => {
    const conf = { actionKey: "im_update_conversation_pref", args: [{ key: "conversation", value: "nodes.start.topic" }] };
    const nodes = [LIVE.nodes[0], raw("n", "action", { module: "im", ...conf }), raw("o", "action", conf), end("nodes.start.topic")];
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def(nodes, ["start>n", "n>o", "o>end"])) } });
    const d = await pending(await ok("workflow_submit_version", { workflowId: WF }), "L3");
    assert.match(d.diffJson!, /n（IM 沟通 L1）.*o（OA 动作 L1）/);
  });

  it("送审：拍板的是当时的草稿，之后改过就失败；草稿不完整时不生成卡片", async () => {
    assert.match(await denied("workflow_submit_version", { workflowId: WF }), /还不能发布/);
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(LIVE) } });
    const d = await pending(await ok("workflow_submit_version", { workflowId: WF }), "L3");
    await db.workflow.update({ where: { id: WF }, data: { draftRevision: REV + 1 } });
    await confirmDraft(db, d.id, ids.alice, strong);
    assert.equal((await draftOf(d.id)).status, "FAILED");
    assert.equal(await db.workflowVersion.count(), 0);
  });

  it("正式运行：强确认后才创建一次运行；输入不对或没发布时直接说明", async () => {
    assert.match(await denied("workflow_start_run", { workflowId: WF }), /还没有发布/);
    await publishVersion();
    assert.match(await denied("workflow_start_run", { workflowId: WF, input: {} }), /主题.*必填/);
    const d = await pending(await ok("workflow_start_run", { workflowId: WF, input: { topic: "周报" } }), "L3");
    await assert.rejects(confirmDraft(db, d.id, ids.alice), /二次确认/);
    assert.equal(await db.workflowRun.count(), 0);
    await confirmDraft(db, d.id, ids.alice, strong);
    const run = await db.workflowRun.findFirstOrThrow({ include: { nodeRuns: true } });
    assert.deepEqual([run.mode, run.triggerKind, run.startedById, JSON.parse(run.nodeRuns[0].inputJson!)], ["LIVE", "MANUAL", ids.alice, { topic: "周报" }]);
    await assert.rejects(confirmDraft(db, d.id, ids.alice, strong));
    assert.equal(await db.workflowRun.count(), 1);
  });

  it("正式运行：拍板前换了版本就不运行", async () => {
    await publishVersion();
    const d = await pending(await ok("workflow_start_run", { workflowId: WF, input: { topic: "周报" } }), "L3");
    await publishVersion(2);
    await confirmDraft(db, d.id, ids.alice, strong);
    assert.match((await draftOf(d.id)).error!, /已经换成 v2/);
    assert.equal(await db.workflowRun.count(), 0);
  });
});

// ───────────── 权限与内容 ─────────────

const ON_ONE: [AiActionName, Record<string, unknown>][] = [
  ["workflow_get_summary", {}],
  ["workflow_get_node", { nodeId: "a" }],
  ["workflow_validate_draft", {}],
  ["workflow_list_runs", {}],
  ["workflow_get_run", { runId: "nope" }],
  ["workflow_patch_draft", { baseRevision: REV, ops: RENAME }],
  ["workflow_submit_version", {}],
  ["workflow_start_run", {}],
];

describe("权限", () => {
  it("看不到的流程与不存在的结果完全一致", async () => {
    for (const [name, args] of ON_ONE) {
      const [hidden, missing] = [await denied(name, { workflowId: WF, ...args }, "outsider"), await denied(name, { workflowId: "nope", ...args }, "outsider")];
      assert.equal(hidden, missing, name);
      assert.match(hidden, /流程不存在或无权访问/, name);
    }
    assert.deepEqual((await ok("workflow_list", {}, "outsider")).items, []);
  });

  it("缺少 ai:use 或 workflow:view 时全部不可用，也不提供给模型", async () => {
    const { toolSpecsFor } = await import("@/lib/ai/tools");
    for (const who of ["noai", "noflow"]) {
      // 没有 ai:use 的人开不了助手会话，借用别人的，只看权限
      const ctx = { ...(await f.ctx(who, { chat: false })), chat: (await f.ctx("alice")).chat };
      assert.deepEqual(toolSpecsFor(WORKFLOW_TOOL_ACTIONS, ctx), [], who);
      for (const [name, args] of [...ON_ONE.map(([n, a]) => [n, { workflowId: WF, ...a }] as const), ["workflow_list", {}] as const, ["workflow_create_draft", { name: "x" }] as const]) {
        const r = await f.call(ctx, name, args);
        assert.ok(!r.ok && /权限/.test(r.result.error), `${who} ${name} ${JSON.stringify(r.result)}`);
      }
    }
    assert.equal(toolSpecsFor(WORKFLOW_TOOL_ACTIONS, await f.ctx("alice")).length, WORKFLOW_TOOL_ACTIONS.length);
  });

  it("只读成员不能改；拍板前失去权限，确认时失败", async () => {
    await share("VIEWER");
    assert.match(await denied("workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME }, "bob"), /角色不能/);
    await db.workflowMember.updateMany({ data: { role: "EDITOR" } });
    const d = await pending(await patch("bob"), "L2");
    await db.workflowMember.deleteMany();
    await confirmDraft(db, d.id, ids.bob);
    assert.deepEqual([(await draftOf(d.id)).status, (await row()).draftRevision], ["FAILED", REV]);
  });

  it("运行：管理者只能看元数据，读节点内容返回 payload_forbidden；发起人能读", async () => {
    await publishVersion();
    const run = await db.workflowRun.create({ data: { workflowId: WF, definitionJson: JSON.stringify(LIVE), mode: "LIVE", triggerKind: "MANUAL", status: "SUCCEEDED", runAsUserId: ids.alice, startedById: ids.alice } });
    const n = await db.workflowNodeRun.create({ data: { runId: run.id, nodeId: "end", status: "SUCCEEDED", inputJson: '{"q":"INPUTTEXT","password":"hunter2"}', outputJson: "{}" } });
    const args = { workflowId: WF, runId: run.id };
    const meta = await ok("workflow_get_run", args, "manager");
    assert.deepEqual([meta.payload, meta.nodes], [false, null]);
    assert.match(await denied("workflow_get_run", { ...args, nodeRunId: n.id }, "manager"), /payload_forbidden/);
    const mine = JSON.stringify(await ok("workflow_get_run", { ...args, nodeRunId: n.id }));
    assert.ok(mine.includes("INPUTTEXT") && !mine.includes("hunter2"));
    assert.equal((await ok("workflow_list_runs", { workflowId: WF })).items[0].id, run.id);
  });
});

describe("返回与留痕的内容", () => {
  it("原草稿只存在服务端的撤销信息里：模型返回值、回执、卡片消息、审计与确认接口都没有", async () => {
    const ops = [{ op: "update_node", id: "p", set: { config: { prompt: "NEWTEXT-新提示词" } } }];
    const direct = await patch("alice", ops);
    const undone = await undoActionDraft(db, direct.draftId, ids.alice);
    await share();
    const later = await patch("alice", ops, REV + 2);
    const outcome = await confirmDraft(db, later.draftId, ids.alice);
    const drafts = await db.aiActionDraft.findMany();
    assert.ok(drafts.some((d) => d.undoJson?.includes(PROMPT)), "撤销信息确实在服务端");
    const seen = JSON.stringify([
      direct,
      undone,
      later,
      outcome,
      drafts.map((d) => [d.result, d.diffJson]),
      await db.message.findMany({ select: { content: true, text: true } }),
      await db.auditLog.findMany({ select: { detail: true } }),
      await db.notification.findMany(),
      await ok("workflow_get_summary", { workflowId: WF }),
    ]);
    for (const text of [PROMPT, "NEWTEXT", SECRET, "restore", "schemaVersion"]) assert.ok(!seen.includes(text), text);
    assert.ok(seen.includes("config.prompt"), "说明改了哪个字段");
  });

  it("读节点时凭据遮住", async () => {
    const r = await ok("workflow_get_node", { workflowId: WF, nodeId: "p" });
    assert.ok(r.hidden && JSON.stringify(r).includes(PROMPT) && !JSON.stringify(r).includes(SECRET));
  });

  it("摘要原样返回内核的对象，不超过 12000 字符", async () => {
    const { summarizeWorkflow } = await import("@/lib/workflow/server/tools");
    const nodes = Array.from({ length: 100 }, (_, i) => ({ ...set(`n${i}_`.padEnd(64, "x")), name: "很长的名称".repeat(40) }));
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify({ schemaVersion: 1, nodes, edges: [] }) } });
    const r = await ok("workflow_get_summary", { workflowId: WF });
    assert.deepEqual(r, await summarizeWorkflow(db, ids.alice, WF));
    assert.ok(JSON.stringify(r).length <= 12_000);
  });

  it("节点配置过长：截短后仍是合法 JSON 并注明", async () => {
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start(), ai("p", '长"'.repeat(20_000)), end()], ["start>p", "p>end"])) } });
    const r = await ok("workflow_get_node", { workflowId: WF, nodeId: "p" });
    assert.ok(JSON.stringify(r).length <= 12_000);
    assert.equal(r.truncated, true);
    assert.ok(r.node.config.prompt.endsWith(domain.CUT));
  });

  it("列表：按名称搜索，只列看得到的；校验错误定位到节点", async () => {
    const { items, total } = await ok("workflow_list", { q: "周报" });
    assert.deepEqual([total, items[0].id, items[0].name, items[0].role], [1, WF, "周报汇总", "OWNER"]);
    assert.equal((await ok("workflow_list", { q: "没有" })).total, 0);
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start(), ai("p", ""), end()], ["start>p", "p>end"])) } });
    const v = await ok("workflow_validate_draft", { workflowId: WF });
    assert.ok(!v.ok && v.issues.some((i: any) => i.nodeId === "p"));
  });
});
