/**
 * Hermes 主动推送：后台定时任务（没有 OA 提问人、也就没有会话令牌）仅凭该 profile 的 MCP 连接密钥调用
 * list_push_targets / send_message，以「发言助手」的身份把消息投递到白名单目标。
 *
 * 安全边界：
 * - 推送授权跟着 profile 走：系统级连接仅 settings:ai，个人连接仅创建者本人（超级管理员同样不可越权）；
 * - 默认关闭；只能投递到白名单内的私聊 / 群聊，私有助手只能推送给创建者本人或创建者所在的群；
 * - 每个 profile 按分钟 / 小时限流，dedupKey 在 24 小时内幂等；
 * - 消息直接追加到 IM（不经过用户发消息的入口），不会触发 AI 自动回复或 Webhook 出站，避免回环。
 * 这里不接触任何密钥明文，审计也只记录 profile 名与目标类型。
 */
import "server-only";
import { z } from "zod";
import { Prisma, type AiAgent, type AiHermesPushTarget } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { addGroupMembers, appendMessage } from "@/lib/im/service";
import { extractLinks } from "@/lib/im/content";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { requireManageableProfile, type AiActor } from "./admin";
import { ensureDirectChat } from "./hermes-chat";
import { buildAiReplyDoc } from "./shared";
import { canUseAi, isAgentVisibleTo, loadAiViewer } from "./visibility";
import {
  composePushText,
  PUSH_CONTENT_MAX,
  PUSH_DEDUP_KEY_MAX,
  PUSH_DEDUP_WINDOW_MS,
  PUSH_DEFAULT_RATE_PER_HOUR,
  PUSH_DEFAULT_RATE_PER_MINUTE,
  PUSH_KIND_DB,
  PUSH_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS,
  PUSH_TITLE_MAX,
  pushKindLabel,
  type PushAgentOption,
  type PushConfigView,
  type PushGroupOption,
  type PushSummary,
  type PushTargetKind,
  type PushTargetView,
  type PushToolName,
  type PushUserOption,
} from "./hermes-push-shared";

type Client = typeof Db;

const NOT_FOUND = "Hermes profile 不存在或无权访问";
const SETTINGS_PATH = "OA「设置 → AI 模型服务 → Hermes 接入」";

const kindOf = (dbKind: string): PushTargetKind => (dbKind === "GROUP" ? "group" : "dm");
const keyOf = (kind: PushTargetKind | string, refId: string) => `${kind.toLowerCase() === "group" ? "group" : "dm"}:${refId}`;
const directKeyOf = (a: string, b: string) => [a, b].sort().join(":");

type PushAgent = AiAgent & { botUser: { id: string; name: string; active: boolean; avatarColor: string }; provider: { enabled: boolean } };

const AGENT_INCLUDE = { botUser: { select: { id: true, name: true, active: true, avatarColor: true } }, provider: { select: { enabled: true } } } as const;

async function loadAgent(client: DbClient, profileId: string, agentId: string | null | undefined): Promise<PushAgent | null> {
  if (!agentId) return null;
  const a = (await client.aiAgent.findUnique({ where: { id: agentId }, include: AGENT_INCLUDE })) as PushAgent | null;
  return a && a.hermesProfileId === profileId ? a : null;
}

const agentUsable = (a: PushAgent) => a.enabled && a.botUser.active && a.provider.enabled;

// ── 目标描述 ──

