/**
 * Orca Phase 2 跨端会话续聊、会话一键转开发任务、Bot Needs-You 拍板与项目群 @OrcaBot 独立话题桥接（不依赖 next/*）。
 *
 * 安全红线：
 * 1. /orca 会话直接发消息续聊（session.send_message）与 Bot Item 跨端拍板（bot_item.reply）：
 *    严格仅限 orca:admin！普通项目成员对共享会话仅只读查阅，绝不可反向操控管理员开发机环境；
 * 2. 会话一键转开发任务：严格复用 getSessionDetail ACL 校验（非管理员无法触碰未共享私人会话）+ 目标项目编辑权；
 * 3. 项目关联群 @OrcaBot 对话：仅当 plugin:orca 开启且管理员对该项目 Bot 显式开启 allowProjectIm = true 时生效，
 *    按 conversationId + threadRootId + orcaBotId 1:1 映射独立 Orca 会话（绝不污染 Bot Home 主会话）。
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { conversationUserIds } from "@/lib/im/queries";
import { sendBotReplyMessage } from "@/lib/im/service";
import { queueTaskChanged } from "@/lib/im/task-cards";
import {
  activateOutboundBotStatus,
  buildBotStatusUpsertEvent,
  clearBotWorkingStatusInBuffer,
  upsertBotWorkingStatus,
} from "@/lib/im/webhook-bot-status";
import { canEditProjectTasks } from "@/lib/pms/access";
import { getTaskHref } from "@/lib/pms/links";
import * as pmsService from "@/lib/pms/service";
import { taskCode } from "@/lib/pms/task-project";
import { hasRealtimeBuffer, queueEvent } from "@/lib/realtime/buffer";
import { publish } from "@/lib/realtime/publish";
import { audit } from "@/lib/services/notify";
import {
  enqueueOrcaCommand,
  resolveCommandTarget,
  upsertIncrementalSession,
  type IncrementalSessionPayload,
} from "./commands";
import {
  assertOrcaAdmin,
  assertOrcaPluginEnabled,
  hasOrcaDispatch,
  hasOrcaView,
  hasPmsView,
  isOrcaPluginEnabled,
  isPmsAppEnabled,
  OrcaPluginError,
  recordOrcaDeniedAudit,
  type OrcaActor,
} from "./guard";
import { assertSafeGitBranchName, sanitizeOrcaOptional, sanitizeOrcaText } from "./redact";
import { getSessionDetail } from "./service";
import { dispatchTaskToOrca } from "./task-loop";
import {
  normalizeBotRoleTag,
  ORCA_EXECUTION_MODES,
  safeJsonObject,
  type OrcaBoundProjectQuickOption,
} from "./types";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { applyBotItemSnapshot, botItemSnapshotSchema, mergeBotActiveItem } from "./v3/bot-item-store";
import { itemStatusKey } from "./v3/view-helpers";
import { syncBotLedRuns } from "./v3/bot-led";

async function publishSessionUpdated(client: DbClient, sessionId: string, state: string, sharedProjectId: string | null) {
  try {
    const userIds = new Set<string>();
    // 通知管理员与（若已共享）该项目成员
    const admins = await client.user.findMany({
      where: { active: true, isBot: false },
      select: { id: true, role: { select: { permissions: true } }, userRoles: { select: { role: { select: { permissions: true } } } } },
    });
    for (const u of admins) {
      const perms = [u.role.permissions, ...u.userRoles.map((r) => r.role.permissions)].join(" ");
      if (perms.includes('"admin"') || perms.includes('"orca:admin"')) userIds.add(u.id);
    }
    if (sharedProjectId) {
      const members = await client.projectMember.findMany({ where: { projectId: sharedProjectId }, select: { userId: true } });
      for (const m of members) userIds.add(m.userId);
    }
    if (!userIds.size) return;
    const event = { type: "orca.session.updated", sessionId, state, at: new Date().toISOString() };
    if (hasRealtimeBuffer()) queueEvent([...userIds], event);
    else await publish([{ userIds: [...userIds], event }]);
  } catch {
    // ignore realtime failure
  }
}

// ── 1. 跨端原上下文续聊（严格仅限 orca:admin） ──

const sendSessionMessageSchema = z.object({
  message: z.string().trim().min(1, "请输入要发送的消息内容").max(12_000, "消息内容不能超过 12000 字"),
});

export async function sendOrcaSessionMessage(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  rawInput: z.input<typeof sendSessionMessageSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; sessionId: string; state: string }> {
  await assertOrcaPluginEnabled(client);
  // 铁律：所有未共享私人会话、Home 会话及已共享会话的直接续聊，均严格仅限 orca:admin
  await assertOrcaAdmin(client, user, `session_reply:${sessionId}`);

  const parsed = sendSessionMessageSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "消息格式不正确");
  }

  const session = await client.orcaSession.findUnique({
    where: { id: sessionId },
    include: {
      host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } },
      bot: { select: { id: true, orcaBotId: true, name: true } },
    },
  });
  if (!session) throw new OrcaPluginError(404, "not_found", "会话不存在");
  if (session.state === "closed") {
    throw new OrcaPluginError(409, "session_closed", "该会话已关闭，无法继续发送消息");
  }

  const cleanMessage = sanitizeOrcaText(parsed.data.message);
  const now = new Date();

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: session.host.nodeId,
    targetInstanceId: (await resolveCommandTarget(client, { sessionId: session.id })).instanceId,
    hostId: session.host.id,
    projectId: session.sharedProjectId,
    sessionId: session.id,
    commandType: "session.send_message",
    payload: {
      mode: "session_reply",
      sessionId: session.id,
      orcaSessionId: session.orcaSessionId,
      sessionKind: session.sessionKind,
      orcaBotId: session.bot?.orcaBotId ?? null,
      botName: session.bot?.name ?? null,
      messageText: cleanMessage,
      senderName: user.name ?? "管理员",
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await client.orcaSession.update({
    where: { id: session.id },
    data: {
      state: "working",
      lastAsked: cleanMessage.slice(0, 2000),
      lastActivityAt: now,
    },
  });

  await audit(client, {
    entityType: "orca_session",
    entityId: session.id,
    action: "send_message",
    detail: `在 Orca 会话「${session.title.slice(0, 60)}」发送跨端续聊指令`,
    userId: user.id,
  });

  await publishSessionUpdated(client, session.id, "working", session.sharedProjectId);
  return { commandId: cmd.id, sessionId: session.id, state: "working" };
}

// ── 2. Bot `Needs you` 待拍板项跨端回复（严格仅限 orca:admin） ──

const replyBotItemSchema = z.object({
  botId: z.string().min(1, "缺少 Bot ID"),
  itemNumber: z.number().int().positive("缺少有效的 Item 编号"),
  itemUid: z.string().max(120).optional(),
  decisionLabel: z.string().trim().max(300).optional(),
  comment: z.string().trim().max(4000).optional(),
  // 乐观并发锁：携带阅读时的 item version，过期则 409 拒绝
  version: z.number().int().min(0).optional(),
});

export async function replyOrcaBotItem(
  client: DbClient,
  user: OrcaActor,
  rawInput: z.input<typeof replyBotItemSchema>,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string; itemNumber: number }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, `reply_bot_item:${rawInput.botId}:${rawInput.itemNumber}`);

  const parsed = replyBotItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "拍板参数不正确");
  }
  const v = parsed.data;
  if (!v.decisionLabel && !v.comment) {
    throw new OrcaPluginError(400, "invalid_payload", "请至少选择一个决策选项或填写回复内容");
  }

  const bot = await client.orcaBot.findUnique({
    where: { id: v.botId },
    include: { host: { select: { id: true, nodeId: true, orcaHostId: true, name: true, kind: true } } },
  });
  if (!bot) throw new OrcaPluginError(404, "not_found", "Orca 专职 Bot 不存在");

  const item = await client.orcaBotItem.findFirst({
    where: { botId: bot.id, OR: [{ number: v.itemNumber }, ...(v.itemUid ? [{ uid: v.itemUid }] : [])] },
    select: { uid: true, version: true, status: true },
  });
  // 乐观锁：版本不匹配说明工作项已被更新（同步或其他管理员已拍板）
  if (v.version !== undefined && item && item.version !== v.version) {
    throw new OrcaPluginError(409, "version_conflict", "该事项已更新，请刷新后重试");
  }

  const finalComment = sanitizeOrcaText(
    [v.decisionLabel ? `选择方案：${v.decisionLabel}` : "", v.comment || ""].filter(Boolean).join("\n\n"),
  );

  const cmd = await enqueueOrcaCommand(client, {
    nodeId: bot.host.nodeId,
    targetInstanceId: (await resolveCommandTarget(client, { botId: bot.id })).instanceId,
    hostId: bot.host.id,
    commandType: "bot_item.reply",
    payload: {
      botId: bot.id,
      orcaBotId: bot.orcaBotId,
      botName: bot.name,
      itemNumber: v.itemNumber,
      itemUid: v.itemUid ?? null,
      botItemUid: v.itemUid ?? item?.uid ?? null,
      expectedVersion: item?.version ?? v.version ?? null,
      decisionLabel: v.decisionLabel ? sanitizeOrcaText(v.decisionLabel) : null,
      comment: finalComment,
      // body 与 comment 同文：旧桥只读 body/text/message/decision，绝不能让决策正文在任何桥版本上被静默丢弃
      body: finalComment,
      // 待拍板（needs-you）事项被答复后恢复推进
      ...(item && itemStatusKey(item.status) === "needs_you" ? { status: "in-progress" } : {}),
      repliedByName: user.name ?? "管理员",
    },
    requestedById: user.id,
    wakeFetch: opts.wakeFetch,
  });

  await audit(client, {
    entityType: "orca_bot",
    entityId: bot.id,
    action: "reply_item",
    detail: `跨端回复 Bot「${bot.name}」待拍板项 #${v.itemNumber}${v.decisionLabel ? `（${v.decisionLabel.slice(0, 60)}）` : ""}`,
    userId: user.id,
  });

  return { commandId: cmd.id, botId: bot.id, itemNumber: v.itemNumber };
}

// ── 3. 会话一键转为 OA 开发任务（并双向关联 sourceSessionId） ──

const convertSessionToTaskSchema = z.object({
  projectId: z.string().min(1, "请选择目标已绑定开发项目"),
  title: z.string().trim().min(1, "请填写任务标题").max(200, "标题不能超过 200 字"),
  description: z.string().trim().max(50_000).nullish(),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional().default("MEDIUM"),
  targetRepoId: z.string().min(1).optional(),
  assignedBotId: z.string().min(1).optional(),
  baseBranch: z.string().trim().max(120).optional(),
  executionMode: z.enum(ORCA_EXECUTION_MODES).optional().default("PLAN_FIRST"),
  acceptanceNotes: z.string().trim().max(4000).nullish(),
  autoDispatch: z.boolean().optional().default(true),
});

export type ConvertSessionToTaskInput = z.input<typeof convertSessionToTaskSchema>;

export async function convertSessionToTask(
  client: DbClient,
  user: OrcaActor,
  sessionId: string,
  rawInput: ConvertSessionToTaskInput,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ taskId: string; code: string; href: string; projectId: string; runId: string | null; commandId: string | null }> {
  await assertOrcaPluginEnabled(client);
  if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) {
    throw new OrcaPluginError(403, "pms_disabled", "需要 PMS 访问权限且 PMS 应用处于启用状态");
  }

  // 严格复用会话详情 ACL（非管理员严禁转换未共享的私人会话）
  const detail = await getSessionDetail(client, user, sessionId, { limit: 30, offset: 0 });

  const parsed = convertSessionToTaskSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "转任务参数不正确");
  }
  const v = parsed.data;

  if (!(await canEditProjectTasks(user, v.projectId, client))) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_session",
      sessionId,
      `越权拦截：无权在项目 ${v.projectId} 中创建任务（会话转任务）`,
    );
    throw new OrcaPluginError(403, "forbidden", "你没有在目标项目中创建任务的权限");
  }

  if (v.baseBranch?.trim()) {
    try {
      assertSafeGitBranchName(v.baseBranch.trim(), "基线分支");
    } catch (e) {
      throw new OrcaPluginError(400, "invalid_branch", e instanceof Error ? e.message : "基线分支名不合法");
    }
  }

  const project = await client.project.findUnique({
    where: { id: v.projectId },
    select: { id: true, code: true, name: true },
  });
  if (!project) throw new OrcaPluginError(404, "not_found", "目标 OA 项目不存在");

  // 构造带会话上下文摘要的任务描述
  const recentSummary = detail.entries
    .filter((e) => e.kind === "message")
    .slice(-4)
    .map((e) => `- **${e.role === "user" ? "开发者" : (detail.botName ?? "Orca")}**：${e.content.slice(0, 360)}`)
    .join("\n");
  const defaultDesc = [
    `> 来源 Orca 会话：**${detail.title}**（主机：${detail.hostName}${detail.botName ? ` · Bot：${detail.botName}` : ""}）`,
    ...(recentSummary ? ["", "### 会话提纲摘要", recentSummary] : []),
  ].join("\n");
  const finalDescription = v.description?.trim() || defaultDesc;

  const actor: pmsService.ServiceActor = {
    ...user,
    name: user.name ?? "成员",
  };
  const task = await pmsService.createTask(client, actor, v.projectId, {
    title: v.title,
    description: finalDescription,
    priority: v.priority,
    status: "TODO",
  });

  // 如果项目已绑定 Orca 且用户具备派单权限并指定了 Bot/仓库，建立 TaskOrcaRun 并可选立即派发
  let runId: string | null = null;
  let commandId: string | null = null;
  const bindingCount = await client.projectOrcaBinding.count({ where: { projectId: v.projectId } });
  const botCount = await client.projectOrcaBot.count({ where: { projectId: v.projectId } });

  if (bindingCount > 0 && botCount > 0 && hasOrcaDispatch(user)) {
    const dispatched = await dispatchTaskToOrca(
      client,
      user,
      {
        taskId: task.id,
        targetRepoId: v.targetRepoId,
        assignedBotId: v.assignedBotId,
        baseBranch: v.baseBranch,
        executionMode: v.executionMode,
        acceptanceNotes: v.acceptanceNotes,
        sourceSessionId: sessionId,
        startNow: v.autoDispatch,
      },
      opts,
    );
    runId = dispatched.runId;
    commandId = dispatched.commandId;
  }

  await audit(client, {
    entityType: "orca_session",
    entityId: sessionId,
    action: "convert_to_task",
    detail: `将 Orca 会话「${detail.title.slice(0, 60)}」转为项目「${project.name}」任务 ${taskCode({ no: task.no, project })}`,
    userId: user.id,
  });

  await queueTaskChanged(client, [task.id]);

  return {
    taskId: task.id,
    code: taskCode({ no: task.no, project }),
    href: getTaskHref({ id: task.id, projectId: project.id }),
    projectId: project.id,
    runId,
    commandId,
  };
}

/** 列出当前用户有权建任务的已绑定 Orca 项目（供 SessionReader「转为 OA 开发任务」弹窗使用） */
export async function listConvertibleBoundProjectsForUser(
  client: DbClient,
  user: OrcaActor,
): Promise<OrcaBoundProjectQuickOption[]> {
  if (!(await isOrcaPluginEnabled(client)) || !hasOrcaView(user) || !hasPmsView(user) || !(await isPmsAppEnabled(client))) {
    return [];
  }
  const scope = await projectScopeWhere(client, user);
  const projects = await client.project.findMany({
    where: { AND: [scope, { orcaBindings: { some: {} } }] },
    orderBy: [{ updatedAt: "desc" }],
    select: {
      id: true,
      code: true,
      name: true,
      orcaBindings: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          targetBranch: true,
          repo: { select: { id: true, displayName: true, defaultBranch: true, currentBranch: true } },
        },
      },
      orcaBots: {
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        select: {
          isPrimary: true,
          bot: { select: { id: true, name: true, roleTag: true } },
        },
      },
    },
  });

  const out: OrcaBoundProjectQuickOption[] = [];
  for (const p of projects) {
    if (!(await canEditProjectTasks(user, p.id, client))) continue;
    out.push({
      projectId: p.id,
      code: p.code,
      name: p.name,
      repos: p.orcaBindings.map((b) => ({
        id: b.repo.id,
        displayName: b.repo.displayName,
        targetBranch: b.targetBranch || b.repo.defaultBranch || b.repo.currentBranch || "main",
        isPrimary: b.isPrimary,
      })),
      bots: p.orcaBots.map((pb) => ({
        id: pb.bot.id,
        name: pb.bot.name,
        roleTag: normalizeBotRoleTag(pb.bot.roleTag),
        isPrimary: pb.isPrimary,
      })),
    });
  }
  return out;
}

