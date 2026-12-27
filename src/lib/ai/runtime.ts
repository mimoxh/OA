/**
 * 内置 AI Agent 运行时：用户消息提交后（after()）异步触发，流式生成机器人回复并通过实时事件推送。
 * - 单聊始终触发；群聊在 @ 机器人、回复机器人消息或在机器人发起的话题中回复时触发；机器人发送的消息不触发；
 * - 发消息的真人必须能看到该 Agent（私有 Agent 仅创建者），工具调用以该真人的权限执行；
 * - 先发一条占位消息，生成过程中节流推送 message.updated，结束后补发一次推送提醒；
 * - 「停止生成」通过进程内 AbortController 实现，已生成的内容保留并标记已停止。
 *   多实例部署时停止请求需落在执行生成的实例上（同一会话的请求通常由同一实例处理）。
 */
import type { AiAgent, AiHermesProfile, AiProvider, Prisma } from "@/generated/prisma/client";
import { loadBotTriggerMessage, type BotTriggerMessage } from "@/lib/bots/trigger-message";
import { db, type DbClient } from "@/lib/db";
import { publish } from "@/lib/realtime/publish";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { queueMessagePush } from "@/lib/push/dispatch";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { requireMember, sendBotReplyMessage } from "@/lib/im/service";
import { maskRemovedOrcaBots } from "@/lib/orca/group-branch";
import type { FileContent } from "@/lib/im/types";
import { streamChatCompletion, AiServiceError, type AiChatMessage, type AiEndpointConfig, type AiToolSpec } from "./client";
import { hermesProfileBaseUrl, hermesProfileModel, hermesSessionHeaders } from "./hermes";
import { decryptApiKey } from "./secret";
import {
  aiHelpText,
  aiReplyAttrs,
  aiToolEmoji,
  aiToolLabel,
  buildAiReplyDoc,
  formatToolProgress,
  HERMES_DEFAULT_MODEL,
  HERMES_UNSUPPORTED_COMMANDS,
  chatToolNames,
  isAiWriteTool,
  oaToolFromMcpName,
  parseAiCommand,
  parseStringArray,
} from "./shared";
import { formatZoned } from "./agent-proactive-shared";
import { isAgentVisibleTo, loadAiViewer, type AiViewer } from "./visibility";
import { canManageAgent, ensureHermesProfiles, needsProviderSwitch } from "./admin";
import { withPersona } from "./persona";
import { issueMcpGrant, mcpSessionPrompt, redactMcpTokens, revokeMcpGrant } from "./mcp";
import { executeToolCall, loadToolContext, MAX_TOOL_ROUNDS, toolSpecsFor } from "./tools";
import { AI_PLAN_ACTION, isAiActionName } from "./actions/catalog";
import { messagePageContext } from "./studio/sessions";
import { messageUploads } from "./studio/shared";
import { pageContextPrompt } from "./studio/page-context";

const HISTORY_LIMIT = 20;
/** 图片和文件单独计数：发得再多也不挤掉文字上下文；与「添加任务附件」一次能挂的聊天文件数一致 */
const FILE_HISTORY_LIMIT = 10;
const MAX_REPLY_CHARS = 5000;
const UPDATE_THROTTLE_MS = 250;
const PLACEHOLDER = "正在思考…";
export const STOPPED_SUFFIX = "（已停止生成）";
const ERROR_PREFIX = "⚠️ ";

type HermesProfileRef = Pick<AiHermesProfile, "id" | "name" | "modelName" | "baseUrlOverride" | "apiKeyEncrypted">;
type AgentWithProvider = AiAgent & { provider: AiProvider; hermesProfile: HermesProfileRef | null; botUser: { id: string; name: string; active: boolean } };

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

/** 本轮实际使用的模型：Hermes 由 profile 决定（模型名必须与 /v1/models 一致），其他协议按会话覆盖 → Agent → 服务默认 */
export function effectiveModel(
  agent: Pick<AiAgent, "modelOverride"> & { hermesProfile?: Pick<AiHermesProfile, "modelName"> | null },
  provider: Pick<AiProvider, "defaultModel" | "models" | "kind">,
  override?: string | null,
): string | null {
  if (provider.kind === "HERMES") return hermesProfileModel(agent.hermesProfile ?? null) || HERMES_DEFAULT_MODEL;
  return override || agent.modelOverride || provider.defaultModel || parseStringArray(provider.models)[0] || null;
}

