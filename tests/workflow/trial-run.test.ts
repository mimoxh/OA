// PRJ001-31 A7：试运行（草稿快照、单步、取消）、「运行已更新」事件的受众，以及谁能读到节点数据
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { isWorkflowRunEvent } from "@/lib/realtime/events";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError, saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { AI_PLAN_ACTION } from "@/lib/ai/actions/catalog";
import { AI_META_KEY, listWorkflowAgents, workflowActionOptions } from "@/lib/workflow/server/nodes";
import { queueRunUpdated, runUpdatePublisher } from "@/lib/workflow/server/run-events";
import { cancelWorkflowRun, runWorkflowTick, type RunnerOptions } from "@/lib/workflow/server/runner";
import { getWorkflowRun, getWorkflowRunNode, listWorkflowRuns, startTrialRun, stepWorkflowRun } from "@/lib/workflow/server/runs";
import { waitUntil } from "../wait";
import { cond, def, each, end, num, raw, set, start, str, type RawNode } from "./core/helpers";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "ai:use"];
const USERS = ["owner", "editor", "viewer", "outsider", "manager"] as const;
const WF = "wf";
const FIELDS = [{ key: "count", type: num }];
/** 开始 → a = count + 1 → 结束 */
const ADD_ONE = def([start(FIELDS), set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>a", "a>end"]);

type Published = { userIds: string[]; event: Record<string, unknown> };
let sink: Server;
let published: Published[] = [];

before(async () => {
  sink = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    published.push(...(JSON.parse(text) as { batch: Published[] }).batch);
    res.end("{}");
  });
  await new Promise<void>((r) => sink.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;
  for (const id of USERS) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
after(() => new Promise((r) => sink.close(r)));

const setPerms = (user: string, perms: string[]) => db.role.update({ where: { id: `role-${user}` }, data: { permissions: JSON.stringify(perms) } });
const setPlugin = (enabled: boolean) => db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled }, update: { enabled } });

beforeEach(async () => {
  published = [];
  await setPlugin(true);
  for (const id of USERS) {
    await setPerms(id, id === "manager" ? ["workflow:view", "workflow:manage"] : PERMS);
    await db.user.update({ where: { id }, data: { active: true } });
  }
  await db.workflow.deleteMany();
  await db.workflow.create({
    data: { id: WF, name: "试算", ownerId: "owner", members: { create: [{ userId: "editor", role: "EDITOR" }, { userId: "viewer", role: "VIEWER" }] } },
  });
  await draft(ADD_ONE);
});

const revision = async () => (await db.workflow.findUniqueOrThrow({ where: { id: WF } })).draftRevision;
const draft = async (definition: { nodes: RawNode[] }) => saveWorkflowDraft(db, "owner", WF, { definition, baseRevision: await revision() });
const tick = (opts: RunnerOptions = {}) => runWorkflowTick(db, new Date(), opts);
const trial = async (user = "editor", input: unknown = { count: 1 }, step = false) => (await startTrialRun(db, user, WF, { input, baseRevision: await revision(), step })).id;
const runRow = (id: string) => db.workflowRun.findUniqueOrThrow({ where: { id } });
const nodesOf = async (id: string) => (await getWorkflowRun(db, "editor", id)).content!.nodes.map((n) => `${n.nodeId}${n.iterationKey && `@${n.iterationKey}`}:${n.status}`);
const detail = async (runId: string, nodeId: string, iterationKey = "", user = "editor") => {
  const row = await db.workflowNodeRun.findFirstOrThrow({ where: { runId, nodeId, iterationKey } });
  return getWorkflowRunNode(db, user, runId, row.id);
};
async function codeOf(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (e) {
    assert.ok(e instanceof WorkflowAccessError || e instanceof WorkflowDefinitionError, String(e));
    return e.code;
  }
}

