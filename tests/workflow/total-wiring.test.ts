// 工单 404：JS、SQL、等待、子流程四种节点接进定义、校验、送审与执行之后的总验收；重点是权限、不可信内容、防环与送审内容
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewList } from "@/components/workflow/review-list";
import { encryptApiKey } from "@/lib/ai/secret";
import { db } from "@/lib/db";
import { actOnApproval } from "@/lib/services/approval";
import { APPROVAL_FLOW_TEMPLATES } from "@/lib/setup/defaults";
import { upgradeSkillInDrafts } from "@/lib/workflow/connect/skills";
import { parseDefinition } from "@/lib/workflow/core/schema";
import type { WorkflowNodeType } from "@/lib/workflow/core/types";
import { systemInputs, untrustedSystemIssues } from "@/lib/workflow/core/untrusted";
import { availableReferences } from "@/lib/workflow/core/validate";
import { NODE_GROUPS, initialConfig, nodeKind, nodeSummary, outletsOf } from "@/lib/workflow/editor/node-catalog";
import { renameReferences } from "@/lib/workflow/editor/references";
import { REVIEW_FIELD, readReviewItems } from "@/lib/workflow/publish-shared";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError, saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import { loadEditorOptions } from "@/lib/workflow/server/editor-options";
import { NODE_ADAPTERS, nodeProblem } from "@/lib/workflow/server/nodes";
import { previewWorkflowPublish, rollbackWorkflowVersion, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { startPublishedRun, startTrialRun } from "@/lib/workflow/server/runs";
import { getWorkflowNode } from "@/lib/workflow/server/tools/nodes";
import { patchWorkflowDraft, previewWorkflowPatch } from "@/lib/workflow/server/tools/patch-draft";
import { ai, brief, def, each, end, issuesOf, raw, set, start, str, type RawNode } from "./core/helpers";

const BASE = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "ai:use", "crm:view"];
const SECRET = "pg-secret-9f2k";
const LIMITS = { maxRows: 200, timeoutMs: 5_000 };
const CODE = 'function main(input) {\n  // 第二行也要让审批人看到\n  return { doubled: input.n * 2, note: "原样" };\n}\n';