async function describeTargets(client: DbClient, targets: AiHermesPushTarget[], agent: PushAgent | null, viewerId: string | null): Promise<PushTargetView[]> {
  const dmIds = targets.filter((t) => t.kind === "DM").map((t) => t.refId);
  const groupIds = targets.filter((t) => t.kind === "GROUP").map((t) => t.refId);
  const [users, groups, directs, botGroups] = await Promise.all([
    dmIds.length ? client.user.findMany({ where: { id: { in: dmIds } }, select: { id: true, name: true, active: true, isBot: true } }) : [],
    groupIds.length ? client.conversation.findMany({ where: { id: { in: groupIds } }, select: { id: true, type: true, name: true } }) : [],
    agent && dmIds.length
      ? client.conversation.findMany({
          where: { directKey: { in: dmIds.map((u) => directKeyOf(u, agent.botUserId)) } },
          select: { id: true, directKey: true, members: { select: { userId: true, hidden: true } } },
        })
      : [],
    agent && groupIds.length ? client.conversationMember.findMany({ where: { conversationId: { in: groupIds }, userId: agent.botUserId }, select: { conversationId: true } }) : [],
  ]);
  const inGroup = new Set(botGroups.map((m) => m.conversationId));
  return targets.map((t): PushTargetView => {
    const kind = kindOf(t.kind);
    if (kind === "dm") {
      const u = users.find((x) => x.id === t.refId);
      const conv = agent ? directs.find((c) => c.directKey === directKeyOf(t.refId, agent.botUserId)) : undefined;
      const hidden = !!conv?.members.find((m) => m.userId === t.refId)?.hidden;
      const name = u?.name ?? "已删除的用户";
      return {
        targetId: t.id,
        kind,
        refId: t.refId,
        label: `私聊：${name}`,
        name,
        isSelf: !!viewerId && viewerId === t.refId,
        conversationId: conv?.id ?? null,
        isDefault: t.isDefault,
        problem: !u || u.isBot ? "用户不存在" : !u.active ? "该用户已停用或离职" : null,
        note: !agent ? null : !conv ? "首次推送时自动创建私聊" : hidden ? "私聊已被隐藏，推送时自动恢复" : null,
      };
    }
    const g = groups.find((x) => x.id === t.refId);
    const ok = g?.type === "GROUP";
    const name = ok ? g.name || "未命名群聊" : "已解散的群聊";
    return {
      targetId: t.id,
      kind,
      refId: t.refId,
      label: `群聊：${name}`,
      name,
      isSelf: false,
      conversationId: ok ? g.id : null,
      isDefault: t.isDefault,
      problem: ok ? null : "群聊不存在或已解散",
      note: ok && agent && !inGroup.has(t.refId) ? "助手尚未入群，推送时自动加入" : null,
    };
  });
}

// ── 设置页：读取与保存（与 MCP 连接密钥同一套可管理性：系统级 settings:ai，个人连接仅创建者） ──

async function requirePushProfile(client: DbClient, actor: AiActor, profileId: string) {
  try {
    return await requireManageableProfile(client, actor, profileId);
  } catch {
    throw new Error(NOT_FOUND);
  }
}

const NONE_AGENT_NAME = "其他成员的私有助手";

export async function loadPushConfigView(client: DbClient, actor: AiActor, profileId: string): Promise<PushConfigView> {
  const profile = await requirePushProfile(client, actor, profileId);
  const personal = profile.provider.scope !== "SYSTEM";
  const [config, cred, agents, groups] = await Promise.all([
    client.aiHermesPushConfig.findUnique({ where: { profileId: profile.id }, include: { targets: { orderBy: { createdAt: "asc" } } } }),
    client.aiMcpCredential.findFirst({ where: { profileId: profile.id }, select: { enabled: true } }),
    client.aiAgent.findMany({ where: { hermesProfileId: profile.id }, orderBy: { createdAt: "asc" }, include: AGENT_INCLUDE }) as Promise<PushAgent[]>,
    client.conversation.findMany({
      where: { type: "GROUP", members: { some: { userId: actor.id } } },
      orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      take: 200,
      select: { id: true, name: true, _count: { select: { members: true } } },
    }),
  ]);
  const agentOptions: PushAgentOption[] = agents
    .filter((a) => isAgentVisibleTo(a, actor))
    .map((a) => ({ id: a.id, botUserId: a.botUserId, name: a.botUser.name, avatarColor: a.botUser.avatarColor, visibility: a.visibility, enabled: agentUsable(a) }));
  const current = config?.pushAgentId ? agents.find((a) => a.id === config.pushAgentId) ?? null : null;
  // 其他管理员选的私有助手：保留选中状态但不暴露名字
  if (current && !agentOptions.some((o) => o.id === current.id)) {
    agentOptions.push({ id: current.id, botUserId: current.botUserId, name: NONE_AGENT_NAME, avatarColor: "#9ca3af", visibility: current.visibility, enabled: agentUsable(current) });
  }
  const userOptions: PushUserOption[] = personal
    ? [{ id: actor.id, name: (await client.user.findUnique({ where: { id: actor.id }, select: { name: true } }))?.name ?? "我", isSelf: true }]
    : (
        await client.user.findMany({ where: { active: true, isBot: false }, orderBy: { name: "asc" }, take: 500, select: { id: true, name: true } })
      ).map((u) => ({ id: u.id, name: u.name, isSelf: u.id === actor.id }));
  userOptions.sort((a, b) => Number(b.isSelf) - Number(a.isSelf));
  return {
    profileId: profile.id,
    profileName: profile.name,
    connectionName: profile.provider.name,
    scope: personal ? "PERSONAL" : "SYSTEM",
    connectionEnabled: profile.provider.enabled,
    profileEnabled: profile.enabled,
    mcpConfigured: !!cred,
    mcpEnabled: !!cred?.enabled,
    enabled: !!config?.enabled,
    pushAgentId: config?.pushAgentId ?? (agentOptions.length === 1 ? agentOptions[0].id : null),
    ratePerMinute: config?.ratePerMinute ?? PUSH_DEFAULT_RATE_PER_MINUTE,
    ratePerHour: config?.ratePerHour ?? PUSH_DEFAULT_RATE_PER_HOUR,
    targets: await describeTargets(client, config?.targets ?? [], current, actor.id),
    agentOptions,
    userOptions,
    groupOptions: groups.map((g): PushGroupOption => ({ id: g.id, name: g.name || "未命名群聊", memberCount: g._count.members })),
    selfOnlyDm: personal,
    updatedAt: config?.updatedAt.toISOString() ?? null,
  };
}

