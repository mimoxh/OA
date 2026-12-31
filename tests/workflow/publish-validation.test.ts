// 工单 105：送审预览与提交都逐个检查节点配置，错误定位到节点与字段；直接调用提交接口同样拒绝
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { PATH_VARIABLE, createWorkflowConnection, resolveConnectionRequest } from "@/lib/workflow/connect/connections";
import { createWorkflowSkill } from "@/lib/workflow/connect/skills";
import type { WorkflowSkillInput } from "@/lib/workflow/connect/skills-shared";
import { WorkflowDefinitionError } from "@/lib/workflow/server/definitions";
import { previewWorkflowPublish, rollbackWorkflowVersion, submitWorkflowVersion } from "@/lib/workflow/server/publish";
import { def, end, raw, start } from "./core/helpers";

const WF = "wf";
let conn = "";
const SERVER = "mcp1";
const SCHEMA = { type: "object", properties: { title: { type: "string" }, note: { type: "string" } }, required: ["title"], additionalProperties: false };

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}

before(async () => {
  await addUser("manager", ["workflow:manage"]);
  await addUser("editor", ["workflow:view", "workflow:edit", "workflow:publish"]);
  await addUser("boss", ["admin"]);
  await db.approvalFlow.create({ data: { key: "workflow_publish", name: "工作流发布", system: true, steps: JSON.stringify([{ name: "审批", approverType: "user", approverId: "boss" }]) } });
  conn = (await createWorkflowConnection(db, "manager", { name: "工单系统", baseUrl: "https://api.test/v1", authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: false, allowedMethods: ["GET", "POST"], allowedPathPrefixes: ["/tickets", "/api/v2"] })).id;
});

beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.workflowSkill.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.workflowMcpServer.deleteMany();
  await db.workflowConnection.updateMany({ data: { enabled: true } });
  const tool = { inputSchemaJson: JSON.stringify(SCHEMA), schemaHash: "h1", enabled: true };
  await db.workflowMcpServer.create({ data: { id: SERVER, name: "工单 MCP", url: "https://mcp.test/", createdById: "manager", tools: { create: [{ ...tool, name: "create" }, { ...tool, name: "off", enabled: false }, { ...tool, name: "gone", missingAt: new Date() }] } } });
  await db.workflow.create({ data: { id: WF, name: "流程", ownerId: "editor", draftJson: "{}" } });
});

const http = (config: Record<string, unknown> = {}) => raw("n", "http", { connectionId: conn, method: "GET", url: "/tickets", headers: [], body: "", ...config });
const mcp = (toolName: string, args: Record<string, string> = { title: '"漏水"' }) => raw("n", "mcp", { serverId: SERVER, toolName, args: Object.entries(args).map(([key, value]) => ({ key, value })) });
const flowOf = (node: ReturnType<typeof raw>) => def([start([{ key: "topic", type: { type: "string" } }]), node, end()], ["start>n", "n>end"]);
const setDraft = (node: ReturnType<typeof raw>) => db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(flowOf(node)) } });

async function issueOf(call: () => Promise<unknown>) {
  const e = await call().then(() => null, (e: unknown) => e);
  assert.ok(e instanceof WorkflowDefinitionError, `应当拒绝：${String(e)}`);
  assert.equal(e.code, "invalid_definition");
  return e.issues.map((i) => `${i.nodeId}|${i.field}|${i.message}`);
}

/** 预览与提交给出同样的错误，且什么都没留下 */
async function rejected(node: ReturnType<typeof raw>, field: string, message: RegExp) {
  await setDraft(node);
  const preview = await issueOf(() => previewWorkflowPublish(db, "editor", WF, { baseRevision: 0 }));
  const submit = await issueOf(() => submitWorkflowVersion(db, "editor", WF, { baseRevision: 0 }));
  assert.deepEqual(submit, preview);
  assert.equal(preview.length, 1);
  assert.equal(preview[0].split("|").slice(0, 2).join("|"), `n|${field}`);
  assert.match(preview[0], message);
  assert.deepEqual([await db.workflowVersion.count(), await db.approvalInstance.count()], [0, 0]);
}
async function accepted(node: ReturnType<typeof raw>) {
  await setDraft(node);
  await previewWorkflowPublish(db, "editor", WF, { baseRevision: 0 });
}