// ── 4. 项目关联群 @OrcaBot 独立话题桥接（含 #74 实时思考气泡） ──

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentionsBotName(text: string, botName: string): boolean {
  const clean = botName.trim();
  if (!clean) return false;
  const variants = [clean, `Orca · ${clean}`, `Orca·${clean}`];
  return variants.some((v) => new RegExp(`@${escapeRegExp(v)}(?=$|[\\s,，。.:：!?！？])`, "i").test(text));
}

function parseMentionsArray(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 新 IM 消息落库后异步调用：若插件已启用、会话为已绑定 Orca 的项目业务群（bizType = "project"），
 * 且消息 @了已开启 allowProjectIm 的项目专职 Bot（或在已绑定的该 Bot 话题中续聊），
 * 自动激活 #74 实时思考气泡并入队 session.send_message（独立 Orca 会话，绝不污染 Home 主会话）。
 */
export async function dispatchProjectGroupOrcaMentions(
  client: DbClient,
  messageId: string,
  opts: { wakeFetch?: typeof fetch } = {},
): Promise<{ commandId: string; botId: string; threadRootId: string }[]> {
  try {
    if (!(await isOrcaPluginEnabled(client))) return [];

    const msg = await client.message.findUnique({
      where: { id: messageId },
      include: {
        sender: { select: { id: true, name: true, isBot: true } },
        conversation: { select: { id: true, type: true, name: true, bizType: true, bizId: true } },
      },
    });
    if (!msg || !msg.senderId || !msg.sender || msg.sender.isBot) return [];
    if (msg.type !== "TEXT" || msg.recalledAt) return [];
    const conv = msg.conversation;
    if (conv.type !== "GROUP" || conv.bizType !== "project" || !conv.bizId) return [];

    const projectId = conv.bizId;
    const projectBots = await client.projectOrcaBot.findMany({
      where: {
        projectId,
        allowProjectIm: true,
        bot: { paused: false, host: { node: { enabled: true } } },
      },
      include: {
        bot: {
          include: {
            host: { select: { id: true, nodeId: true, orcaHostId: true } },
            virtualUser: { select: { userId: true } },
          },
        },
      },
    });
    if (!projectBots.length) return [];

    const threadRootId = msg.threadRootId ?? msg.id;
    const existingBindings = msg.threadRootId
      ? await client.orcaImThreadBinding.findMany({
          where: { conversationId: conv.id, threadRootId: msg.threadRootId },
        })
      : [];
    const existingByBotId = new Map(existingBindings.map((b) => [b.orcaBotId, b]));
    const mentions = new Set(parseMentionsArray(msg.mentions));

    const matched = projectBots.filter((pb) => {
      if (pb.bot.virtualUser?.userId && mentions.has(pb.bot.virtualUser.userId)) return true;
      if (mentionsBotName(msg.text, pb.bot.name)) return true;
      if (msg.threadRootId && existingByBotId.has(pb.bot.id)) return true;
      return false;
    });
    if (!matched.length) return [];

    const memberIds = await conversationUserIds(client, conv.id);
    const out: { commandId: string; botId: string; threadRootId: string }[] = [];

    for (const pb of matched) {
      const bot = pb.bot;
      const vu = await ensureOrcaBotVirtualUser(client, bot);

      // 确保虚拟执行者静默存在于本项目群成员表中，便于回复落库
      await client.conversationMember.upsert({
        where: { conversationId_userId: { conversationId: conv.id, userId: vu.userId } },
        create: { conversationId: conv.id, userId: vu.userId, role: "MEMBER", hidden: true },
        update: {},
      });

      const binding = await client.orcaImThreadBinding.upsert({
        where: {
          conversationId_threadRootId_orcaBotId: {
            conversationId: conv.id,
            threadRootId,
            orcaBotId: bot.id,
          },
        },
        create: {
          conversationId: conv.id,
          threadRootId,
          projectId,
          orcaBotId: bot.id,
          createdById: msg.senderId,
        },
        update: {},
      });

      const recipients = memberIds.filter((id) => id !== vu.userId);
      const runToken = randomUUID();
      await activateOutboundBotStatus({
        conversationId: conv.id,
        threadRootId,
        botUserId: vu.userId,
        botName: vu.name,
        botAvatar: vu.avatarColor,
        triggerMessageId: msg.id,
        runToken,
        recipientUserIds: recipients,
      });

      const cmd = await enqueueOrcaCommand(client, {
        nodeId: bot.host.nodeId,
        targetInstanceId: (await resolveCommandTarget(client, { botId: bot.id })).instanceId,
        hostId: bot.host.id,
        projectId,
        sessionId: binding.sessionId,
        commandType: "session.send_message",
        payload: {
          mode: "im_thread",
          threadBindingId: binding.id,
          conversationId: conv.id,
          threadRootId,
          triggerMessageId: msg.id,
          projectId,
          botId: bot.id,
          orcaBotId: bot.orcaBotId,
          botName: bot.name,
          botUserId: vu.userId,
          botAvatar: vu.avatarColor,
          orcaSessionId: binding.orcaSessionId,
          subject: `[项目群话题] ${conv.name ?? "项目群"} · ${msg.text.slice(0, 48)}`,
          messageText: sanitizeOrcaText(msg.text),
          senderName: msg.sender.name,
        },
        requestedById: msg.senderId,
        wakeFetch: opts.wakeFetch,
      });

      out.push({ commandId: cmd.id, botId: bot.id, threadRootId });
    }

    return out;
  } catch (e) {
    console.error("[orca] 项目群 @OrcaBot 派发失败", e);
    return [];
  }
}

// ── 5. Bridge 会话/Item 指令进度、完成与失败回写 ──

export async function handleSessionOrItemCommandProgress(
  client: DbClient,
  cmd: {
    id: string;
    commandType: string;
    sessionId: string | null;
    payloadJson: string;
    host: { id: string; hostKey: string } | null;
  },
  input: {
    statusText?: string | null;
    session?: IncrementalSessionPayload | null;
  },
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};
  if (input.session && cmd.host) {
    const upserted = await upsertIncrementalSession(client, cmd.host, {
      ...input.session,
      ...(payload.mode === "im_thread" && typeof payload.projectId === "string" ? { sharedProjectId: payload.projectId } : {}),
    });
    const shared = payload.mode === "im_thread" && typeof payload.projectId === "string" ? payload.projectId : null;
    await publishSessionUpdated(client, upserted.id, input.session.state ?? "working", shared);
  }

  // 若为项目群 @OrcaBot 话题，刷新 #74 思考气泡阶段文案
  if (
    cmd.commandType === "session.send_message" &&
    payload.mode === "im_thread" &&
    typeof payload.conversationId === "string" &&
    typeof payload.botUserId === "string"
  ) {
    const status = upsertBotWorkingStatus({
      conversationId: payload.conversationId,
      threadRootId: typeof payload.threadRootId === "string" ? payload.threadRootId : null,
      botUserId: payload.botUserId,
      botName: typeof payload.botName === "string" ? `Orca · ${payload.botName}` : "Orca 助手",
      botAvatar: typeof payload.botAvatar === "string" ? payload.botAvatar : "#1E293B",
      state: "working",
      statusText: sanitizeOrcaOptional(input.statusText ?? null) ?? "Orca 正在思考并检索仓库上下文…",
    });
    const memberIds = await conversationUserIds(client, payload.conversationId);
    const recipients = memberIds.filter((id) => id !== payload.botUserId);
    if (recipients.length) {
      await publish([{ userIds: recipients, event: buildBotStatusUpsertEvent(status) }]);
    }
  }
}