type Pair = { key: string; value: string };
const js = (id: string, code = CODE, inputs: Pair[] = [{ key: "n", value: "21" }]) => raw(id, "js", { code, inputs, timeoutMs: 1_000, memoryMb: 32 });
const oa = (id: string, statement = "SELECT count(*) AS total FROM oa_customer", params: Pair[] = []) => raw(id, "sql", { source: "oa", statement, params, ...LIMITS });
const external = (id: string, databaseId: string | null, statement = "SELECT id, name FROM item ORDER BY id", params: Pair[] = []) => raw(id, "sql", { source: "external", databaseId, statement, params, ...LIMITS });
const delay = (id: string, config: Record<string, unknown> = { mode: "duration", amount: 3, unit: "day" }) => raw(id, "delay", config);
const subflow = (id: string, workflowId?: string, args: Pair[] = []) => raw(id, "subflow", { ...(workflowId ? { workflowId } : {}), args });
const system = (id: string, text: string) => raw(id, "ai", { agentId: "helper", system: text, prompt: "写", output: { mode: "text" } });
/** start → 各节点 → end */
const line = (nodes: RawNode[], fields: Parameters<typeof start>[0] = [], out = "") => {
  const ids = ["start", ...nodes.map((n) => n.id), "end"];
  return def([start(fields), ...nodes, end(out)], ids.slice(1).map((id, i) => `${ids[i]}>${id}`));
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-wiring-"));
const file = path.join(dir, "ext.db");

before(async () => {
  const ext = new Database(file);
  ext.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO item (name) VALUES ('甲'), ('乙');");
  ext.close();
  const users: [string, string[]][] = [["manager", [...BASE, "workflow:manage"]], ["editor", BASE], ["boss", ["oa:view"]], ["outsider", BASE], ["bot", []]];
  for (const [id, perms] of users) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.approvalFlow.create({ data: { key: "workflow_publish", name: "工作流发布", system: true, formSchema: "[]", steps: JSON.stringify([{ name: "审批", approverType: "user", approverId: "boss" }]) } });
  const common = { createdById: "manager", enabled: true };
  await db.workflowDatabase.create({ data: { id: "ro", name: "只读库", kind: "sqlite", database: file, accessMode: "READ_ONLY", tlsMode: "DISABLE", ...common } });
  await db.workflowDatabase.create({ data: { id: "rw", name: "订单库", kind: "sqlite", database: file, accessMode: "READ_WRITE", tlsMode: "DISABLE", ...common } });
  await db.workflowDatabase.create({ data: { id: "off", name: "停用库", kind: "sqlite", database: file, accessMode: "READ_WRITE", tlsMode: "DISABLE", ...common, enabled: false } });
  await db.workflowDatabase.create({ data: { id: "pg", name: "远程库", kind: "postgres", host: "db.corp.test", port: 5432, username: "oa", database: "d", secretEncrypted: encryptApiKey(SECRET), accessMode: "READ_ONLY", tlsMode: "VERIFY", ...common } });
  await db.workflowConnection.create({ data: { id: "conn", name: "工单系统", baseUrl: "https://api.test", allowedMethodsJson: '["GET","POST"]', allowedPathPrefixesJson: '["/"]', createdById: "manager" } });
  await db.customer.create({ data: { id: "c1", code: "C1", name: "客户甲", ownerId: "manager" } }).catch(() => db.customer.create({ data: { id: "c1", code: "C1", name: "客户甲" } }));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.approvalInstance.deleteMany();
});

async function flow(id: string, draft: object, ownerId = "manager") {
  const others = ["manager", "editor"].filter((u) => u !== ownerId);
  await db.workflow.create({ data: { id, name: `流程${id}`, ownerId, draftJson: JSON.stringify(draft), draftRevision: 1, members: { create: others.map((userId) => ({ userId, role: "EDITOR" })) } } });
}
const setDraft = (id: string, draft: object) => db.workflow.update({ where: { id }, data: { draftJson: JSON.stringify(draft) } });
const row = (id: string) => db.workflow.findUniqueOrThrow({ where: { id } });
const submit = async (id: string, userId = "manager") => submitWorkflowVersion(db, userId, id, { baseRevision: (await row(id)).draftRevision });
const preview = async (id: string, userId = "manager") => previewWorkflowPublish(db, userId, id, { baseRevision: (await row(id)).draftRevision });
async function approve(approvalId: string) {
  const task = await db.approvalTask.findFirstOrThrow({ where: { instanceId: approvalId, status: "PENDING" } });
  await db.$transaction((tx) => actOnApproval(tx, { taskId: task.id, userId: "boss", action: "APPROVE" }));
}
async function publish(id: string, draft?: object) {
  if (draft) await setDraft(id, draft);
  const v = await submit(id);
  await approve(v.approvalId!);
  await db.workflow.update({ where: { id }, data: { enabled: true } });
  return v;
}
const save = async (id: string, definition: object, userId = "manager") => saveWorkflowDraft(db, userId, id, { definition, baseRevision: (await row(id)).draftRevision });
const denied = (work: Promise<unknown>) => assert.rejects(work, (e) => e instanceof WorkflowAccessError && e.status === 403 && /workflow:manage/.test(e.message));
/** 送审被拒的各条说明 */
async function refused(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (e) {
    assert.ok(e instanceof WorkflowDefinitionError, String(e));
    return [e.message, ...e.issues.map((i) => `${i.nodeId}|${i.field}|${i.message}`)].join("\n");
  }
  return assert.fail("应当被拒绝");
}
/** 反复轮询直到运行结束；每次前进 6 分钟，等待子流程的兜底轮询也会到期 */
async function finish(id: string) {
  let now = Date.now();
  for (let i = 0; i < 12; i++) {
    await runWorkflowTick(db, new Date(now), { adapters: NODE_ADAPTERS });
    const run = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
    if (!["QUEUED", "RUNNING", "WAITING"].includes(run.status)) {
      const of = (nodeId: string) => run.nodeRuns.find((n) => n.nodeId === nodeId);
      return { status: run.status, output: (nodeId: string) => JSON.parse(of(nodeId)?.outputJson ?? "null"), error: (nodeId: string) => parseNodeError(of(nodeId)?.error ?? null) };
    }
    now += 6 * 60_000;
  }
  return assert.fail("运行没有结束");
}

// ───────────── 定义与校验 ─────────────

describe("定义与校验", () => {
  const NEW: WorkflowNodeType[] = ["js", "sql", "delay", "subflow"];

  it("每种节点都有目录、适配器与合法的初始配置；子流程有「未通过」出口", () => {
    // OA 动作按业务模块分成多个条目，所以比较的是种类
    const listed = new Set(NODE_GROUPS.flatMap((g) => g.kinds.map((k) => k.type)));
    assert.deepEqual([...listed].sort(), [...Object.keys(NODE_ADAPTERS), "loop"].sort());
    for (const type of NEW) {
      const node = { id: "x", name: "", position: { x: 0, y: 0 }, ...initialConfig(type) };
      const parsed = parseDefinition({ schemaVersion: 1, nodes: [node], edges: [] });
      assert.ok(parsed.ok, JSON.stringify(parsed));
      assert.ok(nodeKind(type).label && nodeSummary(parsed.definition.nodes[0]), type);
      assert.deepEqual(outletsOf(parsed.definition.nodes[0]).map((o) => o.id), type === "subflow" ? [null, "rejected"] : [null]);
    }
    assert.deepEqual(brief(def([start([]), subflow("s", "w"), set("a"), end()], ["start>s", "s>end", "s:rejected>a", "a>end"])), []);
    assert.deepEqual(brief(def([start([]), js("s"), set("a"), end()], ["start>s", "s>end", "s:rejected>a", "a>end"])), ["||invalid_edge"]);
  });

  it("没填完可以存草稿，送审前逐项指出", () => {
    const d = line([js("j", " ", [{ key: "n", value: "" }]), external("q", null, ""), oa("o", " "), delay("w", { mode: "until", until: "" }), subflow("s", undefined, [{ key: "a", value: "" }])]);
    assert.deepEqual(brief(d), []);
    assert.deepEqual(brief(d, { mode: "publish" }), [
      "j|config.code|required", "j|config.inputs.0.value|required", "q|config.databaseId|required", "q|config.statement|required", "o|config.statement|required", "w|config.until|required", "s|config.workflowId|required", "s|config.args.0.value|required",
    ]);
  });

  it("上限、变量名、重复与引用错误都定位到字段", () => {
    const bad = (node: RawNode) => brief(line([node]), { mode: "publish" });
    assert.deepEqual(bad({ ...js("j"), config: { ...js("j").config, timeoutMs: 30_001, memoryMb: 1 } }), ["j|config.timeoutMs|out_of_range", "j|config.memoryMb|out_of_range"]);
    assert.deepEqual(bad({ ...oa("q"), config: { ...oa("q").config, maxRows: 1_001, timeoutMs: 1 } }), ["q|config.maxRows|out_of_range", "q|config.timeoutMs|out_of_range"]);
    assert.deepEqual(bad(delay("w", { mode: "duration", amount: 31, unit: "day" })), ["w|config.amount|out_of_range"]);
    assert.deepEqual(bad(oa("q", "SELECT :a", [{ key: "a", value: "1" }, { key: "a", value: "2" }])), ["q|config.params.1.key|duplicate_key"]);
    assert.deepEqual(bad(js("j", CODE, [{ key: "n", value: "nodes.nope.x" }])), ["j|config.inputs.0.value|unknown_node"]);
    assert.deepEqual(bad(delay("w", { mode: "until", until: "nodes.nope.x" })), ["w|config.until|unknown_node"]);
    assert.deepEqual(bad(delay("w", { mode: "until", until: "2030-01-01 09:00" })), []);
    for (const key of ["中文", "__proto__", "1a"]) assert.deepEqual(issuesOf(line([js("j", CODE, [{ key, value: "1" }])])).map((i) => i.code), ["invalid_schema"], key);
  });

  it("输出能被下游引用，类型正确；没有写入时 affectedRows 用 default 取备用值", () => {
    const d = parseDefinition(line([js("j"), external("q", "ro"), oa("o"), delay("w"), subflow("s", "x"), set("last")]));
    assert.ok(d.ok);
    const refs = availableReferences(d.definition, "last", "config.fields.0.value").map((r) => `${r.path}:${r.type.kind}`);
    assert.deepEqual(refs, ["nodes.j:any", "nodes.q.rows:array", "nodes.q.rowCount:number", "nodes.q.truncated:boolean", "nodes.q.affectedRows:number", "nodes.o.rows:array", "nodes.o.rowCount:number", "nodes.o.truncated:boolean", "nodes.w.until:string", "nodes.s.status:string", "nodes.s.runId:string", "nodes.s.output:any"]);
    assert.deepEqual(brief(line([external("q", "ro"), set("a", "nodes.q.affectedRows")])), ["a|config.fields.0.value|nullable"]);
  });

  it("复制节点时改写四种节点里的引用", () => {
    const d = parseDefinition(line([js("j", CODE, [{ key: "n", value: "nodes.a.v" }]), oa("o", "SELECT :x", [{ key: "x", value: "nodes.a.v" }]), external("q", "ro", "SELECT :x", [{ key: "x", value: "nodes.a.v" }]), delay("w", { mode: "until", until: "nodes.a.v" }), subflow("s", "x", [{ key: "t", value: "nodes.a.v" }])]));
    assert.ok(d.ok);
    for (const n of d.definition.nodes.slice(1, -1)) {
      const renamed = JSON.stringify(renameReferences(n, new Map([["a", "b"]])));
      assert.ok(renamed.includes("nodes.b.v") && !renamed.includes("nodes.a.v"), n.id);
    }
  });

  it("适配器的规则在送审前也查，并指出字段", () => {
    const problem = (node: RawNode) => {
      const d = parseDefinition(line([node]));
      assert.ok(d.ok);
      return nodeProblem(d.definition.nodes[1])?.field ?? null;
    };
    assert.deepEqual([js("j"), oa("o"), external("q", "ro"), delay("w"), subflow("s", "x")].map(problem), [null, null, null, null, null]);
    assert.deepEqual(
      [js("j", "return 1"), oa("o", "SELECT * FROM User"), oa("o", "SELECT :a"), external("q", ""), external("q", "ro", "DROP TABLE item"), delay("w", { mode: "duration", amount: 0, unit: "day" }), subflow("s")].map(problem),
      ["config.code", "config.statement", "config.statement", "config.databaseId", "config.statement", "config.amount", "config.workflowId"],
    );
  });
});

// ───────────── 不可信内容 ─────────────

describe("外部内容不能进系统提示词", () => {
  const codes = (nodes: RawNode[], fields: Parameters<typeof start>[0] = []) => brief(line(nodes, fields));
  const blocked = ["a|config.system|untrusted_system"];

  it("子流程的输出、外部数据库的结果", () => {
    assert.deepEqual(codes([subflow("s", "x"), system("a", "{{ json(nodes.s.output) }}")]), blocked);
    assert.deepEqual(codes([subflow("s", "x"), system("a", "{{ json(nodes.s) }}")]), blocked);
    assert.deepEqual(codes([external("q", "ro"), system("a", "{{ json(nodes.q.rows) }}")]), blocked);
    // 状态与运行编号由系统给出
    assert.deepEqual(codes([subflow("s", "x"), system("a", "{{ nodes.s.status }} {{ nodes.s.runId }}")]), []);
  });

  it("经脚本、OA 查询的参数、另一层转换或循环转手的也不行", () => {
    const relay = (source: string): RawNode[][] => [
      [js("t", CODE, [{ key: "n", value: source }]), system("a", "{{ json(nodes.t) }}")],
      [oa("t", "SELECT :x AS x", [{ key: "x", value: source }]), system("a", "{{ json(nodes.t.rows) }}")],
      [set("t", source, { type: "any" }), system("a", "{{ json(nodes.t.v) }}")],
    ];
    for (const nodes of relay("nodes.s.output")) assert.deepEqual(codes([subflow("s", "x"), ...nodes]), blocked, nodes[0].type);
    for (const nodes of relay("nodes.q.rows")) assert.deepEqual(codes([external("q", "ro"), ...nodes]), blocked, nodes[0].type);
    const looped = def([start([]), subflow("s", "x"), each("l", "[1]", "nodes.i.v"), set("i", "nodes.s.output", { type: "any" }, "l"), system("a", "{{ json(nodes.l.results) }}"), end()], ["start>s", "s>l", "l>a", "a>end"]);
    assert.deepEqual(brief(looped), blocked);
  });

  it("没有沾上外部内容的脚本、OA 查询与等待时刻照常可用；放进提示词也可以", () => {
    assert.deepEqual(codes([js("t"), oa("o"), delay("w"), system("a", "{{ json(nodes.t) }}{{ json(nodes.o.rows) }}{{ nodes.w.until }}")]), []);
    assert.deepEqual(codes([subflow("s", "x"), ai("a", "{{ json(nodes.s.output) }}")]), []);
  });

  it("算出哪些输入会进入系统提示词，转手的也算", () => {
    const d = parseDefinition(line([js("t", CODE, [{ key: "n", value: "nodes.start.role" }]), system("a", "{{ json(nodes.t) }}"), ai("b", "{{ nodes.start.topic }}")], [{ key: "role", type: str }, { key: "topic", type: str }]));
    assert.ok(d.ok);
    assert.deepEqual([...systemInputs(d.definition)], ["role"]);
    assert.deepEqual(untrustedSystemIssues(d.definition), []);
  });

  it("外部内容不能经子流程的输入绕进它的系统提示词，隔一层子流程也不行", async () => {
    await db.aiProvider.upsert({ where: { id: "prov" }, update: {}, create: { id: "prov", name: "服务", kind: "OPENAI_COMPATIBLE", baseUrl: "https://ai.test/v1", models: '["m"]', defaultModel: "m", scope: "SYSTEM", createdById: "manager" } });
    await db.aiAgent.upsert({ where: { id: "helper" }, update: {}, create: { id: "helper", botUserId: "bot", providerId: "prov", createdById: "manager", visibility: "ALL" } });
    const fields = [{ key: "role", type: str }, { key: "topic", type: str }];
    await flow("inner", line([system("a", "你是{{ nodes.start.role }}"), ai("b", "{{ nodes.start.topic }}")], fields));
    await publish("inner");
    await flow("mid", line([subflow("s", "inner", [{ key: "role", value: "nodes.start.who" }, { key: "topic", value: "nodes.start.what" }])], [{ key: "who", type: str }, { key: "what", type: str }]));
    await publish("mid");
    const from = "str(nodes.q.rowCount)";
    const pass = (target: string, keys: [string, string]) => line([external("q", "ro"), subflow("s", target, [{ key: keys[0], value: from }, { key: keys[1], value: '"普通"' }])]);
    for (const [target, guarded, free] of [["inner", "role", "topic"], ["mid", "who", "what"]] as const) {
      await flow(`p-${target}`, pass(target, [guarded, free]));
      assert.match(await refused(submit(`p-${target}`)), /s\|config\.args\.0\.value\|系统提示词/);
      await setDraft(`p-${target}`, pass(target, [free, guarded]));
      assert.ok((await submit(`p-${target}`)).id);
    }
  });
});

// ───────────── 权限 ─────────────

describe("SQL 节点要求 workflow:manage", () => {
  const plain = line([set("a")]);
  for (const [name, node] of [["OA 数据", oa("q")], ["外部数据库", external("q", "ro")]] as const) {
    it(`${name}：没有权限的编辑者不能保存、打补丁、试运行、送审`, async () => {
      await flow("w", plain, "editor");
      await denied(save("w", line([node]), "editor"));
      const ops = [{ op: "add_node", node: { id: "q", type: "sql", name: "查询", config: node.config } }];
      await denied(previewWorkflowPatch(db, "editor", "w", { baseRevision: 1, ops }));
      await denied(patchWorkflowDraft(db, "editor", "w", { baseRevision: 1, ops }));
      assert.deepEqual([(await row("w")).draftJson, (await row("w")).draftRevision], [JSON.stringify(plain), 1]);

      // 草稿由有权限的人加上 SQL 之后，没有权限的人同样不能改别处、运行或送审
      await save("w", line([node, set("a")]));
      await denied(save("w", line([node, set("a", "2")]), "editor"));
      await denied(startTrialRun(db, "editor", "w", { input: {}, baseRevision: 2, step: false }));
      await denied(submit("w", "editor"));
      await denied(preview("w", "editor"));
      assert.deepEqual([await db.workflowVersion.count(), await db.workflowRun.count(), await db.approvalInstance.count()], [0, 0, 0]);
      // 去掉 SQL 节点可以
      await save("w", plain, "editor");
    });
  }

  it("有权限的人可以保存、打补丁、送审", async () => {
    await flow("w", plain);
    const { result } = await patchWorkflowDraft(db, "manager", "w", { baseRevision: 1, ops: [{ op: "update_node", id: "a", set: { name: "改名" } }] });
    await save("w", line([oa("q"), external("e", "ro")]));
    assert.equal(result.draftRevision, 2);
    assert.ok((await submit("w")).id);
  });

  it("不能回滚到含有 SQL 的旧版本", async () => {
    await flow("w", line([external("q", "ro")]));
    const first = await publish("w");
    await publish("w", plain);
    await denied(rollbackWorkflowVersion(db, "editor", "w", { versionId: first.id }));
    assert.ok((await rollbackWorkflowVersion(db, "manager", "w", { versionId: first.id })).id);
  });

  it("Skill 一键升级不会替没有权限的人改写含有 SQL 的草稿", async () => {
    await db.workflowSkill.create({ data: { id: "sk", name: "建工单", kind: "http", createdById: "manager", revisions: { create: [1, 2].map((revision) => ({ revision, configJson: JSON.stringify({ connectionId: "conn", method: "GET", url: `/v${revision}`, headers: [], body: "" }), createdById: "manager" })) } } });
    await flow("w", line([raw("k", "skill", { skillId: "sk", args: [], pin: { skillId: "sk", revision: 1 } }), oa("q")]));
    const mine = await upgradeSkillInDrafts(db, "editor", "sk");
    assert.deepEqual([mine.updated, mine.incompatible.map((i) => /workflow:manage/.test(i.reason))], [[], [true]]);
    assert.equal((await row("w")).draftRevision, 1);
    assert.equal((await upgradeSkillInDrafts(db, "manager", "sk")).updated.length, 1);
  });

  it("试运行排队之后权限被收回：没有经过审批的语句不会执行", async () => {
    for (const node of [oa("q"), external("q", "ro"), external("q", "rw", "DELETE FROM item WHERE id = 99")]) {
      await db.workflow.deleteMany();
      await flow("w", line([node]));
      const { id } = await startTrialRun(db, "manager", "w", { input: {}, baseRevision: 1, step: false });
      await db.role.update({ where: { id: "role-manager" }, data: { permissions: JSON.stringify(BASE) } });
      try {
        const r = await finish(id);
        assert.equal(r.status, "FAILED");
        // OA 数据由执行器按 requires 拦下，外部数据库由节点自己拦下
        assert.match(JSON.stringify((await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } }))), /permission_denied/);
      } finally {
        await db.role.update({ where: { id: "role-manager" }, data: { permissions: JSON.stringify([...BASE, "workflow:manage"]) } });
      }
    }
  });

  it("编辑器选项：没有权限时看不到数据库与表；只列出能运行的子流程", async () => {
    await flow("w", line([set("a")], [{ key: "topic", type: str }]));
    await publish("w");
    await flow("unpublished", plain);
    const [m, e, o] = [await loadEditorOptions(db, "manager"), await loadEditorOptions(db, "editor"), await loadEditorOptions(db, "outsider")];
    assert.deepEqual(m.databases.map((d) => [d.id, d.accessMode]).sort(), [["pg", "READ_ONLY"], ["ro", "READ_ONLY"], ["rw", "READ_WRITE"]]);
    assert.ok(m.canUseSql && m.oaTables.some((t) => t.name === "oa_customer"));
    assert.ok(![SECRET, "db.corp.test", JSON.stringify(file).slice(1, -1)].some((s) => JSON.stringify(m).includes(s)), "不带地址与密码");
    assert.deepEqual([e.canUseSql, e.databases, e.oaTables], [false, [], []]);
    assert.deepEqual(e.subflows, [{ id: "w", name: "流程w", version: 1, fields: [{ key: "topic", label: null, type: str, required: true }] }]);
    assert.deepEqual(o.subflows, []);
  });

  it("给 AI 工具看的节点配置里遮住数据库的地址与密码", async () => {
    await flow("w", line([external("q", "pg", `SELECT '${SECRET}', 'db.corp.test'`)]));
    const view = JSON.stringify(await getWorkflowNode(db, "manager", "w", "q"));
    assert.ok(!view.includes(SECRET) && !view.includes("db.corp.test"));
  });
});