describe("试运行", () => {
  it("用草稿快照；开始后再改草稿不影响本次", async () => {
    const id = await trial();
    await draft(def([start(FIELDS), set("a", "nodes.start.count * 100"), end("nodes.a.v")], ["start>a", "a>end"]));
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    const row = await runRow(id);
    assert.deepEqual([row.mode, row.versionId, row.runAsUserId, row.startedById], ["TRIAL", null, "editor", "editor"]);
    assert.deepEqual((await detail(id, "end")).output, { out: 2 });
  });

  it("草稿在打开后被别人改过时不运行，提示刷新", async () => {
    const old = await revision();
    await draft(ADD_ONE);
    assert.equal(await codeOf(() => startTrialRun(db, "editor", WF, { input: { count: 1 }, baseRevision: old, step: false })), "draft_conflict");
    assert.equal(await db.workflowRun.count(), 0);
  });

  it("没填完整的流程、已归档的流程、不合要求的输入都不运行", async () => {
    assert.equal(await codeOf(() => trial("editor", {})), "invalid_input");
    assert.equal(await codeOf(() => trial("editor", { count: "一" })), "invalid_input");
    await draft(def([start([]), raw("w", "ai", { prompt: "写", output: { mode: "text" } }), end()], ["start>w", "w>end"]));
    assert.equal(await codeOf(() => trial("editor", {})), "invalid_definition");
    await db.workflow.update({ where: { id: WF }, data: { archivedAt: new Date() } });
    assert.equal(await codeOf(() => trial()), "archived");
    assert.equal(await db.workflowRun.count(), 0);
  });

  it("只有能编辑的人可以试运行", async () => {
    assert.equal(await codeOf(() => trial("viewer")), "role_insufficient");
    assert.equal(await codeOf(() => trial("outsider")), "not_found");
    await setPerms("editor", ["workflow:view", "workflow:run"]);
    assert.equal(await codeOf(() => trial("editor")), "forbidden");
    assert.equal(await db.workflowRun.count(), 0);
    // 旧版留下的停用记录不影响试运行
    await setPlugin(false);
    assert.equal(await codeOf(() => trial("owner")), null);
  });

  it("失败时 WorkflowRun.error 只存类别代码，明细只在节点上", async () => {
    await draft(def([start(FIELDS), set("a", "1 / nodes.start.count"), end()], ["start>a", "a>end"]));
    const id = await trial("editor", { count: 0 });
    await tick();
    const row = await runRow(id);
    assert.deepEqual([row.status, row.error], ["FAILED", "expression_error"]);
    const view = await getWorkflowRun(db, "editor", id);
    assert.equal(view.error, "expression_error");
    const failed = view.content!.nodes.find((n) => n.nodeId === "a")!;
    assert.deepEqual([failed.status, failed.error?.code], ["FAILED", "expression_error"]);
    assert.ok(failed.error!.message);
  });
});

describe("单步执行", () => {
  it("每次走一个节点，走完最后一个就结束", async () => {
    const id = await trial("editor", { count: 1 }, true);
    await tick();
    assert.deepEqual(await nodesOf(id), ["start:SUCCEEDED"]);
    const paused = await getWorkflowRun(db, "editor", id);
    assert.deepEqual([paused.status, paused.paused, paused.can.step], ["WAITING", true, true]);
    assert.equal((await tick()).length, 0, "停下后不会自己往下走");
    await stepWorkflowRun(db, "editor", id, "one");
    await tick();
    assert.deepEqual(await nodesOf(id), ["start:SUCCEEDED", "a:SUCCEEDED"]);
    await stepWorkflowRun(db, "editor", id, "one");
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    assert.match(await stepWorkflowRun(db, "editor", id, "one").then(() => "", (e: Error) => e.message), /已经结束|正在执行/);
  });

  it("可以改为一直运行到结束", async () => {
    const id = await trial("editor", { count: 1 }, true);
    await tick();
    await stepWorkflowRun(db, "editor", id, "rest");
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
  });

  it("循环体与分支也逐个走，跳过的节点不算一步", async () => {
    await draft(
      def(
        [start([{ key: "rows", type: { type: "array", items: num } }]), each("l", "nodes.start.rows", "nodes.x.v"), set("x", "loops.l.item * 2", num, "l"), cond("c", "nodes.l.count > 5"), set("big", "1"), end("nodes.l.results")],
        ["start>l", "l>c", "c:yes>big", "big>end", "c:else>end"],
      ),
    );
    const id = await trial("editor", { rows: [1, 2] }, true);
    const steps: string[] = [];
    for (let i = 0; i < 10; i++) {
      const [r] = await tick();
      steps.push((await getWorkflowRun(db, "editor", id)).content!.nodes.filter((n) => n.startedAt).map((n) => n.nodeId + (n.iterationKey && `@${n.iterationKey}`)).at(-1)!);
      if (r.status !== "WAITING") break;
      await stepWorkflowRun(db, "editor", id, "one");
    }
    assert.deepEqual(steps, ["start", "l", "x@0", "x@1", "c", "end"]);
    assert.ok((await nodesOf(id)).includes("big:SKIPPED"));
    assert.deepEqual((await detail(id, "end")).output, { out: [2, 4] });
    const inner = await detail(id, "x", "1");
    assert.deepEqual(inner.variables, [
      { name: "loops.l", value: { index: 1, item: 2 } },
      { name: "nodes.start", value: { rows: [1, 2] } },
    ]);
  });

  it("只有发起人能继续，且仍须能编辑", async () => {
    const id = await trial("editor", { count: 1 }, true);
    await tick();
    assert.equal(await codeOf(() => stepWorkflowRun(db, "owner", id, "one")), "role_insufficient");
    assert.equal(await codeOf(() => stepWorkflowRun(db, "outsider", id, "one")), "not_found");
    await db.workflowMember.updateMany({ where: { userId: "editor" }, data: { role: "VIEWER" } });
    assert.equal(await codeOf(() => stepWorkflowRun(db, "editor", id, "one")), "role_insufficient");
    assert.equal((await getWorkflowRun(db, "editor", id)).can.step, false);
  });
});

