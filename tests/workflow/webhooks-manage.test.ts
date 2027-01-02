// 工单 401 的管理面：经真实的 Server Action 管理 Webhook，再向真实入站路由投递。
// 会话用真实令牌，只替换 next/headers 的 cookies。重点是明文密钥只在创建与轮换的返回值里出现一次
import "./setup-db";
import "next/headers";
import "next/cache";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import {
  createWorkflowWebhookAction,
  deleteWorkflowWebhookAction,
  listWorkflowWebhooksAction,
  renameWorkflowWebhookAction,
  rotateWorkflowWebhookSecretAction,
  setWorkflowWebhookEnabledAction,
} from "@/app/(app)/workflows/[id]/webhook-actions";
import { POST } from "@/app/api/workflow/hooks/[token]/route";
import type { ActionResult } from "@/lib/action";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { auditActionLabel } from "@/lib/audit-labels";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/token";
import { db } from "@/lib/db";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { loadTriggerFormOptions } from "@/lib/workflow/server/triggers";
import { signWebhook } from "@/lib/workflow/server/webhooks";
import { HOOK_HEADERS, hookExample } from "@/lib/workflow/webhooks-shared";
import { def, end, num, start, str } from "./core/helpers";

let token = "";
const patch = (id: string, exports: Record<string, unknown>) => Object.assign(require.cache[require.resolve(id)]!.exports as object, exports);
patch("next/headers", { cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE && token ? { value: token } : undefined) }) });
patch("next/cache", { revalidatePath: () => {} });
const login = async (userId: string) => void (token = await signSessionToken({ userId }));

const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const ROLES = { owner: EDITOR, editor: EDITOR, viewer: ["workflow:view", "workflow:publish"], outsider: EDITOR, manager: ["workflow:view", "workflow:manage"], plain: ["docs:view"] };

function unwrap<T>(r: ActionResult<T>): T {
  assert.ok(r.ok, r.ok ? "" : r.error);
  return r.data;
}
const refused = (r: ActionResult<unknown>) => (assert.equal(r.ok, false), r.ok ? "" : r.error);

before(async () => {
  for (const [id, perms] of Object.entries(ROLES)) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
beforeEach(async () => {
  resetRateLimits();
  delete process.env.OA_PUBLIC_BASE_URL;
  await db.workflow.deleteMany();
  await db.auditLog.deleteMany();
  const d = def([start([{ key: "topic", type: str }]), end("nodes.start.topic")], ["start>end"]);
  await db.workflow.create({ data: { id: "wf", name: "流程", ownerId: "owner", enabled: true, members: { create: [{ userId: "editor", role: "EDITOR" }, { userId: "viewer", role: "VIEWER" }] } } });
  await db.workflowVersion.create({ data: { id: "v1", workflowId: "wf", version: 1, status: "APPROVED", definitionJson: JSON.stringify(d), contentHash: definitionHash(d), runAsUserId: "owner", submittedById: "owner" } });
  await db.workflow.update({ where: { id: "wf" }, data: { publishedVersionId: "v1" } });
  await login("editor");
});

const create = async (name = "工单系统") => unwrap(await createWorkflowWebhookAction({ workflowId: "wf", name }));
const list = async () => unwrap(await listWorkflowWebhooksAction("wf"));
async function deliver(hook: { path: string; secret: string }, body = '{"topic":"hi"}', delivery = "d-1") {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = { [HOOK_HEADERS.timestamp]: timestamp, [HOOK_HEADERS.delivery]: delivery, [HOOK_HEADERS.signature]: signWebhook(hook.secret, { timestamp, delivery, body: Buffer.from(body) }) };
  const res = await POST(new NextRequest(`http://oa.test${hook.path}`, { method: "POST", body, headers }), { params: Promise.resolve({ token: hook.path.split("/").at(-1)! }) });
  return res.status;
}

describe("权限", () => {
  const changes = (webhookId: string) => [
    () => createWorkflowWebhookAction({ workflowId: "wf", name: "x" }),
    () => renameWorkflowWebhookAction({ workflowId: "wf", webhookId, name: "x" }),
    () => rotateWorkflowWebhookSecretAction({ workflowId: "wf", webhookId }),
    () => setWorkflowWebhookEnabledAction({ workflowId: "wf", webhookId, enabled: false }),
    () => deleteWorkflowWebhookAction({ workflowId: "wf", webhookId }),
  ];
  it("没登录、没有模块权限、不是成员、只能查看的人都不能改；查看者可以列出", async () => {
    const hook = await create();
    const before = await db.workflowWebhook.findMany();
    token = "";
    for (const change of changes(hook.id)) assert.match(refused(await change()), /登录/);
    for (const user of ["plain", "outsider", "viewer"]) {
      await login(user);
      for (const change of changes(hook.id)) refused(await change());
    }
    assert.deepEqual(await db.workflowWebhook.findMany(), before);
    for (const user of ["plain", "outsider"]) {
      await login(user);
      refused(await listWorkflowWebhooksAction("wf"));
    }
    await login("viewer");
    assert.equal((await list()).items.length, 1);
  });
  it("口径与触发器一致：workflow:manage 只能启停，不能看内容、创建、轮换或删除", async () => {
    const hook = await create();
    await login("manager");
    refused(await listWorkflowWebhooksAction("wf"));
    for (const [i, change] of changes(hook.id).entries()) if (i !== 3) refused(await change());
    unwrap(await setWorkflowWebhookEnabledAction({ workflowId: "wf", webhookId: hook.id, enabled: false }));
    assert.equal((await db.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id } })).enabled, false);
  });
  it("别的流程的 Webhook 编号不能用", async () => {
    const hook = await create();
    await db.workflow.create({ data: { id: "wf2", name: "别的", ownerId: "editor" } });
    assert.match(refused(await rotateWorkflowWebhookSecretAction({ workflowId: "wf2", webhookId: hook.id })), /不存在/);
  });
});

