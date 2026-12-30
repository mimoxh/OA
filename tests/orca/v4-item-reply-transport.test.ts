// v4 拍板回写改道（送入 Bot 会话）、handoff 兜底、失败可见、版本/事件校验、Bridge >= 3.3.0 门禁与幂等重试（D7~D10, D15）
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { failBridgeCommand } from "@/lib/orca/bridge-commands";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { handleSessionOrItemCommandComplete, submitBotItemDecision } from "@/lib/orca/session-chat";
import { loadBotItemReplyStates } from "@/lib/orca/v3/bot-item-store";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { createCommandEngine } from "../../scripts/orca/oa-orca-bridge.mjs";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

type CliResult = { ok: boolean; result?: unknown; error?: string };

function mkActor(id: string, name: string, permissions: string[], superAdmin = false): OrcaActor {
  return {
    id,
    name,
    permissions,
    dataScopes: { pms: superAdmin ? "ALL" : "SELF" },
    roleKey: superAdmin ? "admin" : "member",
    superAdmin,
  } as unknown as OrcaActor;
}

async function bootFixture(bridgeVersion = "3.5.0") {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v4tr-${suffix}`, name: "v4tr", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminDb = await db.user.create({ data: { email: `v4tr-a-${suffix}@oa.test`, name: "张总", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v4tr-m-${suffix}@oa.test`, name: "小李", passwordHash: "h", roleId: role.id } });
  const winNode = await db.orcaBridgeNode.create({ data: { name: `WinTr-${suffix}`, tokenHash: `h-trw-${suffix}`, tokenPrefix: `oa_trw_${suffix}`, platform: "win32", bridgeVersion, lastSyncedAt: new Date() } });
  const macNode = await db.orcaBridgeNode.create({ data: { name: `MacTr-${suffix}`, tokenHash: `h-trm-${suffix}`, tokenPrefix: `oa_trm_${suffix}`, platform: "darwin", bridgeVersion, lastSyncedAt: new Date() } });
  // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
  await db.orcaBridgeNode.updateMany({ data: { createdById: adminDb.id } });
  await db.orcaBot.updateMany({ data: { ownerUserId: adminDb.id } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `tr-win-${suffix}`, `tr-mac-${suffix}`);
  payloads.windows.bridgeVersion = bridgeVersion;
  payloads.mac.bridgeVersion = bridgeVersion;
  await ingestBridgeSyncV3(db, winNode, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, macNode, payloads.mac, new Date());

  const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `tr-win-${suffix}` } });
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: inst.id, name: "Mimo" } });
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { instanceId: inst.id, legacyRepoId: { not: null } } });
  const item = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: bot.id, uid: "item-needs-you" } } });
  const project = await db.project.create({
    data: {
      code: `TR${suffix.toUpperCase()}`.slice(0, 14),
      name: "拍板传输项目",
      ownerId: adminDb.id,
      members: { create: [{ userId: memberDb.id, role: "member" }] },
    },
  });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
  const task = await db.task.create({ data: { projectId: project.id, reporterId: adminDb.id, title: "需要拍板的任务", no: 1 } });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id,
      projectId: project.id,
      targetRepoId: setup.legacyRepoId!,
      assignedBotId: bot.id,
      baseBranch: "main",
      workMode: "BOT_LED",
      status: "AWAITING_APPROVAL",
      botItemUid: item.uid,
      botItemNumber: item.number,
    },
  });

  return {
    admin: mkActor(adminDb.id, "张总", ["admin", "orca:admin", "orca:view", "pms:view"], true),
    member: mkActor(memberDb.id, "小李", ["orca:view", "pms:view"], false),
    winNode,
    inst,
    bot,
    item,
    project,
    task,
    run,
  };
}

