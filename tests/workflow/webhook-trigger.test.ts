// 工单 401：入站 Webhook。走真实路由；重点是签名盖住时间戳与投递编号、重放与重复只运行一次、停用与不存在无从分辨、密钥不外泄
import "./setup-db";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/workflow/hooks/[token]/route";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { db } from "@/lib/db";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { listTriggerHistory } from "@/lib/workflow/server/triggers";
import { MAX_HOOK_BODY_BYTES, MAX_HOOK_CALLS_PER_MINUTE, createWebhook, deleteWebhook, listWebhooks, renameWebhook, rotateWebhookSecret, setWebhookEnabled, signWebhook, verifyWebhook } from "@/lib/workflow/server/webhooks";
import { config, proxy } from "@/proxy";
import { def, end, num, start, str } from "./core/helpers";

const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const setPerms = (id: string, perms: string[]) => db.role.update({ where: { id: `role-${id}` }, data: { permissions: JSON.stringify(perms) } });
const logged: string[] = [];

before(async () => {
  for (const id of ["owner", "runner", "viewer", "outsider"]) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
let hook: { id: string; path: string; secret: string };
beforeEach(async () => {
  delete process.env.WORKFLOW_HOOKS;
  resetRateLimits();
  logged.length = 0;
  for (const level of ["error", "warn", "log"] as const) mock.method(console, level, (...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  await db.workflow.deleteMany();
  await db.auditLog.deleteMany();
  for (const id of ["owner", "runner", "outsider"]) await setPerms(id, EDITOR);
  await setPerms("viewer", ["workflow:view"]);
  await db.user.updateMany({ data: { active: true } });
  const d = def([start([{ key: "topic", type: str }, { key: "count", type: num, required: false }]), end("nodes.start.topic")], ["start>end"]);
  await db.workflow.create({ data: { id: "wf", name: "流程", ownerId: "owner", enabled: true, members: { create: [{ userId: "runner", role: "EDITOR" }, { userId: "viewer", role: "VIEWER" }] } } });
  await db.workflowVersion.create({ data: { id: "v1", workflowId: "wf", version: 1, status: "APPROVED", definitionJson: JSON.stringify(d), contentHash: definitionHash(d), runAsUserId: "runner", submittedById: "owner" } });
  await db.workflow.update({ where: { id: "wf" }, data: { publishedVersionId: "v1" } });
  hook = await createWebhook(db, "owner", "wf", { name: "工单系统" });
});
afterEach(() => {
  mock.restoreAll();
  delete process.env.WORKFLOW_HOOKS;
  assert.ok(!logged.join("\n").includes(hook.secret), "日志里没有密钥");
});

const seconds = (offset = 0) => String(Math.floor(Date.now() / 1000) + offset);
type Call = { path?: string; secret?: string; timestamp?: string; delivery?: string; header?: "Idempotency-Key" | "X-OA-Delivery"; signature?: string; headers?: Record<string, string | undefined> };
async function call(body: unknown, { path = hook.path, secret = hook.secret, timestamp = seconds(), delivery, header = "Idempotency-Key", signature, headers = {} }: Call = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const all = { "X-OA-Timestamp": timestamp, "X-OA-Signature": signature ?? signWebhook(secret, { timestamp, delivery: delivery ?? null, body: Buffer.from(raw) }), ...(delivery ? { [header]: delivery } : {}), ...headers };
  const req = new NextRequest(`http://oa.test${path}`, { method: "POST", body: raw, headers: Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined) });
  const res = await POST(req, { params: Promise.resolve({ token: path.split("/").at(-1)! }) });
  const text = await res.text();
  assert.ok(!text.includes(hook.secret), "响应里没有密钥");
  return { status: res.status, body: JSON.parse(text) as { runId?: string; duplicate?: boolean; error?: string } };
}
const runs = () => db.workflowRun.findMany({ orderBy: { createdAt: "asc" }, include: { nodeRuns: true } });
const history = () => db.workflowTriggerHistory.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const GOOD = { topic: "打印机坏了", count: 2 };

describe("触发", () => {
  it("签名正确：202 与运行编号，运行与历史一起写入，交给执行器后按发布时的身份跑完", async () => {
    const r = await call({ ...GOOD, extra: "没声明的字段" });
    assert.equal(r.status, 202);
    const [run, ...rest] = await runs();
    assert.equal(rest.length, 0);
    assert.deepEqual([run.id, run.status, run.mode, run.triggerKind, run.versionId, run.runAsUserId, run.startedById], [r.body.runId, "QUEUED", "LIVE", "WEBHOOK", "v1", "runner", null]);
    assert.deepEqual(JSON.parse(run.nodeRuns[0].inputJson!), GOOD);
    assert.deepEqual((await history()).map((h) => [h.triggerId, h.kind, h.status, h.runId]), [[hook.id, "WEBHOOK", "fired", run.id]]);
    assert.ok((await db.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id } })).lastTriggeredAt);
    assert.equal((await listTriggerHistory(db, "viewer", "wf")).items[0].kind, "WEBHOOK");
    assert.deepEqual(await runWorkflowTick(db, new Date()), [{ runId: run.id, status: "SUCCEEDED" }]);
  });

  it("未登录也能到达路由；同一前缀的其他地址仍要登录", async () => {
    const proxied = (p: string) => config.matcher.some((m) => new RegExp(`^${m}$`).test(p));
    assert.deepEqual([hook.path, `${hook.path}/x`, "/api/workflow/hooks", "/api/workflow/wf/generate"].map(proxied), [false, true, true, true]);
    assert.equal((await proxy(new NextRequest("http://oa.test/api/workflow/wf/generate", { method: "POST" }))).status, 401);
  });

  it("输入不满足开始节点：422 写明字段，不建运行，记一条失败", async () => {
    const r = await call({ count: "两个" });
    assert.equal(r.status, 422);
    assert.match(r.body.error!, /topic 为必填.*count 应为数字/);
    assert.deepEqual([(await runs()).length, (await history()).map((h) => h.status)], [0, ["failed"]]);
  });

  it("声明的字段很小时，请求体里多余的大块内容不影响触发", async () => {
    assert.equal((await call({ ...GOOD, blob: "x".repeat(100 * 1024) })).status, 202);
  });
});

