/**
 * Orca Bot 基座 / 模型 / 推理档位切换（bot.set_model）服务端（不依赖 next/*）。
 * v5 严格按用户：仅 Bot 所有者（ownerUserId，回退节点接入人）与 OrcaBotGrant 被授权人可见/可切换；
 * 超管 / orca:admin 无旁路（404 + denied 审计）。写路径与回执全部在写锁事务内完成，
 * 拒绝审计经 withDeferredDeniedAudits 缓冲在回滚后落库，实时事件经 withRealtimeBuffer 在提交后下发，唤醒提交后才发出。
 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { queueEvent, withRealtimeBuffer } from "@/lib/realtime/buffer";
import {
  assertOrcaPluginEnabled,
  assertOrcaView,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  reloadFreshUserForTx,
  withDeferredDeniedAudits,
  type OrcaActor,
} from "./guard";
import { assertOrcaBotCapability, hasOrcaBotCapability, orcaBotAudienceIds, type OrcaBotCapability } from "./ownership";
import { visibleBotId, type VisibleBotIds } from "./visible-bot-shared";
import { sanitizeOrcaText } from "./redact";
import { enqueueOrcaCommand } from "./commands";
import { runSqliteImmediateTx } from "./v3/tx";
import { isInstanceOnline } from "./v3/instance-online";
import { isBridgeVersionAtLeast } from "./v3/decision";
import {
  MIN_BOT_SET_MODEL_BRIDGE_VERSION,
  ORCA_BOT_MODEL_EVENT,
  isSafeBotModelAgent,
  isSafeBotModelEffort,
  isSafeBotModelId,
  parseBotModelCatalog,
  parseBotModelSwitchRecord,
  parseBotSetModelReceipt,
  validateBotModelSelection,
  type BotModelSelection,
  type BotModelStateDTO,
  type BotModelSwitchRecord,
} from "./bot-model-shared";

/** Bot 实时事件的受众（所有者 + 被授权人，过滤停用与虚拟账号）：统一能力判定在 ownership.ts */
export { orcaBotAudienceIds };

const UNAVAILABLE_HINTS: Record<NonNullable<BotModelStateDTO["unavailableReason"]>, string> = {
  host_unmanaged: "该 Bot 所在主机尚未配对受管 Bridge，无法切换基座 / 模型",
  node_unavailable: "该 Bot 所在同步节点已停用或不存在，请检查节点连接状态",
  bridge_upgrade_required: `该 Bot 所在主机的 Bridge 版本过低，请升级至 ${MIN_BOT_SET_MODEL_BRIDGE_VERSION} 及以上后重试`,
  cli_unsupported: "该 Bot 所在主机的 Orca 版本不支持切换基座 / 模型，请升级 Orca 后重试",
  catalog_empty: "该 Bot 所在主机尚未上报可用的基座目录，请稍后重试",
};

type BotRow = {
  id: string;
  orcaBotId: string;
  name: string;
  hostId: string;
  agent: string | null;
  model: string | null;
  effort: string | null;
  instanceId: string | null;
  modelSwitchCommandId: string | null;
  modelSwitchJson: string | null;
};

type InstanceRow = {
  id: string;
  nodeId: string | null;
  agentsJson: string;
  capabilitiesJson: string | null;
  bridgeVersion: string | null;
  protocolVersion: number;
  authority: string;
  lastHeartbeatAt: Date | null;
} | null;

type NodeRow = { id: string; enabled: boolean; bridgeVersion: string | null; lastHeartbeatAt: Date | null; lastSyncedAt: Date | null } | null;

const BOT_SELECT = {
  id: true, orcaBotId: true, name: true, hostId: true, agent: true, model: true, effort: true,
  instanceId: true, modelSwitchCommandId: true, modelSwitchJson: true,
} as const;

async function loadBotAssets(client: DbClient, botId: string) {
  const bot = await client.orcaBot.findUnique({ where: { id: botId }, select: BOT_SELECT });
  if (!bot) return { bot: null, instance: null, node: null };
  const instance = bot.instanceId
    ? await client.orcaInstance.findUnique({
        where: { id: bot.instanceId },
        select: { id: true, nodeId: true, agentsJson: true, capabilitiesJson: true, bridgeVersion: true, protocolVersion: true, authority: true, lastHeartbeatAt: true },
      })
    : null;
  const node = instance?.nodeId
    ? await client.orcaBridgeNode.findUnique({ where: { id: instance.nodeId }, select: { id: true, enabled: true, bridgeVersion: true, lastHeartbeatAt: true, lastSyncedAt: true } })
    : null;
  return { bot, instance, node };
}

