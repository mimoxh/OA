/**
 * 内置 AI Agent 运行时：用户消息提交后（after()）异步触发，流式生成机器人回复并通过实时事件推送。
 * - 单聊始终触发；群聊在 @ 机器人、回复机器人消息或在机器人发起的话题中回复时触发；机器人发送的消息不触发；
 * - 发消息的真人必须能看到该 Agent（私有 Agent 仅创建者），工具调用以该真人的权限执行；
 * - 先发一条占位消息，生成过程中节流推送 message.updated，结束后补发一次推送提醒；
 * - 「停止生成」通过进程内 AbortController 实现，已生成的内容保留并标记已停止。
 *   多实例部署时停止请求需落在执行生成的实例上（同一会话的请求通常由同一实例处理）。
 */
import type { AiAgent, AiProvider, Message } from "@/generated/prisma/client";
import { db, type DbClient } from "@/lib/db";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { queueMessagePush } from "@/lib/push/dispatch";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { appendMessage, buildPlainTiptapDoc, requireMember, sendBotReplyMessage } from "@/lib/im/service";
import { streamChatCompletion, AiServiceError, type AiChatMessage, type AiEndpointConfig, type AiToolSpec } from "./client";
import { hermesSessionHeaders } from "./hermes";
import { decryptApiKey } from "./secret";
import { aiToolLabel, HERMES_DEFAULT_MODEL, parseStringArray } from "./shared";
import { isAgentVisibleTo, loadAiViewer, type AiViewer } from "./visibility";
import { executeToolCall, loadToolContext, MAX_TOOL_ROUNDS, toolSpecsFor } from "./tools";

const HISTORY_LIMIT = 20;
const MAX_REPLY_CHARS = 5000;
const UPDATE_THROTTLE_MS = 250;
const PLACEHOLDER = "正在思考…";
export const STOPPED_SUFFIX = "（已停止生成）";
const ERROR_PREFIX = "⚠️ ";

type AgentWithProvider = AiAgent & { provider: AiProvider; botUser: { id: string; name: string; active: boolean } };

type RunEntry = { controller: AbortController; messageId: string; conversationId: string; botUserId: string };
const runs = new Map<string, RunEntry>();
const runKey = (conversationId: string, botUserId: string) => `${conversationId}:${botUserId}`;

export type AiRunStatus = "generating" | "done" | "stopped" | "error";

/** 当前进程内正在生成的会话机器人（供工具栏初始状态） */
export function activeAiRuns(conversationId: string): { botUserId: string; messageId: string }[] {
  return [...runs.values()].filter((r) => r.conversationId === conversationId).map((r) => ({ botUserId: r.botUserId, messageId: r.messageId }));
}

async function publishStatus(userIds: string[], e: { conversationId: string; botUserId: string; messageId: string | null; status: AiRunStatus; model?: string | null; error?: string }) {
  await publish([{ userIds, event: { type: "ai.status", ...e } }]);
}

export function effectiveModel(agent: Pick<AiAgent, "modelOverride">, provider: Pick<AiProvider, "defaultModel" | "models" | "kind">, override?: string | null): string | null {
  return override || agent.modelOverride || provider.defaultModel || parseStringArray(provider.models)[0] || (provider.kind === "HERMES" ? HERMES_DEFAULT_MODEL : null);
}

export function providerEndpoint(p: AiProvider): AiEndpointConfig {
  return { kind: p.kind, baseUrl: p.baseUrl, apiKey: decryptApiKey(p.apiKeyEncrypted), allowPrivateNetwork: p.allowPrivateNetwork };
}

export async function getConversationState(client: DbClient, conversationId: string, botUserId: string) {
  return client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId },
    update: {},
  });
}

type TriggerMessage = Message & { sender: { id: string; name: string; isBot: boolean; active: boolean } | null };

async function shouldTrigger(client: DbClient, msg: TriggerMessage, convType: string, botUserId: string): Promise<boolean> {
  if (convType === "DIRECT") return true;
  if (convType !== "GROUP") return false;
  if (parseStringArray(msg.mentions).includes(botUserId)) return true;
  const refIds = [msg.replyToId, msg.threadRootId].filter((x): x is string => !!x);
  if (!refIds.length) return false;
  const n = await client.message.count({ where: { id: { in: refIds }, senderId: botUserId } });
  return n > 0;
}