export async function handleSessionOrItemCommandComplete(
  client: DbClient,
  cmd: {
    id: string;
    commandType: string;
    sessionId: string | null;
    payloadJson: string;
    host: { id: string; hostKey: string } | null;
  },
  rawResult: Record<string, unknown>,
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};

  // 1) Bot Item 拍板完成：更新 activeItemsJson 快照
  if (cmd.commandType === "bot_item.reply") {
    const botId = typeof payload.botId === "string" ? payload.botId : null;
    // 桥端执行成功后回传的最新工作项快照：立即刷新 native OrcaBotItem 与 Bot 活跃列表，不必等下一轮同步
    const snapshot = botItemSnapshotSchema.safeParse(rawResult.item);
    if (botId && snapshot.success) {
      const botRow = await client.orcaBot.findUnique({ where: { id: botId }, select: { id: true, instanceId: true } });
      if (botRow) {
        await applyBotItemSnapshot(client, botRow.id, botRow.instanceId, snapshot.data);
        if (!Array.isArray(rawResult.activeItems)) await mergeBotActiveItem(client, botRow.id, snapshot.data);
        // BOT_LED 任务的工作项状态变化立即映射回 OA 任务研发运行
        if (typeof payload.runId === "string") await syncBotLedRuns(client);
      }
    }
    if (botId && Array.isArray(rawResult.activeItems)) {
      const sanitizedItems = rawResult.activeItems.slice(0, 100).map((it: unknown) => {
        const o = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
        return {
          uid: typeof o.uid === "string" ? o.uid : "",
          number: typeof o.number === "number" ? o.number : null,
          title: sanitizeOrcaText(typeof o.title === "string" ? o.title : "未命名事项"),
          status: typeof o.status === "string" ? o.status : "in_progress",
          gist: sanitizeOrcaOptional(typeof o.gist === "string" ? o.gist : null),
          questionText: sanitizeOrcaOptional(typeof o.questionText === "string" ? o.questionText : null),
          decisions: Array.isArray(o.decisions)
            ? o.decisions.slice(0, 12).map((d: unknown) => {
                const dd = (d && typeof d === "object" ? d : {}) as Record<string, unknown>;
                return {
                  label: sanitizeOrcaText(typeof dd.label === "string" ? dd.label : ""),
                  description: sanitizeOrcaOptional(typeof dd.description === "string" ? dd.description : null),
                  recommended: dd.recommended === true,
                };
              })
            : [],
          updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : new Date().toISOString(),
        };
      });
      await client.orcaBot.update({
        where: { id: botId },
        data: { activeItemsJson: JSON.stringify(sanitizedItems), lastSyncedAt: new Date() },
      });
    }
    return;
  }

  // 2) 会话续聊 / 项目群独立话题完成
  if (cmd.commandType === "session.send_message") {
    const replyText = sanitizeOrcaText(
      typeof rawResult.replyText === "string" ? rawResult.replyText : typeof rawResult.lastSaid === "string" ? rawResult.lastSaid : "",
    ).trim();

    let syncedSessionId = cmd.sessionId;
    const rawSession = rawResult.session as IncrementalSessionPayload | null | undefined;
    const returnedOrcaSessionId =
      typeof rawResult.orcaSessionId === "string"
        ? rawResult.orcaSessionId
        : typeof rawSession?.orcaSessionId === "string"
          ? rawSession.orcaSessionId
          : typeof payload.orcaSessionId === "string"
            ? payload.orcaSessionId
            : null;

    if (rawSession && typeof rawSession === "object" && typeof rawSession.orcaSessionId === "string" && cmd.host) {
      const upserted = await upsertIncrementalSession(client, cmd.host, {
        ...rawSession,
        state: rawSession.state ?? "waiting",
        lastSaid: replyText || rawSession.lastSaid,
        ...(payload.mode === "im_thread" && typeof payload.projectId === "string" ? { sharedProjectId: payload.projectId } : {}),
      });
      syncedSessionId = upserted.id;
    } else if (syncedSessionId) {
      // 无完整 entries 时至少把新增回复轮次追加到库中并切回 waiting
      const existing = await client.orcaSession.findUnique({ where: { id: syncedSessionId }, select: { id: true, sharedProjectId: true } });
      if (existing) {
        const lastEntry = await client.orcaSessionEntry.findFirst({
          where: { sessionId: syncedSessionId },
          orderBy: { seq: "desc" },
          select: { seq: true },
        });
        let nextSeq = (lastEntry?.seq ?? -1) + 1;
        const userText = typeof payload.messageText === "string" ? sanitizeOrcaText(payload.messageText) : "";
        if (userText) {
          await client.orcaSessionEntry.create({
            data: {
              sessionId: syncedSessionId,
              seq: nextSeq++,
              fingerprint: `cmd_${cmd.id}_u`,
              kind: "message",
              role: "user",
              content: userText,
              occurredAt: new Date(),
            },
          });
        }
        if (replyText) {
          await client.orcaSessionEntry.create({
            data: {
              sessionId: syncedSessionId,
              seq: nextSeq++,
              fingerprint: `cmd_${cmd.id}_a`,
              kind: "message",
              role: "assistant",
              content: replyText,
              occurredAt: new Date(),
            },
          });
        }
        const msgCount = await client.orcaSessionEntry.count({ where: { sessionId: syncedSessionId, kind: "message" } });
        await client.orcaSession.update({
          where: { id: syncedSessionId },
          data: {
            state: "waiting",
            messageCount: msgCount,
            ...(replyText ? { lastSaid: replyText.slice(0, 2000) } : {}),
            lastActivityAt: new Date(),
          },
        });
      }
    }

    // 若是项目群 @OrcaBot 话题：更新绑定、清除 #74 思考气泡并将回复写入群话题
    if (
      payload.mode === "im_thread" &&
      typeof payload.conversationId === "string" &&
      typeof payload.botUserId === "string"
    ) {
      const threadBindingId = typeof payload.threadBindingId === "string" ? payload.threadBindingId : null;
      if (threadBindingId && (returnedOrcaSessionId || syncedSessionId)) {
        await client.orcaImThreadBinding.update({
          where: { id: threadBindingId },
          data: {
            ...(returnedOrcaSessionId ? { orcaSessionId: returnedOrcaSessionId } : {}),
            ...(syncedSessionId ? { sessionId: syncedSessionId } : {}),
          },
        });
      }
      const conversationId = payload.conversationId;
      const threadRootId = typeof payload.threadRootId === "string" ? payload.threadRootId : null;
      const botUserId = payload.botUserId;
      const memberIds = await conversationUserIds(client, conversationId);
      const recipients = memberIds.filter((id) => id !== botUserId);

      clearBotWorkingStatusInBuffer({
        conversationId,
        threadRootId,
        botUserId,
        recipientUserIds: recipients,
        alwaysBroadcast: true,
      });
      if (replyText) {
        await sendBotReplyMessage(client, {
          conversationId,
          botUserId,
          text: replyText.slice(0, 4900),
          threadRootId,
          replyToId: typeof payload.triggerMessageId === "string" ? payload.triggerMessageId : null,
          clientMsgId: `orca-im-${cmd.id}`,
        });
      }
    }

    if (syncedSessionId) {
      const s = await client.orcaSession.findUnique({ where: { id: syncedSessionId }, select: { sharedProjectId: true, state: true } });
      await publishSessionUpdated(client, syncedSessionId, s?.state ?? "waiting", s?.sharedProjectId ?? null);
    }
  }
}

