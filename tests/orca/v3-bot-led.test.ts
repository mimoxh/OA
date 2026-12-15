import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { syncBotLedRuns, enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";
import { NextRequest } from "next/server";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { getTaskOrcaRun } from "@/lib/orca/task-loop";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

function makeRouteUser(id: string, permissions: string[], superAdmin = false): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" }, superAdmin, railPins: [], railOrder: [] } as CurrentUser;
}

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3-botled-${suffix}`, name: "v3", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const user = await db.user.create({ data: { email: `v3-botled-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-bl-${suffix}`, tokenPrefix: `oa_orca_winbl_${suffix}`, platform: "win32" } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `desktop-install-${suffix}`, `macbook-install-${suffix}`);
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 16)));
  const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
  // 任务侧拍板 / botLed 事项可见性要求事项所属 Bot 的访问权：fixture 用户直接持有授权
  await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: user.id, grantedById: user.id } });
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { legacyRepoId: { not: null } } });
  const repo = await db.orcaRepo.findUniqueOrThrow({ where: { id: setup.legacyRepoId! } });
  return { user, bot, repo };
}

async function makeRun(ctx: Awaited<ReturnType<typeof boot>>, n: number) {
  const project = await db.project.create({ data: { code: `BL${n}${Date.now().toString(36)}`.slice(0,20), name: `botled${n}`, ownerId: ctx.user.id } });
  const task = await db.task.create({ data: { projectId: project.id, no: n, title: `botled ${n}`, reporterId: ctx.user.id } });
  const run = await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: ctx.repo.id, assignedBotId: ctx.bot.id, baseBranch: "main", workMode: "BOT_LED", status: "QUEUED" } });
  return { project, task, run };
}

async function setItem(uid: string, patch: { title?: string; status: string; question?: unknown; links?: { kind: string; ref: string; state?: string; pr?: unknown }[] }) {
  const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
  const row = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: bot.id, uid } } });
  await db.orcaBotItem.update({ where: { id: row.id }, data: { title: patch.title ?? row.title, status: patch.status, version: row.version + 1, questionJson: patch.question === undefined ? row.questionJson : JSON.stringify(patch.question) } });
  await db.orcaBotItemLink.deleteMany({ where: { itemId: row.id } });
  for (const [i, l] of (patch.links ?? []).entries()) await db.orcaBotItemLink.create({ data: { itemId: row.id, kind: l.kind, ref: l.ref, state: l.state ?? null, prJson: l.pr ? JSON.stringify(l.pr) : null, position: i } });
}

describe("orca v3 bot-led sync", () => {
  it("links by marker/manual uid and maps every item state with documented precedence", async () => {
    const ctx = await boot();
    const one = await makeRun(ctx, 1);
    await setItem("item-needs-you", { title: `OA-TASK: BL-1 (${one.task.id})`, status: "needs_you", question: { text: "选一个", options: [{ label: "A", recommended: true }], multi: false }, links: [{ kind: "worker", ref: "d1", state: "running" }] });
    const out = await syncBotLedRuns(db);
    assert.ok(out.linked >= 1);
    let run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: one.run.id } });
    assert.equal(run.botItemUid, "item-needs-you");
    assert.equal(run.status, "AWAITING_APPROVAL", "needs_you precedes active worker link");
    assert.deepEqual(JSON.parse(run.questionsJson)[0], { id: "q_1", question: "选一个", options: [{ label: "A", detail: null, recommended: true }], multi: false });

    await setItem("item-needs-you", { status: "in_progress", links: [{ kind: "worker", ref: "d1", state: "running" }] });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: one.run.id } })).status, "DEVELOPING");

    await setItem("item-needs-you", { status: "in_progress", links: [{ kind: "pr", ref: "p1", pr: { number: 9, url: "https://github.com/x/y/pull/9", state: "OPEN" } }] });
    await syncBotLedRuns(db);
    run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: one.run.id } });
    assert.equal(run.status, "PR_READY"); assert.equal(run.prNumber, 9);

    const two = await makeRun(ctx, 2);
    await db.taskOrcaRun.update({ where: { id: two.run.id }, data: { botItemUid: "item-progress" } });
    await setItem("item-progress", { status: "planned", links: [] });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: two.run.id } })).status, "PLANNING");

    const three = await makeRun(ctx, 3);
    await db.taskOrcaRun.update({ where: { id: three.run.id }, data: { botItemUid: "item-done" } });
    await setItem("item-done", { status: "done", links: [] });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: three.run.id } })).status, "DONE", "done without PR uses new DONE status");

    const four = await makeRun(ctx, 4);
    await db.taskOrcaRun.update({ where: { id: four.run.id }, data: { botItemUid: "item-progress" } });
    await setItem("item-progress", { status: "done", links: [{ kind: "pr", ref: "p2", pr: { number: 10, url: "https://github.com/x/y/pull/10", state: "MERGED" } }] });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: four.run.id } })).status, "MERGED", "done with PR link maps to MERGED");

    const five = await makeRun(ctx, 5);
    await db.taskOrcaRun.update({ where: { id: five.run.id }, data: { botItemUid: "item-needs-you" } });
    await setItem("item-needs-you", { status: "canceled", links: [] });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: five.run.id } })).status, "CANCELED");
  });

  it("routes bot item replies to the bot deployment instance", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 9);
    await db.taskOrcaRun.update({ where: { id: x.run.id }, data: { botItemUid: "item-needs-you" } });
    const res = await enqueueBotItemReply(db as OrcaWriteTx, { runId: x.run.id, userId: ctx.user.id, decision: "approve", text: "同意", authorizedBotId: ctx.bot.id });
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    assert.equal(cmd.commandType, "bot_item.reply");
    assert.equal(cmd.targetInstanceId, ctx.bot.instanceId);
    assert.ok(res.queued);
  });


  it("item version bumps refresh decision cards and repeated sync is idempotent", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 20);
    await db.taskOrcaRun.update({ where: { id: x.run.id }, data: { botItemUid: "item-needs-you" } });
    await setItem("item-needs-you", { status: "needs_you", question: { text: "版本一", options: [{ label: "A" }] }, links: [] });
    await syncBotLedRuns(db);
    await syncBotLedRuns(db);
    const first = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: x.run.id } });
    const events1 = await db.taskOrcaEvent.count({ where: { runId: x.run.id, kind: "status_note" } });
    await setItem("item-needs-you", { status: "needs_you", question: { text: "版本二", options: [{ label: "B" }] }, links: [] });
    await syncBotLedRuns(db);
    const second = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: x.run.id } });
    assert.equal(JSON.parse(second.questionsJson)[0].question, "版本二");
    const events2 = await db.taskOrcaEvent.count({ where: { runId: x.run.id, kind: "status_note" } });
    assert.equal(events2, events1, "same status repeated sync does not duplicate timeline events");
    assert.notEqual(first.questionsJson, second.questionsJson);
  });

  it("offline bot host queues the reply with the offline Chinese notice", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 30);
    await db.taskOrcaRun.update({ where: { id: x.run.id }, data: { botItemUid: "item-needs-you" } });
    await db.orcaInstance.update({ where: { id: ctx.bot.instanceId! }, data: { lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) } });
    const res = await enqueueBotItemReply(db as OrcaWriteTx, { runId: x.run.id, userId: ctx.user.id, decision: "feedback", text: "请修改", authorizedBotId: ctx.bot.id });
    assert.equal(res.hostOffline, true);
    assert.ok((res.message ?? "").includes("离线"));
  });

  it("unbound runs cannot be replied and manual binding validates bot ownership", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 40);
    await assert.rejects(enqueueBotItemReply(db as OrcaWriteTx, { runId: x.run.id, userId: ctx.user.id, decision: "approve", text: "同意", authorizedBotId: ctx.bot.id }), /尚未关联/);
    const otherBot = await db.orcaBot.findFirstOrThrow({ where: { id: { not: ctx.bot.id } } });
    const otherItem = await db.orcaBotItem.create({ data: { botId: otherBot.id, uid: `other-${Date.now()}`, title: "other bot item", status: "planned" } });
    const { bindBotItemToTask } = await import("@/lib/orca/v3/bot-led");
    await assert.rejects(bindBotItemToTask(db, makeRouteUser(ctx.user.id, ["admin"], true) as never, x.task.id, otherItem.uid), /不属于/);
    await bindBotItemToTask(db, makeRouteUser(ctx.user.id, ["admin"], true) as never, x.task.id, "item-needs-you");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: x.run.id } })).botItemUid, "item-needs-you");
  });

  it("E11: getTaskOrcaRun cockpit DTO exposes workMode/execution/botLed/recovery without host paths", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 50);
    await db.taskOrcaRun.update({
      where: { id: x.run.id },
      data: {
        botItemUid: "item-needs-you",
        status: "AWAITING_APPROVAL",
        questionsJson: JSON.stringify([{ id: "bot-item-decision", question: "选一个", options: [{ label: "A" }], multi: false }]),
        checkpointJson: JSON.stringify({ hostReason: "与主责 Bot 同机 · 基线较新" }),
      },
    });
    await setItem("item-needs-you", { title: `OA-TASK: BL-50 (${x.task.id})`, status: "needs_you", question: { text: "选一个", options: [{ label: "A", recommended: true }], multi: false }, links: [{ kind: "worker", ref: "d1", state: "running" }] });
    const user = makeRouteUser(ctx.user.id, ["admin"], true);
    const dto = await getTaskOrcaRun(db, user as never, x.task.id);
    assert.ok(dto, "cockpit DTO exists");
    assert.equal(dto!.workMode, "BOT_LED");
    assert.ok(dto!.execution, "execution block present");
    assert.equal(dto!.execution.hostReason, "与主责 Bot 同机 · 基线较新");
    assert.ok("currentTool" in dto!.execution, "currentTool field present");
    assert.ok(dto!.botLed, "botLed block present");
    assert.equal(dto!.botLed!.item?.uid, "item-needs-you");
    assert.ok(Array.isArray(dto!.botLed!.item?.questions), "item.questions present");
    assert.ok(Array.isArray(dto!.botLed!.workers), "workers present");
    assert.ok(dto!.recovery, "recovery block present");
    assert.ok("canRetryStep" in dto!.recovery! && "canCleanupWorktree" in dto!.recovery! && "failedStep" in dto!.recovery!);
    const json = JSON.stringify(dto);
    assert.equal(json.includes("/Users/"), false, "member JSON 不得泄露宿主机路径");
    assert.equal(json.includes("C:\\"), false);
    assert.equal(json.includes("localPath"), false);
  });

  it("E11: item-reply route — 创建人与项目管理员可拍板，普通成员 403，版本过期 409 不入队", async () => {
    const ctx = await boot();
    const { POST: postItemReply } = await import("@/app/api/orca/tasks/[taskId]/item-reply/route");
    const mkpost = (taskId: string, body: unknown) => new NextRequest(`http://oa.test/api/orca/tasks/${taskId}/item-reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const call = (taskId: string, body: unknown) => postItemReply(mkpost(taskId, body), { params: Promise.resolve({ taskId }) });

    const x = await makeRun(ctx, 60);
    await db.taskOrcaRun.update({ where: { id: x.run.id }, data: { botItemUid: "item-needs-you", status: "AWAITING_APPROVAL" } });
    await setItem("item-needs-you", { title: `OA-TASK: BL-60 (${x.task.id})`, status: "needs_you", question: { text: "选", options: [{ label: "A" }], multi: false }, links: [] });
    const item = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: ctx.bot.id, uid: "item-needs-you" } } });

    // 任务创建人（项目 owner=reporter）可以拍板
    currentUser = makeRouteUser(ctx.user.id, ["admin"], true);
    const before1 = await db.orcaCommand.count();
    const ok1 = await call(x.task.id, { answer: "按方案 A 执行", version: item.version });
    assert.equal(ok1.status, 200);
    assert.ok((await db.orcaCommand.count()) > before1, "回复已入队");

    // 项目管理员（member role=owner、非创建人）可以拍板
    const suffix = Math.random().toString(36).slice(2, 8);
    const mgrDb = await db.user.create({ data: { email: `v3-mgr-${suffix}@oa.test`, name: "mgr", passwordHash: "h", roleId: (await db.user.findUniqueOrThrow({ where: { id: ctx.user.id } })).roleId } });
    await db.projectMember.create({ data: { projectId: x.project.id, userId: mgrDb.id, role: "owner" } });
    const item2 = await db.orcaBotItem.findUniqueOrThrow({ where: { id: item.id } });
    currentUser = makeRouteUser(mgrDb.id, ["orca:view", "pms:view"]);
    // 项目管理员但无该 Bot 授权：统一 403 且不入队；授权后方可拍板
    const beforeMgr = await db.orcaCommand.count();
    const noGrant = await call(x.task.id, { answer: "管理员复核通过", version: item2.version });
    assert.equal(noGrant.status, 403);
    assert.equal((await noGrant.json()).code, "forbidden");
    assert.equal(await db.orcaCommand.count(), beforeMgr, "无 Bot 授权不得入队");
    await db.orcaBotGrant.create({ data: { botId: ctx.bot.id, granteeUserId: mgrDb.id, grantedById: ctx.user.id } });
    const ok2 = await call(x.task.id, { answer: "管理员复核通过", version: item2.version });
    assert.equal(ok2.status, 200);

    // 普通项目成员（非创建人非管理员）403
    const plainDb = await db.user.create({ data: { email: `v3-plain-${suffix}@oa.test`, name: "plain", passwordHash: "h", roleId: (await db.user.findUniqueOrThrow({ where: { id: ctx.user.id } })).roleId } });
    await db.projectMember.create({ data: { projectId: x.project.id, userId: plainDb.id, role: "member" } });
    currentUser = makeRouteUser(plainDb.id, ["orca:view", "pms:view"]);
    const denied = await call(x.task.id, { answer: "越权尝试", version: item2.version });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "forbidden");

    // 版本过期 → 409 version_conflict 且不入队
    currentUser = makeRouteUser(ctx.user.id, ["admin"], true);
    const before2 = await db.orcaCommand.count();
    const stale = await call(x.task.id, { answer: "过期版本", version: 0 });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, "version_conflict");
    assert.equal(await db.orcaCommand.count(), before2, "版本冲突不得入队指令");
  });

});