/** 由 sendMessage 在事务提交后调用；永不抛出 */
export async function dispatchAiReplies(messageId: string, client: DbClient = db): Promise<void> {
  try {
    const msg = (await client.message.findUnique({
      where: { id: messageId },
      include: { sender: { select: { id: true, name: true, isBot: true, active: true } }, conversation: { select: { type: true } } },
    })) as (TriggerMessage & { conversation: { type: string } }) | null;
    if (!msg || !msg.sender || msg.sender.isBot || !msg.sender.active || msg.recalledAt || msg.type !== "TEXT") return;
    const agents = (await client.aiAgent.findMany({
      where: { botUser: { isBot: true, imMemberships: { some: { conversationId: msg.conversationId } } } },
      include: { provider: true, botUser: { select: { id: true, name: true, active: true } } },
    })) as AgentWithProvider[];
    if (!agents.length) return;
    const viewer = await loadAiViewer(client, msg.sender.id);
    if (!viewer) return;
    const jobs: Promise<void>[] = [];
    for (const agent of agents) {
      if (!(await shouldTrigger(client, msg, msg.conversation.type, agent.botUserId))) continue;
      // 看不到该 Agent 的成员（群聊中的其他人 / 可见范围外）发消息不触发
      if (!isAgentVisibleTo(agent, viewer)) continue;
      jobs.push(runAgentReply(client, agent, msg, viewer, msg.conversation.type));
    }
    await Promise.all(jobs);
  } catch (e) {
    console.error("[ai] 触发 AI 回复失败", e instanceof Error ? e.message : e);
  }
}

function clip(text: string): string {
  return text.length > MAX_REPLY_CHARS ? text.slice(0, MAX_REPLY_CHARS - 20) + "…（内容过长已截断）" : text;
}

async function writeBotMessage(client: DbClient, conversationId: string, messageId: string, text: string, userIds: string[]) {
  const updated = await client.message.update({
    where: { id: messageId },
    data: { content: JSON.stringify(buildPlainTiptapDoc(text)), text },
    include: { sender: { select: userLiteSelect } },
  });
  const dto = await toMessageDTO(client, updated);
  await publish([{ userIds, event: { type: "message.updated", conversationId, message: dto } }]);
  return dto;
}

/** 节流写库 + 推送；写入按顺序串行，final() 等待最后一次写入完成 */
function createUpdater(client: DbClient, conversationId: string, messageId: string, userIds: string[]) {
  let latest = "";
  let written = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const flush = () => {
    timer = null;
    const text = latest;
    if (text === written) return chain;
    written = text;
    chain = chain.then(() => writeBotMessage(client, conversationId, messageId, text, userIds)).catch((e) => console.error("[ai] 更新回复失败", e instanceof Error ? e.message : e));
    return chain;
  };
  return {
    set(text: string) {
      latest = clip(text);
      if (!timer) timer = setTimeout(flush, UPDATE_THROTTLE_MS);
    },
    async final(text: string) {
      latest = clip(text);
      if (timer) clearTimeout(timer);
      await flush();
      return latest;
    },
  };
}

async function buildHistory(
  client: DbClient,
  msg: TriggerMessage,
  agent: AgentWithProvider,
  convType: string,
  resetAt: Date | null,
  excludeIds: string[],
): Promise<AiChatMessage[]> {
  const scope = msg.threadRootId ? { OR: [{ threadRootId: msg.threadRootId }, { id: msg.threadRootId }] } : { threadRootId: null };
  const rows = await client.message.findMany({
    where: {
      AND: [
        scope,
        {
          conversationId: msg.conversationId,
          recalledAt: null,
          type: { in: ["TEXT", "CARD"] },
          seq: { lt: msg.seq },
          id: { notIn: excludeIds },
          ...(resetAt ? { createdAt: { gt: resetAt } } : {}),
        },
      ],
    },
    orderBy: { seq: "desc" },
    take: HISTORY_LIMIT,
    select: { senderId: true, text: true, sender: { select: { name: true } } },
  });
  return rows
    .reverse()
    .filter((r) => r.text.trim() && !(r.senderId === agent.botUserId && (r.text.startsWith(ERROR_PREFIX) || r.text === PLACEHOLDER)))
    .map((r): AiChatMessage =>
      r.senderId === agent.botUserId
        ? { role: "assistant", content: r.text }
        : { role: "user", content: convType === "GROUP" ? `${r.sender?.name ?? "成员"}：${r.text}` : r.text },
    );
}

