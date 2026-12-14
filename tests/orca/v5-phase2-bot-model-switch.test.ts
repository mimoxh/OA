// Orca v5 Phase 2 · OA #99：Bot 基座/模型/档位切换（bot.set_model）服务端全链路回归
// 严格按用户所有权：仅所有者 / 被授权人可 GET/POST；超管 / orca:admin / 项目同僚无旁路（404 + denied，零实时事件）；
// 写锁内复查激活态 / 权限 / 插件 / 节点 / 目录 / 版本 / 能力；回执以 OA 负载为权威；同步快照绝不覆盖挂起中的切换。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { getOrcaBotModelState, requestOrcaBotModelSwitch } from "@/lib/orca/bot-model";
import { ORCA_BOT_MODEL_EVENT } from "@/lib/orca/bot-model-shared";
import { claimOrcaCommands, encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand } from "@/lib/orca/bridge-commands";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { syncActorRole } from "./actor-role";

// ---- 实时事件捕获：REALTIME_INTERNAL_URL 指向本地一次性 HTTP 服务 ----
type CapturedEvent = { userIds: string[]; event: Record<string, unknown> };
const captured: CapturedEvent[] = [];
let rtServer: Server;

function drainEvents(): CapturedEvent[] {
  const out = captured.splice(0, captured.length);
  return out;
}
function modelEvents(items: CapturedEvent[]): CapturedEvent[] {
  return items.filter((i) => i.event.type === ORCA_BOT_MODEL_EVENT);
}

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
let seq = 0;