describe("v4 拍板服务端校验与回写传输（D7 ~ D10, D15）", () => {
  it("D7：submitBotItemDecision 生成 transport=chat 载荷，无「选择方案：」与围栏；Bridge 按 show → agent send → checkpoint → agent wait → show 执行", async () => {
    const ctx = await bootFixture("3.5.0");
    const res = await submitBotItemDecision(db, ctx.admin, {
      via: { kind: "admin" },
      botId: ctx.bot.id,
      itemUid: ctx.item.uid,
      version: ctx.item.version,
      eventId: "ev_item_88",
      picks: { q_1: ["确认启动"] },
      note: "优先跑通单测再推送",
    });
    assert.equal(res.queued, true);

    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.transport, "chat");
    assert.equal(payload.chatOrcaSessionId, "sess-bot-home-0");
    assert.equal(payload.questionEventId, "ev_item_88");
    assert.equal(payload.expectedVersion, ctx.item.version);
    assert.match(String(payload.answerText), /^【OA 拍板】Item #88/);
    assert.ok(String(payload.answerText).includes("\n确认启动\n\n优先跑通单测再推送\n—— 由 张总 在 OA 提交"));
    assert.equal(String(payload.answerText).includes("选择方案："), false);
    assert.equal(String(payload.answerText).includes("UNTRUSTED"), false);

    // 模拟 Bridge 3.5.0 执行完整顺序
    const calls: string[][] = [];
    const progressEvents: Record<string, unknown>[] = [];
    let itemStatus = "needs_you";
    let itemVersion = ctx.item.version;
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[1] === "item" && args[2] === "show") {
        return {
          ok: true,
          result: {
            item: {
              uid: ctx.item.uid,
              number: 88,
              title: ctx.item.title,
              status: itemStatus,
              version: itemVersion,
              chat: "sess-bot-home-0",
              question: itemStatus === "needs_you" ? { eventId: "ev_item_88", text: "确认启动？" } : null,
            },
          },
        };
      }
      if (args[0] === "agent" && args[1] === "send") {
        itemStatus = "in_progress";
        itemVersion += 1;
        return { ok: true, result: { requestId: "req-d7-001" } };
      }
      if (args[0] === "agent" && args[1] === "wait") {
        return { ok: true, result: { done: true } };
      }
      return { ok: true, result: {} };
    };

    const engine = createCommandEngine({
      runOrca,
      exec: async () => { throw new Error("legacy 处理器不应被调用"); },
      statePath: null,
      reportProgress: async (body: Record<string, unknown>) => {
        progressEvents.push(body);
      },
    });

    const out = await engine.tick({
      id: cmd.id,
      commandType: cmd.commandType,
      hostKind: "local",
      payload,
    } as never) as { done: boolean; result: { replied: boolean; via: string; acknowledged: boolean; requestId: string; item: { status: string; version: number } } };

    assert.equal(out.done, true);
    assert.equal(out.result.replied, true);
    assert.equal(out.result.via, "chat");
    assert.equal(out.result.acknowledged, true);
    assert.equal(out.result.requestId, "req-d7-001");
    assert.equal(out.result.item.status, "in_progress");

    // 校验严格调用顺序：show -> 本机只读 bot chats 核对关闭态（按 botName、orcaBotId 各查一次，列表里都没有该会话）-> agent send -> agent wait -> show，零 bot item set
    assert.deepEqual(calls.map((c) => `${c[0]} ${c[1]}${c[2] === "show" ? " show" : ""}`), [
      "bot item show",
      "bot chats",
      "bot chats",
      "agent send",
      "agent wait",
      "bot item show",
    ]);
    assert.equal(calls.some((c) => c[0] === "bot" && c[2] === "set"), false);
    assert.ok(progressEvents.some((e) => (e.checkpoint as { requestId?: string } | undefined)?.requestId === "req-d7-001"), "发送后必须立即上报 requestId 检查点防重放");

    // 服务端处理完成回调后，OrcaBotItem 刷新为 in_progress
    await handleSessionOrItemCommandComplete(db, { id: cmd.id, commandType: cmd.commandType, sessionId: cmd.sessionId, payloadJson: cmd.payloadJson, host: null }, out.result as never);
    const updatedItem = await db.orcaBotItem.findUniqueOrThrow({ where: { id: ctx.item.id } });
    assert.equal(updatedItem.status, "in_progress");
    assert.equal(updatedItem.questionJson, null);
  });

  it("D7-fallback：原会话关闭/不存在被 agent send 拒绝时，自动兜底到 orchestration send --type handoff（绝不用 status），且清理临时 body 文件", async () => {
    const calls: string[][] = [];
    let bodyFileContent = "";
    let bodyFilePath = "";
    let status = "needs_you";
    let version = 2;
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[2] === "show") {
        return {
          ok: true,
          result: {
            item: {
              uid: "item-fb",
              number: 99,
              title: "兜底事项",
              status,
              version,
              chat: "sess-closed-99",
              question: status === "needs_you" ? { eventId: "ev_fb", text: "拍板" } : null,
            },
          },
        };
      }
      if (args[0] === "agent" && args[1] === "send") {
        return { ok: false, error: "session not found" };
      }
      if (args[0] === "orchestration" && args[1] === "send") {
        const idx = args.indexOf("--body-file");
        assert.ok(idx >= 0, "handoff 兜底必须走 --body-file");
        bodyFilePath = args[idx + 1];
        bodyFileContent = fs.readFileSync(bodyFilePath, "utf8");
        status = "in_progress";
        version = 3;
        return { ok: true, result: { requestId: "req-handoff-99" } };
      }
      if (args[0] === "agent" && args[1] === "wait") {
        return { ok: true, result: { done: true } };
      }
      return { ok: true, result: {} };
    };

    const engine = createCommandEngine({ runOrca, exec: async () => { throw new Error("unexpected"); }, statePath: null });
    const out = await engine.tick({
      id: "cmd-fallback",
      commandType: "bot_item.reply",
      hostKind: "local",
      payload: {
        botItemUid: "item-fb",
        itemNumber: 99,
        orcaBotId: "bot-mimo-99",
        botName: "Mimo",
        chatOrcaSessionId: "sess-closed-99",
        expectedVersion: 2,
        questionEventId: "ev_fb",
        answerText: "【OA 拍板】Item #99「兜底事项」\n采用方案 A",
        transport: "chat",
      },
    } as never) as { done: boolean; result: { via: string; acknowledged: boolean } };

    assert.equal(out.done, true);
    assert.equal(out.result.via, "mail");
    assert.equal(out.result.acknowledged, true);

    const orchCall = calls.find((c) => c[0] === "orchestration" && c[1] === "send");
    assert.ok(orchCall, "必须触发 orchestration send 兜底");
    assert.equal(orchCall[orchCall.indexOf("--to") + 1], "bot:bot-mimo-99");
    assert.equal(orchCall[orchCall.indexOf("--item") + 1], "99");
    assert.equal(orchCall[orchCall.indexOf("--type") + 1], "handoff", "兜底必须用 --type handoff 以唤醒同机 Bot，严禁用 status");
    assert.notEqual(orchCall[orchCall.indexOf("--type") + 1], "status");
    assert.match(orchCall.find((a) => a.startsWith("--subject=")) ?? "", /主人拍板：Item #99/);
    assert.equal(bodyFileContent, "【OA 拍板】Item #99「兜底事项」\n采用方案 A");
    assert.equal(fs.existsSync(bodyFilePath), false, "临时 body 文件必须在发送后清理");
  });

  it("D8：命令失败后 handleSessionOrItemCommandFail 写入失败态并可通过 loadBotItemReplyStates 立即展示给用户", async () => {
    const ctx = await bootFixture("3.5.0");
    const res = await submitBotItemDecision(db, ctx.admin, {
      via: { kind: "admin" },
      botId: ctx.bot.id,
      itemUid: ctx.item.uid,
      version: ctx.item.version,
      eventId: "ev_item_88",
      picks: { q_1: ["确认启动"] },
    });

    // 入队后处于 delivering（在线主机）
    const key = `${ctx.bot.id}|${ctx.item.uid}`;
    const queuedStates = await loadBotItemReplyStates(db, [{ botId: ctx.bot.id, uid: ctx.item.uid, hostOnline: true }]);
    assert.equal(queuedStates.get(key)?.status, "delivering");

    // 模拟 Bridge 认领后执行失败
    await claimOrcaCommands(db, { id: ctx.winNode.id });
    await failBridgeCommand(db, { id: ctx.winNode.id }, res.commandId, { error: "session_closed: Bot 主会话离线" });
    const failedStates = await loadBotItemReplyStates(db, [{ botId: ctx.bot.id, uid: ctx.item.uid, hostOnline: true }]);
    const st = failedStates.get(key);
    assert.ok(st);
    assert.equal(st.status, "failed");
    assert.match(st.error ?? "", /session_closed/);
  });

  it("D9：version 不符 409 version_conflict、eventId 不符 409 question_changed、非法选项/单选多挑 400、无权成员 403", async () => {
    const ctx = await bootFixture("3.5.0");
    const before = await db.orcaCommand.count();

    // 版本冲突
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version + 99,
        eventId: "ev_item_88",
        picks: { q_1: ["确认启动"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 409 && e.code === "version_conflict",
    );

    // 问题已变（eventId 不一致）
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_stale_other",
        picks: { q_1: ["确认启动"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 409 && e.code === "question_changed",
    );

    // 选项不在当前问题中
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_item_88",
        picks: { q_1: ["伪造选项"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 400 && e.code === "invalid_payload",
    );

    // 单选子问题传两个选项
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_item_88",
        picks: { q_1: ["确认启动", "继续等待"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 400 && e.code === "invalid_payload",
    );

    // 任务入口：普通项目成员（非创建人/非管理员）403
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.member, {
        via: { kind: "task", taskId: ctx.task.id, runId: ctx.run.id },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_item_88",
        picks: { q_1: ["确认启动"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.code === "forbidden",
    );

    assert.equal(await db.orcaCommand.count(), before, "任何被拒绝的提交均不得入队指令");
  });

  it("D10：目标节点 Bridge 版本低于 3.3.0 时拒绝拍板并返回 409 bridge_upgrade_required", async () => {
    const ctx = await bootFixture("3.2.0");
    const before = await db.orcaCommand.count();
    await assert.rejects(
      () => submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_item_88",
        picks: { q_1: ["确认启动"] },
      }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 409 && e.code === "bridge_upgrade_required",
    );
    assert.equal(await db.orcaCommand.count(), before, "低于 3.3.0 不得入队");
  });

  it("D15：Bridge 崩溃后重新认领带 checkpoint.requestId 的 bot_item.reply 时，走 --retry-request 幂等续等不重复发消息", async () => {
    const calls: string[][] = [];
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[2] === "show") {
        return {
          ok: true,
          result: {
            item: {
              uid: "item-replay",
              number: 55,
              title: "幂等重试事项",
              status: calls.length === 1 ? "needs_you" : "in_progress",
              version: calls.length === 1 ? 3 : 4,
              chat: "sess-replay-55",
              question: calls.length === 1 ? { eventId: "ev_55", text: "选" } : null,
            },
          },
        };
      }
      if (args[0] === "agent" && args[1] === "send") {
        return { ok: true, result: { requestId: "req-prev-55" } };
      }
      if (args[0] === "agent" && args[1] === "wait") {
        return { ok: true, result: { done: true } };
      }
      return { ok: true, result: {} };
    };

    const engine = createCommandEngine({ runOrca, exec: async () => { throw new Error("unexpected"); }, statePath: null });
    const out = await engine.tick({
      id: "cmd-replay-55",
      commandType: "bot_item.reply",
      hostKind: "local",
      checkpoint: { requestId: "req-prev-55", chatOrcaSessionId: "sess-replay-55" },
      payload: {
        botItemUid: "item-replay",
        itemNumber: 55,
        orcaBotId: "bot-mimo",
        botName: "Mimo",
        chatOrcaSessionId: "sess-replay-55",
        expectedVersion: 3,
        questionEventId: "ev_55",
        answerText: "【OA 拍板】Item #55\n方案 A",
        transport: "chat",
      },
    } as never) as { done: boolean; result: { requestId: string; acknowledged: boolean } };

    assert.equal(out.done, true);
    assert.equal(out.result.requestId, "req-prev-55");
    assert.equal(out.result.acknowledged, true);
    const sendCall = calls.find((c) => c[0] === "agent" && c[1] === "send");
    assert.ok(sendCall, "应带 --retry-request 调用 agent send 复用原请求");
    assert.equal(sendCall[sendCall.indexOf("--retry-request") + 1], "req-prev-55");
  });
});

describe("[R6 Major 3] 原会话已硬关闭的 bot_item.reply：服务端不再把关闭会话作为投递目标，Bridge 直接走 handoff 送达 Bot", () => {
  const makeRunOrca = (calls: string[][], chat: unknown, version = 3) => {
    let status = "needs_you";
    return async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[1] === "item" && args[2] === "show") {
        return { ok: true, result: { item: { uid: "item-needs-you", number: 88, title: "拍板事项", status, version, chat, question: status === "needs_you" ? { eventId: "ev_item_88", text: "确认？" } : null } } };
      }
      if (args[0] === "orchestration" && args[1] === "send") {
        status = "in_progress";
        return { ok: true, result: { requestId: "req-r6-handoff" } };
      }
      if (args[0] === "agent" && args[1] === "send") {
        status = "in_progress";
        return { ok: true, result: { requestId: "req-r6-chat" } };
      }
      return { ok: true, result: {} };
    };
  };
  const assertHandoffOnly = (calls: string[][], orcaBotId: string) => {
    assert.equal(calls.some((c) => c[0] === "agent" && c[1] === "send"), false, "绝不向已硬关闭的原会话 agent send");
    const orch = calls.filter((c) => c[0] === "orchestration" && c[1] === "send");
    assert.equal(orch.length, 1, "恰好一次 orchestration send");
    assert.equal(orch[0][orch[0].indexOf("--to") + 1], `bot:${orcaBotId}`);
    assert.equal(orch[0][orch[0].indexOf("--item") + 1], "88");
    assert.equal(orch[0][orch[0].indexOf("--type") + 1], "handoff");
  };

  it("服务端：原会话为 ARCHIVED / closed 时载荷置空 chatOrcaSessionId 并标记 chatClosed + preferHandoff；Bridge 按该载荷只走 handoff", async () => {
    for (const closedState of [" ARCHIVED ", "closed"]) {
      const ctx = await bootFixture("3.5.4");
      const owner = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "sess-bot-home-0", OR: [{ instanceId: ctx.inst.id }, { hostId: ctx.bot.hostId }] } });
      await db.orcaSession.update({ where: { id: owner.id }, data: { state: closedState } });
      const res = await submitBotItemDecision(db, ctx.admin, {
        via: { kind: "admin" },
        botId: ctx.bot.id,
        itemUid: ctx.item.uid,
        version: ctx.item.version,
        eventId: "ev_item_88",
        picks: { q_1: ["确认启动"] },
      });
      assert.equal(res.queued, true);
      const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
      const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
      assert.equal(payload.chatOrcaSessionId, null, `${closedState}：硬关闭原会话不得写入载荷`);
      assert.equal(payload.chatClosed, true);
      assert.equal(payload.preferHandoff, true);
      assert.equal(payload.orcaBotId, ctx.bot.orcaBotId);

      // Bridge：本机事项快照仍指着原会话（字符串形态，无关闭标记），也不得回落去 agent send
      const calls: string[][] = [];
      const engine = createCommandEngine({ runOrca: makeRunOrca(calls, "sess-bot-home-0", ctx.item.version), exec: async () => { throw new Error("unexpected"); }, statePath: null });
      const out = (await engine.tick({ id: cmd.id, commandType: cmd.commandType, hostKind: "local", payload } as never)) as { done: boolean; result: { via: string; delivered: boolean; acknowledged: boolean } };
      assert.equal(out.done, true);
      assert.equal(out.result.via, "mail");
      assert.equal(out.result.delivered, true);
      assert.equal(out.result.acknowledged, true);
      assertHandoffOnly(calls, ctx.bot.orcaBotId);
    }
  });

  it("服务端：原会话未硬关闭（waiting / inactive）时照常把它作为首选投递目标，不带 preferHandoff", async () => {
    for (const openState of ["waiting", "inactive"]) {
      const ctx = await bootFixture("3.5.4");
      await db.orcaSession.updateMany({ where: { orcaSessionId: "sess-bot-home-0", OR: [{ instanceId: ctx.inst.id }, { hostId: ctx.bot.hostId }] }, data: { state: openState } });
      const res = await submitBotItemDecision(db, ctx.admin, { via: { kind: "admin" }, botId: ctx.bot.id, itemUid: ctx.item.uid, version: ctx.item.version, eventId: "ev_item_88", picks: { q_1: ["确认启动"] } });
      const payload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } })).payloadJson) as Record<string, unknown>;
      assert.equal(payload.chatOrcaSessionId, "sess-bot-home-0", openState);
      assert.equal("preferHandoff" in payload, false);
      assert.equal("chatClosed" in payload, false);
    }
  });

  it("Bridge：载荷仍带 chatOrcaSessionId，但本机事项快照里的会话带 closed / archived 标记时同样跳过 agent send 走 handoff", async () => {
    for (const chat of [{ id: "sess-old", closed: true }, { id: "sess-old", state: "Archived" }]) {
      const calls: string[][] = [];
      const engine = createCommandEngine({ runOrca: makeRunOrca(calls, chat), exec: async () => { throw new Error("unexpected"); }, statePath: null });
      const out = (await engine.tick({
        id: `cmd-r6-${JSON.stringify(chat).length}`,
        commandType: "bot_item.reply",
        hostKind: "local",
        payload: { botItemUid: "item-needs-you", itemNumber: 88, orcaBotId: "bot-r6", botName: "Mimo", chatOrcaSessionId: "sess-old", expectedVersion: 3, questionEventId: "ev_item_88", answerText: "【OA 拍板】采用方案 A", transport: "chat" },
      } as never)) as { done: boolean; result: { via: string } };
      assert.equal(out.done, true);
      assert.equal(out.result.via, "mail");
      assertHandoffOnly(calls, "bot-r6");
    }
  });

  it("Bridge：无关闭证据时仍首选原会话 agent send（不误走 handoff）", async () => {
    const calls: string[][] = [];
    const engine = createCommandEngine({ runOrca: makeRunOrca(calls, { id: "sess-open" }), exec: async () => { throw new Error("unexpected"); }, statePath: null });
    const out = (await engine.tick({
      id: "cmd-r6-open",
      commandType: "bot_item.reply",
      hostKind: "local",
      payload: { botItemUid: "item-needs-you", itemNumber: 88, orcaBotId: "bot-r6", chatOrcaSessionId: "sess-open", expectedVersion: 3, questionEventId: "ev_item_88", answerText: "【OA 拍板】采用方案 A", transport: "chat" },
    } as never)) as { done: boolean; result: { via: string } };
    assert.equal(out.result.via, "chat");
    assert.equal(calls.some((c) => c[0] === "orchestration"), false);
  });
});