function systemPrompt(agent: AgentWithProvider, senderName: string, hasTools: boolean): string {
  const base =
    agent.systemPrompt?.trim() ||
    `你是「${agent.botUser.name}」，内置在企业 OA 办公系统中的 AI 助手。请使用简体中文，回答准确、简洁；不确定时直接说明。`;
  const ctx = `\n\n当前提问人：${senderName}；当前时间：${new Date().toISOString()}。`;
  const tools = hasTools ? "\n你可以调用工具查询 OA 数据。工具只返回当前提问人有权查看的数据，请以工具结果为准，不要编造；无权限时如实告知。" : "";
  return base + ctx + tools;
}

async function runAgentReply(client: DbClient, agent: AgentWithProvider, msg: TriggerMessage, viewer: AiViewer, convType: string) {
  const conversationId = msg.conversationId;
  const botUserId = agent.botUserId;
  const userIds = await conversationUserIds(client, conversationId);
  const key = runKey(conversationId, botUserId);
  runs.get(key)?.controller.abort();

  const disabled = !agent.enabled || !agent.provider.enabled || !agent.botUser.active;
  const placeholderText = disabled ? `${ERROR_PREFIX}该 AI Agent 已停用，暂时无法回复` : PLACEHOLDER;
  const { result: placeholder, flush } = await withRealtimeBuffer(() =>
    client.$transaction((tx) =>
      sendBotReplyMessage(tx, {
        conversationId,
        botUserId,
        text: placeholderText,
        replyToId: convType === "GROUP" ? msg.id : null,
        threadRootId: msg.threadRootId,
        silentPush: !disabled,
      }),
    ),
  );
  await flush();
  if (disabled) return;

  const messageId = placeholder.message.id;
  const entry: RunEntry = { controller: new AbortController(), messageId, conversationId, botUserId };
  runs.set(key, entry);
  const updater = createUpdater(client, conversationId, messageId, userIds);
  const state = await getConversationState(client, conversationId, botUserId);
  const model = effectiveModel(agent, agent.provider, state.modelOverride);
  await publishStatus(userIds, { conversationId, botUserId, messageId, status: "generating", model });
  await publish([{ userIds: userIds.filter((u) => u !== botUserId), event: { type: "typing", conversationId, userId: botUserId } }]);

  const toolLines: string[] = [];
  let content = "";
  const compose = (suffix = "") => [toolLines.join("\n"), content.trim() ? content : "", suffix].filter(Boolean).join("\n\n") || PLACEHOLDER;
  let status: AiRunStatus = "done";
  let errorText: string | undefined;

  try {
    if (!model) throw new AiServiceError("该模型服务没有可用模型，请在 AI 设置中拉取或填写模型列表");
    const cfg = providerEndpoint(agent.provider);
    const enabledTools = parseStringArray(agent.enabledTools);
    const toolCtx = enabledTools.length ? await loadToolContext(client, msg.sender!.id) : null;
    const tools: AiToolSpec[] = toolCtx ? toolSpecsFor(enabledTools, toolCtx) : [];
    const hermes = agent.provider.kind === "HERMES";
    const sender = msg.sender!;
    const current: AiChatMessage = { role: "user", content: convType === "GROUP" ? `${sender.name}：${msg.text}` : msg.text };
    // Hermes 通过 X-Hermes-Session-Id 在服务端保存会话记录，只需发送本轮消息；OpenAI 兼容接口每次带上最近的历史
    const history = hermes ? [] : await buildHistory(client, msg, agent, convType, state.contextResetAt, [messageId, msg.id]);
    const messages: AiChatMessage[] = [{ role: "system", content: systemPrompt(agent, sender.name, tools.length > 0) }, ...history, current];
    const headers = hermes ? hermesSessionHeaders(conversationId, botUserId, state.sessionEpoch) : undefined;

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const offerTools = tools.length > 0 && round < MAX_TOOL_ROUNDS;
      const roundStart = content;
      const res = await streamChatCompletion(cfg, {
        model,
        messages,
        tools: offerTools ? tools : undefined,
        temperature: agent.temperature,
        headers,
        signal: entry.controller.signal,
        onDelta: (d) => {
          content += d;
          updater.set(compose());
        },
      });
      if (!res.toolCalls.length || !offerTools || !toolCtx) {
        if (res.finishReason === "length") content += "\n\n（回复达到长度上限）";
        break;
      }
      // 工具轮的文字只作为过程说明，不计入最终回答
      content = roundStart;
      messages.push({ role: "assistant", content: res.content || null, tool_calls: res.toolCalls });
      for (const call of res.toolCalls) {
        const label = aiToolLabel(call.function.name);
        toolLines.push(`🔧 正在调用：${label}…`);
        updater.set(compose());
        const outcome = await executeToolCall(call, enabledTools, toolCtx);
        toolLines[toolLines.length - 1] = `🔧 ${outcome.ok ? "已调用" : "调用失败"}：${label}`;
        updater.set(compose());
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(outcome.result).slice(0, 12000) });
      }
      if (entry.controller.signal.aborted) break;
    }
    if (entry.controller.signal.aborted) status = "stopped";
  } catch (e) {
    if (entry.controller.signal.aborted) {
      status = "stopped";
    } else {
      status = "error";
      errorText = e instanceof AiServiceError ? e.message : `AI 回复失败：${e instanceof Error ? e.message : String(e)}`;
      if (!(e instanceof AiServiceError)) console.error("[ai] 生成失败", e instanceof Error ? e.message : e);
    }
  } finally {
    if (runs.get(key) === entry) runs.delete(key);
  }

  let finalText: string;
  if (status === "stopped") finalText = compose(STOPPED_SUFFIX);
  else if (status === "error") finalText = compose(`${ERROR_PREFIX}${errorText}`);
  else finalText = content.trim() ? compose() : compose("（模型没有返回内容）");
  finalText = await updater.final(finalText);

  await publishStatus(userIds, { conversationId, botUserId, messageId, status, model, ...(errorText ? { error: errorText } : {}) });
  try {
    const row = await client.message.findUnique({ where: { id: messageId }, include: { sender: { select: userLiteSelect } } });
    if (row && finalText) {
      const dto = await toMessageDTO(client, row);
      const { flush: flushPush } = await withRealtimeBuffer(() => queueMessagePush(client, conversationId, dto, botUserId));
      await flushPush();
    }
  } catch (e) {
    console.error("[ai] 推送提醒失败", e instanceof Error ? e.message : e);
  }
}