function actorOf(key: string, permissions: string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1", ["orca:view", "pms:view"]);
const u2 = () => actorOf("U2", ["orca:view", "pms:view"]);
const u3 = () => actorOf("U3", ["orca:view"]);
const u4 = () => actorOf("U4", ["admin", "orca:admin", "orca:view"]);
const u5 = () => actorOf("U5", ["orca:view", "pms:view"]);

async function expectPluginError(promise: Promise<unknown>, status: number, code: string): Promise<OrcaPluginError> {
  try {
    await promise;
    assert.fail(`expected ${status}/${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  throw new Error("unreachable");
}

const AGENTS_CATALOG = [
  {
    id: "claude",
    name: "Claude",
    isDefault: true,
    models: [
      { id: "opus", label: "Opus", isDefault: true, efforts: [{ value: "low", label: "低" }, { value: "high", label: "高" }], defaultEffort: "low" },
      { id: "mimo-v2.5-pro[1M]", label: "Mimo Pro", efforts: ["low", "high"] },
      { id: "x; rm -rf /", label: "poisoned-model", efforts: [] },
    ],
  },
  { id: "codex", name: "Codex", models: [{ id: "gpt-6.2-sol", label: "GPT Sol", efforts: ["minimal", "low"] }] },
  { id: "--evil", name: "poisoned-agent", models: [{ id: "opus", label: "x" }] },
];

async function createFixture(tag: string, opts: { capabilities?: string | null; bridgeVersion?: string } = {}) {
  seq += 1;
  const key = `${tag}-${seq}-${suffix}`;
  const node = await db.orcaBridgeNode.create({
    data: {
      name: `N-${key}`,
      tokenHash: `th-${key}`,
      tokenPrefix: `tp-${key}`,
      platform: "darwin",
      bridgeVersion: opts.bridgeVersion ?? "3.6.0",
      enabled: true,
      lastHeartbeatAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/bm-wake"),
    },
  });
  const host = await db.orcaHost.create({
    data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: `H-${key}`, kind: "local", platform: "darwin", online: true },
  });
  const instance = await db.orcaInstance.create({
    data: {
      installationId: `inst-${key}`,
      name: `I-${key}`,
      authority: "bridge",
      protocolVersion: 3,
      nodeId: node.id,
      bridgeVersion: opts.bridgeVersion ?? "3.6.0",
      lastHeartbeatAt: new Date(),
      agentsJson: JSON.stringify(AGENTS_CATALOG),
      capabilitiesJson: opts.capabilities === undefined ? JSON.stringify({ botSetModel: { supported: true, options: [] } }) : opts.capabilities,
    },
  });
  const bot = await db.orcaBot.create({
    data: {
      botKey: `${node.id}:bot`,
      hostId: host.id,
      orcaBotId: `ob-${key}`,
      name: `B-${key}`,
      agent: "claude",
      ownerUserId: ids.U1,
      instanceId: instance.id,
    },
  });
  await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: ids.U2, grantedById: ids.U1 } });
  return { node, host, instance, bot };
}

function setModelReceipt(bot: { orcaBotId: string }, requested: { agent: string; model: string | null; effort: string | null }, overrides: Record<string, unknown> = {}) {
  return {
    status: "applied",
    verified: true,
    orcaBotId: bot.orcaBotId,
    requested,
    observed: requested,
    applied: requested,
    ...overrides,
  };
}

async function deniedCount(userId: string, botId?: string): Promise<number> {
  return db.auditLog.count({ where: { action: "denied", userId, ...(botId ? { entityId: botId } : {}) } });
}

async function setModelCommandCount(botId: string): Promise<number> {
  return db.orcaCommand.count({ where: { commandType: "bot.set_model", payloadJson: { contains: botId } } });
}

before(async () => {
  rtServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { batch?: { userIds: string[]; event: Record<string, unknown> }[] };
        for (const item of parsed.batch ?? []) captured.push({ userIds: item.userIds, event: item.event });
      } catch { /* ignore */ }
      res.writeHead(200).end("{}");
    });
  });
  await new Promise<void>((r) => rtServer.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;

  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const mk = async (key: string, permissions: string[]) => {
    const role = await db.role.create({ data: { key: `bm-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `bm-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, permissions));
  };
  await mk("U1", ["orca:view", "pms:view"]);
  await mk("U2", ["orca:view", "pms:view"]);
  await mk("U3", ["orca:view"]);
  await mk("U4", ["admin", "orca:admin", "orca:view"]);
  await mk("U5", ["orca:view", "pms:view"]);

  // U5 的项目同僚夹具：B1 挂载到其项目，但不构成任何 Bot 访问权
  const fx = await createFixture("shared");
  ids.sharedBot = fx.bot.id;
  const project = await db.project.create({
    data: {
      code: `BM${suffix}`.toUpperCase().slice(0, 16),
      name: "模型切换项目",
      ownerId: ids.U5,
      members: { create: [{ userId: ids.U5, role: "owner" }] },
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: fx.bot.id, isPrimary: true } });
});

after(async () => {
  await new Promise<void>((r) => rtServer.close(() => r()));
});

describe("v5 Phase2 · Bot 基座/模型切换", () => {
  it("1. GET：所有者与被授权人拿到 current 与脱毒目录，switchable=true", async () => {
    const { bot } = await createFixture("get");
    for (const actor of [u1(), u2()]) {
      const state = await getOrcaBotModelState(db, actor, bot.id);
      assert.equal(state.botId, bot.id);
      assert.deepEqual(state.current, { agent: "claude", model: null, effort: null });
      assert.equal(state.switchable, true);
      assert.equal(state.unavailableReason, null);
      assert.equal(state.hostOnline, true);
      assert.equal(state.pending, null);
      assert.equal(state.lastError, null);
      const agentIds = state.agents.map((a) => a.id);
      assert.deepEqual(agentIds.sort(), ["claude", "codex"], "脱毒目录不含 --evil");
      const claude = state.agents.find((a) => a.id === "claude")!;
      assert.ok(!claude.models.some((m) => m.id.includes("rm")), "脱毒目录不含注入模型");
      assert.ok(claude.models.some((m) => m.id === "mimo-v2.5-pro[1M]"), "合法特殊字符模型保留");
      const opus = claude.models.find((m) => m.id === "opus")!;
      assert.deepEqual(opus.efforts.map((e) => e.value), ["low", "high"]);
    }
  });

  it("2. GET：陌生人 / 超管 / 项目同僚 / 不存在的 id 一律 404 同文案 + 各一条 denied，绝无 DTO", async () => {
    const { bot } = await createFixture("get404");
    const missing = `missing-${suffix}`;
    const strangerErr = await expectPluginError(getOrcaBotModelState(db, u3(), bot.id), 404, "not_found");
    for (const [actor, label] of [[u4(), "超管"], [u5(), "项目同僚"]] as const) {
      const err = await expectPluginError(getOrcaBotModelState(db, actor, bot.id), 404, "not_found");
      assert.equal(err.message, strangerErr.message, `${label} 与陌生人同文案`);
    }
    const missingErr = await expectPluginError(getOrcaBotModelState(db, u1(), missing), 404, "not_found");
    assert.equal(missingErr.message, strangerErr.message, "不存在与无权同文案（存在性不可探测）");
    assert.equal(await deniedCount(ids.U3, bot.id), 1);
    assert.equal(await deniedCount(ids.U4, bot.id), 1);
    assert.equal(await deniedCount(ids.U5, bot.id), 1);
    assert.equal(await deniedCount(ids.U1, missing), 1);
  });

  it("3. 所有者 POST → queued：恰好一条指令、载荷键精确、审计/实时/唤醒齐备", async () => {
    const { node, instance, bot } = await createFixture("post");
    drainEvents();
    const wakeCalls: unknown[] = [];
    let commandVisibleAtWake = false;
    const wakeFetch = (async () => {
      wakeCalls.push(1);
      commandVisibleAtWake = (await db.orcaCommand.count({ where: { commandType: "bot.set_model" } })) > 0;
      return new Response("ok");
    }) as typeof fetch;
    const before2 = await setModelCommandCount(bot.id);
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol", effort: null }, { wakeFetch });
    assert.equal(res.status, "queued");
    assert.ok(res.commandId);
    assert.equal(res.state.pending?.commandId, res.commandId);
    assert.equal(res.state.pending?.requestedByMe, true);
    assert.equal(await setModelCommandCount(bot.id), before2 + 1);
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } });
    assert.equal(cmd.commandType, "bot.set_model");
    assert.equal(cmd.targetInstanceId, instance.id);
    assert.equal(cmd.nodeId, node.id);
    const payload = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), ["agent", "botId", "effort", "model", "orcaBotId"], "载荷键精确");
    assert.equal(payload.agent, "codex");
    assert.equal(payload.model, "gpt-6.2-sol");
    assert.equal(payload.effort, null);
    assert.equal(payload.orcaBotId, bot.orcaBotId);
    const after = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(after.agent, "claude", "配置在回执前不变");
    assert.equal(after.model, null);
    assert.equal(after.modelSwitchCommandId, cmd.id);
    const auditRow = await db.auditLog.findFirst({ where: { action: "set_model_requested", entityType: "orca_bot", entityId: bot.id } });
    assert.ok(auditRow);
    assert.equal(auditRow.userId, ids.U1);
    // 唤醒在提交后才发出（唤醒时指令已可见）
    for (let i = 0; i < 50 && wakeCalls.length === 0; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(wakeCalls.length, 1, "恰好唤醒一次");
    assert.equal(commandVisibleAtWake, true, "唤醒发生在事务提交之后");
    // 实时事件恰好投递给 {U1, U2}
    const evts = modelEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.deepEqual(evts[0].userIds.sort(), [ids.U1, ids.U2].sort());
    assert.equal(evts[0].event.state, "pending");
    assert.equal(evts[0].event.botId, bot.id);
  });

  it("4. 被授权人 POST 同样成功", async () => {
    const { bot } = await createFixture("grantpost");
    drainEvents();
    const res = await requestOrcaBotModelSwitch(db, u2(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    assert.equal(res.status, "queued");
    assert.equal(res.state.pending?.requestedByMe, true);
    const evts = modelEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.deepEqual(evts[0].userIds.sort(), [ids.U1, ids.U2].sort());
  });

  it("5. 陌生人 / 超管 / 项目同僚 POST → 404，0 指令、行不变、各一条 denied、0 事件", async () => {
    const { bot } = await createFixture("post404");
    const rowBefore = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    const commandsBefore = await setModelCommandCount(bot.id);
    drainEvents();
    for (const actor of [u3(), u4(), u5()]) {
      const before = await deniedCount(actor.id, bot.id);
      await expectPluginError(requestOrcaBotModelSwitch(db, actor, bot.id, { agent: "codex", model: "gpt-6.2-sol" }), 404, "not_found");
      assert.equal(await deniedCount(actor.id, bot.id), before + 1);
    }
    assert.equal(await setModelCommandCount(bot.id), commandsBefore, "0 指令");
    const rowAfter = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.deepEqual(
      { agent: rowAfter.agent, model: rowAfter.model, effort: rowAfter.effort, modelSwitchCommandId: rowAfter.modelSwitchCommandId, modelSwitchJson: rowAfter.modelSwitchJson },
      { agent: rowBefore.agent, model: rowBefore.model, effort: rowBefore.effort, modelSwitchCommandId: rowBefore.modelSwitchCommandId, modelSwitchJson: rowBefore.modelSwitchJson },
      "Bot 行不变",
    );
    assert.equal(modelEvents(drainEvents()).length, 0, "0 实时事件");
  });

  it("6. 输入校验：非法目录外取值 / 注入 / 大小写 / 超长一律 400，0 指令 0 请求审计", async () => {
    const { bot } = await createFixture("validate");
    const commandsBefore = await setModelCommandCount(bot.id);
    const cases: [string, unknown][] = [
      ["agent 不在目录", { agent: "not-in-catalog" }],
      ["model 不在该基座目录", { agent: "claude", model: "gpt-6.2-sol" }],
      ["effort 不在模型档位", { agent: "claude", model: "opus", effort: "max" }],
      ["effort 无 model", { agent: "claude", effort: "low" }],
      ["flag 注入 agent", { agent: "--model" }],
      ["flag 注入 model", { agent: "claude", model: "-x" }],
      ["换行注入", { agent: "claude\nopus" }],
      ["NUL 注入", { agent: "claude", model: "op\0us" }],
      ["空格注入", { agent: "claude", model: "op us" }],
      ["大写 effort", { agent: "claude", model: "opus", effort: "HIGH" }],
      ["超长 agent", { agent: "a".repeat(81) }],
      ["脱毒模型 id", { agent: "claude", model: "x; rm -rf /" }],
      ["脱毒基座 id", { agent: "--evil" }],
      ["路径穿越 model", { agent: "claude", model: "opus/../evil" }],
    ];
    // code 因情况而异（invalid_payload / *_unavailable / effort_requires_model），但状态必须一律 400
    for (const [label, input] of cases) {
      try {
        await requestOrcaBotModelSwitch(db, u1(), bot.id, input);
        assert.fail(`${label} 应被拒绝`);
      } catch (e) {
        assert.ok(e instanceof OrcaPluginError, `${label} 类型`);
        assert.equal((e as OrcaPluginError).status, 400, `${label} 必须 400`);
      }
    }
    assert.equal(await setModelCommandCount(bot.id), commandsBefore, "0 指令");
    assert.equal(await db.auditLog.count({ where: { action: "set_model_requested", entityId: bot.id } }), 0, "0 请求审计");
  });

  it("7. beforeCommit 撤销授权 → 404，0 指令，行不变，denied 落库，0 事件", async () => {
    const { bot } = await createFixture("revokegrant");
    const grant = await db.orcaBotGrant.findFirstOrThrow({ where: { botId: bot.id, granteeUserId: ids.U2 } });
    const commandsBefore = await setModelCommandCount(bot.id);
    drainEvents();
    await expectPluginError(
      requestOrcaBotModelSwitch(db, u2(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
        beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); },
      }),
      404, "not_found",
    );
    assert.equal(await setModelCommandCount(bot.id), commandsBefore);
    assert.equal((await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } })).modelSwitchCommandId, null);
    assert.equal(await deniedCount(ids.U2, bot.id), 1, "denied 审计在回滚后落库");
    assert.equal(modelEvents(drainEvents()).length, 0);
  });

  it("8. beforeCommit 竞态变体：停用账号 / 摘权限 / 停插件 / 停节点 / 换目录 / 降版本 / 关能力", async () => {
    // (a) 停用操作人 → 403
    {
      const { bot } = await createFixture("racedeact");
      const before2 = await setModelCommandCount(bot.id);
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => { await db.user.update({ where: { id: ids.U1 }, data: { active: false } }); },
        }),
        403, "forbidden",
      );
      await db.user.update({ where: { id: ids.U1 }, data: { active: true } });
      assert.equal(await setModelCommandCount(bot.id), before2);
    }
    // (b) 摘掉 orca:view → 403
    {
      const { bot } = await createFixture("raceperm");
      const before2 = await setModelCommandCount(bot.id);
      const u1Row = await db.user.findUniqueOrThrow({ where: { id: ids.U1 } });
      const origPerms = (await db.role.findUniqueOrThrow({ where: { id: u1Row.roleId! } })).permissions;
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => { await db.role.update({ where: { id: u1Row.roleId! }, data: { permissions: JSON.stringify(["pms:view"]) } }); },
        }),
        403, "forbidden",
      );
      await db.role.update({ where: { id: u1Row.roleId! }, data: { permissions: origPerms } });
      assert.equal(await setModelCommandCount(bot.id), before2);
    }
    // (c) 停用插件 → 403 plugin_disabled
    {
      const { bot } = await createFixture("raceplugin");
      const before2 = await setModelCommandCount(bot.id);
      try {
        await expectPluginError(
          requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
            beforeCommit: async () => { await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } }); },
          }),
          403, "plugin_disabled",
        );
      } finally {
        await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
      }
      assert.equal(await setModelCommandCount(bot.id), before2);
    }
    // (d) 停用节点 → 409 bridge_node_unavailable
    {
      const { node, bot } = await createFixture("racenode");
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => { await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } }); },
        }),
        409, "bridge_node_unavailable",
      );
    }
    // (e) 目录替换致所选 model 消失 → 400 model_unavailable
    {
      const { instance, bot } = await createFixture("racecatalog");
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => {
            await db.orcaInstance.update({ where: { id: instance.id }, data: { agentsJson: JSON.stringify([{ id: "codex", models: [{ id: "other-model" }] }]) } });
          },
        }),
        400, "model_unavailable",
      );
    }
    // (f) Bridge 版本降级 → 409 bridge_upgrade_required
    {
      const { instance, bot } = await createFixture("raceversion");
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => { await db.orcaInstance.update({ where: { id: instance.id }, data: { bridgeVersion: "3.5.4" } }); },
        }),
        409, "bridge_upgrade_required",
      );
    }
    // (g) 能力关闭 → 409 bot_set_model_unsupported
    {
      const { instance, bot } = await createFixture("racecaps");
      await expectPluginError(
        requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" }, {
          beforeCommit: async () => { await db.orcaInstance.update({ where: { id: instance.id }, data: { capabilitiesJson: JSON.stringify({ botSetModel: { supported: false } }) } }); },
        }),
        409, "bot_set_model_unsupported",
      );
    }
  });

  it("9. 挂起中二次 POST → 409 model_switch_pending；与当前相同且无失败标记 → unchanged 0 指令", async () => {
    const { bot } = await createFixture("pending");
    const first = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    assert.equal(first.status, "queued");
    const count = await setModelCommandCount(bot.id);
    await expectPluginError(requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "claude", model: "opus" }), 409, "model_switch_pending");
    assert.equal(await setModelCommandCount(bot.id), count, "仍恰好一条指令");

    const { bot: bot2 } = await createFixture("noop");
    const count2 = await setModelCommandCount(bot2.id);
    const same = await requestOrcaBotModelSwitch(db, u1(), bot2.id, { agent: "claude", model: null, effort: null });
    assert.equal(same.status, "unchanged");
    assert.equal(await setModelCommandCount(bot2.id), count2, "unchanged 零指令");
    assert.equal(await db.auditLog.count({ where: { action: "set_model_requested", entityId: bot2.id } }), 0, "unchanged 零审计");
  });

  it("10. 成功回执：配置原子应用、审计 userId 为请求人、applied 事件恰好 {所有者, 被授权人}", async () => {
    const { node, bot } = await createFixture("receipt");
    drainEvents();
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol", effort: null });
    assert.equal(res.status, "queued");
    drainEvents();
    const claimed = await claimOrcaCommands(db, { id: node.id }, { limit: 10 });
    const cmd = claimed.find((c) => c.id === res.commandId);
    assert.ok(cmd, "指令可被认领");
    const wanted = { agent: "codex", model: "gpt-6.2-sol", effort: null };
    await completeBridgeCommand(db, { id: node.id }, cmd!.id, setModelReceipt(bot, wanted));
    const after = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(after.agent, "codex");
    assert.equal(after.model, "gpt-6.2-sol");
    assert.equal(after.effort, null);
    assert.equal(after.modelSwitchCommandId, null);
    const record = JSON.parse(after.modelSwitchJson!) as { state: string; settledAt?: string };
    assert.equal(record.state, "applied");
    assert.ok(record.settledAt);
    const auditRow = await db.auditLog.findFirst({ where: { action: "set_model", entityType: "orca_bot", entityId: bot.id } });
    assert.ok(auditRow);
    assert.equal(auditRow.userId, ids.U1, "审计 userId 为请求人");
    const evts = modelEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.equal(evts[0].event.state, "applied");
    assert.deepEqual(evts[0].userIds.sort(), [ids.U1, ids.U2].sort());
    const state = await getOrcaBotModelState(db, u1(), bot.id);
    assert.equal(state.pending, null);
    assert.equal(state.lastError, null);
    assert.deepEqual(state.current, { agent: "codex", model: "gpt-6.2-sol", effort: null });
  });

  it("11. 失败回执：配置不动、错误脱敏（无 token / 无宿主机路径）、failed 事件恰好 {所有者, 被授权人}", async () => {
    const { node, bot } = await createFixture("receiptfail");
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    const claimed = await claimOrcaCommands(db, { id: node.id }, { limit: 10 });
    assert.ok(claimed.some((c) => c.id === res.commandId));
    drainEvents();
    await failBridgeCommand(db, { id: node.id }, res.commandId!, { error: "orca bot set failed: Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 /Users/someone/x" });
    const after = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(after.agent, "claude", "配置不动");
    assert.equal(after.model, null);
    assert.equal(after.modelSwitchCommandId, null);
    const record = JSON.parse(after.modelSwitchJson!) as { state: string; error: string };
    assert.equal(record.state, "failed");
    assert.ok(!record.error.includes("abcdefghijklmnopqrstuvwxyz012345"), "错误不含 token");
    assert.ok(!record.error.includes("/Users/someone"), "错误不含宿主机路径");
    const auditRow = await db.auditLog.findFirst({ where: { action: "set_model_failed", entityType: "orca_bot", entityId: bot.id } });
    assert.ok(auditRow);
    const state = await getOrcaBotModelState(db, u1(), bot.id);
    assert.equal(state.pending, null);
    assert.ok(state.lastError);
    assert.ok(!state.lastError!.message.includes("abcdefghijklmnopqrstuvwxyz012345"));
    assert.ok(!state.lastError!.message.includes("/Users/someone"));
    const evts = modelEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.equal(evts[0].event.state, "failed");
    assert.deepEqual(evts[0].userIds.sort(), [ids.U1, ids.U2].sort());
  });

  it("12. 其他节点的回执被既有所有权检查拒绝，Bot 不动", async () => {
    const { bot } = await createFixture("wrongnode");
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    const other = await db.orcaBridgeNode.create({
      data: { name: `other-${suffix}`, tokenHash: `th-other-${suffix}`, tokenPrefix: `tp-other-${suffix}`, createdById: ids.U1, wakeWebhookUrlEncrypted: null },
    });
    await expectPluginError(completeBridgeCommand(db, { id: other.id }, res.commandId!, { applied: { agent: "codex" } }), 404, "not_found");
    const after = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(after.agent, "claude");
    assert.equal(after.modelSwitchCommandId, res.commandId, "挂起保持");
  });

  it("13. applied.agent 与负载不一致 → 按失败处理，配置不动", async () => {
    const { node, bot } = await createFixture("mismatch");
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    await claimOrcaCommands(db, { id: node.id }, { limit: 10 });
    const wanted = { agent: "codex", model: "gpt-6.2-sol", effort: null };
    await completeBridgeCommand(db, { id: node.id }, res.commandId!, setModelReceipt(bot, wanted, {
      status: "mismatch",
      observed: { agent: "claude", model: null, effort: null },
      applied: null,
    }));
    const after = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(after.agent, "claude", "配置不动");
    assert.equal(after.modelSwitchCommandId, null, "挂起收尾");
    const record = JSON.parse(after.modelSwitchJson!) as { state: string; error?: string };
    assert.equal(record.state, "failed");
    assert.match(record.error ?? "", /不一致/);
  });

  it("14. ingest：capabilities 与 model/effort 持久化规则、脱毒与挂起不覆盖", async () => {
    seq += 1;
    const key = `ingest-${seq}-${suffix}`;
    const node = await db.orcaBridgeNode.create({
      data: { name: `N-${key}`, tokenHash: `th-${key}`, tokenPrefix: `tp-${key}`, platform: "darwin", bridgeVersion: "3.6.0", enabled: true, createdById: ids.U1 },
    });
    const inventory = (caps: unknown, botExtra: Record<string, unknown>) => ({
      protocolVersion: 3 as const,
      bridgeVersion: "3.6.0",
      platform: "darwin",
      layer: "inventory" as const,
      instance: {
        installationId: `inst-${key}`,
        runtimeId: `rt-${key}`,
        name: `I-${key}`,
        platform: "darwin",
        agents: AGENTS_CATALOG as never,
        ...(caps !== undefined ? { capabilities: caps } : {}),
      },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
      peers: [],
      setups: [],
      worktrees: [],
      bots: [{ orcaBotId: `ob-${key}`, name: `B-${key}`, agent: "claude", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [], ...botExtra }],
      automations: [],
      runs: [],
      workers: [],
      sessions: [],
    });
    await ingestBridgeSyncV3(db, node, inventory({ botSetModel: { supported: true, options: ["x"] } }, { model: "opus", effort: "low" }) as never, new Date());
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `inst-${key}` } });
    assert.equal(inst.capabilitiesJson, JSON.stringify({ botSetModel: { supported: true, options: ["x"] } }), "capabilities 持久化");
    const bot = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `ob-${key}` } });
    assert.equal(bot.model, "opus");
    assert.equal(bot.effort, "low");
    // 挂起切换：同步不得覆盖 agent/model/effort
    await db.orcaBot.update({ where: { id: bot.id }, data: { modelSwitchCommandId: "pending-cmd-x", model: "opus", effort: "low", agent: "claude" } });
    await ingestBridgeSyncV3(db, node, inventory(undefined, { model: "evil-changed", effort: "high", agent: "codex" }) as never, new Date());
    const duringPending = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(duringPending.agent, "claude", "挂起期间 agent 不被覆盖");
    assert.equal(duringPending.model, "opus", "挂起期间 model 不被覆盖");
    assert.equal(duringPending.effort, "low", "挂起期间 effort 不被覆盖");
    // 无 capabilities 的同步保留已存值
    const inst2 = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `inst-${key}` } });
    assert.equal(inst2.capabilitiesJson, JSON.stringify({ botSetModel: { supported: true, options: ["x"] } }), "缺席 capabilities 保留已存");
    // 解除挂起后：不安全 model id 入库为 null
    await db.orcaBot.update({ where: { id: bot.id }, data: { modelSwitchCommandId: null } });
    await ingestBridgeSyncV3(db, node, inventory(undefined, { model: "x; rm -rf /", effort: "HIGH" }) as never, new Date());
    const unsafe = await db.orcaBot.findUniqueOrThrow({ where: { id: bot.id } });
    assert.equal(unsafe.model, null, "不安全 model 入库为 null");
    assert.equal(unsafe.effort, null, "不安全 effort 入库为 null");
  });

  it("15. 授权在挂起后撤销：applied 事件只发给所有者", async () => {
    const { node, bot } = await createFixture("revokedmidair");
    const res = await requestOrcaBotModelSwitch(db, u1(), bot.id, { agent: "codex", model: "gpt-6.2-sol" });
    assert.equal(res.status, "queued");
    await db.orcaBotGrant.deleteMany({ where: { botId: bot.id, granteeUserId: ids.U2 } });
    await claimOrcaCommands(db, { id: node.id }, { limit: 10 });
    drainEvents();
    await completeBridgeCommand(db, { id: node.id }, res.commandId!, { applied: { agent: "codex", model: "gpt-6.2-sol", effort: null } });
    const evts = modelEvents(drainEvents());
    assert.equal(evts.length, 1);
    assert.deepEqual(evts[0].userIds, [ids.U1], "撤销后事件只发给所有者");
  });
  it("16. Server Action 入口：所有者 queued，陌生人 not_found 且 0 指令", async () => {
    // dal 打桩为可切换 currentUser（actions 模块动态 import，避免污染本文件其余用例）
    const { getEnabledAppKeys } = await import("@/lib/apps-store");
    type CU = import("@/lib/auth/dal").CurrentUser;
    let currentUser: CU | null = null;
    const dalPath = require.resolve("@/lib/auth/dal");
    const prevDal = require.cache[dalPath];
    require.cache[dalPath] = {
      id: dalPath,
      filename: dalPath,
      loaded: true,
      exports: {
        getCurrentUser: async () => currentUser,
        getEnabledApps: async () => getEnabledAppKeys(db),
        isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
        can: (u: CU, perm: string) => u.permissions.includes("admin") || u.permissions.includes(perm),
      },
    } as unknown as NodeJS.Module;
    try {
      const { switchOrcaBotModelAction } = await import("@/app/(app)/orca/actions");
      const routeUserOf = (key: string, permissions: string[]): CU =>
        ({
          id: ids[key], name: key, email: `bm-${key}@oa.test`, avatarColor: "#334155", title: null,
          roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
          permissions, dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: false, railPins: [], railOrder: [],
        }) as CU;

      const { bot } = await createFixture("action");
      drainEvents();
      currentUser = routeUserOf("U1", ["orca:view", "pms:view"]);
      const res = await switchOrcaBotModelAction(bot.id, { agent: "codex", model: "gpt-6.2-sol", effort: null });
      assert.equal(res.ok, true, res.ok ? "" : res.error);
      if (res.ok) {
        assert.equal((res.data as { status: string }).status, "queued");
      }
      assert.equal(await setModelCommandCount(bot.id), 1);

      currentUser = routeUserOf("U3", ["orca:view"]);
      const denied = await switchOrcaBotModelAction(bot.id, { agent: "codex", model: "gpt-6.2-sol", effort: null });
      assert.equal(denied.ok, false);
      if (!denied.ok) assert.equal(denied.code, "not_found");
      assert.equal(await setModelCommandCount(bot.id), 1, "陌生人不得新增指令");

    } finally {
      if (prevDal) require.cache[dalPath] = prevDal;
      else delete require.cache[dalPath];
    }
  });
});