/** 「Hermes 接入」卡片上的状态徽标 */
export async function loadPushSummaries(client: DbClient, profileIds: string[], viewerId: string): Promise<Map<string, PushSummary>> {
  const out = new Map<string, PushSummary>();
  if (!profileIds.length) return out;
  const configs = await client.aiHermesPushConfig.findMany({ where: { profileId: { in: profileIds } }, include: { targets: true } });
  const agentIds = configs.map((c) => c.pushAgentId).filter((x): x is string => !!x);
  const agents = agentIds.length
    ? await client.aiAgent.findMany({ where: { id: { in: agentIds } }, select: { id: true, visibility: true, createdById: true, botUser: { select: { name: true } } } })
    : [];
  for (const c of configs) {
    const a = agents.find((x) => x.id === c.pushAgentId);
    const def = c.targets.find((t) => t.isDefault) ?? null;
    let defaultLabel: string | null = null;
    if (def?.kind === "DM") {
      defaultLabel = def.refId === viewerId ? "与我的私聊" : `与 ${(await client.user.findUnique({ where: { id: def.refId }, select: { name: true } }))?.name ?? "已删除用户"} 的私聊`;
    } else if (def) {
      defaultLabel = (await client.conversation.findUnique({ where: { id: def.refId }, select: { name: true } }))?.name ?? "已解散的群聊";
    }
    out.set(c.profileId, {
      enabled: c.enabled,
      agentName: a ? (a.visibility === "PRIVATE" && a.createdById !== viewerId ? NONE_AGENT_NAME : a.botUser.name) : null,
      targetCount: c.targets.length,
      defaultLabel,
    });
  }
  return out;
}

const targetInput = z.object({ kind: z.enum(["dm", "group"]), refId: z.string().trim().min(1).max(64) });

export const pushConfigSchema = z.object({
  enabled: z.boolean(),
  pushAgentId: z.string().trim().min(1).max(64).nullable().default(null),
  ratePerMinute: z.number().int().min(1).max(PUSH_MAX_RATE_PER_MINUTE).default(PUSH_DEFAULT_RATE_PER_MINUTE),
  ratePerHour: z.number().int().min(1).max(PUSH_MAX_RATE_PER_HOUR).default(PUSH_DEFAULT_RATE_PER_HOUR),
  targets: z.array(targetInput).max(PUSH_MAX_TARGETS, `最多 ${PUSH_MAX_TARGETS} 个推送目标`).default([]),
  defaultTarget: targetInput.nullable().default(null),
});
export type PushConfigInput = z.input<typeof pushConfigSchema>;

async function isMember(client: DbClient, conversationId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  const m = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId } }, select: { userId: true } });
  return !!m;
}

async function agentVisibleToUser(client: DbClient, agent: PushAgent, userId: string): Promise<boolean> {
  const viewer = await loadAiViewer(client, userId);
  return !!viewer && isAgentVisibleTo(agent, viewer);
}

/**
 * 助手不在群里时，以「把该群加入白名单的成员」（或最近保存配置的人）的身份把助手拉进群，与手动邀请走同一套校验。
 * 返回 true 表示本次新加入。
 */