export async function handleSessionOrItemCommandFail(
  client: DbClient,
  cmd: { id: string; commandType: string; sessionId: string | null; payloadJson: string },
  errorMessage: string,
) {
  const payload = safeJsonObject(cmd.payloadJson) ?? {};
  if (cmd.sessionId) {
    const s = await client.orcaSession.findUnique({ where: { id: cmd.sessionId }, select: { id: true, sharedProjectId: true } });
    if (s) {
      await client.orcaSession.update({ where: { id: s.id }, data: { state: "waiting" } });
      await publishSessionUpdated(client, s.id, "waiting", s.sharedProjectId);
    }
  }
  if (
    cmd.commandType === "session.send_message" &&
    payload.mode === "im_thread" &&
    typeof payload.conversationId === "string" &&
    typeof payload.botUserId === "string"
  ) {
    const memberIds = await conversationUserIds(client, payload.conversationId);
    const recipients = memberIds.filter((id) => id !== payload.botUserId);
    clearBotWorkingStatusInBuffer({
      conversationId: payload.conversationId,
      threadRootId: typeof payload.threadRootId === "string" ? payload.threadRootId : null,
      botUserId: payload.botUserId,
      recipientUserIds: recipients,
      alwaysBroadcast: true,
    });
    // 在日志中保留脱敏错误，不向群聊刷屏
    void sanitizeOrcaText(errorMessage);
  }
}
