/**
 * 内置 AI 助手（OpenAI 兼容 / Anthropic / Gemini）主动发消息：白名单授权、个人提醒 / 共享定时任务、投递。
 * 不依赖 next/*：Server Action、IM 工具、实时服务里的调度器（./agent-proactive-scheduler）与单元测试共用。
 *
 * 安全边界：
 * - 共享助手（ALL / ROLES）的开关、白名单与共享任务需要 settings:ai；私有助手只有创建者本人（超级管理员同样看不到）；
 * - 有 ai:use 且能看到该助手的成员只能给「与自己的私聊」建个人提醒，任务只有本人可见，每人最多启用 20 个；
 * - 免确认发送只能投递到白名单目标，私有助手只能发给创建者本人或创建者所在的群；
 * - 每次投递前重新校验：助手 / 模型服务启停、任务所有人在职且仍有 ai:use、接收人可见、群是否解散、授权人是否仍在群内；
 *   拒绝时写审计（只记录助手名、任务名与目标类型，不记录密钥与提示词）；
 * 投递（限流、去重、拉机器人进群、写消息）与白名单的保存 / 展示与 Hermes 推送共用：bots/push.ts、bots/push-targets.ts。
 */
import "server-only";
import { z } from "zod";
import type { AiAgent, AiAgentProactiveTarget, AiAgentProactiveTask, AiHermesProfile, AiProvider, Prisma } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { USER_ACCESS_SELECT, userAccessOf } from "@/lib/auth/access";
import { agentPushStore, deliverBotPush, ensureBotInGroup, isConversationMember, PushDenied, sendBotPush, type BotPush, type PushLimits, type PushResult, type PushSource, type PushTarget } from "@/lib/bots/push";
import {
  composePushText,
  PUSH_CONTENT_MAX,
  PUSH_DEFAULT_RATE_PER_HOUR,
  PUSH_DEFAULT_RATE_PER_MINUTE,
  PUSH_TITLE_MAX,
  pushTargetKey,
  type PushTargetKind,
  type PushTargetRef,
  type PushTargetView,
  type PushUserOption,
} from "@/lib/bots/push-shared";
import { describePushTargets, groupOptionsFor, joinTargetGroups, pushSettingsSchema, refOfRow, replaceTargets, uniqueTargets } from "@/lib/bots/push-targets";
import { botSettingsHref } from "@/lib/bots/settings-shared";
import { audit } from "@/lib/services/notify";
import { canManageAgent, type AiActor } from "./admin";
import { canUseAi, isAgentVisibleTo, loadAiViewer, type AiViewer } from "./visibility";
import { actionForLegacyTool } from "./actions/catalog";
import { parseStringArray } from "./shared";
import { pendingByInspection } from "./studio/pending";
import { ToolDenied, type AiToolContext } from "./tools/context";
import {
  describeSchedule,
  formatZoned,
  isValidTimeZone,
  nextRunAfter,
  parseTimeOfDay,
  parseWeekdays,
  parseZonedDateTime,
  PROACTIVE_DEFAULT_TIMEZONE,
  PROACTIVE_FOLLOWUP_MAX_DEPTH,
  PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES,
  PROACTIVE_FOLLOWUP_PER_RUN,
  PROACTIVE_MAX_INTERVAL_MINUTES,
  PROACTIVE_MIN_INTERVAL_MINUTES,
  PROACTIVE_NAME_MAX,
  PROACTIVE_PERSONAL_TASK_LIMIT,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_SHARED_TASK_LIMIT,
  PROACTIVE_TASK_MODES,
  PROACTIVE_TASK_TARGETS,
  type ProactiveConfigView,
  type ProactiveRunStatus,
  type ProactiveScheduleKind,
  type ProactiveSummary,
  type ProactiveTaskMode,
  type ProactiveTaskTarget,
  type ProactiveTaskView,
  type ScheduleSpec,
} from "./agent-proactive-shared";

type Client = typeof Db;

export const PROACTIVE_AUDIT_ENTITY = "ai_agent_proactive";
const NOT_FOUND = "助手不存在或无权访问";
const SETTINGS_PATH = "「设置 → 我的机器人」中该助手的「主动消息」";

// ── 助手 ──

const AGENT_INCLUDE = { provider: true, hermesProfile: true, botUser: { select: { id: true, name: true, active: true, avatarColor: true } } } as const;

export type ProactiveAgent = AiAgent & {
  provider: AiProvider;
  hermesProfile: AiHermesProfile | null;
  botUser: { id: string; name: string; active: boolean; avatarColor: string };
};

export async function loadProactiveAgent(client: DbClient, agentId: string | null | undefined): Promise<ProactiveAgent | null> {
  if (!agentId) return null;
  return (await client.aiAgent.findUnique({ where: { id: agentId }, include: AGENT_INCLUDE })) as ProactiveAgent | null;
}

export async function loadProactiveAgentByBot(client: DbClient, botUserId: string): Promise<ProactiveAgent | null> {
  return (await client.aiAgent.findUnique({ where: { botUserId }, include: AGENT_INCLUDE })) as ProactiveAgent | null;
}

export const isBuiltinAgent = (a: { provider: { kind: string } }) => a.provider.kind !== "HERMES";
export const agentUsable = (a: ProactiveAgent) => a.enabled && a.botUser.active && a.provider.enabled;

/** 设置页 / 聊天入口：可管理者，或（个人提醒）能看到该助手的成员 */
export async function requireAgentAccess(client: DbClient, actor: AiActor, agentId: string): Promise<{ agent: ProactiveAgent; manageable: boolean }> {
  const agent = await loadProactiveAgent(client, agentId);
  if (!agent || !isBuiltinAgent(agent)) throw new Error(NOT_FOUND);
  const manageable = canManageAgent(agent, actor);
  if (!manageable && !isAgentVisibleTo(agent, actor)) throw new Error(NOT_FOUND);
  return { agent, manageable };
}

/** 助手、影子账号与模型服务均可用；私有助手的创建者仍在职且有 ai:use */
export async function requireAgentReady(client: DbClient, agent: ProactiveAgent): Promise<void> {
  if (!isBuiltinAgent(agent)) throw new PushDenied("Hermes 助手请使用 MCP 主动推送（send_message）", "disabled");
  if (!agent.enabled || !agent.botUser.active) throw new PushDenied(`助手「${agent.botUser.name}」已停用`, "disabled");
  if (!agent.provider.enabled) throw new PushDenied(`助手「${agent.botUser.name}」使用的模型服务已停用`, "disabled");
  if (agent.visibility === "PRIVATE") {
    const creator = agent.createdById ? await client.user.findUnique({ where: { id: agent.createdById }, select: { active: true } }) : null;
    const viewer = creator?.active ? await loadAiViewer(client, agent.createdById!) : null;
    if (!viewer || !canUseAi(viewer)) throw new PushDenied("私有助手的创建者已停用或不再拥有 AI 使用权限", "disabled");
  }
}