// ── 会话级操作（停止 / 清空上下文 / 切换模型） ──

type ChatAgent = AgentWithProvider;

async function requireChatAgent(client: DbClient, conversationId: string, botUserId: string, actorId: string): Promise<{ agent: ChatAgent; viewer: AiViewer }> {
  await requireMember(client, conversationId, actorId);
  await requireMember(client, conversationId, botUserId).catch(() => {
    throw new Error("该 AI Agent 不在此会话中");
  });
  const agent = (await client.aiAgent.findUnique({
    where: { botUserId },
    include: { provider: true, botUser: { select: { id: true, name: true, active: true } } },
  })) as ChatAgent | null;
  const viewer = await loadAiViewer(client, actorId);
  if (!agent || !viewer || !isAgentVisibleTo(agent, viewer)) throw new Error("AI Agent 不存在或无权使用");
  return { agent, viewer };
}

/** 停止生成：会话成员可停止该会话内（可见的）AI 回复；未指定机器人时停止全部 */
export async function stopAiGeneration(client: DbClient, conversationId: string, actorId: string, botUserId?: string | null): Promise<number> {
  await requireMember(client, conversationId, actorId);
  let n = 0;
  for (const r of runs.values()) {
    if (r.conversationId !== conversationId || (botUserId && r.botUserId !== botUserId)) continue;
    r.controller.abort();
    n++;
  }
  return n;
}