// ───────────── 防环 ─────────────

describe("子流程的防环", () => {
  it("保存、打补丁、送审、回滚都拒绝形成循环的引用", async () => {
    await flow("a", line([set("x")]));
    await publish("a");
    await flow("b", line([subflow("s", "a")]));
    await publish("b");
    const cyclic = line([subflow("s", "b")]);
    assert.match(await refused(save("a", cyclic)), /循环/);
    assert.match(await refused(save("a", line([subflow("s", "a")]))), /自己/);
    assert.match(await refused(patchWorkflowDraft(db, "manager", "a", { baseRevision: 1, ops: [{ op: "add_node", node: { id: "s", type: "subflow", name: "", config: { workflowId: "b", args: [] } } }] })), /循环/);
    await setDraft("a", cyclic);
    assert.match(await refused(submit("a")), /s\|config\.workflowId\|.*循环/);

    // b 改成不引用 a，a 引用 b 并发布；此时 b 不能再回滚到引用 a 的版本
    const old = (await row("b")).publishedVersionId!;
    await publish("b", line([set("x")]));
    await publish("a", cyclic);
    assert.match(await refused(rollbackWorkflowVersion(db, "manager", "b", { versionId: old })), /循环/);
  });

  it("送审时子流程没发布、参数对不上、无权运行都说明原因", async () => {
    await flow("ch", line([set("x")], [{ key: "topic", type: str }]));
    await flow("p", line([subflow("s", "ch", [{ key: "topic", value: '"x"' }])]));
    assert.match(await refused(submit("p")), /没有发布/);
    await publish("ch");
    await setDraft("p", line([subflow("s", "ch")]));
    assert.match(await refused(submit("p")), /topic/);
    await db.workflow.create({ data: { id: "o", name: "外人的", ownerId: "outsider", draftJson: JSON.stringify(line([subflow("s", "ch", [{ key: "topic", value: '"x"' }])])), draftRevision: 1 } });
    assert.match(await refused(submit("o", "outsider")), /不存在，或你无权/);
  });
});