// ── 成员 / 群 ──

type UserWithViewer = { id: string; name: string; active: boolean; isBot: boolean; viewer: AiViewer };

async function usersWithViewer(client: DbClient, where: Prisma.UserWhereInput, take = 500): Promise<UserWithViewer[]> {
  const rows = await client.user.findMany({
    where,
    orderBy: { name: "asc" },
    take,
    select: { id: true, name: true, active: true, isBot: true, ...USER_ACCESS_SELECT },
  });
  return rows.map((u) => {
    const access = userAccessOf(u);
    return { id: u.id, name: u.name, active: u.active, isBot: u.isBot, viewer: { id: u.id, permissions: access.permissions, roles: access.roles } };
  });
}

/** 私聊接收人：在职真人，且能看到该助手（否则既建不了私聊也看不到消息） */
async function requireDmRecipient(client: DbClient, agent: ProactiveAgent, userId: string): Promise<{ id: string; name: string }> {
  const [u] = await usersWithViewer(client, { id: userId }, 1);
  if (!u || u.isBot) throw new PushDenied("私聊对象不存在");
  if (!u.active) throw new PushDenied(`「${u.name}」已停用或离职`);
  if (!isAgentVisibleTo(agent, u.viewer)) throw new PushDenied(`「${u.name}」无权使用助手「${agent.botUser.name}」，不能以该助手身份私聊`);
  return { id: u.id, name: u.name };
}

// ── 白名单展示 ──

export async function describeTargets(client: DbClient, targets: AiAgentProactiveTarget[], agent: ProactiveAgent, viewerId: string | null): Promise<PushTargetView[]> {
  const dmIds = targets.filter((t) => t.kind === "DM").map((t) => t.refId);
  const groupIds = targets.filter((t) => t.kind === "GROUP").map((t) => t.refId);
  const authorizers = targets.filter((t) => t.kind === "GROUP").flatMap((t) => t.createdById ?? []);
  const privateOwner = agent.visibility === "PRIVATE" ? agent.createdById : null;
  const [users, members] = await Promise.all([
    dmIds.length ? usersWithViewer(client, { id: { in: dmIds } }) : [],
    groupIds.length
      ? client.conversationMember.findMany({
          where: { conversationId: { in: groupIds }, userId: { in: [...authorizers, ...(privateOwner ? [privateOwner] : [])] } },
          select: { conversationId: true, userId: true, user: { select: { active: true } } },
        })
      : [],
  ]);
  const memberOf = (conversationId: string, userId: string | null) => members.find((m) => m.conversationId === conversationId && m.userId === userId);
  return describePushTargets(client, targets, {
    store: agentPushStore(agent.id),
    botUserId: agent.botUserId,
    viewerId,
    problemOf: ({ kind, refId, createdById }) => {
      if (kind === "DM") {
        if (privateOwner && refId !== privateOwner) return "私有助手只能发给创建者本人";
        const user = users.find((u) => u.id === refId);
        return user && isAgentVisibleTo(agent, user.viewer) ? null : "该用户已无权使用此助手";
      }
      if (privateOwner && !memberOf(refId, privateOwner)) return "私有助手的创建者已不在该群";
      return memberOf(refId, createdById)?.user.active ? null : "授权人已离开该群或已停用，请重新添加";
    },
  });
}

// ── 投递 ──

export type DeliverInput = {
  agent: ProactiveAgent;
  target: PushTarget;
  text: string;
  source: PushSource;
  taskId?: string | null;
  dedupKey?: string | null;
  limits?: PushLimits | null;
};

export type DeliverResult = PushResult & { targetLabel: string };

function botPushOf({ agent, target, text: raw, source, taskId, dedupKey, limits }: DeliverInput): BotPush {
  const text = raw.trim();
  if (!text) throw new PushDenied("消息内容不能为空");
  if (text.length > PUSH_CONTENT_MAX + PUSH_TITLE_MAX + 10) throw new PushDenied(`消息内容不能超过 ${PUSH_CONTENT_MAX} 字`);
  return { botUserId: agent.botUserId, target, text, source, taskId, dedupKey, limits: limits ?? { ratePerMinute: PUSH_DEFAULT_RATE_PER_MINUTE, ratePerHour: PUSH_DEFAULT_RATE_PER_HOUR } };
}

/** 以助手身份投递一条消息。client 已是事务（草稿确认在 confirmDraft 的事务里调用）时跟随该事务，否则自开事务并在提交后下发实时事件 */
export async function deliverProactive(client: DbClient, input: DeliverInput, now = new Date()): Promise<DeliverResult> {
  const store = agentPushStore(input.agent.id);
  const push = botPushOf(input);
  const result = "$transaction" in client ? await sendBotPush(client as Client, store, push, now) : await deliverBotPush(client, store, push, now);
  return { ...result, targetLabel: input.target.label };
}

// ── 目标授权（每次投递前重新校验） ──

type ConfigWithTargets = { enabled: boolean; allowPersonalReminders: boolean; ratePerMinute: number; ratePerHour: number; updatedAt: Date; targets: AiAgentProactiveTarget[] };

export async function loadConfig(client: DbClient, agentId: string): Promise<ConfigWithTargets | null> {
  return client.aiAgentProactiveConfig.findUnique({ where: { agentId }, include: { targets: { orderBy: { createdAt: "asc" } } } });
}

const disabledHint = (agentName: string) => `助手「${agentName}」尚未开启主动推送。请让管理员（私有助手为创建者本人）在${SETTINGS_PATH}中开启并添加白名单目标。`;

/** 白名单目标：总开关开启；DM 接收人在职且可见；群未解散、授权人仍在群内；私有助手限创建者本人 / 创建者所在的群 */
export async function whitelistTarget(client: DbClient, agent: ProactiveAgent, config: ConfigWithTargets | null, row: AiAgentProactiveTarget): Promise<PushTarget> {
  if (!config?.enabled) throw new PushDenied(disabledHint(agent.botUser.name), "disabled");
  const privateOwner = agent.visibility === "PRIVATE" ? agent.createdById : null;
  if (row.kind === "DM") {
    if (privateOwner && row.refId !== privateOwner) throw new PushDenied("私有助手只能发给其创建者本人");
    const u = await requireDmRecipient(client, agent, row.refId);
    return { kind: "dm", refId: u.id, label: `私聊：${u.name}`, whitelistId: row.id, personal: false, adders: [] };
  }
  const g = await client.conversation.findUnique({ where: { id: row.refId }, select: { type: true, name: true } });
  if (g?.type !== "GROUP") throw new PushDenied("目标群聊不存在或已解散");
  const label = `群聊：${g.name || "未命名群聊"}`;
  if (privateOwner && !(await isConversationMember(client, row.refId, privateOwner))) throw new PushDenied(`${label}：私有助手的创建者已不在该群`);
  const authorizer = row.createdById ? await client.user.findUnique({ where: { id: row.createdById }, select: { active: true } }) : null;
  if (!authorizer?.active || !(await isConversationMember(client, row.refId, row.createdById))) {
    throw new PushDenied(`${label}：把该群加入白名单的成员已离开该群或已停用，请管理员重新授权`);
  }
  return { kind: "group", refId: row.refId, label, whitelistId: row.id, personal: false, adders: [row.createdById] };
}