/**
 * 调用地址与密钥：Hermes Agent 用 profile 的地址（默认根路径 / 其他 `/p/<name>/` 或覆盖地址）与 profile 自己的 Key，
 * 其他协议用服务本身。profile 的 Key 缺失时回落到连接上的旧 Key（升级前保存的）。
 */
export function agentEndpoint(agent: { provider: AiProvider; hermesProfile?: Pick<AiHermesProfile, "name" | "baseUrlOverride" | "apiKeyEncrypted"> | null }): AiEndpointConfig {
  const p = agent.provider;
  if (p.kind !== "HERMES") return { kind: p.kind, baseUrl: p.baseUrl, apiKey: decryptApiKey(p.apiKeyEncrypted), allowPrivateNetwork: p.allowPrivateNetwork };
  const profile = agent.hermesProfile;
  if (!profile) throw new AiServiceError("该 Hermes Agent 还没有绑定 profile，请在「设置 → 我的机器人」中重新选择");
  return {
    kind: "HERMES",
    baseUrl: hermesProfileBaseUrl(p.baseUrl, profile),
    apiKey: decryptApiKey(profile.apiKeyEncrypted) ?? decryptApiKey(p.apiKeyEncrypted),
    allowPrivateNetwork: p.allowPrivateNetwork,
  };
}

export async function getConversationState(client: DbClient, conversationId: string, botUserId: string) {
  return client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId },
    update: {},
  });
}

function shouldTrigger(msg: BotTriggerMessage, botUserId: string): boolean {
  const { type } = msg.conversation;
  if (type === "DIRECT") return true;
  if (type !== "GROUP") return false;
  return msg.mentionedIds.includes(botUserId) || msg.replyToSenderId === botUserId || msg.threadRootSenderId === botUserId;
}

/** 新消息落库（事务已提交）后调用；模型出错写进回复，其他异常由 bots/dispatch.ts 兜住。preloaded：已加载好的同一条消息 */
export async function dispatchAiReplies(messageId: string, client: DbClient = db, preloaded?: BotTriggerMessage): Promise<void> {
  const msg = preloaded ?? (await loadBotTriggerMessage(client, messageId));
  if (!msg || msg.type !== "TEXT") return;
  // v5 #15：私有 Orca Bot 的私密支线消息不触发内置 AI（其回复会对全群公开）
  if (msg.orcaBranchBotId) return;
  const agents = (await client.aiAgent.findMany({
    where: { botUser: { isBot: true, imMemberships: { some: { conversationId: msg.conversationId } } } },
    include: { provider: true, hermesProfile: true, botUser: { select: { id: true, name: true, active: true } } },
  })) as AgentWithProvider[];
  if (!agents.length) return;
  const viewer = await loadAiViewer(client, msg.sender.id);
  if (!viewer) return;
  const jobs: Promise<void>[] = [];
  for (const agent of agents) {
    if (!shouldTrigger(msg, agent.botUserId)) continue;
    // 看不到该 Agent 的成员（群聊中的其他人 / 可见范围外）发消息不触发
    if (!isAgentVisibleTo(agent, viewer)) continue;
    jobs.push(runAgentReply(client, agent, msg, viewer, msg.conversation.type, msg.conversation.studio));
  }
  await Promise.all(jobs);
}

function clip(text: string): string {
  return text.length > MAX_REPLY_CHARS ? text.slice(0, MAX_REPLY_CHARS - 20) + "…（内容过长已截断）" : text;
}

/** 回复的可见状态：正文（Markdown）、工具进度行、是否仍在生成 */
type ReplyState = { text: string; progress: string[]; pending: boolean };

async function writeBotMessage(client: DbClient, conversationId: string, messageId: string, s: ReplyState, userIds: string[]) {
  const updated = await client.message.update({
    where: { id: messageId },
    data: { content: JSON.stringify(buildAiReplyDoc(s.text, { progress: s.progress, pending: s.pending })), text: s.text || PLACEHOLDER },
    include: { sender: { select: userLiteSelect } },
  });
  const dto = await toMessageDTO(client, updated);
  await publish([{ userIds, event: { type: "message.updated", conversationId, message: dto } }]);
  return dto;
}