/** 可用性判定的唯一口径（GET 投影与 POST 锁内共用）：首个命中者胜出 */
function unavailableReasonOf(bot: BotRow, instance: InstanceRow, node: NodeRow): NonNullable<BotModelStateDTO["unavailableReason"]> | null {
  if (!bot.instanceId || !instance || !instance.nodeId) return "host_unmanaged";
  if (!node || node.enabled !== true) return "node_unavailable";
  const effectiveBridgeVersion = instance.bridgeVersion ?? node.bridgeVersion ?? null;
  if (!isBridgeVersionAtLeast(effectiveBridgeVersion, MIN_BOT_SET_MODEL_BRIDGE_VERSION)) return "bridge_upgrade_required";
  if (instance.capabilitiesJson) {
    try {
      const caps = JSON.parse(instance.capabilitiesJson) as { botSetModel?: { supported?: unknown } };
      if (caps && typeof caps === "object" && caps.botSetModel && caps.botSetModel.supported === false) return "cli_unsupported";
    } catch {
      // 解析失败按未知处理，不阻断
    }
  }
  if (parseBotModelCatalog(instance.agentsJson).length === 0) return "catalog_empty";
  return null;
}

async function livePendingCommand(client: DbClient, commandId: string | null): Promise<{ id: string } | null> {
  if (!commandId) return null;
  return client.orcaCommand.findFirst({ where: { id: commandId, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, select: { id: true } });
}

async function authorizeBotModel(c: DbClient, u: OrcaActor, botId: string, capability: OrcaBotCapability, action: string): Promise<VisibleBotIds> {
  await assertOrcaPluginEnabled(c);
  await assertOrcaView(c, u, action);
  return (await assertOrcaBotCapability(c, u, botId, capability, action)).visible;
}

export async function getOrcaBotModelState(client: DbClient, user: OrcaActor, botId: string): Promise<BotModelStateDTO> {
  return withDeferredDeniedAudits(client, async () => {
    const visible = await authorizeBotModel(client, user, botId, "view", "bot_model_view");
    if (!(await hasOrcaBotCapability(client, user, botId, "manage"))) {
      // 使用级被授权人：看得到 Bot，但不展示当前基座 / 模型与可选目录，也不显示切换器
      return { botId: visibleBotId(visible, botId)!, canManage: false, current: { agent: null, model: null, effort: null }, pending: null, lastError: null, agents: [], hostOnline: false, switchable: false, unavailableReason: null, unavailableHint: null };
    }
    const { bot, instance, node } = await loadBotAssets(client, botId);
    if (!bot) throw new OrcaPluginError(404, "not_found", "Bot 不存在");
    const hostOnline = instance ? isInstanceOnline(instance, node) : false;
    const reason = unavailableReasonOf(bot, instance, node);
    const record = parseBotModelSwitchRecord(bot.modelSwitchJson);

    let pending: BotModelStateDTO["pending"] = null;
    const live = await livePendingCommand(client, bot.modelSwitchCommandId);
    if (live && record && record.state === "pending") {
      pending = {
        agent: record.agent,
        model: record.model,
        effort: record.effort,
        commandId: live.id,
        requestedAt: record.requestedAt,
        requestedByMe: record.requestedById === user.id,
        hostOffline: !hostOnline,
      };
    }
    const lastError: BotModelStateDTO["lastError"] =
      !pending && record?.state === "failed"
        ? { agent: record.agent, model: record.model, effort: record.effort, message: record.error ?? "切换失败", at: record.settledAt ?? record.requestedAt }
        : null;

    return {
      botId: visibleBotId(visible, botId)!,
      canManage: true,
      current: { agent: bot.agent ?? null, model: bot.model ?? null, effort: bot.effort ?? null },
      pending,
      lastError,
      agents: instance ? parseBotModelCatalog(instance.agentsJson) : [],
      hostOnline,
      switchable: reason === null,
      unavailableReason: reason,
      unavailableHint: reason ? UNAVAILABLE_HINTS[reason] : null,
    };
  });
}

const switchSchema = z.object({
  agent: z.string().max(120),
  model: z.string().max(200).nullish(),
  effort: z.string().max(60).nullish(),
});

function cleanField(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const t = v.trim();
  return t === "" ? null : t;
}

function clipForMessage(v: string): string {
  return sanitizeOrcaText(v).slice(0, 40);
}

function parseSwitchInput(raw: unknown): BotModelSelection {
  const parsed = switchSchema.safeParse(raw);
  if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "切换参数不完整或格式不正确");
  const agent = parsed.data.agent.trim();
  if (!isSafeBotModelAgent(agent)) {
    throw new OrcaPluginError(400, "invalid_payload", `基座标识「${clipForMessage(agent)}」不合法`);
  }
  const model = cleanField(parsed.data.model);
  if (model !== null && !isSafeBotModelId(model)) {
    throw new OrcaPluginError(400, "invalid_payload", `模型标识「${clipForMessage(model)}」不合法`);
  }
  const effort = cleanField(parsed.data.effort);
  if (effort !== null && !isSafeBotModelEffort(effort)) {
    throw new OrcaPluginError(400, "invalid_payload", `推理档位「${clipForMessage(effort)}」不合法`);
  }
  return { agent, model, effort };
}