async function ensureBotInGroup(client: Client, conversationId: string, agent: PushAgent, adders: (string | null | undefined)[]): Promise<boolean> {
  if (await isMember(client, conversationId, agent.botUserId)) return false;
  for (const uid of [...new Set(adders.filter((x): x is string => !!x))]) {
    const u = await client.user.findUnique({ where: { id: uid }, select: { active: true } });
    if (!u?.active || !(await isMember(client, conversationId, uid))) continue;
    await client.$transaction((tx) => addGroupMembers(tx, conversationId, uid, [agent.botUserId]));
    return true;
  }
  throw new PushDenied("发言助手不在目标群中，且把该群加入白名单的成员已不在群内，无法自动拉助手入群", "push_denied");
}

export type SavePushResult = { view: PushConfigView; joinedGroups: string[]; warnings: string[] };

export async function savePushConfig(client: Client, actor: AiActor, profileId: string, raw: unknown): Promise<SavePushResult> {
  const profile = await requirePushProfile(client, actor, profileId);
  const parsed = pushConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "参数错误");
  const v = parsed.data;
  const personal = profile.provider.scope !== "SYSTEM";
  const ownerId = profile.provider.createdById;
  const existing = await client.aiHermesPushConfig.findUnique({ where: { profileId: profile.id }, include: { targets: true } });

  let agent: PushAgent | null = null;
  if (v.pushAgentId) {
    agent = await loadAgent(client, profile.id, v.pushAgentId);
    // 只能选自己看得到的助手；其他管理员已选的私有助手可以原样保留
    if (!agent || (!isAgentVisibleTo(agent, actor) && existing?.pushAgentId !== agent.id)) throw new Error("发言助手不存在、未绑定该 profile 或无权使用");
  }
  const seen = new Set<string>();
  const targets = v.targets.filter((t) => !seen.has(keyOf(t.kind, t.refId)) && !!seen.add(keyOf(t.kind, t.refId)));
  if (v.enabled && !agent) throw new Error("开启主动推送前请先选择发言助手");
  if (v.enabled && !targets.length) throw new Error("开启主动推送前请至少添加一个推送目标");

  const existingKeys = new Set((existing?.targets ?? []).map((t) => keyOf(t.kind, t.refId)));
  const privateOwner = agent?.visibility === "PRIVATE" ? agent.createdById : null;
  for (const t of targets) {
    if (t.kind === "dm") {
      const u = await client.user.findUnique({ where: { id: t.refId }, select: { name: true, active: true, isBot: true } });
      if (!u || u.isBot || !u.active) throw new Error("私聊对象不存在或已停用");
      if (personal && t.refId !== ownerId) throw new Error("个人 Hermes 连接只能推送到与你自己的私聊");
      if (privateOwner && t.refId !== privateOwner) throw new Error("私有助手只能推送到与其创建者本人的私聊");
      if (agent && !(await agentVisibleToUser(client, agent, t.refId))) throw new Error(`「${u.name}」无权使用发言助手「${agent.botUser.name}」，不能作为私聊推送目标`);
    } else {
      const g = await client.conversation.findUnique({ where: { id: t.refId }, select: { type: true, name: true } });
      if (!g || g.type !== "GROUP") throw new Error("群聊不存在或已解散");
      if (!existingKeys.has(keyOf(t.kind, t.refId)) && !(await isMember(client, t.refId, actor.id))) throw new Error(`只能添加你所在的群聊（「${g.name ?? "群聊"}」）`);
      if (personal && !(await isMember(client, t.refId, ownerId))) throw new Error(`个人 Hermes 连接只能推送到你所在的群聊（「${g.name ?? "群聊"}」）`);
      if (privateOwner && !(await isMember(client, t.refId, privateOwner))) throw new Error(`私有助手只能推送到其创建者所在的群聊（「${g.name ?? "群聊"}」）`);
    }
  }
  const defKey = v.defaultTarget ? keyOf(v.defaultTarget.kind, v.defaultTarget.refId) : null;
  const defaultKey = targets.some((t) => keyOf(t.kind, t.refId) === defKey) ? defKey : targets[0] ? keyOf(targets[0].kind, targets[0].refId) : null;

  await client.$transaction(async (tx) => {
    const data = { enabled: v.enabled, pushAgentId: agent?.id ?? null, ratePerMinute: v.ratePerMinute, ratePerHour: v.ratePerHour, updatedById: actor.id };
    await tx.aiHermesPushConfig.upsert({ where: { profileId: profile.id }, create: { profileId: profile.id, ...data }, update: data });
    const keep = new Set(targets.map((t) => keyOf(t.kind, t.refId)));
    const stale = (existing?.targets ?? []).filter((t) => !keep.has(keyOf(t.kind, t.refId))).map((t) => t.id);
    if (stale.length) await tx.aiHermesPushTarget.deleteMany({ where: { id: { in: stale } } });
    for (const t of targets) {
      const key = keyOf(t.kind, t.refId);
      const kind = PUSH_KIND_DB[t.kind];
      await tx.aiHermesPushTarget.upsert({
        where: { profileId_kind_refId: { profileId: profile.id, kind, refId: t.refId } },
        create: { profileId: profile.id, kind, refId: t.refId, isDefault: key === defaultKey, createdById: actor.id },
        update: { isDefault: key === defaultKey },
      });
    }
  });

  const joinedGroups: string[] = [];
  const warnings: string[] = [];
  if (agent && agentUsable(agent)) {
    const saved = await client.aiHermesPushTarget.findMany({ where: { profileId: profile.id, kind: "GROUP" } });
    for (const t of saved) {
      try {
        if (await ensureBotInGroup(client, t.refId, agent, [actor.id, t.createdById])) {
          joinedGroups.push((await client.conversation.findUnique({ where: { id: t.refId }, select: { name: true } }))?.name ?? "群聊");
        }
      } catch (e) {
        warnings.push(e instanceof Error ? e.message : String(e));
      }
    }
  } else if (agent) {
    warnings.push("发言助手当前已停用：启用前推送会被拒绝");
  }
  await audit(client, {
    entityType: "ai_mcp_push",
    entityId: profile.id,
    action: "config_update",
    detail: `Hermes profile ${profile.name}：主动推送${v.enabled ? "开启" : "关闭"}，${targets.length} 个目标，限流 ${v.ratePerMinute}/分钟 · ${v.ratePerHour}/小时`,
    userId: actor.id,
  });
  return { view: await loadPushConfigView(client, actor, profile.id), joinedGroups, warnings };
}