/** 节流写库 + 推送；写入按顺序串行，final() 等待最后一次写入完成 */
function createUpdater(client: DbClient, conversationId: string, messageId: string, userIds: string[]) {
  let latest: ReplyState = { text: "", progress: [], pending: true };
  let written = JSON.stringify(latest);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  const flush = () => {
    timer = null;
    const s = latest;
    const key = JSON.stringify(s);
    if (key === written) return chain;
    written = key;
    chain = chain.then(() => writeBotMessage(client, conversationId, messageId, s, userIds)).catch((e) => console.error("[ai] 更新回复失败", e instanceof Error ? e.message : e));
    return chain;
  };
  return {
    set(s: ReplyState) {
      latest = { ...s, text: clip(s.text), progress: [...s.progress] };
      if (!timer) timer = setTimeout(flush, UPDATE_THROTTLE_MS);
    },
    async final(s: ReplyState) {
      latest = { ...s, text: clip(s.text), progress: [...s.progress] };
      if (timer) clearTimeout(timer);
      await flush();
      return latest.text;
    },
  };
}

/** 群聊里 `@机器人 /new` 这类消息：去掉开头对该机器人的 @ 后再识别命令 */
function stripBotMention(text: string, botName: string): string {
  let t = text.trim();
  const prefix = `@${botName}`;
  while (t.startsWith(prefix)) t = t.slice(prefix.length).trim();
  return t;
}

const PREVIEW_ARGS = ["query", "keyword", "keywords", "q", "search", "title", "name"];

/** 工具参数里适合展示的预览：关键词类参数（枚举值、ID 对用户没有意义） */
function toolArgPreview(args: string): string | null {
  try {
    const v = JSON.parse(args) as Record<string, unknown>;
    for (const k of PREVIEW_ARGS) if (typeof v?.[k] === "string" && (v[k] as string).trim()) return v[k] as string;
  } catch {}
  return null;
}

/** 本轮消息之前、同一会话（话题）里的消息，新的在前。撤回的与私密支线的（v5 #15）不进 AI 上下文 */
const earlierMessages = async (client: DbClient, msg: BotTriggerMessage, where: Prisma.MessageWhereInput, take: number) => {
  const rows = await client.message.findMany({
    where: {
      AND: [
        msg.threadRootId ? { OR: [{ threadRootId: msg.threadRootId }, { id: msg.threadRootId }] } : { threadRootId: null },
        { conversationId: msg.conversationId, recalledAt: null, orcaBranchBotId: null, seq: { lt: msg.seq } },
        where,
      ],
    },
    orderBy: { seq: "desc" },
    take,
    select: { id: true, seq: true, conversationId: true, type: true, senderId: true, text: true, content: true, sender: { select: { name: true } } },
  });
  await maskRemovedOrcaBots(client, rows);
  return rows;
};

const FILE_MESSAGES = { type: { in: ["IMAGE", "FILE"] } } satisfies Prisma.MessageWhereInput;