/** 个人提醒：发到所有人与助手的私聊 */
export async function selfTarget(client: DbClient, agent: ProactiveAgent, config: ConfigWithTargets | null, owner: AiViewer): Promise<PushTarget> {
  if (config && !config.allowPersonalReminders && !canManageAgent(agent, owner)) throw new PushDenied(`助手「${agent.botUser.name}」已关闭个人提醒`, "disabled");
  const u = await requireDmRecipient(client, agent, owner.id);
  return { kind: "dm", refId: u.id, label: `私聊：${u.name}`, whitelistId: null, personal: true, adders: [] };
}

/**
 * 不在白名单（或未开启）时，提问人自己能发消息的目标：所在的群、在职且能看到该助手的同事私聊。
 * 私有助手仍只能发给创建者本人 / 创建者所在的群。
 */
export async function askerTarget(client: DbClient, agent: ProactiveAgent, asker: AiViewer, kind: PushTargetKind, refId: string): Promise<PushTarget> {
  const privateOwner = agent.visibility === "PRIVATE" ? agent.createdById : null;
  if (kind === "dm") {
    if (privateOwner && refId !== privateOwner) throw new PushDenied("私有助手只能发给其创建者本人");
    const u = await requireDmRecipient(client, agent, refId);
    return { kind: "dm", refId: u.id, label: `私聊：${u.name}`, whitelistId: null, personal: u.id === asker.id, adders: [] };
  }
  const g = await client.conversation.findUnique({ where: { id: refId }, select: { type: true, name: true } });
  if (g?.type !== "GROUP") throw new PushDenied("群聊不存在或已解散");
  const label = `群聊：${g.name || "未命名群聊"}`;
  if (!(await isConversationMember(client, refId, asker.id))) throw new PushDenied(`你不在${label}中，不能让助手发到该群`);
  if (privateOwner && !(await isConversationMember(client, refId, privateOwner))) throw new PushDenied(`${label}：私有助手的创建者不在该群`);
  return { kind: "group", refId, label, whitelistId: null, personal: false, adders: [asker.id] };
}

/**
 * 经待确认卡片授权（不在白名单）的定时任务目标：群聊要求所有人在群内；发给同事的私聊要求所有人是该助手的管理员，
 * 避免普通成员借助手给同事定时发消息。创建、确认与每次执行时都按所有人的当前身份重新校验。
 */
export async function confirmedTaskTarget(client: DbClient, agent: ProactiveAgent, owner: AiViewer, kind: "DM" | "GROUP", refId: string): Promise<PushTarget> {
  if (kind === "DM" && refId !== owner.id && !canManageAgent(agent, owner)) {
    throw new PushDenied("普通成员只能给自己或自己所在的群设置定时任务；发给同事需要助手管理员操作，或由管理员把对方加入主动推送白名单");
  }
  return askerTarget(client, agent, owner, kind === "DM" ? "dm" : "group", refId);
}

/** 任务所有人：在职、仍有 ai:use、能看到该助手；共享任务还要求仍可管理该助手 */
export async function requireTaskOwner(client: DbClient, agent: ProactiveAgent, ownerId: string, needManage: boolean): Promise<AiViewer & { name: string }> {
  const u = await client.user.findUnique({ where: { id: ownerId }, select: { name: true, active: true, isBot: true } });
  if (!u || u.isBot || !u.active) throw new PushDenied("任务所有人已停用或离职", "disabled");
  const viewer = await loadAiViewer(client, ownerId);
  if (!viewer || !canUseAi(viewer)) throw new PushDenied("任务所有人已不再拥有 AI 使用权限（ai:use）", "disabled");
  if (!isAgentVisibleTo(agent, viewer)) throw new PushDenied("任务所有人已无权使用该助手", "disabled");
  if (needManage && !canManageAgent(agent, viewer)) throw new PushDenied("任务所有人已不再拥有该助手的管理权限，共享任务已停止发送", "disabled");
  return { ...viewer, name: u.name };
}

/** 被拒绝的推送对应的审计动作 */
export const deniedAction = (e: PushDenied) => `proactive_${e.reason}`;

export async function auditProactive(client: DbClient, agentId: string, action: string, detail: string, userId: string | null) {
  await audit(client, { entityType: PROACTIVE_AUDIT_ENTITY, entityId: agentId, action, detail: detail.slice(0, 500), userId }).catch(() => undefined);
}

// ── 设置页：读取 ──

const SELF_LABEL = "与我的私聊";

function specOf(t: Pick<AiAgentProactiveTask, "scheduleKind" | "runAt" | "timeOfDay" | "weekdays" | "intervalMinutes" | "timezone">): ScheduleSpec {
  return { scheduleKind: t.scheduleKind, runAt: t.runAt, timeOfDay: t.timeOfDay, weekdays: parseWeekdays(t.weekdays), intervalMinutes: t.intervalMinutes, timezone: t.timezone };
}
export { specOf as proactiveTaskSpec };

async function taskViews(client: DbClient, actor: AiActor, agent: ProactiveAgent, manageable: boolean, tasks: AiAgentProactiveTask[]): Promise<ProactiveTaskView[]> {
  const userIds = [...new Set([...tasks.map((t) => t.ownerId), ...tasks.filter((t) => t.targetKind === "DM" && t.targetRefId).map((t) => t.targetRefId!)])];
  const groupIds = [...new Set(tasks.filter((t) => t.targetKind === "GROUP" && t.targetRefId).map((t) => t.targetRefId!))];
  const [users, groups] = await Promise.all([
    userIds.length ? client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    groupIds.length ? client.conversation.findMany({ where: { id: { in: groupIds } }, select: { id: true, name: true, type: true } }) : [],
  ]);
  const nameOf = (id: string | null) => users.find((u) => u.id === id)?.name ?? "已删除的用户";
  return tasks.map((t) => {
    const personal = t.targetKind === "SELF";
    const mine = t.ownerId === actor.id;
    const g = groups.find((x) => x.id === t.targetRefId);
    const targetLabel = personal
      ? mine
        ? SELF_LABEL
        : `与 ${nameOf(t.ownerId)} 的私聊`
      : t.targetKind === "DM"
        ? t.targetRefId === actor.id
          ? SELF_LABEL
          : `与 ${nameOf(t.targetRefId)} 的私聊`
        : g?.type === "GROUP"
          ? g.name || "未命名群聊"
          : "已解散的群聊";
    const spec = specOf(t);
    return {
      id: t.id,
      agentId: t.agentId,
      name: t.name,
      enabled: t.enabled,
      scheduleKind: t.scheduleKind as ProactiveScheduleKind,
      runAt: t.runAt?.toISOString() ?? null,
      timeOfDay: t.timeOfDay,
      weekdays: [...spec.weekdays],
      intervalMinutes: t.intervalMinutes,
      timezone: t.timezone,
      scheduleText: describeSchedule(spec),
      targetKind: t.targetKind as ProactiveTaskTarget,
      targetRefId: t.targetRefId,
      targetLabel,
      mode: t.mode as ProactiveTaskMode,
      prompt: t.prompt,
      title: t.title,
      skipIfEmpty: t.skipIfEmpty,
      nextRunAt: t.enabled ? (t.nextRunAt?.toISOString() ?? null) : null,
      lastRunAt: t.lastRunAt?.toISOString() ?? null,
      lastStatus: (t.lastStatus as ProactiveRunStatus | null) ?? null,
      lastError: t.lastError,
      lastConversationId: t.lastConversationId,
      runCount: t.runCount,
      ownerName: nameOf(t.ownerId),
      mine,
      personal,
      editable: personal || t.ownerConfirmed ? mine : manageable,
      followUp: !!t.followUpOfId,
      ownerConfirmed: t.ownerConfirmed,
    };
  });
}

