/**
 * IM 对话与统一任务的桥接（不依赖 next/*）：消息 / 会话一键转任务、会话内交互式任务卡片、
 * 卡片快捷改状态后的实时扇出（ref.changed / base.changed），以及任务来源对话的按查看者解析。
 * 任务卡片消息只存 { template: "task", ref }，标题、状态等由接收端按查看者权限实时解析，私密独立任务的标题不进消息。
 * Server Action（src/app/(app)/messages/task-actions.ts）、PMS 页面 Action 与测试共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { splitDocLinks } from "@/lib/base/core/doc-link";
import { getDocAccess } from "@/lib/docs/access";
import { hasPermission } from "@/lib/permissions";
import { PERSONAL_TODO_CODE_PREFIX } from "@/lib/pms/personal";
import * as pms from "@/lib/pms/service";
import { canViewTask, taskAudienceIds, taskVisibleWhere } from "@/lib/pms/task-access";
import { attachDocsToTask, attachImFilesToTask } from "@/lib/pms/task-attachments";
import type { ImFileAttachInput } from "@/lib/pms/task-attachment-types";
import { PMS_TASK_TABLE, taskCode } from "@/lib/pms/task-project";
import { isOrcaDirectAllowed } from "@/lib/orca/im-dm";
import { validateTaskAssigneeWithOrca } from "@/lib/orca/virtual-user";
import { queueEvent, type PublishItem } from "@/lib/realtime/buffer";
import { BASE_CHANGED_EVENT, REF_CHANGED_EVENT, type BaseChangedEvent, type RefChangedEvent } from "@/lib/realtime/events";
import { BOTS, type BotKey } from "./bots";
import { appendMessage, assertBotUsable, requireMember } from "./service";
import type { Card, MessageDTO, TaskRefPriority, TaskRefStatus, TaskSourceInfo } from "./types";

export type TaskCardActor = pms.ServiceActor;

/** 任务卡片消息的纯文本（会话列表预览、推送、搜索）：不含任务标题 */
export const TASK_CARD_TEXT = "[任务]";
const TASK_STATUSES: readonly TaskRefStatus[] = ["TODO", "IN_PROGRESS", "REVIEW", "DONE"];
const PRIORITIES: readonly TaskRefPriority[] = ["LOW", "MEDIUM", "HIGH", "URGENT"];
const CONVERTIBLE_TYPES = new Set(["TEXT", "IMAGE", "FILE"]);

/** 任务永久链接 */
export const taskHref = (taskId: string) => `/pms/tasks/${taskId}`;

/** 来源消息的定位链接：/messages/<会话>?seq=<序号>，话题消息再带 &thread=<根消息> */
export function sourceMessageHref(input: { conversationId: string; seq?: number | null; threadRootId?: string | null }): string {
  const params = new URLSearchParams();
  if (input.seq != null && input.seq > 0) params.set("seq", String(input.seq));
  if (input.threadRootId) params.set("thread", input.threadRootId);
  const qs = params.toString();
  return `/messages/${input.conversationId}${qs ? `?${qs}` : ""}`;
}

/** 卡片消息内容：只带引用，不带任何任务内容 */
export function taskCardContent(taskId: string): Card {
  return { template: "task", title: "任务", ref: { type: "task", id: taskId } };
}

type ConvRow = { id: string; type: string; studio: boolean };

/** 能放任务卡片 / 能转任务的会话：单聊与群聊（AI Studio 侧栏会话、系统通知会话除外），且操作者是成员 */
async function requireTaskConversation(client: DbClient, conversationId: string, userId: string): Promise<ConvRow> {
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { id: true, type: true, studio: true } });
  if (!conv) throw new Error("会话不存在");
  await requireMember(client, conversationId, userId);
  if (conv.type === "BOT" || conv.studio) throw new Error("该会话不支持转为任务");
  return conv;
}

/** 话题根消息：必须属于该会话、本身不是话题回复、没有撤回 */
async function requireThreadRoot(client: DbClient, conversationId: string, threadRootId: string) {
  const root = await client.message.findUnique({ where: { id: threadRootId }, select: { conversationId: true, threadRootId: true, type: true, recalledAt: true } });
  if (!root || root.conversationId !== conversationId || root.threadRootId || root.type === "SYSTEM" || root.recalledAt) throw new Error("话题不存在");
}