function parseContent(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** 成员的一条消息给模型看的样子：群聊带发送人；聊天文件给出消息 id，侧栏上传的给出令牌，挂附件时原样填写 */
function userLine(m: Awaited<ReturnType<typeof earlierMessages>>[number], convType: string): string {
  const content = parseContent(m.content);
  const text =
    m.type === "IMAGE" || m.type === "FILE"
      ? `[${m.type === "IMAGE" ? "图片" : "文件"}] ${(content as FileContent | null)?.filename ?? ""}（消息 id：${m.id}）`
      : [...messageUploads(content).map((u) => `[上传的文件] ${u.fileName}（上传令牌：${u.token}）`), m.text].join("\n");
  return convType === "GROUP" ? `${m.sender?.name ?? "成员"}：${text}` : text;
}

/**
 * Hermes 自己保存会话记录，每轮只发新消息：上一轮之后收到的图片和文件随这一轮带上。
 * 助手每轮开始先发一条 TEXT，执行中的回执卡是 CARD，所以上一轮从最近的 TEXT 算起，助手回复期间收到的文件也不会漏。
 */
async function filesSinceLastRun(client: DbClient, msg: BotTriggerMessage, botUserId: string, resetAt: Date | null) {
  const [last] = await earlierMessages(client, msg, { senderId: botUserId, type: "TEXT" }, 1);
  const since = { seq: { gt: last?.seq ?? 0 }, ...(resetAt ? { createdAt: { gt: resetAt } } : {}) };
  return (await earlierMessages(client, msg, { ...FILE_MESSAGES, ...since }, FILE_HISTORY_LIMIT)).reverse();
}

async function buildHistory(
  client: DbClient,
  msg: BotTriggerMessage,
  agent: AgentWithProvider,
  convType: string,
  resetAt: Date | null,
  excludeIds: string[],
): Promise<AiChatMessage[]> {
  const since = { id: { notIn: excludeIds }, ...(resetAt ? { createdAt: { gt: resetAt } } : {}) };
  const rows = [
    ...(await earlierMessages(client, msg, { type: { in: ["TEXT", "CARD"] }, ...since }, HISTORY_LIMIT)),
    ...(await earlierMessages(client, msg, { ...FILE_MESSAGES, ...since }, FILE_HISTORY_LIMIT)),
  ].sort((a, b) => a.seq - b.seq);
  const isNotice = (content: string) => {
    try {
      return !!aiReplyAttrs(JSON.parse(content))?.notice;
    } catch {
      return false;
    }
  };
  return rows
    .filter((r) => {
      if (!r.text.trim()) return false;
      // 命令与命令回执、失败提示、占位不作为对话上下文
      if (r.senderId === agent.botUserId) return !(r.text.startsWith(ERROR_PREFIX) || r.text === PLACEHOLDER || isNotice(r.content));
      return !parseAiCommand(stripBotMention(r.text, agent.botUser.name));
    })
    .map((r): AiChatMessage =>
      r.senderId === agent.botUserId
        ? { role: "assistant", content: r.text }
        : { role: "user", content: userLine(r, convType) },
    );
}

function systemPrompt(agent: AgentWithProvider, senderName: string, toolNames: readonly string[]): string {
  const hasTools = toolNames.length > 0;
  const hasWriteTools = toolNames.some((n) => isAiWriteTool(n));
  // Hermes 的默认人设由 profile（SOUL 等）决定：即使库里还留着旧的 systemPrompt 也不再发送，只交代 OA 侧上下文；
  // 助手自己的人设（personaPrompt）每轮都放在 system 消息最前面，避免 Hermes 会话缓存让修改迟迟不生效
  const base =
    agent.provider.kind === "HERMES"
      ? `你正在通过企业 OA 的 IM 回复成员（在 OA 中显示为「${agent.botUser.name}」）。`
      : agent.systemPrompt?.trim() || `你是「${agent.botUser.name}」，内置在企业 OA 办公系统中的 AI 助手。请使用简体中文，回答准确、简洁；不确定时直接说明。`;
  const ctx = `\n\n当前提问人：${senderName}；当前时间：${new Date().toISOString()}。`;
  const tools = hasTools
    ? "\n你可以调用工具查询 OA 数据。工具只返回当前提问人有权查看的数据，请以工具结果为准，不要编造；无权限时如实告知。" +
      (hasWriteTools ? "\n起草文档、生成任务、预填审批这类写操作只会生成待确认卡片，必须由提问人本人在卡片上确认后才执行，不要说已经完成。" : "") +
      (toolNames.some((n) => isAiActionName(n) && isAiWriteTool(n))
        ? "\n业务动作按风险分级执行：个人空间文档、本人负责的任务、日程回复、收件箱等低风险个人操作（L1）会直接执行并在会话中发出可撤销的回执卡；跨人协作或重要变更（L2）生成带变更对比的待确认卡；审批同意 / 驳回、商机转销售单、登记回款、发布全员公告等高风险操作（L3）只生成强确认卡。以工具返回的 status 为准：executed 表示已执行（可告知用户 10 分钟内可撤销），pending_confirmation 表示尚未执行。"
        : "") +
      (toolNames.includes(AI_PLAN_ACTION)
        ? "\n用户的需求需要连续多个写操作（跨步骤或跨模块，如「把文档要点拆成待办并约评审会」「记录跟进、推进商机并建任务」）时，调用 propose_action_plan 一次提交 2~8 个有序步骤，不要逐个调用写动作；后续步骤需要前序步骤新建对象的 id 时，在参数里写 {{$step.N.字段}}（N 从 0 开始，可用字段见工具说明）。计划卡由用户勾选并批准后才按序执行，返回 pending_confirmation 时不要声称已经完成。"
        : "") +
      (toolNames.includes("schedule_im_reminder")
        ? `\n用户要求「提醒我 / 定时 / 每天 / 每周 / 每隔…」时用 schedule_im_reminder 创建定时任务（时间一律按北京时间，当前北京时间 ${formatZoned(new Date())}；固定文本提醒用 text，需要到点实时查询 OA 数据或动态生成内容用 prompt）；查看、修改、暂停 / 恢复、删除前先用 list_im_reminders 找到任务 id。以工具返回结果为准告知用户。`
        : "")
    : "";
  return agent.provider.kind === "HERMES" ? withPersona(agent.personaPrompt, base + ctx + tools) : base + ctx + tools;
}

async function sendNotice(client: DbClient, msg: BotTriggerMessage, botUserId: string, convType: string, text: string) {
  const { flush } = await withRealtimeBuffer(() =>
    client.$transaction((tx) =>
      sendBotReplyMessage(tx, {
        conversationId: msg.conversationId,
        botUserId,
        text,
        doc: buildAiReplyDoc(text, { notice: true }),
        replyToId: convType === "GROUP" ? msg.id : null,
        threadRootId: msg.threadRootId,
      }),
    ),
  );
  await flush();
}

function abortRun(conversationId: string, botUserId: string): boolean {
  const r = runs.get(runKey(conversationId, botUserId));
  r?.controller.abort();
  return !!r;
}

/** 开启新会话：Hermes 会话代次 +1（新的 Hermes session），此刻之前的消息不再带入 OpenAI 兼容接口的历史 */
async function startNewSession(client: DbClient, conversationId: string, botUserId: string) {
  abortRun(conversationId, botUserId);
  const now = new Date();
  await client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId, sessionEpoch: 2, contextResetAt: now },
    update: { sessionEpoch: { increment: 1 }, contextResetAt: now },
  });
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 聊天中的斜杠命令，命名与回执对齐 Hermes 消息网关（飞书等平台）。
 * 返回 null 表示不是 OA 处理的命令：Hermes 原样转发（可能是 Hermes 侧的技能命令），内置 AI 不会走到这里。
 */
