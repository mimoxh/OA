// PRJ001-31 B2：工作流 HTTP 连接的权限、凭据脱敏、方法与路径白名单
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { decryptApiKey } from "@/lib/ai/secret";
import { db } from "@/lib/db";
import {
  createWorkflowConnection,
  deleteWorkflowConnection,
  listWorkflowConnections,
  resolveConnectionRequest,
  setWorkflowConnectionEnabled,
  updateWorkflowConnection,
} from "@/lib/workflow/connect/connections";
import type { WorkflowConnectionInput } from "@/lib/workflow/connect/connections-shared";
import { WorkflowAccessError } from "@/lib/workflow/server/access";

const SECRET = "tok-PLAINTEXT-abcdefWXYZ";
const INPUT: WorkflowConnectionInput = {
  name: "工单系统",
  baseUrl: "https://api.example.com/v1/",
  authKind: "BEARER",
  authName: "",
  secret: SECRET,
  allowPrivateNetwork: false,
  allowedMethods: ["GET", "POST"],
  allowedPathPrefixes: ["/tickets", "/users/"],
};
const OTHERS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "settings:ai", "ai:use"];

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}
const setPlugin = (enabled: boolean) => db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled }, update: { enabled } });
const create = (over: Partial<WorkflowConnectionInput> = {}) => createWorkflowConnection(db, "manager", { ...INPUT, ...over });
const update = (id: string, over: Partial<WorkflowConnectionInput> = {}) => updateWorkflowConnection(db, "manager", id, { ...INPUT, secret: "", ...over });
const row = (id: string) => db.workflowConnection.findUniqueOrThrow({ where: { id } });

before(async () => {
  await addUser("manager", ["workflow:manage"]);
  await addUser("root", ["admin"]);
  await addUser("others", OTHERS);
});
beforeEach(async () => {
  await setPlugin(true);
  await db.workflowConnection.deleteMany();
  await db.auditLog.deleteMany();
});

describe("权限", () => {
  it("只有 workflow:manage 与超级管理员可用；其余权限全有也拒绝，且不产生改动", async () => {
    const { id } = await create();
    const calls = (userId: string) => [
      () => listWorkflowConnections(db, userId),
      () => createWorkflowConnection(db, userId, INPUT),
      () => updateWorkflowConnection(db, userId, id, INPUT),
      () => setWorkflowConnectionEnabled(db, userId, id, false),
      () => deleteWorkflowConnection(db, userId, id),
    ];
    const saved = await row(id);
    for (const call of calls("others")) await assert.rejects(call, (e) => e instanceof WorkflowAccessError && e.code === "forbidden");
    await setPlugin(false);
    for (const call of calls("manager")) await assert.rejects(call, (e) => e instanceof WorkflowAccessError && e.code === "plugin_disabled");
    assert.deepEqual(await row(id), saved);
    assert.equal(await db.workflowConnection.count(), 1);
    await setPlugin(true);
    for (const call of calls("root")) await call();
  });
});

describe("凭据", () => {
  it("加密保存；返回值与审计只有「已配置」和末 4 位", async () => {
    const { id } = await create();
    const saved = await row(id);
    assert.ok(!saved.secretEncrypted?.includes(SECRET));
    assert.equal(decryptApiKey(saved.secretEncrypted), SECRET);
    await update(id, { secret: `${SECRET}2` });
    await setWorkflowConnectionEnabled(db, "manager", id, false);

    const [view] = await listWorkflowConnections(db, "manager");
    assert.equal(view.secretMask, "已配置 (••••XYZ2)");
    assert.ok(!("secretEncrypted" in view));
    await deleteWorkflowConnection(db, "manager", id);
    const logs = await db.auditLog.findMany({ orderBy: { createdAt: "asc" } });
    assert.deepEqual(logs.map((l) => l.action).sort(), ["create", "delete", "disable", "update"]);
    assert.ok(logs.every((l) => l.userId === "manager" && l.entityType === "workflow_connection"));
    for (const out of [view, logs]) {
      const text = inspect(out, { depth: 10 });
      assert.ok(!text.includes("PLAINTEXT") && !text.includes(saved.secretEncrypted!), text);
    }
  });

  it("编辑时留空沿用原凭据；换服务器或认证方式必须重新填写，避免把旧凭据发到新地址", async () => {
    const { id } = await create();
    await update(id, { name: "改名", baseUrl: "https://api.example.com/v2" });
    assert.equal(decryptApiKey((await row(id)).secretEncrypted), SECRET);
    for (const over of [{ baseUrl: "https://evil.example.com/v1" }, { baseUrl: "http://api.example.com/v1" }, { baseUrl: "https://api.example.com:8443/v1" }, { authKind: "HEADER" as const, authName: "X-Api-Key" }]) {
      await assert.rejects(update(id, over), /重新填写凭据/);
    }
    assert.equal((await row(id)).baseUrl, "https://api.example.com/v2");
    await update(id, { baseUrl: "https://new.example.com", secret: "another-secret" });
    assert.equal(decryptApiKey((await row(id)).secretEncrypted), "another-secret");
    await update(id, { baseUrl: "https://new.example.com", authKind: "NONE" });
    assert.equal((await row(id)).secretEncrypted, null);
  });

  it("需要认证却没有凭据、凭据或 Header 名不合法时拒绝，报错不带出凭据", async () => {
    await assert.rejects(create({ secret: "" }), /请填写凭据/);
    await assert.rejects(create({ secret: `${SECRET}\r\nX: 1` }), (e: Error) => /凭据/.test(e.message) && !e.message.includes("PLAINTEXT"));
    for (const authName of ["", "Host", "content-length", "bad name", "X:Y"]) await assert.rejects(create({ authKind: "HEADER", authName }), /Header/, authName);
    for (const authName of ["", "a:b"]) await assert.rejects(create({ authKind: "BASIC", authName }), /用户名/, authName);
    assert.equal(await db.workflowConnection.count(), 0);
  });
});