// ── MCP 工具 ──

export function pushToolDefs() {
  return [
    {
      name: "list_push_targets" as const,
      title: "查看主动推送目标",
      description:
        "查看本 Hermes profile 在 OA 的主动推送状态：是否开启、发言助手，以及允许推送的白名单目标（targetId、kind、label、conversationId、isDefault）。无需 oa_session，可在定时任务中调用。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "send_message" as const,
      title: "主动推送消息到 OA",
      description:
        "以 OA 中绑定的发言助手身份，主动向白名单内的私聊或群聊发送一条消息（支持 Markdown 与链接），直接送达、无需确认卡片。" +
        "无需 oa_session，适合定时任务 / 订阅推送。省略 target 时发到默认目标；同一目标重复的 dedupKey 在 24 小时内只发送一次。",
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string", description: `推送正文，支持 Markdown 与链接（最多 ${PUSH_CONTENT_MAX} 字）` },
          title: { type: "string", description: "可选标题，会以三级标题显示在正文前" },
          target: { type: "string", description: "可选：目标的 targetId、conversationId 或名称（见 list_push_targets）；省略时发到默认目标" },
          dedupKey: { type: "string", description: "可选幂等键（如 RSS guid、daily-2026-12-05），同一目标 24 小时内重复调用不会重复发送" },
        },
        required: ["content"],
      },
    },
  ];
}

export type PushToolResult = { content: { type: "text"; text: string }[]; isError: boolean };
type PushAuth = { providerId: string; profileId: string | null; credentialId: string };

const result = (value: unknown, isError: boolean): PushToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], isError });

class PushDenied extends Error {
  constructor(
    message: string,
    readonly action: "push_denied" | "push_rate_limited" | "push_disabled" = "push_denied",
  ) {
    super(message);
  }
}

type PushContext = {
  profile: { id: string; name: string; enabled: boolean };
  provider: { id: string; scope: string; enabled: boolean; createdById: string | null };
  config: { enabled: boolean; ratePerMinute: number; ratePerHour: number; updatedById: string | null } | null;
  targets: AiHermesPushTarget[];
  agent: PushAgent | null;
};