describe("HTTP 节点", () => {
  it("不合法、由系统设置、带凭据或重复的请求头：定位到那一行", async () => {
    const ok = { key: "X-Trace", value: "1" };
    for (const [key, message] of [["X Bad", /名称/], ["Host", /系统设置/], ["Idempotency-Key", /系统设置/], ["Authorization", /凭据/], ["x-trace", /重复/]] as const) await rejected(http({ headers: [ok, { key, value: "1" }] }), "config.headers.1.key", message);
    await accepted(http({ headers: [ok] }));
  });

  it("GET 带正文", async () => {
    await rejected(http({ body: "{}" }), "config.body", /GET 请求不能带请求体/);
    await accepted(http({ method: "POST", body: "{}" }));
  });

  it("连接不允许的方法", () => rejected(http({ method: "DELETE" }), "config.method", /不允许 DELETE/));

  it("连接不存在或已停用", async () => {
    await rejected(http({ connectionId: "nope" }), "config.connectionId", /不存在/);
    await db.workflowConnection.updateMany({ data: { enabled: false } });
    await rejected(http(), "config.connectionId", /停用/);
  });

  it("路径跳出前缀：写死的部分就能判断的都拒绝", async () => {
    for (const url of ["/users", "/ticketsx", "/tickets/../users", "/tickets/%2e%2e/users", "//evil.test/tickets", "https://evil.test/tickets", "/tickets/{{ nodes.start.topic }}/../../users", "/users/{{ nodes.start.topic }}", "/tickets#x", "{{ nodes.start.topic }}", "/api/{{ nodes.start.topic }}x/a", "/api"])
      await rejected(http({ url }), "config.url", /允许的范围/);
  });

  it("前缀内的路径放行，变量可能落在前缀里的留到运行时检查", async () => {
    for (const url of ["/tickets", "/tickets/{{ nodes.start.topic }}?q={{ nodes.start.topic }}", "/tickets?next=/../x", "/api/{{ nodes.start.topic }}/list", "/api/v{{ nodes.start.topic }}"]) await accepted(http({ url }));
  });

  it("送审时代替变量的占位符在发请求时没有特殊含义", async () => {
    const row = await db.workflowConnection.findUniqueOrThrow({ where: { id: conn } });
    for (const path of [`/${PATH_VARIABLE}`, `/tick${PATH_VARIABLE}`]) assert.throws(() => resolveConnectionRequest(row, { method: "GET", path }), /允许的范围/);
    assert.equal(resolveConnectionRequest(row, { method: "GET", path: "/tickets/1?a=1" }).url, "https://api.test/v1/tickets/1?a=1");
  });

  it("循环体里的节点同样检查", async () => {
    const loop = raw("l", "loop", { mode: "forEach", items: "nodes.start.list", result: "1" });
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([{ key: "list", type: { type: "array", items: { type: "string" } } }]), loop, { ...http({ method: "DELETE" }), parentId: "l" }, end()], ["start>l", "l>end"])) } });
    assert.match((await issueOf(() => submitWorkflowVersion(db, "editor", WF, { baseRevision: 0 })))[0], /^n\|config\.method\|/);
  });

  it("多个节点有问题时逐个列出", async () => {
    const other = { ...http({ url: "/users" }), id: "m" };
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start([]), http({ method: "DELETE" }), other, end()], ["start>n", "n>m", "m>end"])) } });
    assert.deepEqual((await issueOf(() => submitWorkflowVersion(db, "editor", WF, { baseRevision: 0 }))).map((i) => i.split("|").slice(0, 2).join("|")), ["n|config.method", "m|config.url"]);
  });
});

describe("MCP 节点", () => {
  it("缺少必填参数、多出参数", async () => {
    await rejected(mcp("create", {}), "config.args", /缺少参数 title/);
    await rejected(mcp("create", { title: '"x"', other: "1" }), "config.args", /没有参数 other/);
    await accepted(mcp("create"));
  });

  it("工具停用、对方已不再提供、没有登记，或 Server 停用", async () => {
    await rejected(mcp("off"), "config.toolName", /没有启用/);
    await rejected(mcp("gone"), "config.toolName", /不再提供/);
    await rejected(mcp("nope"), "config.toolName", /没有登记/);
    await db.workflowMcpServer.updateMany({ data: { enabled: false } });
    await rejected(mcp("create"), "config.toolName", /已停用/);
  });
});

describe("回滚按此刻的登记重新检查", () => {
  const old = async (node: ReturnType<typeof raw>, dependencies: unknown[]) =>
    (await db.workflowVersion.create({ data: { workflowId: WF, version: 1, status: "APPROVED", definitionJson: JSON.stringify(flowOf(node)), dependenciesJson: JSON.stringify(dependencies), contentHash: "h", runAsUserId: "editor", submittedById: "editor" } })).id;
  const both = async (versionId: string) => {
    const preview = await issueOf(() => previewWorkflowPublish(db, "editor", WF, { versionId }));
    assert.deepEqual(await issueOf(() => rollbackWorkflowVersion(db, "editor", WF, { versionId })), preview);
    return preview[0];
  };

  it("MCP 工具的 schemaHash 变了", async () => {
    const id = await old(mcp("create"), [{ kind: "mcp", serverId: SERVER, serverName: "工单 MCP", toolName: "create", schemaHash: "h0", effect: "write" }]);
    assert.match(await both(id), /^n\|config\.toolName\|.*定义在发布后有变化/);
  });

  it("连接已删除", async () => {
    const id = await old(http({ connectionId: "deleted" }), [{ kind: "http", id: "deleted", name: "x", baseUrl: "https://x.test" }]);
    assert.match(await both(id), /^n\|config\.connectionId\|.*不存在/);
  });
});

it("Skill 封装的请求按同样的规则检查：登记后连接收紧了范围", async () => {
  const input = { name: "登记", description: "", kind: "http", params: [], outputs: [], config: { connectionId: conn, method: "POST", url: "/tickets", headers: [], body: "" } } as WorkflowSkillInput;
  const { id } = await createWorkflowSkill(db, "manager", input);
  await accepted(raw("n", "skill", { skillId: id, args: [] }));
  const { allowedMethodsJson } = await db.workflowConnection.findUniqueOrThrow({ where: { id: conn } });
  await db.workflowConnection.update({ where: { id: conn }, data: { allowedMethodsJson: '["GET"]' } });
  try {
    await rejected(raw("n", "skill", { skillId: id, args: [] }), "config.skillId", /Skill「登记」.*不允许 POST/);
  } finally {
    await db.workflowConnection.update({ where: { id: conn }, data: { allowedMethodsJson } });
  }
});
