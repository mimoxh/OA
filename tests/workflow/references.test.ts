// 工单 105、304：删除 HTTP 连接、MCP Server、外部数据库、Skill 前统一检查引用；看不到的流程只计数；删除与送审并发时不留下悬空引用
import "./setup-db";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on } from "node:events";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { deleteWorkflowConnection, listWorkflowConnections } from "@/lib/workflow/connect/connections";
import { deleteWorkflowDatabase } from "@/lib/workflow/connect/databases";
import { deleteWorkflowMcpServer, listWorkflowMcpServers } from "@/lib/workflow/connect/mcp-servers";
import { deleteWorkflowSkill, getWorkflowSkillHistory, listWorkflowSkills } from "@/lib/workflow/connect/skills";
import type { ReferenceKind } from "@/lib/workflow/connect/references-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { rollbackWorkflowVersion } from "@/lib/workflow/server/publish";
import { findReferences } from "@/lib/workflow/server/references";
import { def, end, raw, start } from "./core/helpers";

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}

before(async () => {
  await addUser("manager", ["workflow:manage", "workflow:view"]);
  await addUser("editor", ["workflow:view", "workflow:edit", "workflow:publish"]);
  await addUser("boss", ["admin"]);
  await db.approvalFlow.create({ data: { key: "workflow_publish", name: "工作流发布", system: true, steps: JSON.stringify([{ name: "审批", approverType: "user", approverId: "boss" }]) } });
});

beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.workflowSkill.deleteMany();
  await db.workflowMcpServer.deleteMany();
  await db.workflowConnection.deleteMany();
  await db.workflowDatabase.deleteMany();
  await addConnection("c");
  await db.workflowDatabase.create({ data: { id: "ext-db", name: "报表库", kind: "postgres", database: "reports", createdById: "manager" } });
  await db.workflowMcpServer.create({ data: { id: "m", name: "工单 MCP", url: "https://mcp.test/", createdById: "manager", tools: { create: { name: "t", schemaHash: "h", enabled: true } } } });
  await addSkill("s", "prompt", { agentId: "a", prompt: "写" });
});

const addConnection = (id: string) => db.workflowConnection.create({ data: { id, name: "工单系统", baseUrl: "https://api.test", allowedMethodsJson: '["GET"]', allowedPathPrefixesJson: '["/"]', createdById: "manager" } });
const addSkill = (id: string, kind: string, ...configs: unknown[]) =>
  db.workflowSkill.create({ data: { id, name: `技能 ${id}`, kind, createdById: "manager", revisions: { create: configs.map((c, i) => ({ revision: i + 1, configJson: JSON.stringify(c), createdById: "manager" })) } } });
const httpConfig = (connectionId: string) => ({ connectionId, method: "GET", url: "/a", headers: [], body: "" });

const NODES = { connection: raw("n", "http", httpConfig("c")), mcp_server: raw("n", "mcp", { serverId: "m", toolName: "t", args: [] }), database: raw("n", "sql", { source: "external", databaseId: "ext-db", statement: "SELECT 1", params: [], maxRows: 200, timeoutMs: 5_000 }), skill: raw("n", "skill", { skillId: "s", args: [] }) };
const IDS: Record<ReferenceKind, string> = { connection: "c", mcp_server: "m", database: "ext-db", skill: "s" };
const KINDS = Object.keys(IDS) as ReferenceKind[];
const flowOf = (node: ReturnType<typeof raw>) => JSON.stringify(def([start([]), node, end()], ["start>n", "n>end"]));
const remove = (kind: ReferenceKind) => ({ connection: deleteWorkflowConnection, mcp_server: deleteWorkflowMcpServer, database: deleteWorkflowDatabase, skill: deleteWorkflowSkill })[kind](db, "manager", IDS[kind]);
const find = (kind: ReferenceKind, id = IDS[kind]) => findReferences(db, "manager", kind, id);

const addFlow = (id: string, draftJson = "{}", ownerId = "manager") => db.workflow.create({ data: { id, name: `流程 ${id}`, ownerId, draftJson } });
async function addVersion(workflowId: string, version: number, status: string, definitionJson: string, { publish = false, dependencies = [] as unknown[] } = {}) {
  const v = await db.workflowVersion.create({ data: { workflowId, version, status, definitionJson, dependenciesJson: JSON.stringify(dependencies), contentHash: "h", runAsUserId: "editor", submittedById: "editor" } });
  if (publish) await db.workflow.update({ where: { id: workflowId }, data: { publishedVersionId: v.id } });
  return v;
}
const addRun = (workflowId: string, status: string, definitionJson: string, versionId: string | null = null) =>
  db.workflowRun.create({ data: { workflowId, versionId, status, definitionJson, mode: versionId ? "LIVE" : "TRIAL", triggerKind: "MANUAL", runAsUserId: "editor" } });