/** 个人提醒只有所有人本人可见；共享任务（发到白名单目标）对可管理者可见 */
export function visibleTasksWhere(agentId: string, actor: AiActor, manageable: boolean): Prisma.AiAgentProactiveTaskWhereInput {
  return { agentId, OR: [{ ownerId: actor.id }, ...(manageable ? [{ targetKind: { in: ["DM", "GROUP"] } }] : [])] };
}

export async function loadProactiveView(client: DbClient, actor: AiActor, agentId: string): Promise<ProactiveConfigView> {
  const { agent, manageable } = await requireAgentAccess(client, actor, agentId);
  const privateAgent = agent.visibility === "PRIVATE";
  const [config, tasks, myActive] = await Promise.all([
    loadConfig(client, agent.id),
    client.aiAgentProactiveTask.findMany({ where: visibleTasksWhere(agent.id, actor, manageable), orderBy: { createdAt: "asc" } }),
    client.aiAgentProactiveTask.count({ where: personalCapWhere(actor.id) }),
  ]);
  let userOptions: PushUserOption[] = [];
  if (manageable) {
    const candidates = privateAgent
      ? await usersWithViewer(client, { id: agent.createdById ?? "__none__", active: true, isBot: false }, 1)
      : await usersWithViewer(client, { active: true, isBot: false });
    userOptions = candidates.filter((u) => isAgentVisibleTo(agent, u.viewer)).map((u) => ({ id: u.id, name: u.name, isSelf: u.id === actor.id }));
    userOptions.sort((a, b) => Number(b.isSelf) - Number(a.isSelf));
  }
  return {
    agentId: agent.id,
    agentName: agent.botUser.name,
    botUserId: agent.botUserId,
    avatarColor: agent.botUser.avatarColor,
    visibility: agent.visibility,
    agentEnabled: agentUsable(agent),
    manageable,
    canUseReminders: isAgentVisibleTo(agent, actor) && (manageable || config?.allowPersonalReminders !== false),
    enabled: !!config?.enabled,
    allowPersonalReminders: config?.allowPersonalReminders ?? true,
    ratePerMinute: config?.ratePerMinute ?? PUSH_DEFAULT_RATE_PER_MINUTE,
    ratePerHour: config?.ratePerHour ?? PUSH_DEFAULT_RATE_PER_HOUR,
    targets: manageable ? await describeTargets(client, config?.targets ?? [], agent, actor.id) : [],
    userOptions,
    groupOptions: manageable ? await groupOptionsFor(client, actor.id) : [],
    selfOnlyDm: privateAgent,
    tasks: await taskViews(client, actor, agent, manageable, tasks),
    personalTaskLimit: PROACTIVE_PERSONAL_TASK_LIMIT,
    myActivePersonalTasks: myActive,
    timezone: PROACTIVE_DEFAULT_TIMEZONE,
    pendingCards: await pendingByInspection(client, actor.id, tasks.filter((t) => t.ownerId === actor.id).map((t) => t.id)),
    tools: parseStringArray(agent.enabledTools).map((n) => actionForLegacyTool(n) ?? n),
    updatedAt: config?.updatedAt.toISOString() ?? null,
  };
}

/** Agent 卡片徽标：是否开启 + 当前用户可见的启用中任务数 */
export async function loadProactiveSummaries(
  client: DbClient,
  actor: AiActor,
  agents: { id: string; manageable: boolean; providerKind: string }[],
): Promise<Record<string, ProactiveSummary>> {
  const list = agents.filter((a) => a.providerKind !== "HERMES");
  if (!list.length) return {};
  const ids = list.map((a) => a.id);
  const [configs, tasks] = await Promise.all([
    client.aiAgentProactiveConfig.findMany({ where: { agentId: { in: ids } }, select: { agentId: true, enabled: true } }),
    client.aiAgentProactiveTask.findMany({ where: { agentId: { in: ids }, enabled: true }, select: { agentId: true, ownerId: true, targetKind: true } }),
  ]);
  const out: Record<string, ProactiveSummary> = {};
  for (const a of list) {
    const taskCount = tasks.filter((t) => t.agentId === a.id && (t.ownerId === actor.id || (a.manageable && t.targetKind !== "SELF"))).length;
    out[a.id] = { enabled: !!configs.find((c) => c.agentId === a.id)?.enabled, taskCount };
  }
  return out;
}

// ── 设置页：保存开关与白名单 ──

export const proactiveConfigSchema = pushSettingsSchema("白名单目标").extend({ allowPersonalReminders: z.boolean().default(true) });
export type ProactiveConfigInput = z.input<typeof proactiveConfigSchema>;

export type SaveProactiveResult = { view: ProactiveConfigView; joinedGroups: string[]; warnings: string[] };

async function requireManageable(client: DbClient, actor: AiActor, agentId: string): Promise<ProactiveAgent> {
  const { agent, manageable } = await requireAgentAccess(client, actor, agentId);
  if (!manageable) throw new Error(agent.visibility === "PRIVATE" ? NOT_FOUND : "只有 AI 管理员（settings:ai）可以修改共享助手的主动推送设置");
  return agent;
}