/** 单聊对端是机器人且当前不可用（停用 / 已不对本人开放）时不发卡片 */
async function cardAllowed(client: DbClient, conv: ConvRow, userId: string): Promise<boolean> {
  if (conv.type !== "DIRECT") return true;
  const peers = await client.conversationMember.findMany({ where: { conversationId: conv.id, userId: { not: userId }, user: { isBot: true } }, select: { userId: true } });
  for (const p of peers) {
    try {
      await assertBotUsable(client, userId, p.userId);
    } catch {
      return false;
    }
  }
  return true;
}

async function appendTaskCard(client: DbClient, actor: TaskCardActor, input: { conversationId: string; taskId: string; threadRootId: string | null; clientMsgId?: string | null }) {
  const { dto } = await appendMessage(client, {
    conversationId: input.conversationId,
    senderId: actor.id,
    type: "CARD",
    content: taskCardContent(input.taskId),
    text: TASK_CARD_TEXT,
    refType: "task",
    refId: input.taskId,
    threadRootId: input.threadRootId,
    clientMsgId: input.clientMsgId ?? null,
  });
  return dto;
}

// ── 消息 / 会话转任务 ──

export type CreateTaskFromMessageInput = {
  conversationId: string;
  /** 来源消息；输入框工具栏「新建任务」不带 */
  messageId?: string | null;
  /** 没有来源消息时卡片发到的话题（话题输入框里新建） */
  threadRootId?: string | null;
  title: string;
  description?: string | null;
  assigneeId?: string | null;
  collaboratorIds?: string[];
  priority?: TaskRefPriority;
  dueDate?: string | null;
  /** 为空即独立任务 TSK-*，选项目即项目任务 PRJ*-* */
  projectId?: string | null;
  /** 来源会话成员可见（独立任务），默认开启 */
  sourceVisible?: boolean;
  /** 同时在本会话发送任务卡片，默认开启 */
  sendCard?: boolean;
  clientMsgId?: string | null;
  /** 显式关联的云文档 ID 列表；未传且存在来源文本消息时自动提取消息中分享的云文档 */
  docIds?: string[];
  /** 显式关联的聊天文件列表；未传且来源消息为 IMAGE/FILE 时自动带入该消息的文件 */
  imItems?: ImFileAttachInput[];
};

export type CreateTaskFromMessageResult = {
  taskId: string;
  code: string;
  href: string;
  projectId: string | null;
  card: MessageDTO | null;
};

/**
 * 消息转任务：校验会话成员身份、来源消息属于该会话且未撤回 → 以 sourceConversationId / sourceMessageId 建任务 →
 * 按需向原会话（话题消息则发到原话题）发送任务卡片。调用方负责事务与提交后的实时扇出（queueTaskChanged）。
 */