describe("检查范围", () => {
  for (const kind of KINDS) {
    const json = flowOf(NODES[kind]);
    it(`${kind}：草稿、待审版本、生效版本、未结束的运行都阻止删除，并标明来源`, async () => {
      await addFlow("draft", json);
      await addFlow("pending");
      await addVersion("pending", 1, "PENDING", json);
      await addFlow("live");
      await addVersion("live", 1, "APPROVED", json, { publish: true });
      for (const status of ["QUEUED", "RUNNING", "WAITING"]) {
        await addFlow(status);
        await addRun(status, status, json);
      }
      const refs = await find(kind);
      const places = { draft: ["draft"], pending: ["pending"], live: ["published"], QUEUED: ["run"], RUNNING: ["run"], WAITING: ["run"] };
      assert.deepEqual(Object.fromEntries(refs.workflows.map((w) => [w.id, w.places])), places);
      assert.deepEqual([refs.hidden, refs.skills], [0, []]);
      // 逐个去掉，剩最后一个时仍不能删
      const ids = Object.keys(places);
      for (const [i, id] of ids.entries()) {
        await assert.rejects(remove(kind), new RegExp(`${ids.length - i} 个流程.*不能删除.*停用`), id);
        await db.workflow.delete({ where: { id } });
      }
      await remove(kind);
    });

    it(`${kind}：历史版本、未通过的版本与已结束的运行不阻止删除`, async () => {
      await addFlow("wf");
      const old = await addVersion("wf", 1, "APPROVED", json);
      await addVersion("wf", 2, "REJECTED", json);
      await addVersion("wf", 3, "WITHDRAWN", json);
      await addVersion("wf", 4, "APPROVED", "{}", { publish: true });
      for (const status of ["SUCCEEDED", "REJECTED", "FAILED", "CANCELLED"]) await addRun("wf", status, json, old.id);
      assert.deepEqual(await find(kind), { workflows: [], hidden: 0, skills: [] });
      await remove(kind);
    });
  }

  it("无法识别的定义里出现过 id 时按引用处理", async () => {
    await addFlow("odd", '{"schemaVersion":99,"nodes":[{"config":{"connectionId":"c"}}]}');
    assert.equal((await find("connection")).workflows.length, 1);
    await assert.rejects(remove("connection"), /不能删除/);
    const [view] = await listWorkflowConnections(db, "manager");
    assert.deepEqual(view.usedBy, { workflows: 1, skills: 0 }, "列表的计数与能否删除一致");
  });
});

describe("经由 Skill 的引用", () => {
  it("最新修订阻止删除；旧修订只有还被使用时才阻止", async () => {
    await addConnection("c2");
    await addSkill("h", "http", httpConfig("c"), httpConfig("c2"));
    assert.deepEqual((await find("connection", "c2")).skills, [{ id: "h", name: "技能 h" }]);
    await assert.rejects(deleteWorkflowConnection(db, "manager", "c2"), /1 个 Skill/);
    assert.deepEqual(await find("connection", "c"), { workflows: [], hidden: 0, skills: [] });

    await addFlow("wf");
    const skill = flowOf(raw("n", "skill", { skillId: "h", args: [] }));
    const live = await addVersion("wf", 1, "APPROVED", skill, { publish: true, dependencies: [{ kind: "skill", id: "h", name: "x", revision: 1, effect: "read" }] });
    assert.deepEqual((await find("connection", "c")).workflows.map((w) => [w.id, w.places]), [["wf", ["published"]]]);
    await assert.rejects(remove("connection"), /1 个流程/);

    // 换了生效版本，但旧版本还有运行没结束
    await addVersion("wf", 2, "APPROVED", "{}", { publish: true });
    const run = await addRun("wf", "WAITING", skill, live.id);
    assert.deepEqual((await find("connection", "c")).workflows.map((w) => w.places), [["run"]]);
    await db.workflowRun.update({ where: { id: run.id }, data: { status: "SUCCEEDED" } });
    await remove("connection");
  });

  it("MCP Server 同样检查 Skill", async () => {
    await addSkill("k", "mcp", { serverId: "m", toolName: "t", args: [] });
    await assert.rejects(remove("mcp_server"), /1 个 Skill/);
    assert.deepEqual((await listWorkflowMcpServers(db, "manager"))[0].usedBy, { workflows: 0, skills: 1 });
    await db.workflowSkill.delete({ where: { id: "k" } });
    await remove("mcp_server");
  });
});