async function loadPushContext(client: DbClient, auth: PushAuth): Promise<PushContext> {
  if (!auth.profileId) throw new PushDenied("连接密钥未绑定 Hermes profile");
  const profile = await client.aiHermesProfile.findUnique({
    where: { id: auth.profileId },
    include: { provider: true, pushConfig: { include: { targets: { orderBy: { createdAt: "asc" } } } } },
  });
  if (!profile || profile.providerId !== auth.providerId) throw new PushDenied("Hermes profile 不存在");
  const cfg = profile.pushConfig;
  return {
    profile: { id: profile.id, name: profile.name, enabled: profile.enabled },
    provider: { id: profile.provider.id, scope: profile.provider.scope, enabled: profile.provider.enabled, createdById: profile.provider.createdById },
    config: cfg ? { enabled: cfg.enabled, ratePerMinute: cfg.ratePerMinute, ratePerHour: cfg.ratePerHour, updatedById: cfg.updatedById } : null,
    targets: cfg?.targets ?? [],
    agent: await loadAgent(client, profile.id, cfg?.pushAgentId),
  };
}

const disabledHint = (profileName: string) =>
  `OA 尚未为 Hermes profile「${profileName}」开启主动推送。请让 OA 管理员（个人连接为连接创建者本人）在 ${SETTINGS_PATH} 打开该 profile 的「主动推送」，选择发言助手并添加白名单目标；保存后立即生效，无需重启 Hermes。`;

/** 推送前的通用校验：连接 / profile / 总开关 / 发言助手 / 个人连接创建者 */
async function requireReady(client: DbClient, ctx: PushContext): Promise<PushAgent> {
  if (!ctx.provider.enabled) throw new PushDenied("该 Hermes 连接已停用", "push_disabled");
  if (!ctx.profile.enabled) throw new PushDenied("该 Hermes profile 已停用", "push_disabled");
  if (!ctx.config?.enabled) throw new PushDenied(disabledHint(ctx.profile.name), "push_disabled");
  const agent = ctx.agent;
  if (!agent) throw new PushDenied(`未配置发言助手（或助手已删除 / 不再绑定该 profile），请在 ${SETTINGS_PATH} 重新选择`, "push_disabled");
  if (!agentUsable(agent)) throw new PushDenied(`发言助手「${agent.botUser.name}」已停用`, "push_disabled");
  if (ctx.provider.scope !== "SYSTEM") {
    const owner = ctx.provider.createdById ? await client.user.findUnique({ where: { id: ctx.provider.createdById }, select: { active: true } }) : null;
    const viewer = owner?.active ? await loadAiViewer(client, ctx.provider.createdById!) : null;
    if (!viewer || !canUseAi(viewer)) throw new PushDenied("个人 Hermes 连接的创建者已停用或不再拥有 AI 使用权限", "push_disabled");
  }
  if (agent.visibility === "PRIVATE") {
    const creator = agent.createdById ? await client.user.findUnique({ where: { id: agent.createdById }, select: { active: true } }) : null;
    if (!creator?.active) throw new PushDenied("私有发言助手的创建者已停用", "push_disabled");
  }
  return agent;
}

const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
const DEFAULT_ALIASES = new Set(["default", "默认", "默认目标"]);

function resolveTarget(views: PushTargetView[], raw: string): PushTargetView {
  const wanted = raw.trim();
  if (!views.length) throw new PushDenied(`推送白名单为空，请在 ${SETTINGS_PATH} 添加目标`);
  if (!wanted || DEFAULT_ALIASES.has(wanted.toLowerCase())) {
    const def = views.find((t) => t.isDefault) ?? (views.length === 1 ? views[0] : null);
    if (!def) throw new PushDenied("未指定 target，且没有设置默认目标");
    return def;
  }
  const exact = views.filter((t) => t.targetId === wanted || t.refId === wanted || (!!t.conversationId && t.conversationId === wanted));
  if (exact.length === 1) return exact[0];
  const n = norm(wanted);
  const matches = views.filter((t) => {
    const k = pushKindLabel(t.kind);
    const names = [t.label, t.name, `${k}${t.name}`, `${t.kind}:${t.name}`, ...(t.kind === "dm" ? [`与${t.name}的私聊`] : [])];
    return names.some((x) => norm(x) === n);
  });
  if (matches.length === 1) return matches[0];
  const options = views.map((t) => `${t.label}（${t.targetId}）`).join("、");
  if (matches.length > 1) throw new PushDenied(`目标「${wanted}」匹配到多个白名单目标，请改用 targetId：${options}`);
  throw new PushDenied(`目标「${wanted}」不在主动推送白名单中。可用目标：${options}`);
}