export async function saveProactiveConfig(client: Client, actor: AiActor, agentId: string, raw: unknown): Promise<SaveProactiveResult> {
  const agent = await requireManageable(client, actor, agentId);
  const parsed = proactiveConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "参数错误");
  const v = parsed.data;
  const store = agentPushStore(agent.id);
  const existing = await loadConfig(client, agent.id);
  const existingKeys = new Set((existing?.targets ?? []).map((row) => pushTargetKey(refOfRow(row))));
  const privateOwner = agent.visibility === "PRIVATE" ? agent.createdById : null;
  const targets: PushTargetRef[] = [];
  const warnings: string[] = [];
  for (const t of uniqueTargets(v.targets)) {
    try {
      if (t.kind === "dm") {
        if (privateOwner && t.refId !== privateOwner) throw new Error("私有助手只能发到与其创建者本人的私聊");
        await requireDmRecipient(client, agent, t.refId);
      } else {
        const g = await client.conversation.findUnique({ where: { id: t.refId }, select: { type: true, name: true } });
        if (!g || g.type !== "GROUP") throw new Error("群聊不存在或已解散");
        if (!existingKeys.has(pushTargetKey(t)) && !(await isConversationMember(client, t.refId, actor.id))) throw new Error(`只能添加你所在的群聊（「${g.name ?? "群聊"}」）`);
        if (privateOwner && !(await isConversationMember(client, t.refId, privateOwner))) throw new Error(`私有助手只能发到其创建者所在的群聊（「${g.name ?? "群聊"}」）`);
      }
      targets.push(t);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // 已在白名单里的目标失效（群解散、同事离职等）时直接移除，否则整个配置都无法再保存
      if (!existingKeys.has(pushTargetKey(t))) throw new Error(message);
      warnings.push(`已移除失效的白名单目标：${message}`);
    }
  }
  if (v.enabled && !targets.length) throw new Error("开启主动推送前请至少添加一个白名单目标");

  await client.$transaction(async (tx) => {
    const data = { enabled: v.enabled, allowPersonalReminders: v.allowPersonalReminders, ratePerMinute: v.ratePerMinute, ratePerHour: v.ratePerHour, updatedById: actor.id };
    await tx.aiAgentProactiveConfig.upsert({ where: { agentId: agent.id }, create: { agentId: agent.id, ...data }, update: data });
    await replaceTargets(tx, store, targets, v.defaultTarget, actor.id);
  });

  let joinedGroups: string[] = [];
  if (agentUsable(agent)) {
    const joined = await joinTargetGroups(client, store, agent.botUserId, actor.id);
    joinedGroups = joined.joinedGroups;
    warnings.push(...joined.warnings);
  } else {
    warnings.push("助手当前已停用：启用前主动发送会被拒绝");
  }
  await auditProactive(
    client,
    agent.id,
    "config_update",
    `助手 ${agent.botUser.name}：主动推送${v.enabled ? "开启" : "关闭"}，${targets.length} 个白名单目标，个人提醒${v.allowPersonalReminders ? "开放" : "关闭"}，限流 ${v.ratePerMinute}/分钟 · ${v.ratePerHour}/小时`,
    actor.id,
  );
  return { view: await loadProactiveView(client, actor, agent.id), joinedGroups, warnings };
}

// ── 手动发送（设置页「发送测试 / 直接发送」） ──

export const proactiveSendSchema = z.object({
  targetId: z.string().trim().max(64).nullable().default(null),
  content: z.string().trim().min(1, "请填写消息内容").max(PUSH_CONTENT_MAX, `消息内容不能超过 ${PUSH_CONTENT_MAX} 字`),
  title: z.string().trim().max(PUSH_TITLE_MAX).nullable().default(null),
});
export type ProactiveSendInput = z.input<typeof proactiveSendSchema>;

export async function sendProactiveMessage(client: Client, actor: AiActor, agentId: string, raw: unknown, now = new Date()) {
  const agent = await requireManageable(client, actor, agentId);
  const parsed = proactiveSendSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "参数错误");
  const v = parsed.data;
  const config = await loadConfig(client, agent.id);
  const rows = config?.targets ?? [];
  const row = v.targetId ? rows.find((t) => t.id === v.targetId) : (rows.find((t) => t.isDefault) ?? rows[0]);
  try {
    if (!row) throw new PushDenied(v.targetId ? "目标不在白名单中" : "白名单为空，请先添加目标并保存");
    await requireAgentReady(client, agent);
    const target = await whitelistTarget(client, agent, config, row);
    const out = await deliverProactive(client, { agent, target, text: composePushText(v.content, v.title), source: "manual", limits: config }, now);
    await auditProactive(client, agent.id, "message_sent", `助手 ${agent.botUser.name} 手动发送 → ${target.kind === "dm" ? "私聊" : "群聊"}`, actor.id);
    return out;
  } catch (e) {
    if (e instanceof PushDenied) {
      await auditProactive(client, agent.id, deniedAction(e), `助手 ${agent.botUser.name} 手动发送：${e.message}`, actor.id);
    }
    throw e;
  }
}

// ── 任务 ──

export const proactiveTaskSchema = z.object({
  name: z.string().trim().min(1, "请填写任务名称").max(PROACTIVE_NAME_MAX, `任务名称不能超过 ${PROACTIVE_NAME_MAX} 字`),
  enabled: z.boolean().default(true),
  scheduleKind: z.enum(PROACTIVE_SCHEDULE_KINDS),
  /** ONCE：「YYYY-MM-DD HH:mm」（按 timezone）或带时区的 ISO 8601 */
  runAt: z.string().trim().max(40).nullable().default(null),
  /** ONCE：相对现在多少分钟后（优先于 runAt） */
  delayMinutes: z.number().int().min(1, "至少 1 分钟后").max(366 * 24 * 60).nullable().default(null),
  timeOfDay: z.string().trim().max(5).nullable().default(null),
  weekdays: z.array(z.number().int().min(1).max(7)).max(7).default([]),
  intervalMinutes: z
    .number()
    .int()
    .min(PROACTIVE_MIN_INTERVAL_MINUTES, `间隔不能小于 ${PROACTIVE_MIN_INTERVAL_MINUTES} 分钟`)
    .max(PROACTIVE_MAX_INTERVAL_MINUTES, "间隔不能超过 7 天")
    .nullable()
    .default(null),
  timezone: z.string().trim().max(64).default(PROACTIVE_DEFAULT_TIMEZONE),
  targetKind: z.enum(PROACTIVE_TASK_TARGETS).default("SELF"),
  targetRefId: z.string().trim().max(64).nullable().default(null),
  mode: z.enum(PROACTIVE_TASK_MODES).default("PROMPT"),
  prompt: z.string().trim().min(1, "请填写提示词或消息内容").max(PROACTIVE_PROMPT_MAX, `内容不能超过 ${PROACTIVE_PROMPT_MAX} 字`),
  title: z.string().trim().max(PUSH_TITLE_MAX).nullable().default(null),
  skipIfEmpty: z.boolean().default(false),
});
export type ProactiveTaskInput = z.input<typeof proactiveTaskSchema>;
type TaskValues = z.output<typeof proactiveTaskSchema>;

function parseTask(raw: unknown): TaskValues {
  const parsed = proactiveTaskSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "参数错误");
  return parsed.data;
}