async function runChatCommand(client: DbClient, agent: AgentWithProvider, msg: BotTriggerMessage, name: string, args: string): Promise<string | null> {
  const { conversationId } = msg;
  const { botUserId } = agent;
  const hermes = agent.provider.kind === "HERMES";
  switch (name) {
    case "new":
    case "reset":
      await startNewSession(client, conversationId, botUserId);
      return name === "new" ? "✨ 新会话已启动！" : "✨ 会话已重置！重新开始。";
    case "stop":
      return abortRun(conversationId, botUserId) ? "⚡ 已停止。你可以继续此会话。" : "没有可停止的活跃任务。";
    case "help":
      return aiHelpText(hermes ? "hermes" : "ai");
    case "model": {
      // Hermes 的模型由 profile 决定（/v1/models 里就是该 profile 的名字），OA 侧不提供切换
      if (hermes) {
        const profileName = agent.hermesProfile?.name ?? "default";
        return [
          `模型由 Hermes profile \`${profileName}\` 决定，OA 中不能切换。`,
          "",
          `当前模型：\`${effectiveModel(agent, agent.provider)}\`。需要使用别的模型（或别的人设 / 记忆）时，请让管理员在「设置 → AI 模型服务 → Hermes 连接」中添加对应的 profile，并新建一个绑定该 profile 的助手。`,
        ].join("\n");
      }
      if (!args) {
        const state = await getConversationState(client, conversationId, botUserId);
        const current = effectiveModel(agent, agent.provider, state.modelOverride);
        const models = parseStringArray(agent.provider.models);
        const lines = [`当前：\`${current ?? "未指定"}\``];
        if (models.length > 1) lines.push("", `可用：${models.map((m) => `\`${m}\``).join("、")}`, "", "发送 `/model 模型名` 切换，`/model reset` 恢复默认。");
        return lines.join("\n");
      }
      try {
        const reset = args.toLowerCase() === "reset";
        const r = await setAiConversationModel(client, conversationId, botUserId, msg.sender.id, reset ? null : args);
        return reset ? `已清除本会话的模型覆盖 — 现在使用 \`${r.effective ?? "默认模型"}\`` : `已切换模型为 \`${r.model}\``;
      } catch (e) {
        return `${ERROR_PREFIX}${errorMessage(e)}`;
      }
    }
  }
  if (hermes) return HERMES_UNSUPPORTED_COMMANDS.has(name) ? `\`/${name}\` 需要 Hermes 消息网关，在 OA 中暂不支持。输入 /help 查看可用命令。` : null;
  return `未知命令 \`/${name}\`。输入 /help 查看可用命令。`;
}