describe("密钥只返回一次", () => {
  it("列表与审计里没有明文、密文；只有末 4 位", async () => {
    const hook = await create();
    const rotated = unwrap(await rotateWorkflowWebhookSecretAction({ workflowId: "wf", webhookId: hook.id }));
    unwrap(await renameWorkflowWebhookAction({ workflowId: "wf", webhookId: hook.id, name: "新名字" }));
    unwrap(await setWorkflowWebhookEnabledAction({ workflowId: "wf", webhookId: hook.id, enabled: false }));
    unwrap(await setWorkflowWebhookEnabledAction({ workflowId: "wf", webhookId: hook.id, enabled: true }));
    const { secretEncrypted } = await db.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id } });
    const listed = await list();
    unwrap(await deleteWorkflowWebhookAction({ workflowId: "wf", webhookId: hook.id }));
    const audits = await db.auditLog.findMany({ orderBy: { createdAt: "asc" } });
    assert.deepEqual(audits.map((a) => a.action), ["webhook_created", "webhook_secret_rotated", "webhook_updated", "disable", "enable", "webhook_deleted"]);
    for (const { action } of audits) assert.notEqual(auditActionLabel(action), action, `${action} 有中文名称`);
    const visible = JSON.stringify([listed, audits]);
    for (const secret of [hook.secret, rotated.secret, hook.secret.slice(6), rotated.secret.slice(6), secretEncrypted]) assert.ok(!visible.includes(secret));
    assert.deepEqual(Object.keys(listed.items[0]).sort(), ["createdAt", "enabled", "id", "lastError", "lastStatus", "lastTriggeredAt", "name", "path", "secret"]);
    assert.equal(listed.items[0].secret, `已配置 (••••${rotated.secret.slice(-4)})`);
  });
  it("创建返回的密钥可用；轮换后旧密钥 401、新密钥可用，地址不变", async () => {
    const hook = await create();
    assert.match(hook.secret, /^whsec_/);
    assert.equal(await deliver(hook), 202);
    const { secret } = unwrap(await rotateWorkflowWebhookSecretAction({ workflowId: "wf", webhookId: hook.id }));
    assert.equal(await deliver(hook, undefined, "d-2"), 401);
    assert.equal(await deliver({ ...hook, secret }, undefined, "d-2"), 202);
    assert.equal((await list()).items[0].path, hook.path);
  });
});