/** 规整定时字段并计算第一次触发时间 */
export function normalizeSchedule(v: Pick<TaskValues, "scheduleKind" | "runAt" | "delayMinutes" | "timeOfDay" | "weekdays" | "intervalMinutes" | "timezone">, now: Date) {
  const timezone = v.timezone || PROACTIVE_DEFAULT_TIMEZONE;
  if (!isValidTimeZone(timezone)) throw new Error(`无效的时区：${timezone}`);
  let runAt: Date | null = null;
  let timeOfDay: string | null = null;
  let weekdays: number[] = [];
  let intervalMinutes: number | null = null;
  switch (v.scheduleKind) {
    case "ONCE":
      runAt = v.delayMinutes ? new Date(now.getTime() + v.delayMinutes * 60_000) : v.runAt ? parseZonedDateTime(v.runAt, timezone) : null;
      if (!runAt) throw new Error("请填写触发时间（YYYY-MM-DD HH:mm）");
      if (runAt.getTime() <= now.getTime()) throw new Error("触发时间必须晚于当前时间");
      break;
    case "DAILY":
    case "WEEKLY":
      if (!parseTimeOfDay(v.timeOfDay)) throw new Error("请填写每天的发送时间（HH:mm）");
      timeOfDay = v.timeOfDay;
      if (v.scheduleKind === "WEEKLY") {
        weekdays = [...new Set(v.weekdays)].sort((a, b) => a - b);
        if (!weekdays.length) throw new Error("请至少选择一个星期几");
      }
      break;
    case "INTERVAL":
      if (!v.intervalMinutes) throw new Error("请填写间隔分钟数");
      intervalMinutes = v.intervalMinutes;
      break;
  }
  const spec: ScheduleSpec = { scheduleKind: v.scheduleKind, runAt, timeOfDay, weekdays, intervalMinutes, timezone };
  const nextRunAt = nextRunAfter(spec, now, now);
  return { data: { scheduleKind: v.scheduleKind, runAt, timeOfDay, weekdays: JSON.stringify(weekdays), intervalMinutes, timezone }, nextRunAt, spec };
}

async function checkTaskTarget(
  client: DbClient,
  agent: ProactiveAgent,
  manageable: boolean,
  config: ConfigWithTargets | null,
  kind: ProactiveTaskTarget,
  refId: string | null,
): Promise<string | null> {
  if (kind === "SELF") {
    if (!manageable && config && !config.allowPersonalReminders) throw new Error(`助手「${agent.botUser.name}」未开放个人提醒`);
    return null;
  }
  if (!manageable) throw new Error("普通成员只能给自己设置提醒（发到与助手的私聊）；发到群聊或他人需要助手管理员在白名单中授权");
  if (!refId) throw new Error("请选择白名单目标");
  const row = config?.targets.find((t) => t.kind === kind && t.refId === refId);
  if (!row) throw new Error("目标不在该助手的主动推送白名单中，请先在「推送设置」中添加并保存");
  return refId;
}

/** 每人上限：发到与自己私聊的个人提醒 + 经确认卡片授权发到群聊 / 同事的任务，跨所有助手合计 */
const personalCapWhere = (ownerId: string): Prisma.AiAgentProactiveTaskWhereInput => ({ ownerId, enabled: true, OR: [{ targetKind: "SELF" }, { ownerConfirmed: true }] });

export async function assertTaskCaps(client: DbClient, agentId: string, ownerId: string, kind: ProactiveTaskTarget, excludeId?: string, ownerConfirmed = false) {
  const exclude = excludeId ? { id: { not: excludeId } } : {};
  if (kind === "SELF" || ownerConfirmed) {
    const n = await client.aiAgentProactiveTask.count({ where: { AND: [personalCapWhere(ownerId), exclude] } });
    if (n >= PROACTIVE_PERSONAL_TASK_LIMIT) throw new Error(`每人最多同时启用 ${PROACTIVE_PERSONAL_TASK_LIMIT} 个个人提醒，请先停用或删除不需要的提醒`);
  }
  if (kind !== "SELF") {
    const n = await client.aiAgentProactiveTask.count({ where: { agentId, targetKind: { not: "SELF" }, ...exclude } });
    if (n >= PROACTIVE_SHARED_TASK_LIMIT) throw new Error(`每个助手最多 ${PROACTIVE_SHARED_TASK_LIMIT} 个共享任务`);
  }
}

/** 经确认卡片授权的目标：PushDenied 转成普通错误（设置页 / 草稿卡片直接展示原因） */
async function checkConfirmedTarget(client: DbClient, agent: ProactiveAgent, owner: AiViewer, kind: ProactiveTaskTarget, refId: string | null): Promise<string> {
  if (kind === "SELF" || !refId) throw new Error("请选择发送目标");
  try {
    await confirmedTaskTarget(client, agent, owner, kind, refId);
  } catch (e) {
    throw new Error(e instanceof Error ? e.message : String(e));
  }
  return refId;
}

async function oneTaskView(client: DbClient, actor: AiActor, agent: ProactiveAgent, manageable: boolean, taskId: string) {
  const t = await client.aiAgentProactiveTask.findUniqueOrThrow({ where: { id: taskId } });
  return (await taskViews(client, actor, agent, manageable, [t]))[0];
}

const taskKindText = (t: { targetKind: string }) => (t.targetKind === "SELF" ? "个人提醒" : "共享任务");

/**
 * 新建任务。ownerConfirmed：提问人在聊天中确认了「创建定时任务」卡片，目标不必在白名单内，
 * 但须满足 confirmedTaskTarget（群聊本人在群内；发给同事须是助手管理员）。
 */
export async function createProactiveTask(
  client: DbClient,
  actor: AiActor,
  agentId: string,
  raw: unknown,
  now = new Date(),
  via = "设置页",
  ownerConfirmed = false,
): Promise<ProactiveTaskView> {
  const { agent, manageable } = await requireAgentAccess(client, actor, agentId);
  if (!agentUsable(agent)) throw new Error(`助手「${agent.botUser.name}」已停用，不能创建任务`);
  if (!isAgentVisibleTo(agent, actor)) throw new Error(NOT_FOUND);
  const v = parseTask(raw);
  const config = await loadConfig(client, agent.id);
  const confirmed = ownerConfirmed && v.targetKind !== "SELF";
  const targetRefId = confirmed
    ? await checkConfirmedTarget(client, agent, actor, v.targetKind, v.targetRefId)
    : await checkTaskTarget(client, agent, manageable, config, v.targetKind, v.targetRefId);
  if (v.enabled || v.targetKind !== "SELF") await assertTaskCaps(client, agent.id, actor.id, v.targetKind, undefined, confirmed);
  const sched = normalizeSchedule(v, now);
  await client.aiAgentProactiveConfig.upsert({ where: { agentId: agent.id }, create: { agentId: agent.id }, update: {} });
  const task = await client.aiAgentProactiveTask.create({
    data: {
      agentId: agent.id,
      ownerId: actor.id,
      createdById: actor.id,
      name: v.name,
      enabled: v.enabled,
      ...sched.data,
      targetKind: v.targetKind,
      targetRefId,
      mode: v.mode,
      prompt: v.prompt,
      title: v.title || null,
      skipIfEmpty: v.mode === "PROMPT" && v.skipIfEmpty,
      ownerConfirmed: confirmed,
      nextRunAt: v.enabled ? sched.nextRunAt : null,
    },
  });
  await auditProactive(client, agent.id, "task_create", `助手 ${agent.botUser.name}：${via}新建${taskKindText(task)}「${task.name}」（${describeSchedule(sched.spec)}）`, actor.id);
  return oneTaskView(client, actor, agent, manageable, task.id);
}