// ───────────── 送审内容 ─────────────

describe("送审内容", () => {
  const WRITE = "UPDATE item SET name = :name\nWHERE id = 1";

  it("脚本与 SQL 全文、数据库名与读写方式、等待规则、子流程锁定的版本都写进审批单", async () => {
    await flow("ch", line([set("x")]));
    const child = await publish("ch");
    await flow("w", line([js("j"), oa("o"), external("r", "ro"), external("u", "rw", WRITE, [{ key: "name", value: '"丙"' }]), delay("w1"), delay("w2", { mode: "until", until: '"2030-05-01 09:30"' }), subflow("s", "ch")]));
    const p = await preview("w");
    assert.deepEqual(p.contents.map((c) => [c.nodeId, c.kind, c.summary]), [
      ["j", "js", "在沙箱里执行，超时 1000 毫秒，内存 32 MB"],
      ["o", "sql", "OA 数据（只读，按运行身份的权限与数据范围），最多 200 行，超时 5000 毫秒"],
      ["r", "sql", "外部数据库 只读库（只读），最多 200 行，超时 5000 毫秒"],
      ["u", "sql", "外部数据库 订单库（可写入），最多 200 行，超时 5000 毫秒"],
      ["w1", "delay", "等待 3 天"],
      ["w2", "delay", "等到 2030-05-01 09:30（Asia/Shanghai）"],
      ["s", "subflow", "流程ch，锁定 v1"],
    ]);
    assert.deepEqual(p.sideEffects.map((e) => [e.nodeId, e.kind, e.target]), [["u", "sql", "写入外部数据库 订单库"]], "只有写入算有副作用");
    assert.deepEqual(p.dependencies.map((d) => d.kind).sort(), ["database", "database", "subflow"]);

    const v = await submit("w");
    const { formData, title } = await db.approvalInstance.findUniqueOrThrow({ where: { id: v.approvalId! } });
    const form = JSON.parse(formData) as Record<string, unknown>;
    assert.match(title, /1 项有副作用/);
    const written = String(form[REVIEW_FIELD.name]);
    for (const text of [CODE, WRITE, "n = 21", 'name = "丙"', "SELECT count(*) AS total FROM oa_customer", "可写入", "等待 3 天", "锁定 v1"]) assert.ok(written.includes(text), text);
    const html = renderToStaticMarkup(createElement(ReviewList, { items: readReviewItems(form)! }));
    for (const text of ["第二行也要让审批人看到", "SET name = :name", "只读库（只读）", "等待 3 天", "锁定 v1"]) assert.ok(html.includes(text), text);
    assert.equal(readReviewItems({ contentItems: [{ kind: "js" }] }), null, "结构不对时退回文字");
    const locked = (JSON.parse((await db.workflowVersion.findUniqueOrThrow({ where: { id: v.id } })).dependenciesJson) as { kind: string; versionId?: string }[]).find((d) => d.kind === "subflow");
    assert.equal(locked?.versionId, child.id);
    assert.ok(APPROVAL_FLOW_TEMPLATES.find((f) => f.key === "workflow_publish")!.formSchema.some((f) => f.name === REVIEW_FIELD.name && f.label === REVIEW_FIELD.label), "新装的库里表单有这一项");
  });

  it("子流程里有副作用的操作逐层展开，循环里的注明", async () => {
    await flow("deep", line([external("u", "rw", "DELETE FROM item WHERE id = 99"), raw("h", "http", { connectionId: "conn", method: "POST", url: "/x", headers: [], body: "" })]));
    await publish("deep");
    await flow("mid", line([subflow("m", "deep")]));
    await publish("mid");
    await flow("top", def([start([]), each("l", "[1]"), { ...subflow("s", "mid"), parentId: "l" }, end()], ["start>l", "l>end"]));
    const { sideEffects } = await preview("top");
    assert.deepEqual(sideEffects.map((e) => [e.nodeId, e.kind, e.inLoop]), [["s/m/u", "sql", true], ["s/m/h", "http", true]]);
    assert.match(sideEffects[0].nodeName, /^s › m › u$/);
  });

  it("数据库停用、只读库写入、方言不支持、缺少表的权限都不能送审", async () => {
    await flow("w", line([external("q", "off")]));
    assert.match(await refused(submit("w")), /q\|config\.databaseId\|.*已停用/);
    await setDraft("w", line([external("q", "ro", WRITE, [{ key: "name", value: '"x"' }])]));
    assert.match(await refused(submit("w")), /q\|config\.statement\|/);
    await setDraft("w", line([oa("q", "SELECT count(*) AS n FROM oa_invoice")]));
    assert.match(await refused(submit("w")), /q\|config\.statement\|.*finance:view/);
  });
});