describe("取消", () => {
  it("排队中与单步停下的运行都能取消，之后不再执行", async () => {
    const queued = await trial();
    assert.equal((await getWorkflowRun(db, "editor", queued)).can.cancel, true);
    await cancelWorkflowRun(db, "editor", queued);
    const paused = await trial("editor", { count: 1 }, true);
    await tick();
    await cancelWorkflowRun(db, "editor", paused);
    assert.equal((await tick()).length, 0);
    assert.deepEqual([(await runRow(queued)).status, (await runRow(paused)).status], ["CANCELLED", "CANCELLED"]);
    assert.equal((await getWorkflowRun(db, "editor", paused)).can.cancel, false);
    assert.match(await stepWorkflowRun(db, "editor", paused, "one").then(() => "", (e: Error) => e.message), /已经结束/);
  });
});

describe("读取运行", () => {
  it("发起人看得到输入、输出、变量与 AI 用量；开始节点之前没有变量", async () => {
    const id = await trial();
    await tick();
    const a = await detail(id, "a");
    assert.deepEqual([a.output, a.ai, a.variables], [{ v: 2 }, null, [{ name: "nodes.start", value: { count: 1 } }]]);
    assert.deepEqual((await detail(id, "start")).input, { count: 1 });
    assert.deepEqual((await detail(id, "start")).variables, []);
    // AI 用量单独给出，不混在输出里
    const row = await db.workflowNodeRun.findFirstOrThrow({ where: { runId: id, nodeId: "a" } });
    const meta = { agent: "助手", model: "m", calls: 1, usage: null };
    await db.workflowNodeRun.update({ where: { id: row.id }, data: { outputJson: JSON.stringify({ text: "好", [AI_META_KEY]: meta }) } });
    const withAi = await detail(id, "a");
    assert.deepEqual([withAi.output, withAi.ai], [{ text: "好" }, meta]);
    assert.deepEqual((await detail(id, "end")).variables.find((v) => v.name === "nodes.a")?.value, { text: "好" });
  });

  it("其他成员、所有者与管理员只看得到状态与错误类别", async () => {
    const id = await trial();
    await tick();
    for (const user of ["owner", "viewer", "manager"]) {
      const view = await getWorkflowRun(db, user, id);
      assert.deepEqual([view.status, view.content, view.can], ["SUCCEEDED", null, { open: user !== "manager", cancel: false, step: false }], user);
      assert.equal(JSON.stringify(view).includes("nodes.start"), false);
      assert.equal(await codeOf(() => detail(id, "a", "", user)), "payload_forbidden", user);
    }
    for (const fn of [() => getWorkflowRun(db, "outsider", id), () => detail(id, "a", "", "outsider"), () => listWorkflowRuns(db, "outsider", WF)]) assert.equal(await codeOf(fn), "not_found");
    await db.workflowMember.deleteMany({ where: { userId: "editor" } });
    assert.equal(await codeOf(() => detail(id, "a")), "not_found", "移出流程后本人也读不到");
  });

  it("不能用自己的运行 id 读别的运行的节点；保留期过后不再给出正文", async () => {
    const mine = await trial();
    const other = await trial("owner");
    await tick();
    await tick();
    const foreign = await db.workflowNodeRun.findFirstOrThrow({ where: { runId: other, nodeId: "a" } });
    assert.equal(await codeOf(() => getWorkflowRunNode(db, "editor", mine, foreign.id)), "not_found");
    await db.workflowNodeRun.updateMany({ where: { runId: mine }, data: { payloadExpiresAt: new Date(0) } });
    const old = await detail(mine, "a");
    assert.deepEqual([old.expired, old.input, old.output, old.variables], [true, null, null, []]);
  });

  it("最近的运行按时间倒序，标出是不是自己发起的", async () => {
    const first = await trial("owner");
    await db.workflowRun.update({ where: { id: first }, data: { createdAt: new Date(Date.now() - 60_000) } });
    const second = await trial("editor");
    const { items: list } = await listWorkflowRuns(db, "editor", WF);
    assert.deepEqual(list.map((r) => [r.id, r.mine]), [[second, true], [first, false]]);
  });
});