/** 可修改：个人提醒只有所有人本人；共享任务需可管理该助手 */
export async function requireEditableTask(client: DbClient, actor: AiActor, taskId: string) {
  const task = await client.aiAgentProactiveTask.findUnique({ where: { id: taskId } });
  if (!task) throw new Error("任务不存在或无权访问");
  const { agent, manageable } = await requireAgentAccess(client, actor, task.agentId).catch(() => {
    throw new Error("任务不存在或无权访问");
  });
  const ok = task.targetKind === "SELF" || task.ownerConfirmed ? task.ownerId === actor.id : manageable;
  if (!ok) throw new Error("任务不存在或无权访问");
  return { task, agent, manageable };
}

export async function updateProactiveTask(client: DbClient, actor: AiActor, taskId: string, raw: unknown, now = new Date()): Promise<ProactiveTaskView> {
  const { task, agent, manageable } = await requireEditableTask(client, actor, taskId);
  const v = parseTask(raw);
  if (v.targetKind === "SELF" && task.targetKind !== "SELF" && task.ownerId !== actor.id) throw new Error("不能把他人的共享任务改为个人提醒");
  if (v.targetKind !== "SELF" && task.targetKind === "SELF" && !manageable) throw new Error("普通成员只能给自己设置提醒");
  const config = await loadConfig(client, agent.id);
  // 经确认授权的目标保持不变时沿用授权（按修改人重新校验）；换目标则按白名单规则
  const keepConfirmed = task.ownerConfirmed && v.targetKind === task.targetKind && (v.targetRefId ?? null) === task.targetRefId;
  const targetRefId = keepConfirmed
    ? await checkConfirmedTarget(client, agent, actor, v.targetKind, v.targetRefId)
    : await checkTaskTarget(client, agent, manageable, config, v.targetKind, v.targetRefId);
  if (v.enabled) await assertTaskCaps(client, agent.id, actor.id, v.targetKind, task.id, keepConfirmed);
  const sched = normalizeSchedule(v, now);
  // 共享任务被其他管理员修改后改以修改人的权限运行：不能借他人的数据范围生成内容
  await client.aiAgentProactiveTask.update({
    where: { id: task.id },
    data: {
      ownerId: actor.id,
      name: v.name,
      enabled: v.enabled,
      ...sched.data,
      targetKind: v.targetKind,
      targetRefId,
      mode: v.mode,
      prompt: v.prompt,
      title: v.title || null,
      skipIfEmpty: v.mode === "PROMPT" && v.skipIfEmpty,
      ownerConfirmed: keepConfirmed,
      nextRunAt: v.enabled ? sched.nextRunAt : null,
    },
  });
  await auditProactive(client, agent.id, "task_update", `助手 ${agent.botUser.name}：修改${taskKindText(v)}「${v.name}」（${describeSchedule(sched.spec)}）`, actor.id);
  return oneTaskView(client, actor, agent, manageable, task.id);
}

export async function setProactiveTaskEnabled(client: DbClient, actor: AiActor, taskId: string, enabled: boolean, now = new Date()): Promise<ProactiveTaskView> {
  const { task, agent, manageable } = await requireEditableTask(client, actor, taskId);
  let nextRunAt: Date | null = null;
  if (enabled) {
    if (!agentUsable(agent)) throw new Error(`助手「${agent.botUser.name}」已停用，不能启用任务`);
    await assertTaskCaps(client, agent.id, task.ownerId, task.targetKind as ProactiveTaskTarget, task.id, task.ownerConfirmed);
    nextRunAt = nextRunAfter(specOf(task), now, now);
    if (!nextRunAt) throw new Error(task.scheduleKind === "ONCE" ? "触发时间已过，请修改时间后再启用" : "定时设置无效，请修改后再启用");
  }
  await client.aiAgentProactiveTask.update({ where: { id: task.id }, data: { enabled, nextRunAt } });
  await auditProactive(client, agent.id, enabled ? "task_enable" : "task_disable", `助手 ${agent.botUser.name}：${enabled ? "启用" : "停用"}${taskKindText(task)}「${task.name}」`, actor.id);
  return oneTaskView(client, actor, agent, manageable, task.id);
}

export async function deleteProactiveTask(client: DbClient, actor: AiActor, taskId: string): Promise<void> {
  const task = await client.aiAgentProactiveTask.findUnique({ where: { id: taskId } });
  if (!task) throw new Error("任务不存在或无权访问");
  const agent = await loadProactiveAgent(client, task.agentId);
  // 所有人本人随时可以删除自己的个人任务（即使已失去该助手的使用权限）；发到白名单 / 经确认目标的任务，助手管理员也可以删除
  const own = task.ownerId === actor.id && (task.targetKind === "SELF" || task.ownerConfirmed);
  const ok = own || (!!agent && task.targetKind !== "SELF" && canManageAgent(agent, actor));
  if (!ok) throw new Error("任务不存在或无权访问");
  await client.aiAgentProactiveTask.delete({ where: { id: task.id } });
  await auditProactive(client, task.agentId, "task_delete", `助手 ${agent?.botUser.name ?? task.agentId}：删除${taskKindText(task)}「${task.name}」`, actor.id);
}

export { taskViews as proactiveTaskViews, formatZoned };

// ── 「发送消息」待确认卡片（send_im_message 不在白名单 / 提问人未获授权时） ──

export type SendMessageDraftPayload = {
  /** 卡片标题 */
  title: string;
  messageTitle: string | null;
  content: string;
  targetKind: PushTargetKind;
  refId: string;
  targetLabel: string;
  agentId: string;
  agentName: string;
  /** 本可免确认、因次数用完改为确认时的说明，显示在卡片上 */
  notice?: string | null;
};