/** 清空上下文：Hermes session 代次 +1（开启新 session），并且此刻之前的消息不再带入 OpenAI 兼容接口的历史 */
export async function clearAiContext(client: DbClient, conversationId: string, botUserId: string, actorId: string) {
  const { agent } = await requireChatAgent(client, conversationId, botUserId, actorId);
  const actor = await client.user.findUnique({ where: { id: actorId }, select: { name: true } });
  runs.get(runKey(conversationId, botUserId))?.controller.abort();
  const now = new Date();
  const state = await client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId, sessionEpoch: 2, contextResetAt: now },
    update: { sessionEpoch: { increment: 1 }, contextResetAt: now },
  });
  const text = `${actor?.name ?? "成员"} 清空了「${agent.botUser.name}」的上下文，之后的对话将重新开始`;
  await appendMessage(client, { conversationId, senderId: null, type: "SYSTEM", content: { text }, text, readBy: actorId });
  return { sessionEpoch: state.sessionEpoch, contextResetAt: now.toISOString() };
}

/**
 * 切换本会话使用的模型：私有 Agent 仅创建者本人（即唯一可见者）可切换；
 * 共享 Agent 的可见成员只能在模型服务的模型列表内切换。传 null 恢复 Agent 默认。
 */
export async function setAiConversationModel(client: DbClient, conversationId: string, botUserId: string, actorId: string, model: string | null) {
  const { agent } = await requireChatAgent(client, conversationId, botUserId, actorId);
  if (agent.visibility === "PRIVATE" && agent.createdById !== actorId) throw new Error("只有 Agent 创建者可以切换模型");
  const value = model?.trim() || null;
  const models = parseStringArray(agent.provider.models);
  if (value && models.length && !models.includes(value)) throw new Error(`模型「${value}」不在该 Agent 可用的模型列表中`);
  if (value && !models.length && agent.visibility !== "PRIVATE") throw new Error("该共享 Agent 未配置可切换的模型列表");
  await client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId, modelOverride: value },
    update: { modelOverride: value },
  });
  return { model: value, effective: effectiveModel(agent, agent.provider, value) };
}

export type AiChatBot = {
  botUserId: string;
  name: string;
  kind: "hermes" | "ai";
  providerName: string;
  models: string[];
  defaultModel: string | null;
  currentModel: string | null;
  overridden: boolean;
  canSwitchModel: boolean;
  enabled: boolean;
  generating: boolean;
  sessionEpoch: number;
};

/** IM 输入框上方 AI 工具栏的数据：只包含当前用户可见的、在该会话中的 AI Agent */
export async function getAiChatContext(client: DbClient, conversationId: string, viewerId: string): Promise<AiChatBot[]> {
  const agents = (await client.aiAgent.findMany({
    where: { botUser: { isBot: true, imMemberships: { some: { conversationId } } } },
    include: { provider: true, botUser: { select: { id: true, name: true, active: true } } },
    orderBy: { createdAt: "asc" },
  })) as ChatAgent[];
  if (!agents.length) return [];
  const viewer = await loadAiViewer(client, viewerId);
  if (!viewer) return [];
  const visible = agents.filter((a) => isAgentVisibleTo(a, viewer));
  if (!visible.length) return [];
  const states = await client.aiConversationState.findMany({ where: { conversationId, botUserId: { in: visible.map((a) => a.botUserId) } } });
  const active = new Set(activeAiRuns(conversationId).map((r) => r.botUserId));
  return visible.map((a) => {
    const st = states.find((s) => s.botUserId === a.botUserId);
    const models = parseStringArray(a.provider.models);
    const defaultModel = effectiveModel(a, a.provider, null);
    return {
      botUserId: a.botUserId,
      name: a.botUser.name,
      kind: a.provider.kind === "HERMES" ? "hermes" : "ai",
      providerName: a.provider.name,
      models: models.length ? models : defaultModel ? [defaultModel] : [],
      defaultModel,
      currentModel: effectiveModel(a, a.provider, st?.modelOverride ?? null),
      overridden: !!st?.modelOverride,
      canSwitchModel: a.visibility === "PRIVATE" ? a.createdById === viewerId : models.length > 1,
      enabled: a.enabled && a.provider.enabled && a.botUser.active,
      generating: active.has(a.botUserId),
      sessionEpoch: st?.sessionEpoch ?? 1,
    };
  });
}