describe("鉴权与防重放", () => {
  const rejected = async (body: unknown, options: Call) => {
    const r = await call(body, options);
    assert.deepEqual([r.status, r.body], [401, { error: "签名不正确或已过期" }]);
    assert.deepEqual([(await runs()).length, (await history()).length], [0, 0]);
  };
  it("密钥不对、签名缺失或格式不对、内容被改都是同样的 401", async () => {
    await rejected(GOOD, { secret: "whsec_wrong" });
    for (const signature of ["", "sha256=", "sha256=zz", `sha1=${"0".repeat(64)}`, "0".repeat(64)]) await rejected(GOOD, { signature });
    await rejected(GOOD, { headers: { "X-OA-Signature": undefined } });
    const timestamp = seconds();
    await rejected(GOOD, { timestamp, signature: signWebhook(hook.secret, { timestamp, delivery: null, body: Buffer.from('{"topic":"别的"}') }) });
  });
  it("时间戳前后超过 5 分钟、缺失或格式不对：签名正确也拒绝", async () => {
    for (const timestamp of [seconds(-302), seconds(302), "", "now", `${Date.now()}`, `+${seconds()}`]) await rejected(GOOD, { timestamp });
    await rejected(GOOD, { headers: { "X-OA-Timestamp": undefined } });
    assert.equal((await call(GOOD, { timestamp: seconds(-290) })).status, 202);
  });
  it("签名盖住时间戳与投递编号：换时间戳、换掉或去掉编号都不能重放", async () => {
    const timestamp = seconds(-100);
    const signature = signWebhook(hook.secret, { timestamp, delivery: "d-1", body: Buffer.from(JSON.stringify(GOOD)) });
    await rejected(GOOD, { timestamp: seconds(), delivery: "d-1", signature });
    await rejected(GOOD, { timestamp, delivery: "d-2", signature });
    await rejected(GOOD, { timestamp, signature });
    assert.equal((await call(GOOD, { timestamp, delivery: "d-1", signature })).status, 202);
  });
  it("签名用 Buffer 与文本计算一致，可按文档自行实现", () => {
    const body = Buffer.from('{"topic":"中文"}');
    const mac = (text: string) => `sha256=${createHmac("sha256", "s").update(text).digest("hex")}`;
    assert.equal(signWebhook("s", { timestamp: "1800000000", delivery: null, body }), mac(`1800000000.${body}`));
    assert.equal(signWebhook("s", { timestamp: "1800000000", delivery: "a-1", body }), mac(`1800000000.a-1.${body}`));
    const message = { timestamp: "1800000000", delivery: null, body, signature: mac(`1800000000.${body}`) };
    assert.deepEqual([300, 301, -300, -301].map((s) => verifyWebhook("s", message, 300, new Date((1_800_000_000 + s) * 1000))), [true, false, true, false]);
  });
});