/** 确认人（草稿发起人本人）以当前身份重新校验后，以助手身份发送；助手不在群里时以确认人身份拉群 */
export async function executeSendMessageDraft(ctx: AiToolContext, payload: SendMessageDraftPayload, now = new Date(), how: "经确认" | "按免确认设置" = "经确认"): Promise<{ title: string; href: string }> {
  const { client } = ctx;
  const agent = await loadProactiveAgent(client, payload.agentId);
  try {
    if (!agent || !isBuiltinAgent(agent)) throw new PushDenied("助手不存在或已删除");
    await requireAgentReady(client, agent);
    const viewer = await loadAiViewer(client, ctx.user.id);
    if (!viewer || !isAgentVisibleTo(agent, viewer)) throw new PushDenied(`你已无权使用助手「${agent.botUser.name}」`);
    const target = await askerTarget(client, agent, viewer, payload.targetKind, payload.refId);
    const config = await loadConfig(client, agent.id);
    const out = await deliverProactive(client, { agent, target, text: composePushText(payload.content, payload.messageTitle), source: "draft", limits: config }, now);
    await auditProactive(client, agent.id, "message_sent", `助手 ${agent.botUser.name} ${how}发送 → ${target.kind === "dm" ? "私聊" : "群聊"}`, ctx.user.id);
    return { title: `已发送到${target.label.replace(/^(私聊|群聊)：/, "「")}」`, href: `/messages/${out.conversationId}` };
  } catch (e) {
    if (e instanceof PushDenied) {
      await auditProactive(client, payload.agentId, deniedAction(e), `助手 ${payload.agentName} ${how}发送：${e.message}`, ctx.user.id);
      throw new ToolDenied(e.message);
    }
    throw e;
  }
}

// ── 「创建定时任务」待确认卡片（schedule_im_reminder 的目标不在白名单 / 提问人未获授权时） ──

export type ReminderDraftPayload = {
  /** 卡片标题（任务名称） */
  title: string;
  agentId: string;
  agentName: string;
  targetLabel: string;
  scheduleText: string;
  /** 已规整的任务参数：一次性任务的相对时间已换算成绝对时间 */
  input: ProactiveTaskInput;
};

/** 确认人（草稿发起人本人）以当前身份重新校验后创建并启用任务；群聊目标若助手未入群则按规则自动拉入 */
export async function executeReminderDraft(ctx: AiToolContext, payload: ReminderDraftPayload, conversationId: string | null, now = new Date()): Promise<{ title: string; href: string }> {
  const viewer = await loadAiViewer(ctx.client, ctx.user.id);
  if (!viewer || !canUseAi(viewer)) throw new ToolDenied("你已不再拥有 AI 使用权限（ai:use）");
  try {
    const task = await createProactiveTask(ctx.client, viewer, payload.agentId, { ...payload.input, enabled: true }, now, "聊天中确认", true);
    if (task.targetKind === "GROUP" && task.targetRefId) {
      const agent = await loadProactiveAgent(ctx.client, payload.agentId);
      if (agent && agentUsable(agent)) await ensureBotInGroup(ctx.client, agentPushStore(agent.id), task.targetRefId, agent.botUserId, [viewer.id]);
    }
    const href = task.targetKind === "GROUP" && task.targetRefId ? `/messages/${task.targetRefId}` : conversationId ? `/messages/${conversationId}` : botSettingsHref({ kind: "ai" });
    return { title: `已创建定时任务「${task.name}」`, href };
  } catch (e) {
    if (e instanceof ToolDenied) throw e;
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }
}

// ── 定时任务执行中助手创建的跟进提醒 ──

export type FollowUpInput = { name: string; delayMinutes: number | null; runAt: string | null; mode: ProactiveTaskMode; prompt: string; title: string | null };

/**
 * 跟进提醒：一次性、发到与来源任务相同的目标、所有人不变；每次执行最多 PROACTIVE_FOLLOWUP_PER_RUN 条，
 * 至少 PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES 分钟后、7 天内，跟进链最深 PROACTIVE_FOLLOWUP_MAX_DEPTH 层，并计入所有人 / 助手的任务上限。
 * run.created 由调用方按次执行维护（先占位再创建）。
 */
export async function createFollowUpTask(client: DbClient, run: { taskId: string; created: number }, input: FollowUpInput, now = new Date()) {
  if (run.created >= PROACTIVE_FOLLOWUP_PER_RUN) throw new ToolDenied(`每次执行最多创建 ${PROACTIVE_FOLLOWUP_PER_RUN} 条跟进提醒，本次已创建`);
  const parent = await client.aiAgentProactiveTask.findUnique({ where: { id: run.taskId } });
  if (!parent) throw new ToolDenied("来源任务不存在");
  if (parent.followUpDepth >= PROACTIVE_FOLLOWUP_MAX_DEPTH) throw new ToolDenied(`跟进提醒最多连续 ${PROACTIVE_FOLLOWUP_MAX_DEPTH} 层，本任务不能再创建跟进`);
  const agent = await loadProactiveAgent(client, parent.agentId);
  if (!agent || !agentUsable(agent)) throw new ToolDenied("助手不可用");
  const owner = await requireTaskOwner(client, agent, parent.ownerId, parent.targetKind !== "SELF" && !parent.ownerConfirmed).catch((e: unknown) => {
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  });
  let v: TaskValues;
  let sched: ReturnType<typeof normalizeSchedule>;
  try {
    v = parseTask({
      name: input.name,
      scheduleKind: "ONCE",
      runAt: input.runAt,
      delayMinutes: input.delayMinutes,
      timezone: parent.timezone,
      targetKind: parent.targetKind,
      targetRefId: parent.targetRefId,
      mode: input.mode,
      prompt: input.prompt,
      title: input.title,
    });
    sched = normalizeSchedule(v, now);
  } catch (e) {
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  }
  const at = sched.nextRunAt!;
  const minutes = (at.getTime() - now.getTime()) / 60_000;
  if (minutes < PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES - 0.01) throw new ToolDenied(`跟进提醒至少要在 ${PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES} 分钟之后`);
  if (minutes > PROACTIVE_MAX_INTERVAL_MINUTES) throw new ToolDenied("跟进提醒只能设在 7 天之内");
  await assertTaskCaps(client, agent.id, owner.id, parent.targetKind as ProactiveTaskTarget, undefined, parent.ownerConfirmed).catch((e: unknown) => {
    throw new ToolDenied(e instanceof Error ? e.message : String(e));
  });
  run.created++;
  const task = await client.aiAgentProactiveTask.create({
    data: {
      agentId: agent.id,
      ownerId: owner.id,
      createdById: owner.id,
      name: v.name,
      enabled: true,
      ...sched.data,
      targetKind: parent.targetKind,
      targetRefId: parent.targetRefId,
      ownerConfirmed: parent.ownerConfirmed,
      mode: v.mode,
      prompt: v.prompt,
      title: v.title || null,
      followUpOfId: parent.id,
      followUpDepth: parent.followUpDepth + 1,
      nextRunAt: at,
    },
  });
  await auditProactive(client, agent.id, "task_followup", `助手 ${agent.botUser.name}：任务「${parent.name}」执行中创建跟进提醒「${task.name}」（${formatZoned(at)}）`, owner.id);
  return task;
}