function switchRecordOf(sel: BotModelSelection, state: BotModelSwitchRecord["state"], commandId: string, requestedById: string | null, extra: Partial<BotModelSwitchRecord> = {}): string {
  const record: BotModelSwitchRecord = {
    state,
    commandId,
    agent: sel.agent,
    model: sel.model,
    effort: sel.effort,
    requestedById,
    requestedAt: extra.requestedAt ?? new Date().toISOString(),
    ...extra,
  };
  return JSON.stringify(record);
}

export async function requestOrcaBotModelSwitch(
  client: DbClient,
  user: OrcaActor,
  botId: string,
  raw: unknown,
  opts: { wakeFetch?: typeof fetch; beforeCommit?: () => Promise<void> } = {},
): Promise<{ status: "queued" | "unchanged"; commandId?: string; hostOffline?: boolean; state: BotModelStateDTO }> {
  return withDeferredDeniedAudits(client, async () => {
    await authorizeBotModel(client, user, botId, "manage", "bot_set_model");
    const sel = parseSwitchInput(raw);

    await opts.beforeCommit?.();
    const wakes: (() => Promise<boolean>)[] = [];
    const { result, flush } = await withRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) => {
        let fresh: OrcaActor;
        try {
          fresh = await reloadFreshUserForTx(tx, user);
        } catch (error) {
          await recordOrcaDeniedAudit(tx, user, "orca_bot", botId, "越权拦截：切换 Bot 模型提交前账号已停用");
          throw error;
        }
        await authorizeBotModel(tx, fresh, botId, "manage", "bot_set_model");

        const { bot, instance, node } = await loadBotAssets(tx, botId);
        if (!bot) throw new OrcaPluginError(404, "not_found", "Bot 不存在");
        const reason = unavailableReasonOf(bot, instance, node);
        if (reason === "host_unmanaged") throw new OrcaPluginError(409, "host_unmanaged", UNAVAILABLE_HINTS.host_unmanaged);
        if (reason === "node_unavailable") throw new OrcaPluginError(409, "bridge_node_unavailable", UNAVAILABLE_HINTS.node_unavailable);
        if (reason === "bridge_upgrade_required") throw new OrcaPluginError(409, "bridge_upgrade_required", UNAVAILABLE_HINTS.bridge_upgrade_required);
        if (reason === "cli_unsupported") throw new OrcaPluginError(409, "bot_set_model_unsupported", UNAVAILABLE_HINTS.cli_unsupported);

        const verdict = validateBotModelSelection(parseBotModelCatalog(instance?.agentsJson), sel);
        if (!verdict.ok) throw new OrcaPluginError(400, verdict.code, verdict.message);

        const priorLive = await livePendingCommand(tx, bot.modelSwitchCommandId);
        if (priorLive) throw new OrcaPluginError(409, "model_switch_pending", "上一次切换仍在进行中，请稍候");

        const record = parseBotModelSwitchRecord(bot.modelSwitchJson);
        const sameAsCurrent = bot.agent === sel.agent && (bot.model ?? null) === sel.model && (bot.effort ?? null) === sel.effort;
        if (sameAsCurrent && record?.state !== "failed") {
          return { status: "unchanged" as const };
        }

        const cmd = await enqueueOrcaCommand(tx, {
          nodeId: "",
          targetInstanceId: bot.instanceId,
          hostId: bot.hostId,
          commandType: "bot.set_model",
          payload: { botId: bot.id, orcaBotId: bot.orcaBotId, agent: sel.agent, model: sel.model, effort: sel.effort },
          requestedById: fresh.id,
          wakeFetch: opts.wakeFetch,
          deferWake: (wake) => wakes.push(wake),
        });
        const enriched = cmd as typeof cmd & { hostOffline?: boolean };

        const updated = await tx.orcaBot.updateMany({
          where: { id: bot.id, modelSwitchCommandId: bot.modelSwitchCommandId },
          data: {
            modelSwitchCommandId: cmd.id,
            modelSwitchJson: switchRecordOf(sel, "pending", cmd.id, fresh.id),
          },
        });
        if (updated.count !== 1) throw new OrcaPluginError(409, "model_switch_pending", "上一次切换仍在进行中，请稍候");

        const cleanName = sanitizeOrcaText(bot.name).slice(0, 80);
        await audit(tx, {
          entityType: "orca_bot",
          entityId: botId,
          action: "set_model_requested",
          detail: `请求切换 Bot「${cleanName}」基座/模型：agent=${sel.agent} model=${sel.model ?? "默认"} effort=${sel.effort ?? "默认"}`,
          userId: fresh.id,
        });
        queueEvent(await orcaBotAudienceIds(tx, botId, "manage"), { type: ORCA_BOT_MODEL_EVENT, botId, state: "pending", at: new Date().toISOString() });
        return { status: "queued" as const, commandId: cmd.id, hostOffline: enriched.hostOffline === true };
      }, { timeout: 30_000, maxWait: 5_000 }),
    );
    await flush();
    for (const wake of wakes) void wake();
    return { ...result, state: await getOrcaBotModelState(client, user, botId) };
  });
}