describe("看不到的流程", () => {
  it("只计数，不返回名称与 id", async () => {
    for (const kind of KINDS) {
      await db.workflow.deleteMany();
      await addFlow("mine", flowOf(NODES[kind]));
      await db.workflow.create({ data: { id: "secret-id", name: "并购机密", ownerId: "editor", draftJson: flowOf(NODES[kind]) } });
      const refs = await find(kind);
      assert.deepEqual([refs.workflows.map((w) => w.name), refs.hidden], [["流程 mine"], 1]);
      const e = await remove(kind).then(() => null, String);
      for (const text of [JSON.stringify(refs), e!]) assert.ok(!/并购机密|secret-id/.test(text), text);
      assert.match(e!, /2 个流程/);
    }
    const history = await getWorkflowSkillHistory(db, "manager", "s");
    assert.deepEqual([history.usage.map((u) => u.name), history.hiddenUsage], [["流程 mine"], 1]);
    assert.ok(!/并购机密|secret-id/.test(JSON.stringify(history)));
    assert.equal((await listWorkflowSkills(db, "manager"))[0].usedBy, 2);
  });

  it("成为成员后可以看到名称", async () => {
    await db.workflow.create({ data: { id: "team", name: "团队流程", ownerId: "editor", draftJson: flowOf(NODES.connection), members: { create: { userId: "manager", role: "VIEWER" } } } });
    assert.deepEqual((await find("connection")).workflows.map((w) => w.name), ["团队流程"]);
  });

  it("没有 workflow:manage 的人不能查引用，也不能借删除探测", async () => {
    for (const kind of KINDS) await assert.rejects(findReferences(db, "editor", kind, IDS[kind]), (e) => e instanceof WorkflowAccessError && e.code === "forbidden");
    await assert.rejects(deleteWorkflowConnection(db, "editor", "nope"), (e) => e instanceof WorkflowAccessError && e.code === "forbidden");
  });
});

describe("删除与送审并发", () => {
  /** 用回滚送审：草稿里没有引用，删除只能靠事务内复查发现待审版本 */
  async function setup() {
    await db.approvalInstance.deleteMany();
    await db.workflow.deleteMany();
    await db.workflowConnection.deleteMany();
    await addConnection("c");
    await addFlow("wf", "{}", "editor");
    return (await addVersion("wf", 1, "APPROVED", flowOf(NODES.connection))).id;
  }
  const rollback = (versionId: string) => rollbackWorkflowVersion(db, "editor", "wf", { versionId }).then(() => null, String);
  /** 送审成功则连接还在，删除成功则没有待审版本 */
  async function settled(submitError: string | null, deleteError: string | null) {
    const exists = !!(await db.workflowConnection.findUnique({ where: { id: "c" } }));
    const pending = await db.workflowVersion.count({ where: { status: "PENDING" } });
    assert.equal([submitError, deleteError].filter((e) => e === null).length, 1, `${submitError} / ${deleteError}`);
    assert.deepEqual([exists, pending], submitError === null ? [true, 1] : [false, 0]);
    assert.match((submitError ?? deleteError)!, submitError ? /不存在/ : /不能删除/);
  }

  it("同一进程：两种先后都只有一方成功", async () => {
    for (let round = 0; round < 6; round++) {
      const versionId = await setup();
      const calls = [() => rollback(versionId), () => remove("connection").then(() => null, String)];
      const order = round % 2 ? [1, 0] : [0, 1];
      const results: (string | null)[] = [];
      await Promise.all(order.map(async (i) => (results[i] = await calls[i]())));
      await settled(results[0], results[1]);
    }
  });

  it("两个进程：只有一方成功，另一方得到明确的原因", async () => {
    const other = fork(path.join(__dirname, "references-process.ts"), { env: process.env });
    const inbox = on(other, "message");
    const next = async () => ((await inbox.next()).value as [string | null])[0];
    try {
      await next();
      for (let round = 0; round < 10; round++) {
        const versionId = await setup();
        other.send("c");
        // 一半轮次等对方动手后再送审，两种先后都会出现
        const started = next();
        if (round % 2) await started;
        const mine = await rollback(versionId);
        await started;
        await settled(mine, await next());
      }
    } finally {
      other.kill();
    }
  });
});