function optionalString(args: Record<string, unknown>, key: string, max: number): string | null {
  const v = args[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw new PushDenied(`${key} 必须是字符串`);
  const t = v.trim();
  if (t.length > max) throw new PushDenied(`${key} 不能超过 ${max} 字`);
  return t || null;
}

async function listTargets(client: DbClient, ctx: PushContext) {
  const views = await describeTargets(client, ctx.targets, ctx.agent, null);
  const enabled = !!ctx.config?.enabled && ctx.provider.enabled && ctx.profile.enabled;
  const def = views.find((t) => t.isDefault) ?? null;
  return {
    enabled,
    profile: ctx.profile.name,
    agent: ctx.agent ? ctx.agent.botUser.name : null,
    agentEnabled: ctx.agent ? agentUsable(ctx.agent) : false,
    defaultTargetId: def?.targetId ?? null,
    rateLimit: { perMinute: ctx.config?.ratePerMinute ?? PUSH_DEFAULT_RATE_PER_MINUTE, perHour: ctx.config?.ratePerHour ?? PUSH_DEFAULT_RATE_PER_HOUR },
    targets: views.map((t) => ({
      targetId: t.targetId,
      kind: t.kind,
      label: t.label,
      conversationId: t.conversationId,
      isDefault: t.isDefault,
      ...(t.problem ? { unavailable: t.problem } : {}),
    })),
    ...(enabled ? {} : { hint: ctx.config?.enabled ? "该 Hermes 连接或 profile 已停用" : disabledHint(ctx.profile.name) }),
  };
}

async function deliver(client: Client, ctx: PushContext, agent: PushAgent, args: Record<string, unknown>, now: Date) {
  const content = typeof args.content === "string" ? args.content.trim() : "";
  if (!content) throw new PushDenied("content 不能为空");
  if (content.length > PUSH_CONTENT_MAX) throw new PushDenied(`content 不能超过 ${PUSH_CONTENT_MAX} 字`);
  const title = optionalString(args, "title", PUSH_TITLE_MAX);
  const targetArg = optionalString(args, "target", 200) ?? "";
  const dedupKey = optionalString(args, "dedupKey", PUSH_DEDUP_KEY_MAX);

  const views = await describeTargets(client, ctx.targets, agent, null);
  const target = resolveTarget(views, targetArg);
  if (target.problem) throw new PushDenied(`${target.label}：${target.problem}`);
  const row = ctx.targets.find((t) => t.id === target.targetId)!;
  const profileId = ctx.profile.id;
  const base = { targetId: target.targetId, targetLabel: target.label, targetKind: target.kind };

  const slot = dedupKey ? `${target.targetId}|${dedupKey}` : null;
  const findDup = async () => {
    if (!slot) return null;
    const dup = await client.aiHermesPushLog.findUnique({ where: { profileId_dedupSlot: { profileId, dedupSlot: slot } } });
    if (dup && dup.createdAt.getTime() > now.getTime() - PUSH_DEDUP_WINDOW_MS) return dup;
    if (dup) await client.aiHermesPushLog.update({ where: { id: dup.id }, data: { dedupSlot: null } });
    return null;
  };
  const dup = await findDup();
  if (dup) return { ok: true, deduplicated: true, messageId: dup.messageId, conversationId: dup.conversationId, ...base };

  const limits = ctx.config!;
  const [perMinute, perHour] = await Promise.all([
    client.aiHermesPushLog.count({ where: { profileId, createdAt: { gt: new Date(now.getTime() - 60_000) } } }),
    client.aiHermesPushLog.count({ where: { profileId, createdAt: { gt: new Date(now.getTime() - 3_600_000) } } }),
  ]);
  if (perMinute >= limits.ratePerMinute) throw new PushDenied(`推送过于频繁：每分钟最多 ${limits.ratePerMinute} 条，请稍后再试`, "push_rate_limited");
  if (perHour >= limits.ratePerHour) throw new PushDenied(`推送过于频繁：每小时最多 ${limits.ratePerHour} 条，请稍后再试`, "push_rate_limited");

  // 私聊对象 / 群成员的范围在投递时重新校验：配置保存之后的离职、可见范围收窄、退群都会生效
  const personalOwner = ctx.provider.scope !== "SYSTEM" ? ctx.provider.createdById : null;
  const privateOwner = agent.visibility === "PRIVATE" ? agent.createdById : null;
  const text = composePushText(content, title);
  let createdConversation = false;
  let joinedGroup = false;
  try {
    const { result: sent, flush } = await withRealtimeBuffer(async () => {
      let conversationId: string;
      if (target.kind === "dm") {
        if (personalOwner && row.refId !== personalOwner) throw new PushDenied("个人 Hermes 连接只能推送到与创建者本人的私聊");
        if (privateOwner && row.refId !== privateOwner) throw new PushDenied("私有助手只能推送到与其创建者本人的私聊");
        if (!(await agentVisibleToUser(client, agent, row.refId))) throw new PushDenied(`${target.label}：接收人已无权使用发言助手`);
        const dm = await ensureDirectChat(client, row.refId, agent.botUserId);
        conversationId = dm.conversationId;
        createdConversation = dm.created;
      } else {
        conversationId = row.refId;
        for (const owner of [personalOwner, privateOwner]) {
          if (owner && !(await isMember(client, conversationId, owner))) throw new PushDenied(`${target.label}：连接 / 私有助手的创建者已不在该群`);
        }
        joinedGroup = await ensureBotInGroup(client, conversationId, agent, [row.createdById, limits.updatedById]);
      }
      return client.$transaction(async (tx) => {
        const log = await tx.aiHermesPushLog.create({ data: { profileId, targetId: target.targetId, dedupSlot: slot, conversationId, createdAt: now } });
        const { message } = await appendMessage(tx, {
          conversationId,
          senderId: agent.botUserId,
          type: "TEXT",
          content: buildAiReplyDoc(text),
          text,
          links: extractLinks(text),
        });
        await tx.aiHermesPushLog.update({ where: { id: log.id }, data: { messageId: message.id } });
        return { conversationId, messageId: message.id };
      });
    });
    await flush();
    return { ok: true, deduplicated: false, ...sent, ...base, ...(createdConversation ? { createdConversation } : {}), ...(joinedGroup ? { joinedGroup } : {}) };
  } catch (e) {
    // 并发的同一 dedupKey：唯一索引兜底，后到的一方返回已发送的那条
    if (slot && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const again = await findDup();
      if (again) return { ok: true, deduplicated: true, messageId: again.messageId, conversationId: again.conversationId, ...base };
    }
    throw e;
  }
}

/** MCP tools/call 中的推送工具：只依赖连接密钥（auth 已由 handleMcpHttp 校验），不需要会话令牌 */
export async function callPushTool(client: Client, auth: PushAuth, name: PushToolName, args: Record<string, unknown>, now = new Date()): Promise<PushToolResult> {
  let ctx: PushContext | null = null;
  try {
    ctx = await loadPushContext(client, auth);
    if (name === "list_push_targets") return result(await listTargets(client, ctx), false);
    const agent = await requireReady(client, ctx);
    const out = await deliver(client, ctx, agent, args, now);
    await client.aiMcpCredential.update({ where: { id: auth.credentialId }, data: { lastUsedAt: now } }).catch(() => undefined);
    await audit(client, {
      entityType: "ai_mcp_push",
      entityId: ctx.profile.id,
      action: out.deduplicated ? "push_deduplicated" : "push_sent",
      detail: `Hermes profile ${ctx.profile.name} → ${pushKindLabel(out.targetKind)} ${out.targetId}`,
      userId: null,
    });
    return result(out, false);
  } catch (e) {
    const denied = e instanceof PushDenied;
    if (!denied) console.error("[ai] 主动推送失败", e instanceof Error ? e.message : e);
    const message = e instanceof Error ? e.message : String(e);
    await audit(client, {
      entityType: "ai_mcp_push",
      entityId: ctx?.profile.id ?? auth.profileId ?? auth.providerId,
      action: denied ? e.action : "push_failed",
      detail: `${name}：${message}`.slice(0, 500),
      userId: null,
    }).catch(() => undefined);
    return result({ ok: false, error: denied ? message : `推送失败：${message}` }, true);
  }
}