describe("去重", () => {
  for (const header of ["Idempotency-Key", "X-OA-Delivery"] as const)
    it(`${header} 相同只运行一次，返回原来的运行`, async () => {
      const first = await call(GOOD, { delivery: "d-1", header });
      const again = await call({ topic: "重试", count: 1 }, { delivery: "d-1", header, timestamp: seconds(1) });
      assert.deepEqual([first.status, again.status, again.body], [202, 202, { runId: first.body.runId, duplicate: true }]);
      assert.deepEqual([(await runs()).length, (await history()).map((h) => h.status)], [1, ["fired", "duplicate"]]);
      assert.equal((await call(GOOD, { delivery: "d-2", header })).body.duplicate, undefined);
    });
  it("没带编号时，原样重放的请求不会再运行", async () => {
    const timestamp = seconds();
    const first = await call(GOOD, { timestamp });
    assert.deepEqual((await call(GOOD, { timestamp })).body, { runId: first.body.runId, duplicate: true });
    assert.equal((await runs()).length, 1);
  });
  it("同时到达的重复投递只建一个运行", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => call(GOOD, { delivery: "d-1" })));
    assert.deepEqual([new Set(results.map((r) => r.body.runId)).size, (await runs()).length], [1, 1]);
  });
  it("同一编号在不同 Webhook 之间互不影响", async () => {
    const other = await createWebhook(db, "owner", "wf", { name: "另一个" });
    await call(GOOD, { delivery: "d-1" });
    assert.equal((await call(GOOD, { delivery: "d-1", path: other.path, secret: other.secret })).body.duplicate, undefined);
  });
  it("失败的投递可以用同一编号重试", async () => {
    assert.equal((await call({}, { delivery: "d-1" })).status, 422);
    assert.equal((await call(GOOD, { delivery: "d-1" })).status, 202);
  });
  it("编号含特殊字符或过长：400", async () => {
    for (const delivery of ["a.b", "a b", "x".repeat(201)]) assert.equal((await call(GOOD, { delivery })).status, 400, delivery);
  });
});

describe("不能触发时", () => {
  it("不存在、停用的 Webhook、停用 / 归档 / 没发布的流程，响应完全相同", async () => {
    const missing = await call(GOOD, { path: `/api/workflow/hooks/${"A".repeat(43)}` });
    assert.equal(missing.status, 404);
    assert.deepEqual(await call(GOOD, { path: "/api/workflow/hooks/短" }), missing);
    await setWebhookEnabled(db, "owner", "wf", hook.id, false);
    assert.deepEqual(await call(GOOD), missing);
    assert.deepEqual(await call(GOOD, { secret: "whsec_wrong" }), missing);
    await setWebhookEnabled(db, "owner", "wf", hook.id, true);
    for (const data of [{ enabled: false }, { archivedAt: new Date() }, { publishedVersionId: null }]) {
      await db.workflow.update({ where: { id: "wf" }, data });
      assert.deepEqual(await call(GOOD), missing, JSON.stringify(data));
      await db.workflow.update({ where: { id: "wf" }, data: { enabled: true, archivedAt: null, publishedVersionId: "v1" } });
    }
    assert.equal((await call(GOOD)).status, 202);
  });
  it("请求体超过 256 KB：413，没有声明长度时也一样", async () => {
    assert.equal(MAX_HOOK_BODY_BYTES, 256 * 1024);
    assert.equal((await call({ topic: "x".repeat(MAX_HOOK_BODY_BYTES) })).status, 413);
    assert.equal((await call("{}", { headers: { "Content-Length": String(MAX_HOOK_BODY_BYTES + 1) } })).status, 413);
    assert.equal((await runs()).length, 0);
  });
  it("签名正确但不是 JSON 对象：400", async () => {
    for (const body of ["", "x", "[]", "null", "1"]) assert.equal((await call(body)).status, 400, body);
  });
  it("WORKFLOW_HOOKS=off：一律 503，恢复后可用", async () => {
    process.env.WORKFLOW_HOOKS = "off";
    assert.equal((await call(GOOD)).status, 503);
    assert.equal((await call(GOOD, { path: "/api/workflow/hooks/x" })).status, 503);
    assert.equal((await runs()).length, 0);
    delete process.env.WORKFLOW_HOOKS;
    assert.equal((await call(GOOD)).status, 202);
  });
  it("运行身份失效：409 且不说原因；停用流程与 Webhook，历史里有原因", async () => {
    await db.user.update({ where: { id: "runner" }, data: { active: false } });
    const r = await call(GOOD);
    assert.deepEqual([r.status, r.body], [409, { error: "流程当前不能运行，请联系流程所有者" }]);
    const [row] = await history();
    assert.deepEqual([row.status, (await runs()).length], ["failed", 0]);
    assert.match(row.detail!, /停用/);
    assert.deepEqual([(await db.workflow.findUniqueOrThrow({ where: { id: "wf" } })).enabled, (await db.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id } })).enabled], [false, false]);
  });
  it("版本内容与审批时不一致：409", async () => {
    await db.workflowVersion.update({ where: { id: "v1" }, data: { contentHash: "x" } });
    assert.equal((await call(GOOD)).status, 409);
  });
  it("超过频率上限：429；签名不对的请求不占用正常调用的额度", async () => {
    let status = 0;
    for (let i = 0; i <= MAX_HOOK_CALLS_PER_MINUTE; i++) status = (await call(GOOD, { secret: "whsec_wrong" })).status;
    assert.equal(status, 429);
    for (let i = 0; i < MAX_HOOK_CALLS_PER_MINUTE; i++) assert.equal((await call(GOOD, { delivery: "same" })).status, 202);
    assert.equal((await call(GOOD, { delivery: "same" })).status, 429);
  });
});