describe("列表与启停", () => {
  it("最近一次触发的结果与原因取自触发历史，各 Webhook 互不影响", async () => {
    const [a, b] = [await create("甲"), await create("乙")];
    assert.deepEqual((await list()).items.map((i) => [i.name, i.lastStatus, i.lastTriggeredAt]), [["甲", null, null], ["乙", null, null]]);
    assert.equal(await deliver(a), 202);
    assert.equal(await deliver(b, "{}"), 422);
    const { items } = await list();
    assert.deepEqual(items.map((i) => [i.lastStatus, !!i.lastTriggeredAt]), [["fired", true], ["failed", true]]);
    assert.equal(items[0].lastError, null);
    assert.match(items[1].lastError!, /topic/);
    assert.equal(await deliver(a), 202);
    assert.equal((await list()).items[0].lastStatus, "duplicate");
  });
  it("停用后拒绝投递，启用后恢复，删除后再也不能用；历史保留", async () => {
    const hook = await create();
    const ref = { workflowId: "wf", webhookId: hook.id };
    unwrap(await setWorkflowWebhookEnabledAction({ ...ref, enabled: false }));
    assert.equal(await deliver(hook), 404);
    unwrap(await setWorkflowWebhookEnabledAction({ ...ref, enabled: true }));
    assert.equal(await deliver(hook), 202);
    unwrap(await deleteWorkflowWebhookAction(ref));
    assert.equal(await deliver(hook, undefined, "d-2"), 404);
    assert.deepEqual([(await list()).items, await db.workflowTriggerHistory.count()], [[], 1]);
  });
  it("名称必填且有上限", async () => {
    for (const name of ["  ", "长".repeat(101)]) assert.match(refused(await createWorkflowWebhookAction({ workflowId: "wf", name })), /名称/);
  });
  it("设了对外地址就用它，没设时由页面用当前地址", async () => {
    assert.equal((await list()).origin, null);
    process.env.OA_PUBLIC_BASE_URL = "https://oa.example.com/";
    assert.equal((await list()).origin, "https://oa.example.com");
  });
});

/** Windows 的 PATH 里通常没有 bash，用 Git 自带的 */
const bash = () => (process.platform === "win32" ? path.resolve(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "../../../bin/bash.exe") : "bash");

describe("调用示例", () => {
  it("请求头名称与路由校验的一致，示例里没有密钥", () => {
    assert.deepEqual(HOOK_HEADERS, { timestamp: "X-OA-Timestamp", signature: "X-OA-Signature", delivery: "X-OA-Delivery" });
    const text = hookExample("https://oa.example.com/api/workflow/hooks/t", []);
    for (const name of Object.values(HOOK_HEADERS)) assert.ok(text.includes(name));
    assert.match(text, /SECRET='<签名密钥>'/);
  });
  it("照着示例在 shell 里算出的签名与各类型必填字段的示例值都能通过校验", async () => {
    const field = (key: string, type: unknown, required = true) => ({ key, type, required });
    const d = def([start([field("topic", str), field("count", num), field("urgent", { type: "boolean" }), field("tags", { type: "array", items: str }), field("extra", { type: "object", fields: [] }), field("note", str, false)]), end("nodes.start.topic")], ["start>end"]);
    await db.workflowVersion.update({ where: { id: "v1" }, data: { definitionJson: JSON.stringify(d), contentHash: definitionHash(d) } });
    const { fields } = await loadTriggerFormOptions(db, "editor", "wf");
    const hook = await create();
    // 只把最后的 curl 换成打印参数，其余原样执行
    const script = hookExample(`http://oa.test${hook.path}`, fields).replace("<签名密钥>", hook.secret).replace(/^curl /m, "printf '%s\\n' ");
    const args = execFileSync(bash(), ["-c", script], { encoding: "utf8" }).trim().split("\n");
    const headers = Object.fromEntries(args.filter((a) => /^X-OA-/.test(a)).map((a) => a.split(": ") as [string, string]));
    const res = await POST(new NextRequest(`http://oa.test${hook.path}`, { method: "POST", body: args.at(-1)!, headers }), { params: Promise.resolve({ token: hook.path.split("/").at(-1)! }) });
    assert.equal(res.status, 202, await res.text());
    assert.deepEqual(JSON.parse(args.at(-1)!), { topic: "text", count: 1, urgent: true, tags: [], extra: {} });
  });
});