describe("保存时的地址与白名单校验", () => {
  it("内网地址须明确放行，元数据地址放行后也拒绝，基础地址不能带凭据与查询串", async () => {
    await assert.rejects(create({ baseUrl: "http://192.168.1.5" }), /内网/);
    await create({ baseUrl: "http://192.168.1.5", allowPrivateNetwork: true });
    await assert.rejects(create({ baseUrl: "http://169.254.169.254", allowPrivateNetwork: true }), /不可放行/);
    await assert.rejects(create({ baseUrl: "http://[64:ff9b::a9fe:a9fe]", allowPrivateNetwork: true }), /不可放行/);
    for (const baseUrl of [`https://u:${SECRET}@api.example.com`, `https://api.example.com/?key=${SECRET}`, `https://api.example.com/#${SECRET}`]) {
      await assert.rejects(create({ baseUrl }), (e: Error) => !e.message.includes("PLAINTEXT"));
    }
  });

  it("方法与路径前缀至少一项，格式不对拒绝，保存时去重并规范化", async () => {
    await assert.rejects(create({ allowedMethods: [] }), /方法/);
    await assert.rejects(create({ allowedMethods: ["TRACE"] as never }));
    await assert.rejects(create({ allowedPathPrefixes: [] }), /路径前缀/);
    for (const p of ["tickets", "//evil.test", "/a/../b", "/a/%2e%2e/b", "/a?x=1", "/a#b", "/a\\b"]) await assert.rejects(create({ allowedPathPrefixes: [p] }), /路径前缀/, p);
    const { id } = await create({ allowedMethods: ["GET", "GET"], allowedPathPrefixes: ["/a/", "/a", "/"] });
    const [view] = await listWorkflowConnections(db, "manager");
    assert.equal(view.id, id);
    assert.deepEqual([view.baseUrl, view.allowedMethods, view.allowedPathPrefixes], ["https://api.example.com/v1", ["GET"], ["/a", "/"]]);
  });
});

describe("发请求前的校验", () => {
  const resolve = async (method: string, path: string, over: Partial<WorkflowConnectionInput> = {}) => resolveConnectionRequest(await row((await create(over)).id), { method, path });

  it("拼出地址并按认证方式带上请求头", async () => {
    assert.deepEqual(await resolve("get", "/tickets/1?expand=a%2Fb"), {
      url: "https://api.example.com/v1/tickets/1?expand=a%2Fb",
      method: "GET",
      headers: { authorization: `Bearer ${SECRET}` },
      allowPrivateNetwork: false,
    });
    assert.deepEqual((await resolve("GET", "/tickets", { authKind: "HEADER", authName: "X-Api-Key" })).headers, { "x-api-key": SECRET });
    assert.deepEqual((await resolve("GET", "/tickets", { authKind: "BASIC", authName: "张三", secret: "密码" })).headers, { authorization: `Basic ${Buffer.from("张三:密码").toString("base64")}` });
    assert.deepEqual((await resolve("GET", "/tickets", { authKind: "NONE" })).headers, {});
    assert.equal((await resolve("GET", "/anything", { allowedPathPrefixes: ["/"] })).url, "https://api.example.com/v1/anything");
  });

  it("方法不在白名单、连接已停用时拒绝", async () => {
    await assert.rejects(resolve("DELETE", "/tickets/1"), /DELETE/);
    const { id } = await create();
    await setWorkflowConnectionEnabled(db, "manager", id, false);
    const disabled = await row(id);
    assert.throws(() => resolveConnectionRequest(disabled, { method: "GET", path: "/tickets" }), /停用/);
  });

  it("前缀按路径段匹配；../ 及其编码、反斜杠、换主机的写法都不能跳出前缀", async () => {
    const saved = await row((await create()).id);
    const call = (path: string) => resolveConnectionRequest(saved, { method: "GET", path }).url;
    for (const path of ["/tickets", "/tickets/", "/tickets/a%2Fb", "/users/1", "/tickets/a..b", "/tickets?next=../x"]) assert.ok(call(path).startsWith("https://api.example.com/v1/"), path);
    for (const path of [
      "/ticketsx",
      "/admin",
      "/",
      "",
      "tickets",
      "/tickets/../admin",
      "/tickets/..",
      "/tickets/./x",
      "/tickets/%2e%2e/admin",
      "/tickets/.%2E/admin",
      "/tickets/%252e%252e/admin",
      "/tickets/..%2fadmin",
      "/tickets/x%2f..%2f..%2fadmin",
      "/tickets/..%5cadmin",
      "/tickets/..;/admin",
      "/tickets/..\\admin",
      "/tickets\\..\\admin",
      "/tickets/.\t./admin",
      "/tickets/%zz",
      "/tickets#x",
      "//evil.test/tickets",
      "https://evil.test/tickets",
      "/%74ickets",
    ]) {
      assert.throws(() => call(path), /路径/, path);
    }
  });
});