type ReceiptCommand = { id: string; payloadJson: string; commandType: string };

type ReceiptPayload = { botId: string; orcaBotId: string | null; agent: string; model: string | null; effort: string | null };

/** 解析并复核 bot.set_model 指令负载（纵深防御：入队时已校验，这里绝不信任存量行） */
function parseReceiptPayload(cmd: ReceiptCommand): ReceiptPayload | null {
  try {
    const o = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
    if (!o || typeof o !== "object" || typeof o.botId !== "string") return null;
    const agent = typeof o.agent === "string" ? o.agent : "";
    const model = typeof o.model === "string" ? o.model : null;
    const effort = typeof o.effort === "string" ? o.effort : null;
    if (!isSafeBotModelAgent(agent)) return null;
    if (model !== null && !isSafeBotModelId(model)) return null;
    if (effort !== null && !isSafeBotModelEffort(effort)) return null;
    return { botId: o.botId, orcaBotId: typeof o.orcaBotId === "string" ? o.orcaBotId : null, agent, model, effort };
  } catch {
    return null;
  }
}

async function settleSwitchReceipt(
  client: DbClient,
  cmd: ReceiptCommand,
  payload: ReceiptPayload,
  outcome: { ok: true; applied: BotModelSelection } | { ok: false; error: string },
): Promise<void> {
  const bot = await client.orcaBot.findUnique({
    where: { id: payload.botId },
    select: { id: true, name: true, agent: true, model: true, effort: true, modelSwitchCommandId: true, modelSwitchJson: true },
  });
  if (!bot || bot.modelSwitchCommandId !== cmd.id) return;
  const command = await client.orcaCommand.findUnique({ where: { id: cmd.id }, select: { requestedById: true } });
  const record = parseBotModelSwitchRecord(bot.modelSwitchJson);
  const settledAt = new Date().toISOString();
  const base = {
    commandId: cmd.id,
    agent: payload.agent,
    model: payload.model,
    effort: payload.effort,
    requestedById: record?.requestedById ?? command?.requestedById ?? null,
    requestedAt: record?.requestedAt ?? settledAt,
  };
  const cleanName = sanitizeOrcaText(bot.name).slice(0, 80);
  const fmt = (v: string | null) => v ?? "默认";

  if (outcome.ok) {
    const updated = await client.orcaBot.updateMany({
      where: { id: bot.id, modelSwitchCommandId: cmd.id },
      data: {
        agent: outcome.applied.agent,
        model: outcome.applied.model,
        effort: outcome.applied.effort,
        modelSwitchCommandId: null,
        modelSwitchJson: JSON.stringify({ ...base, state: "applied", settledAt } satisfies BotModelSwitchRecord),
      },
    });
    if (updated.count !== 1) return;
    await audit(client, {
      entityType: "orca_bot",
      entityId: bot.id,
      action: "set_model",
      detail: `Bot「${cleanName}」基座/模型已切换：agent=${fmt(outcome.applied.agent)} model=${fmt(outcome.applied.model)} effort=${fmt(outcome.applied.effort)}（原 agent=${fmt(bot.agent)} model=${fmt(bot.model)} effort=${fmt(bot.effort)}）`,
      userId: command?.requestedById ?? null,
    });
    queueEvent(await orcaBotAudienceIds(client, bot.id, "manage"), { type: ORCA_BOT_MODEL_EVENT, botId: bot.id, state: "applied", at: settledAt });
    return;
  }

  const cleanError = sanitizeOrcaText(outcome.error).slice(0, 300);
  const updated = await client.orcaBot.updateMany({
    where: { id: bot.id, modelSwitchCommandId: cmd.id },
    data: {
      modelSwitchCommandId: null,
      modelSwitchJson: JSON.stringify({ ...base, state: "failed", settledAt, error: cleanError } satisfies BotModelSwitchRecord),
    },
  });
  if (updated.count !== 1) return;
  await audit(client, {
    entityType: "orca_bot",
    entityId: bot.id,
    action: "set_model_failed",
    detail: `Bot「${cleanName}」基座/模型切换失败：agent=${fmt(payload.agent)} model=${fmt(payload.model)} effort=${fmt(payload.effort)}，原因：${cleanError}`,
    userId: command?.requestedById ?? null,
  });
  queueEvent(await orcaBotAudienceIds(client, bot.id, "manage"), { type: ORCA_BOT_MODEL_EVENT, botId: bot.id, state: "failed", at: settledAt });
}