// ───────────── 真实执行 ─────────────

describe("真实执行", () => {
  const names = () => {
    const ext = new Database(file, { readonly: true });
    try {
      return ext.prepare("SELECT name FROM item ORDER BY id").pluck().all();
    } finally {
      ext.close();
    }
  };

  it("脚本、OA 查询、外部查询与写入、子流程串起来正式运行；试运行不写入也不等待", async () => {
    await flow("ch", line([js("up", "function main(input) { return input.t + '!' }", [{ key: "t", value: "nodes.start.topic" }])], [{ key: "topic", type: str }], "nodes.up"));
    await publish("ch");
    const nodes = [js("j"), oa("o"), external("r", "ro"), external("u", "rw", "UPDATE item SET name = :name WHERE id = 1", [{ key: "name", value: "str(nodes.j.doubled)" }]), delay("w", { mode: "duration", amount: 1, unit: "minute" }), subflow("s", "ch", [{ key: "topic", value: "nodes.r.rows[1].name" }])];
    await flow("w", line(nodes, [], "[nodes.s.output.out, str(default(nodes.r.affectedRows, 0)), str(default(nodes.u.affectedRows, 0))]"));

    const trial = await finish((await startTrialRun(db, "manager", "w", { input: {}, baseRevision: 1, step: false })).id);
    assert.deepEqual([trial.status, trial.output("u").simulated, trial.output("w").simulated], ["SUCCEEDED", true, true]);
    assert.deepEqual(names(), ["甲", "乙"]);

    await publish("w");
    const live = await finish((await startPublishedRun(db, "manager", "w", {})).id);
    assert.equal(live.status, "SUCCEEDED");
    assert.deepEqual([live.output("j"), live.output("o").rows, live.output("u").affectedRows, live.output("s").status], [{ doubled: 42, note: "原样" }, [{ total: 1 }], 1, "succeeded"]);
    assert.deepEqual(live.output("end"), { out: ["乙!", "0", "1"] });
    assert.deepEqual(names(), ["42", "乙"]);
  });

  it("审批过的外部查询，没有 workflow:manage 的运行者也能手动运行", async () => {
    await flow("w", line([external("r", "ro", "SELECT count(*) AS n FROM item")]));
    await publish("w");
    const r = await finish((await startPublishedRun(db, "editor", "w", {})).id);
    assert.deepEqual([r.status, r.output("r").rows], ["SUCCEEDED", [{ n: 2 }]]);
  });

  for (const [key, node] of [["WORKFLOW_JS", js("x")], ["WORKFLOW_SQL_OA", oa("x")], ["WORKFLOW_SQL_EXTERNAL", external("x", "ro")]] as const)
    it(`${key}=off：不能送审，已发布的运行也停在这一步`, async () => {
      await flow("w", line([node]));
      await publish("w");
      process.env[key] = "off";
      try {
        assert.match(await refused(submit("w")), /已停用/);
        const r = await finish((await startPublishedRun(db, "manager", "w", {})).id);
        assert.equal(r.status, "FAILED");
      } finally {
        delete process.env[key];
      }
    });
});