describe("管理", () => {
  it("密钥只在创建与轮换时返回；库里是密文，列表只有末 4 位，审计里没有", async () => {
    assert.match(hook.secret, /^whsec_[\w-]{43}$/);
    const row = await db.workflowWebhook.findUniqueOrThrow({ where: { id: hook.id } });
    assert.ok(!row.secretEncrypted.includes(hook.secret.slice(6)));
    const [item, ...rest] = await listWebhooks(db, "viewer", "wf");
    assert.equal(rest.length, 0);
    assert.deepEqual([item.name, item.enabled, item.path, item.secret], ["工单系统", true, hook.path, `已配置 (••••${hook.secret.slice(-4)})`]);
    const visible = JSON.stringify([item, await db.auditLog.findMany()]);
    for (const secret of [hook.secret, row.secretEncrypted]) assert.ok(!visible.includes(secret));
  });
  it("轮换后旧密钥立即失效，地址不变", async () => {
    const old = hook.secret;
    const { secret } = await rotateWebhookSecret(db, "owner", "wf", hook.id);
    assert.notEqual(secret, old);
    assert.equal((await call(GOOD, { secret: old })).status, 401);
    assert.equal((await call(GOOD, { secret })).status, 202);
  });
  it("AUTH_SECRET 换过、密钥解不开：401，日志只写编号，列表提示重新设置", async () => {
    await db.workflowWebhook.update({ where: { id: hook.id }, data: { secretEncrypted: "v1:a:b:c" } });
    assert.equal((await call(GOOD)).status, 401);
    assert.ok(logged.some((l) => l.includes(hook.id)));
    assert.match((await listWebhooks(db, "owner", "wf"))[0].secret, /无法解密/);
  });
  it("能看的人可以列出，只有能发布的人可以改；外人得到 404", async () => {
    const status = (code: number) => (e: unknown) => e instanceof WorkflowAccessError && e.status === code;
    const changes = (user: string) => [
      () => createWebhook(db, user, "wf", { name: "x" }),
      () => renameWebhook(db, user, "wf", hook.id, "x"),
      () => rotateWebhookSecret(db, user, "wf", hook.id),
      () => setWebhookEnabled(db, user, "wf", hook.id, false),
      () => deleteWebhook(db, user, "wf", hook.id),
    ];
    for (const change of changes("viewer")) await assert.rejects(change, status(403));
    for (const change of [...changes("outsider"), () => listWebhooks(db, "outsider", "wf")]) await assert.rejects(change, status(404));
  });
  it("改名、删除；别的流程的编号不能用；名称必填", async () => {
    await renameWebhook(db, "owner", "wf", hook.id, " 新名字 ");
    assert.equal((await listWebhooks(db, "owner", "wf"))[0].name, "新名字");
    await assert.rejects(createWebhook(db, "owner", "wf", { name: " " }), /名称/);
    await db.workflow.create({ data: { id: "wf2", name: "别的", ownerId: "owner" } });
    await assert.rejects(rotateWebhookSecret(db, "owner", "wf2", hook.id), /不存在/);
    await call(GOOD);
    await deleteWebhook(db, "owner", "wf", hook.id);
    assert.equal((await call(GOOD)).status, 404);
    assert.equal((await history()).length, 1, "历史保留");
  });
});