export async function createTaskFromMessage(client: DbClient, actor: TaskCardActor, input: CreateTaskFromMessageInput): Promise<CreateTaskFromMessageResult> {
  const conv = await requireTaskConversation(client, input.conversationId, actor.id);
  let threadRootId: string | null = null;
  let sourceMsg: { id: string; conversationId: string; type: string; content: string; text: string; links: string; recalledAt: Date | null; threadRootId: string | null } | null = null;
  if (input.messageId) {
    const msg = await client.message.findUnique({
      where: { id: input.messageId },
      select: { id: true, conversationId: true, type: true, content: true, text: true, links: true, recalledAt: true, threadRootId: true },
    });
    if (!msg || msg.conversationId !== conv.id) throw new Error("消息不存在");
    if (msg.recalledAt) throw new Error("原消息已撤回，不能转为任务");
    if (!CONVERTIBLE_TYPES.has(msg.type)) throw new Error("该消息不支持转为任务");
    threadRootId = msg.threadRootId;
    sourceMsg = msg;
  } else if (input.threadRootId) {
    await requireThreadRoot(client, conv.id, input.threadRootId);
    threadRootId = input.threadRootId;
  }
  if (input.priority !== undefined && !PRIORITIES.includes(input.priority)) throw new Error("优先级不正确");
  let projectId = input.projectId || null;
  if (projectId) {
    const p = await client.project.findUnique({ where: { id: projectId }, select: { code: true } });
    if (!p || p.code.startsWith(PERSONAL_TODO_CODE_PREFIX)) throw new Error("项目不存在");
  }
  if (input.assigneeId) {
    await validateTaskAssigneeWithOrca(client, actor, projectId, input.assigneeId);
  }
  const task = await pms.createTask(client, actor, projectId, {
    title: input.title,
    description: input.description ?? null,
    priority: input.priority ?? "MEDIUM",
    assigneeId: input.assigneeId ?? null,
    dueDate: input.dueDate ?? null,
    collaboratorIds: input.collaboratorIds ?? [],
    sourceConversationId: conv.id,
    sourceMessageId: input.messageId ?? null,
    sourceVisible: input.sourceVisible ?? true,
  });

  // 关联资料：显式传入时按调用方选择写入；未传时从来源消息自动带入聊天图片/文件或分享的云文档
  const attachActor = { ...actor, permissions: [...actor.permissions] };
  let imItemsToAttach: ImFileAttachInput[] = [];
  if (input.imItems !== undefined) {
    imItemsToAttach = input.imItems;
  } else if (sourceMsg && (sourceMsg.type === "IMAGE" || sourceMsg.type === "FILE")) {
    try {
      const parsed = JSON.parse(sourceMsg.content) as { attachmentId?: unknown } | null;
      if (typeof parsed?.attachmentId === "string" && parsed.attachmentId) {
        imItemsToAttach = [{ attachmentId: parsed.attachmentId, conversationId: conv.id, messageId: sourceMsg.id }];
      }
    } catch {}
  }

  let docIdsToAttach: string[] = [];
  if (input.docIds !== undefined) {
    docIdsToAttach = input.docIds;
  } else if (sourceMsg && sourceMsg.type === "TEXT") {
    const rawDocIds = new Set<string>();
    try {
      const links = JSON.parse(sourceMsg.links) as Array<{ type?: string; id?: string }> | null;
      if (Array.isArray(links)) {
        for (const l of links) if (l?.type === "document" && typeof l.id === "string" && l.id) rawDocIds.add(l.id);
      }
    } catch {}
    for (const seg of splitDocLinks(sourceMsg.text)) {
      if (seg.type === "doc") rawDocIds.add(seg.docId);
    }
    // 自动提取时静默过滤当前操作人无权或已删除/行类型的云文档，避免阻塞转任务主流程
    for (const did of rawDocIds) {
      const acc = await getDocAccess(attachActor, did, client);
      if (acc && !acc.doc.deletedAt && acc.access.canView && acc.doc.kind !== "row") {
        docIdsToAttach.push(did);
      }
    }
  }

  if (imItemsToAttach.length) {
    await attachImFilesToTask(client, attachActor, task.id, imItemsToAttach);
  }
  if (docIdsToAttach.length) {
    await attachDocsToTask(client, attachActor, task.id, docIdsToAttach);
  }

  projectId = task.projectId;
  const project = projectId ? await client.project.findUnique({ where: { id: projectId }, select: { code: true } }) : null;
  const card =
    input.sendCard !== false && (await cardAllowed(client, conv, actor.id))
      ? await appendTaskCard(client, actor, { conversationId: conv.id, taskId: task.id, threadRootId, clientMsgId: input.clientMsgId })
      : null;
  return { taskId: task.id, code: taskCode({ no: task.no, project }), href: taskHref(task.id), projectId, card };
}

/** 会话直发任务卡片：操作者须是会话成员且能看到该任务（看不到按「任务不存在」处理，不泄露任何信息） */
export async function sendTaskCard(
  client: DbClient,
  actor: TaskCardActor,
  input: { conversationId: string; taskId: string; threadRootId?: string | null; clientMsgId?: string | null },
): Promise<MessageDTO> {
  const conv = await requireTaskConversation(client, input.conversationId, actor.id);
  if (!(await canViewTask(client, actor, input.taskId))) throw new Error("任务不存在");
  if (input.threadRootId) await requireThreadRoot(client, conv.id, input.threadRootId);
  if (!(await cardAllowed(client, conv, actor.id))) throw new Error("该会话暂不能发送任务卡片");
  return appendTaskCard(client, actor, { conversationId: conv.id, taskId: input.taskId, threadRootId: input.threadRootId ?? null, clientMsgId: input.clientMsgId });
}