/**
 * bot.set_model 指令回执：仅当桥端契约回执为 applied，且 orcaBotId 与 requested / observed / applied 三组值都与 OA 指令负载逐字段一致时
 * 才写入新配置（写入的是桥端复读到的 observed）；observed 缺失或不完整、mismatch / unverified / 旧格式或任何不一致一律按失败收尾，原配置不动。
 * 写锁事务与实时缓冲由 complete/failBridgeCommand 提供。
 */
export async function applyBotModelSwitchReceipt(
  client: DbClient,
  cmd: ReceiptCommand,
  rawResult: Record<string, unknown> | null,
  error: string | null,
): Promise<void> {
  const payload = parseReceiptPayload(cmd);
  if (!payload) {
    // 纵深防御：存量负载非法时按失败收尾（能恢复 botId 的话），绝不应用任何配置
    let botId: string | null = null;
    try {
      const o = JSON.parse(cmd.payloadJson) as Record<string, unknown>;
      if (o && typeof o.botId === "string") botId = o.botId;
    } catch { /* ignore */ }
    if (botId) {
      await settleSwitchReceipt(client, cmd, { botId, orcaBotId: null, agent: "unknown", model: null, effort: null }, { ok: false, error: error ?? "指令负载校验失败" });
    }
    return;
  }
  if (error !== null) {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error });
    return;
  }
  const receipt = parseBotSetModelReceipt(rawResult);
  if (!receipt) {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error: "桥端回执格式不合法，未确认切换结果，原配置已保留（请升级 Bridge）" });
    return;
  }
  const sameSelection = (a: { agent: string; model: string | null; effort: string | null }, b: { agent: string; model: string | null; effort: string | null }) =>
    a.agent === b.agent && a.model === b.model && a.effort === b.effort;
  const wanted = { agent: payload.agent, model: payload.model, effort: payload.effort };
  if (receipt.status === "mismatch") {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error: "切换后复读的配置与目标不一致，原配置已保留" });
    return;
  }
  if (receipt.status === "unverified") {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error: "无法验证切换结果，原配置已保留" });
    return;
  }
  if (!receipt.observed || receipt.observed.agent === null) {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error: "桥端回执缺少完整的复读结果，未确认切换结果，原配置已保留" });
    return;
  }
  const observed = { agent: receipt.observed.agent, model: receipt.observed.model, effort: receipt.observed.effort };
  if (
    receipt.orcaBotId !== payload.orcaBotId ||
    !receipt.applied ||
    !sameSelection(receipt.applied, wanted) ||
    !sameSelection(receipt.requested, wanted) ||
    !sameSelection(observed, wanted)
  ) {
    await settleSwitchReceipt(client, cmd, payload, { ok: false, error: "桥端回执与请求不一致，原配置已保留" });
    return;
  }
  await settleSwitchReceipt(client, cmd, payload, { ok: true, applied: observed });
}