describe("「运行已更新」事件", () => {
  const ids = () => [...new Set(published.flatMap((p) => p.userIds))].sort();

  it("只发给能编辑的人；没有编辑权或账号停用时收不到，旧的停用记录不影响", async () => {
    const id = await trial();
    const send = async () => {
      published = [];
      await (await withRealtimeBuffer(() => queueRunUpdated(db, id))).flush();
      return ids();
    };
    assert.deepEqual(await send(), ["editor", "owner"]);
    await setPerms("owner", ["workflow:view"]);
    assert.deepEqual(await send(), ["editor"]);
    await db.user.update({ where: { id: "editor" }, data: { active: false } });
    assert.deepEqual(await send(), []);
    await setPerms("owner", PERMS);
    await setPlugin(false);
    assert.deepEqual(await send(), ["owner"]);
  });

  it("正式运行发给能查看流程的成员", async () => {
    const { id } = await createWorkflowRun(db, { workflowId: WF, versionId: null, definitionJson: JSON.stringify(ADD_ONE), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", startedById: "owner", input: { count: 1 } });
    await (await withRealtimeBuffer(() => queueRunUpdated(db, id))).flush();
    assert.deepEqual(ids(), ["editor", "owner", "viewer"]);
  });

  it("只带编号与状态，不带任何正文；执行中与结束后都会发出", async () => {
    await draft(def([start([{ key: "text", type: str }]), set("a", "nodes.start.text", str), end("nodes.a.v")], ["start>a", "a>end"]));
    const id = await trial("editor", { text: "机密内容" });
    await tick({ onUpdate: runUpdatePublisher(db) });
    await waitUntil(() => published.some((p) => p.event.status === "SUCCEEDED"), "运行结束的事件");
    for (const { event, userIds } of published) {
      assert.ok(isWorkflowRunEvent(event as { type: string }));
      assert.deepEqual(Object.keys(event).sort(), ["runId", "status", "type", "workflowId"]);
      assert.deepEqual([event.runId, event.workflowId], [id, WF]);
      assert.deepEqual([...userIds].sort(), ["editor", "owner"]);
    }
    assert.equal(JSON.stringify(published).includes("机密"), false);
  });

  it("开始、单步与取消时也会通知", async () => {
    const during = async (fn: () => Promise<unknown>) => {
      published = [];
      await (await withRealtimeBuffer(fn)).flush();
      return published.map((p) => p.event.status);
    };
    let id = "";
    assert.deepEqual(await during(async () => (id = await trial("editor", { count: 1 }, true))), ["QUEUED"]);
    await tick();
    assert.deepEqual(await during(() => stepWorkflowRun(db, "editor", id, "one")), ["QUEUED"]);
    assert.deepEqual(await during(() => cancelWorkflowRun(db, "editor", id)), ["CANCELLED"]);
  });
});

describe("编辑器的可选项", () => {
  it("助手只列本人能用的，不含 Hermes 与停用的；带上可选的模型", async () => {
    const provider = (id: string, data: object = {}) => db.aiProvider.create({ data: { id, name: id, kind: "OPENAI_COMPATIBLE", baseUrl: "http://127.0.0.1:1", models: '["m1","m2","embed"]', defaultModel: "m1", scope: "SYSTEM", ...data } });
    const agent = async (id: string, data: object = {}) => {
      await db.user.create({ data: { id: `bot-${id}`, email: `bot-${id}@x.test`, name: id, passwordHash: "h", isBot: true, roleId: "role-owner" } });
      await db.aiAgent.create({ data: { id, botUserId: `bot-${id}`, providerId: "p1", createdById: "owner", visibility: "ALL", ...data } });
    };
    await provider("p1");
    await provider("p2", { kind: "HERMES" });
    await provider("p3", { enabled: false });
    await db.aiModelCapability.create({ data: { providerId: "p1", model: "embed", capability: "EMBEDDING" } as never });
    await agent("shared");
    await agent("mine", { visibility: "PRIVATE", createdById: "editor" });
    await agent("theirs", { visibility: "PRIVATE" });
    await agent("off", { enabled: false });
    await agent("hermes", { providerId: "p2" });
    await agent("no-provider", { providerId: "p3" });
    assert.deepEqual(await listWorkflowAgents(db, "editor"), [
      { id: "mine", name: "mine", model: "m1", models: ["m1", "m2"] },
      { id: "shared", name: "shared", model: "m1", models: ["m1", "m2"] },
    ]);
    await setPerms("editor", ["workflow:view", "workflow:edit"]);
    assert.deepEqual(await listWorkflowAgents(db, "editor"), []);
  });

  it("动作标出读写与等级，带参数说明；不含复合计划", () => {
    const options = workflowActionOptions();
    const names = options.map((o) => o.key);
    assert.ok(names.length > 5);
    assert.ok(options.every((o) => (o.effect === "read") === !o.risks.length));
    assert.ok(names.includes("pms_create_task") && !names.includes(AI_PLAN_ACTION));
    assert.ok(options.some((o) => o.params.some((p) => p.description)));
  });
});