/** 卡片上的「开始处理 / 标记完成」：走任务服务的编辑权校验（来源会话成员只读），返回改前改后状态 */
export async function setTaskStatusFromCard(client: DbClient, actor: TaskCardActor, input: { taskId: string; status: TaskRefStatus }) {
  if (!TASK_STATUSES.includes(input.status)) throw new Error("状态不正确");
  const { before, after } = await pms.updateTask(client, actor, input.taskId, { status: input.status });
  return { before: before.status as TaskRefStatus, after: after.status as TaskRefStatus };
}

// ── 实时扇出 ──

/**
 * 任务变化后要推送的事件：base.changed 只发给一定能看到任务的人（参与人 / 项目成员 / 允许可见的来源会话成员），
 * ref.changed 另发给贴过该任务卡片的会话的全体成员（事件只带类型与 id，客户端按各自权限重新解析，不泄露内容）。
 */
export async function taskChangeEvents(client: DbClient, taskIds: readonly string[], extraUserIds: readonly string[] = []): Promise<PublishItem[]> {
  const items: PublishItem[] = [];
  const at = new Date().toISOString();
  for (const taskId of [...new Set(taskIds)]) {
    const audience = new Set([...(await taskAudienceIds(client, taskId)), ...extraUserIds]);
    const cardConvs = await client.message.findMany({ where: { refType: "task", refId: taskId }, select: { conversationId: true }, distinct: ["conversationId"] });
    const viewers = new Set(audience);
    if (cardConvs.length) {
      const members = await client.conversationMember.findMany({ where: { conversationId: { in: cardConvs.map((c) => c.conversationId) } }, select: { userId: true } });
      for (const m of members) viewers.add(m.userId);
    }
    if (audience.size) {
      const event: BaseChangedEvent = { type: BASE_CHANGED_EVENT, tableKind: PMS_TASK_TABLE.tableKind, tableRef: PMS_TASK_TABLE.tableRef, rowIds: [taskId], at };
      items.push({ userIds: [...audience], event: { ...event } });
    }
    if (viewers.size) {
      const event: RefChangedEvent = { type: REF_CHANGED_EVENT, ref: { type: "task", id: taskId }, at };
      items.push({ userIds: [...viewers], event: { ...event } });
    }
  }
  return items;
}

/** 把任务变化事件放进当前请求的实时缓冲区（runAction 事务提交后才下发）；extraUserIds 用于改动前的旧受众（如移出项目前的成员） */
export async function queueTaskChanged(client: DbClient, taskIds: readonly string[], extraUserIds: readonly string[] = []): Promise<void> {
  for (const item of await taskChangeEvents(client, taskIds, extraUserIds)) queueEvent(item.userIds, item.event);
}

/** 先按改动前的数据算好事件、改动完成后再入队（删除任务后受众已查不到） */
export async function captureTaskChanged(client: DbClient, taskIds: readonly string[]): Promise<() => void> {
  const items = await taskChangeEvents(client, taskIds);
  return () => {
    for (const item of items) queueEvent(item.userIds, item.event);
  };
}

// ── 来源对话 ──

export type { TaskSourceInfo };

async function conversationNameFor(client: DbClient, conv: { id: string; type: string; name: string | null; botKey: string | null }, viewerId: string): Promise<string> {
  if (conv.type === "GROUP") return conv.name || "群聊";
  if (conv.type === "BOT") return (BOTS[(conv.botKey ?? "system") as BotKey] ?? BOTS.system).name;
  const peer = await client.conversationMember.findFirst({ where: { conversationId: conv.id, userId: { not: viewerId } }, select: { user: { select: { name: true } } } });
  return peer?.user.name ?? "单聊";
}

/**
 * 按查看者解析任务的来源对话：只处理查看者能看到的任务；查看者是来源会话成员时返回「会话名 · 发送人」与定位链接，
 * 不是成员只告诉他「来自你不在其中的对话」，原消息撤回如实提示。
 */