async function runAgentReply(client: DbClient, agent: AgentWithProvider, msg: BotTriggerMessage, viewer: AiViewer, convType: string, studio = false) {
  const conversationId = msg.conversationId;
  const botUserId = agent.botUserId;
  const disabled = !agent.enabled || !agent.provider.enabled || !agent.botUser.active;

  if (!disabled) {
    const cmd = parseAiCommand(stripBotMention(msg.text, agent.botUser.name));
    if (cmd) {
      const reply = await runChatCommand(client, agent, msg, cmd.name, cmd.args);
      if (reply !== null) {
        await sendNotice(client, msg, botUserId, convType, reply);
        return;
      }
    }
  }

  const userIds = await conversationUserIds(client, conversationId);
  const key = runKey(conversationId, botUserId);
  // 生成中收到新消息：中断上一条，回复新消息（与 Hermes 网关默认的 interrupt 行为一致）
  runs.get(key)?.controller.abort();

  const disabledText = `${ERROR_PREFIX}该 AI Agent 已停用，暂时无法回复`;
  const { result: placeholder, flush } = await withRealtimeBuffer(() =>
    client.$transaction((tx) =>
      sendBotReplyMessage(tx, {
        conversationId,
        botUserId,
        text: disabled ? disabledText : PLACEHOLDER,
        doc: disabled ? buildAiReplyDoc(disabledText) : buildAiReplyDoc("", { pending: true }),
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
  // 不再额外发 typing：气泡里的输入中动画就是提示，单次 typing 事件 5 秒后过期反而会和已完成的回复同时出现
  await publishStatus(userIds, { conversationId, botUserId, messageId, status: "generating", model });

  const progress: string[] = [];
  const seenToolCalls = new Set<string>();
  let content = "";
  // 模型偶尔会复述系统提示里的 MCP 会话凭据：展示前一律抹掉
  const visible = () => (content.trim() ? redactMcpTokens(content) : "");
  const push = () => updater.set({ text: visible(), progress, pending: true });
  let grant: string | null = null;
  let status: AiRunStatus = "done";
  let errorText: string | undefined;

  try {
    if (!model) throw new AiServiceError("该模型服务没有可用模型，请在 AI 设置中拉取或填写模型列表");
    // db:push 升级的库里 Hermes Agent 可能没有 profile：先按 0010 迁移口径补建并重读绑定
    if (agent.provider.kind === "HERMES" && !agent.hermesProfile) {
      await ensureHermesProfiles(client);
      const fresh = await client.aiAgent.findUnique({ where: { id: agent.id }, include: { hermesProfile: true } });
      if (fresh?.hermesProfile) {
        agent.hermesProfile = fresh.hermesProfile;
        agent.hermesProfileId = fresh.hermesProfileId;
      }
    }
    const cfg = agentEndpoint(agent);
    const hermes = agent.provider.kind === "HERMES";
    // 内置助手始终带上主动发消息 / 定时任务工具（不受「内置工具」勾选影响），Hermes 只用勾选的业务工具
    const enabledTools = chatToolNames(parseStringArray(agent.enabledTools), hermes);
    const toolCtx = enabledTools.length ? await loadToolContext(client, msg.sender.id) : null;
    if (toolCtx) {
      toolCtx.chat = { conversationId, botUserId, replyToId: convType === "GROUP" ? msg.id : null, threadRootId: msg.threadRootId };
      // 来源追溯：AI Studio 侧栏话题里的卡片记为 studio，便于在「AI 协作中心」按来源筛选
      toolCtx.source = studio ? "studio" : "im";
      toolCtx.agentId = agent.id;
    }
    // Hermes 在服务端执行工具：OA 工具通过 MCP 回调（见 ./mcp），请求里不带 OpenAI tools
    const tools: AiToolSpec[] = toolCtx && !hermes ? toolSpecsFor(enabledTools, toolCtx) : [];
    const { sender } = msg;
    if (hermes && toolCtx?.chat) grant = await issueMcpGrant(client, { providerId: agent.providerId, profileId: agent.hermesProfileId, userId: sender.id, chat: toolCtx.chat });
    const newFiles = hermes ? await filesSinceLastRun(client, msg, botUserId, state.contextResetAt) : [];
    const current: AiChatMessage = { role: "user", content: [...newFiles, msg].map((m) => userLine(m, convType)).join("\n") };
    // Hermes 通过 X-Hermes-Session-Id 在服务端保存会话记录，只需发送本轮消息；OpenAI 兼容接口每次带上最近的历史
    const history = hermes ? [] : await buildHistory(client, msg, agent, convType, state.contextResetAt, [messageId, msg.id]);
    // AI Studio：消息携带的页面情境指针按提问人当前权限重新读取后注入（无权 / 不存在时静默忽略）
    const pageCtx = msg.pageContext ? await messagePageContext(client, sender.id, msg.pageContext, toolCtx) : null;
    const system = systemPrompt(agent, sender.name, tools.map((t) => t.function.name)) + (pageCtx ? pageContextPrompt(pageCtx) : "") + (grant ? mcpSessionPrompt(grant) : "");
    const messages: AiChatMessage[] = [{ role: "system", content: system }, ...history, current];
    // 会话头带 profile 维度：不同 profile 的 Hermes 记忆互不影响，同一 profile 下不同助手也各自隔离（botUserId）
    const headers = hermes ? hermesSessionHeaders(agent.hermesProfile?.name ?? "default", conversationId, botUserId, state.sessionEpoch) : undefined;

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const offerTools = tools.length > 0 && round < MAX_TOOL_ROUNDS;
      const roundStart = content;
      const res = await streamChatCompletion(cfg, {
        model,
        messages,
        tools: offerTools ? tools : undefined,
        temperature: hermes ? null : agent.temperature,
        headers,
        signal: entry.controller.signal,
        onDelta: (d) => {
          content += d;
          push();
        },
        // Hermes 在服务端执行自己的工具，只通过自定义 SSE 事件告知进度
        onToolProgress: (p) => {
          if (p.status === "completed") return;
          if (p.toolCallId) {
            if (seenToolCalls.has(p.toolCallId)) return;
            seenToolCalls.add(p.toolCallId);
          }
          const oa = oaToolFromMcpName(p.tool);
          const label = p.label ? redactMcpTokens(p.label) : null;
          const preview = label?.includes("[已隐藏]") ? null : label;
          progress.push(oa ? formatToolProgress(aiToolEmoji(oa), aiToolLabel(oa), preview) : formatToolProgress(p.emoji ?? "⚙️", p.tool, preview));
          push();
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
        const line = formatToolProgress(aiToolEmoji(call.function.name), aiToolLabel(call.function.name), toolArgPreview(call.function.arguments));
        progress.push(line);
        push();
        const outcome = await executeToolCall(call, enabledTools, toolCtx);
        if (!outcome.ok) {
          progress[progress.length - 1] = `${line}（失败）`;
          push();
        }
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
      errorText = e instanceof AiServiceError ? e.message : `AI 回复失败：${errorMessage(e)}`;
      if (!(e instanceof AiServiceError)) console.error("[ai] 生成失败", errorMessage(e));
    }
  } finally {
    if (runs.get(key) === entry) runs.delete(key);
    if (grant) await revokeMcpGrant(client, grant).catch((e) => console.error("[ai] 撤销 MCP 会话凭据失败", errorMessage(e)));
  }

  const body = visible();
  const withSuffix = (suffix: string) => [body, suffix].filter(Boolean).join("\n\n");
  let finalText: string;
  if (status === "stopped") finalText = withSuffix(STOPPED_SUFFIX);
  else if (status === "error") finalText = withSuffix(`${ERROR_PREFIX}${errorText}`);
  else finalText = body || "（模型没有返回内容）";
  finalText = await updater.final({ text: finalText, progress, pending: false });

  await publishStatus(userIds, { conversationId, botUserId, messageId, status, model, ...(errorText ? { error: errorText } : {}) });
  try {
    const row = await client.message.findUnique({ where: { id: messageId }, include: { sender: { select: userLiteSelect } } });
    if (row && finalText) {
      const dto = await toMessageDTO(client, row);
      const { flush: flushPush } = await withRealtimeBuffer(() => queueMessagePush(client, conversationId, dto, botUserId));
      await flushPush();
    }
  } catch (e) {
    console.error("[ai] 推送提醒失败", errorMessage(e));
  }
}

// ── 会话级操作（停止 / 新会话 / 切换模型） ──

type ChatAgent = AgentWithProvider;

async function requireChatAgent(client: DbClient, conversationId: string, botUserId: string, actorId: string): Promise<{ agent: ChatAgent; viewer: AiViewer }> {
  await requireMember(client, conversationId, actorId);
  await requireMember(client, conversationId, botUserId).catch(() => {
    throw new Error("该 AI Agent 不在此会话中");
  });
  const agent = (await client.aiAgent.findUnique({
    where: { botUserId },
    include: { provider: true, hermesProfile: true, botUser: { select: { id: true, name: true, active: true } } },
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

/** 工具栏「新会话」：与聊天中发送 /new 效果相同，机器人回一条「新会话已启动」 */
export async function clearAiContext(client: DbClient, conversationId: string, botUserId: string, actorId: string): Promise<{ ok: true }> {
  await requireChatAgent(client, conversationId, botUserId, actorId);
  await startNewSession(client, conversationId, botUserId);
  const text = "✨ 新会话已启动！";
  const { flush } = await withRealtimeBuffer(() =>
    client.$transaction((tx) => sendBotReplyMessage(tx, { conversationId, botUserId, text, doc: buildAiReplyDoc(text, { notice: true }) })),
  );
  await flush();
  return { ok: true };
}
/**
 * 切换本会话使用的模型：私有 Agent 仅创建者本人（即唯一可见者）可切换；
 * 共享 Agent 的可见成员只能在模型服务的模型列表内切换。传 null 恢复 Agent 默认。
 */
export async function setAiConversationModel(client: DbClient, conversationId: string, botUserId: string, actorId: string, model: string | null) {
  const { agent } = await requireChatAgent(client, conversationId, botUserId, actorId);
  if (agent.provider.kind === "HERMES") throw new Error("Hermes 的模型由 profile 决定，不能在 OA 中切换；如需其他模型请新建绑定其他 profile 的助手");
  if (agent.visibility === "PRIVATE" && agent.createdById !== actorId) throw new Error("只有 Agent 创建者可以切换模型");
  const value = model?.trim() || null;
  const models = parseStringArray(agent.provider.models);
  if (value && models.length && !models.includes(value)) throw new Error(`模型「${value}」不在该 Agent 可用的模型列表中`);
  if (value && !models.length && agent.visibility !== "PRIVATE") throw new Error("该共享 Agent 未配置可切换的模型列表");
  if (value && (await client.aiModelCapability.count({ where: { providerId: agent.providerId, model: value } }))) {
    throw new Error(`模型「${value}」是语音识别 / 嵌入 / 重排序模型，不能用于对话`);
  }
  await client.aiConversationState.upsert({
    where: { conversationId_botUserId: { conversationId, botUserId } },
    create: { conversationId, botUserId, modelOverride: value },
    update: { modelOverride: value },
  });
  const effective = effectiveModel(agent, agent.provider, value);
  // 聊天里用 /model 切换时同步其他已打开的工具栏
  const userIds = await conversationUserIds(client, conversationId);
  await publish([{ userIds, event: { type: "ai.model", conversationId, botUserId, currentModel: effective, overridden: !!value } }]);
  return { model: value, effective };
}

export type AiChatBot = {
  botUserId: string;
  agentId: string;
  name: string;
  kind: "hermes" | "ai";
  /** Hermes 由 profile 决定模型，这里始终是空列表（工具栏隐藏切换入口） */
  models: string[];
  defaultModel: string | null;
  currentModel: string | null;
  overridden: boolean;
  canSwitchModel: boolean;
  enabled: boolean;
  generating: boolean;
  /** Hermes 助手：当前用户可否修改人设（与编辑助手的权限一致） */
  canEditPersona: boolean;
  /** 人设提示词，只返回给可修改的人 */
  personaPrompt: string | null;
};

/** IM 输入框上方 AI 工具栏的数据：只包含当前用户可见的、在该会话中的 AI Agent；不含会话标识等内部状态 */
export async function getAiChatContext(client: DbClient, conversationId: string, viewerId: string): Promise<AiChatBot[]> {
  const agents = (await client.aiAgent.findMany({
    where: { botUser: { isBot: true, imMemberships: { some: { conversationId } } } },
    include: { provider: true, hermesProfile: true, botUser: { select: { id: true, name: true, active: true } } },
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
    const hermes = a.provider.kind === "HERMES";
    const models = hermes ? [] : parseStringArray(a.provider.models);
    const defaultModel = effectiveModel(a, a.provider, null);
    // 人设与「编辑助手」同权限；存量违规助手（普通成员仍绑定系统级服务）需先换绑，聊天页不提供修改入口
    const editPersona = hermes && canManageAgent(a, viewer) && !needsProviderSwitch(a, a.provider, viewer);
    return {
      botUserId: a.botUserId,
      agentId: a.id,
      name: a.botUser.name,
      kind: hermes ? "hermes" : "ai",
      models: hermes ? [] : models.length ? models : defaultModel ? [defaultModel] : [],
      defaultModel,
      currentModel: effectiveModel(a, a.provider, st?.modelOverride ?? null),
      overridden: !hermes && !!st?.modelOverride,
      // Hermes 的模型由 profile 决定：始终不显示模型切换入口
      canSwitchModel: !hermes && (a.visibility === "PRIVATE" ? a.createdById === viewerId : models.length > 1),
      enabled: a.enabled && a.provider.enabled && a.botUser.active,
      generating: active.has(a.botUserId),
      canEditPersona: editPersona,
      personaPrompt: editPersona ? a.personaPrompt : null,
    };
  });
}
