import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { syncBotLedRuns, enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import { buildV3Payloads } from "./v3-fixture";

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3-botled-${suffix}`, name: "v3", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const user = await db.user.create({ data: { email: `v3-botled-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-bl-${suffix}`, tokenPrefix: `oa_orca_winbl_${suffix}`, platform: "win32" } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 16)));
  const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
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
    assert.deepEqual(JSON.parse(run.questionsJson)[0], { id: "bot-item-decision", question: "选一个", options: [{ label: "A", recommended: true }], multi: false });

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
    const res = await enqueueBotItemReply(db, { runId: x.run.id, userId: ctx.user.id, decision: "approve", text: "同意" });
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
    const res = await enqueueBotItemReply(db, { runId: x.run.id, userId: ctx.user.id, decision: "feedback", text: "请修改" });
    assert.equal(res.hostOffline, true);
    assert.ok((res.message ?? "").includes("离线"));
  });

  it("unbound runs cannot be replied and manual binding validates bot ownership", async () => {
    const ctx = await boot();
    const x = await makeRun(ctx, 40);
    await assert.rejects(enqueueBotItemReply(db, { runId: x.run.id, userId: ctx.user.id, decision: "approve", text: "同意" }), /尚未关联/);
    const otherBot = await db.orcaBot.findFirstOrThrow({ where: { id: { not: ctx.bot.id } } });
    const otherItem = await db.orcaBotItem.create({ data: { botId: otherBot.id, uid: `other-${Date.now()}`, title: "other bot item", status: "planned" } });
    const { bindBotItemToTask } = await import("@/lib/orca/v3/bot-led");
    await assert.rejects(bindBotItemToTask(db, { id: ctx.user.id } as never, x.task.id, otherItem.uid), /不属于/);
    await bindBotItemToTask(db, { id: ctx.user.id } as never, x.task.id, "item-needs-you");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: x.run.id } })).botItemUid, "item-needs-you");
  });

});