export async function resolveTaskSources(client: DbClient, viewer: TaskCardActor, taskIds: readonly string[]): Promise<Record<string, TaskSourceInfo>> {
  const ids = [...new Set(taskIds)].slice(0, 200);
  const out: Record<string, TaskSourceInfo> = {};
  if (!ids.length) return out;
  const tasks = await client.task.findMany({
    where: { AND: [{ id: { in: ids } }, await taskVisibleWhere(client, viewer)] },
    select: { id: true, sourceConversationId: true, sourceMessageId: true },
  });
  const convIds = [...new Set(tasks.map((t) => t.sourceConversationId).filter((x): x is string => !!x))];
  const memberships = convIds.length
    ? await client.conversationMember.findMany({ where: { userId: viewer.id, conversationId: { in: convIds } }, select: { conversationId: true } })
    : [];
  const mine = new Set<string>();
  for (const m of memberships) {
    if (await isOrcaDirectAllowed(client, m.conversationId, viewer.id)) mine.add(m.conversationId);
  }
  const convs = mine.size ? await client.conversation.findMany({ where: { id: { in: [...mine] } }, select: { id: true, type: true, name: true, botKey: true } }) : [];
  const names = new Map<string, string>();
  for (const c of convs) names.set(c.id, await conversationNameFor(client, c, viewer.id));
  const msgIds = tasks.filter((t) => t.sourceConversationId && mine.has(t.sourceConversationId) && t.sourceMessageId).map((t) => t.sourceMessageId!);
  const msgs = msgIds.length
    ? await client.message.findMany({ where: { id: { in: msgIds } }, select: { id: true, conversationId: true, seq: true, threadRootId: true, recalledAt: true, sender: { select: { name: true } } } })
    : [];
  const msgById = new Map(msgs.map((m) => [m.id, m]));
  for (const t of tasks) {
    const cid = t.sourceConversationId;
    if (!cid) out[t.id] = { state: "none" };
    else if (!mine.has(cid)) out[t.id] = { state: "outsider" };
    else {
      const conversationName = names.get(cid) ?? "会话";
      const msg = t.sourceMessageId ? msgById.get(t.sourceMessageId) : undefined;
      if (msg && msg.conversationId === cid) {
        const href = sourceMessageHref({ conversationId: cid, seq: msg.seq, threadRootId: msg.threadRootId });
        out[t.id] = msg.recalledAt ? { state: "recalled", conversationName, href: sourceMessageHref({ conversationId: cid }) } : { state: "ok", conversationName, senderName: msg.sender?.name ?? null, href };
      } else if (t.sourceMessageId) {
        // 原消息已不存在（会话清理等）：只能回到会话
        out[t.id] = { state: "recalled", conversationName, href: sourceMessageHref({ conversationId: cid }) };
      } else {
        out[t.id] = { state: "ok", conversationName, senderName: null, href: sourceMessageHref({ conversationId: cid }) };
      }
    }
  }
  return out;
}

// ── 可选项目 ──

export type WritableProject = { id: string; name: string; code: string; icon: string; canManage: boolean };

/** 当前用户可以在其中新建任务的项目（项目负责人 / 非只读成员；有 pms:manage 时为数据范围内全部项目），不含遗留个人待办 */
export async function listWritableProjects(client: DbClient, user: TaskCardActor): Promise<WritableProject[]> {
  const and: Prisma.ProjectWhereInput[] = [await projectScopeWhere(client, user), { NOT: { code: { startsWith: PERSONAL_TODO_CODE_PREFIX } } }];
  if (!hasPermission(user.permissions, "pms:manage")) {
    and.push({ OR: [{ ownerId: user.id }, { members: { some: { userId: user.id, role: { in: ["owner", "member"] } } } }] });
  }
  const rows = await client.project.findMany({
    where: { AND: and },
    orderBy: [{ updatedAt: "desc" }],
    take: 200,
    select: { id: true, name: true, code: true, icon: true, ownerId: true, members: { where: { userId: user.id }, select: { role: true } } },
  });
  // canManage 与 canManageProject 对齐：pms:manage（列表已按数据范围过滤）或项目负责人
  const manageAll = hasPermission(user.permissions, "pms:manage");
  return rows.map((p) => ({
    id: p.id,
    name: p.name,
    code: p.code,
    icon: p.icon,
    canManage: manageAll || p.ownerId === user.id || p.members[0]?.role === "owner",
  }));
}
